import { z } from 'zod';
import { getSPAPIClient, SPAPIError } from '../client/sp-api-client.js';
import { getConfig } from '../config/index.js';

// READ-ONLY tool. Every request below goes through client.get(..., { getOnly: true }); the client
// refuses any other method before sending. Do not add listing or price writes here.

const getMyPriceSchema = z.object({
  sellerSku: z.string().min(1, 'sellerSku is required'),
  marketplaceId: z.string().min(1).optional().default('ATVPDKIKX0DER'),
});

// --- Response shapes (only the fields this tool reads) ---

interface ListingsMoney {
  amount?: number | string;
  currencyCode?: string;
  currency?: string;
}

interface ListingsItemResponse {
  sku?: string;
  summaries?: Array<{
    marketplaceId?: string;
    asin?: string;
    status?: string[];
  }>;
  attributes?: Record<string, unknown>;
  issues?: Array<{
    code?: string;
    message?: string;
    severity?: string;
  }>;
  offers?: Array<{
    marketplaceId?: string;
    offerType?: string;
    price?: ListingsMoney;
    audience?: { value?: string };
  }>;
}

interface PricingMoney {
  CurrencyCode?: string;
  Amount?: number;
}

interface ItemOffersResponse {
  payload?: {
    ASIN?: string;
    status?: string;
    Summary?: {
      TotalOfferCount?: number;
      BuyBoxPrices?: Array<{
        condition?: string;
        LandedPrice?: PricingMoney;
        ListingPrice?: PricingMoney;
        Shipping?: PricingMoney;
      }>;
    };
    Offers?: Array<{
      SellerId?: string;
      MyOffer?: boolean;
      IsBuyBoxWinner?: boolean;
      IsFulfilledByAmazon?: boolean;
      SubCondition?: string;
      ListingPrice?: PricingMoney;
      Shipping?: PricingMoney;
    }>;
  };
  errors?: Array<{ code?: string; message?: string; details?: string }>;
}

interface PriceSchedule {
  value_with_tax?: number | string;
  start_at?: string;
  end_at?: string;
}

interface PurchasableOffer {
  marketplace_id?: string;
  currency?: string;
  audience?: string;
  our_price?: Array<{ schedule?: PriceSchedule[] }>;
  discounted_price?: Array<{ schedule?: PriceSchedule[] }>;
  minimum_seller_allowed_price?: Array<{ schedule?: PriceSchedule[] }>;
  maximum_seller_allowed_price?: Array<{ schedule?: PriceSchedule[] }>;
}

interface ListPriceAttr {
  marketplace_id?: string;
  currency?: string;
  value?: number | string;
  value_with_tax?: number | string;
}

interface Money {
  amount: number;
  currency: string | null;
}

interface CallError {
  call: 'listingsItems' | 'itemOffers';
  status: number | null;
  code: string | null;
  message: string;
  missingRole?: string;
}

// --- Helpers ---

function toNumber(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function firstScheduleValue(entries?: Array<{ schedule?: PriceSchedule[] }>): PriceSchedule | null {
  return entries?.[0]?.schedule?.[0] ?? null;
}

function money(amount: unknown, currency: string | null | undefined): Money | null {
  const n = toNumber(amount);
  return n === null ? null : { amount: n, currency: currency ?? null };
}

function toCallError(call: CallError['call'], role: string, error: unknown): CallError {
  if (error instanceof SPAPIError) {
    const result: CallError = {
      call,
      status: error.statusCode ?? null,
      code: error.errorCode ?? null,
      message: error.message,
    };
    if (error.statusCode === 403) {
      result.missingRole = role;
      result.message =
        `${error.message} Likely missing SP-API role: "${role}". Add it to the app in the ` +
        'Developer Console, then re-authorize the app.';
    }
    return result;
  }
  return {
    call,
    status: null,
    code: null,
    message: error instanceof Error ? error.message : String(error),
  };
}

type ItemOffer = NonNullable<NonNullable<ItemOffersResponse['payload']>['Offers']>[number];

// The raw per-offer flags buyBoxIsMine is derived from, so the result can be checked.
function toOfferSummary(o: ItemOffer) {
  return {
    sellerId: o.SellerId ?? null,
    myOffer: o.MyOffer ?? null,
    isBuyBoxWinner: o.IsBuyBoxWinner ?? null,
    isFulfilledByAmazon: o.IsFulfilledByAmazon ?? null,
    subCondition: o.SubCondition ?? null,
    listingPrice: o.ListingPrice ? money(o.ListingPrice.Amount, o.ListingPrice.CurrencyCode) : null,
    shipping: o.Shipping ? money(o.Shipping.Amount, o.Shipping.CurrencyCode) : null,
  };
}

// --- Tool ---

export const pricingTools = [
  {
    name: 'get_my_price',
    description:
      'READ-ONLY. For one seller SKU, return what the product sells for right now and whether that is ' +
      'what customers see: your price, sale price (with dates), list price, min/max allowed price, ' +
      'listing status and issues (Listings Items API), plus the Buy Box price, whether you hold the ' +
      "Buy Box, the offer count and each offer's raw Buy Box flags (Product Pricing API). If one " +
      'call fails, the other part is still returned and the failure is listed in "errors".',
    inputSchema: {
      type: 'object' as const,
      properties: {
        sellerSku: {
          type: 'string',
          description: 'Your seller SKU',
        },
        marketplaceId: {
          type: 'string',
          description: 'Marketplace ID (default ATVPDKIKX0DER, Amazon.com US)',
          default: 'ATVPDKIKX0DER',
        },
      },
      required: ['sellerSku'],
    },
    handler: async (params: unknown) => {
      const input = getMyPriceSchema.parse(params);
      const client = getSPAPIClient();
      const config = getConfig();
      const marketplaceId = input.marketplaceId;
      const now = new Date();

      const errors: CallError[] = [];
      const notes: string[] = [];

      const result: Record<string, unknown> = {
        sku: input.sellerSku,
        asin: null,
        marketplaceId,
        retrievedAtUtc: now.toISOString(),
        yourPrice: null,
        salePrice: null,
        listPrice: null,
        minimumSellerAllowedPrice: null,
        maximumSellerAllowedPrice: null,
        status: null,
        issues: null,
        buyBoxPrice: null,
        buyBoxIsMine: null,
        numberOfOffers: null,
        offers: null,
      };

      // 1. Listings Items API 2021-08-01
      let asin: string | null = null;
      try {
        const listing = await client.get<ListingsItemResponse>(
          `/listings/2021-08-01/items/${encodeURIComponent(config.SELLER_ID)}/${encodeURIComponent(input.sellerSku)}`,
          {
            marketplaceIds: marketplaceId,
            includedData: 'summaries,attributes,offers,issues',
          },
          { rateLimitCategory: 'listingsItems', getOnly: true }
        );

        const summary =
          listing.summaries?.find((s) => s.marketplaceId === marketplaceId) ?? listing.summaries?.[0];
        asin = summary?.asin ?? null;
        result.asin = asin;
        result.status = summary?.status ?? null;
        result.issues = (listing.issues ?? []).map((i) => ({
          severity: i.severity ?? null,
          code: i.code ?? null,
          message: i.message ?? null,
        }));

        // Your price from offers[] (B2C)
        const b2cOffer = listing.offers?.find(
          (o) => o.offerType === 'B2C' && (!o.marketplaceId || o.marketplaceId === marketplaceId)
        );
        const offerPrice = money(
          b2cOffer?.price?.amount,
          b2cOffer?.price?.currencyCode ?? b2cOffer?.price?.currency
        );

        // purchasable_offer for this marketplace, consumer audience (not B2B)
        const attributes = listing.attributes ?? {};
        const purchasableOffers = (attributes.purchasable_offer as PurchasableOffer[] | undefined) ?? [];
        const consumerOffer =
          purchasableOffers.find(
            (p) =>
              (!p.marketplace_id || p.marketplace_id === marketplaceId) &&
              (!p.audience || p.audience === 'ALL')
          ) ?? null;
        const currency = consumerOffer?.currency ?? offerPrice?.currency ?? null;

        const ourPrice = money(firstScheduleValue(consumerOffer?.our_price)?.value_with_tax, currency);
        const yourPrice = offerPrice ?? ourPrice;
        result.yourPrice = yourPrice;
        if (offerPrice && ourPrice && offerPrice.amount !== ourPrice.amount) {
          notes.push(
            `offers[] B2C price (${offerPrice.amount}) differs from purchasable_offer.our_price ` +
              `(${ourPrice.amount}); yourPrice uses offers[].`
          );
        }

        const sale = firstScheduleValue(consumerOffer?.discounted_price);
        const saleAmount = toNumber(sale?.value_with_tax);
        if (saleAmount !== null) {
          const startAt = sale?.start_at ?? null;
          const endAt = sale?.end_at ?? null;
          const started = !startAt || new Date(startAt) <= now;
          const notEnded = !endAt || new Date(endAt) > now;
          result.salePrice = {
            amount: saleAmount,
            currency,
            startAt,
            endAt,
            activeNow: started && notEnded,
          };
        }

        result.minimumSellerAllowedPrice = money(
          firstScheduleValue(consumerOffer?.minimum_seller_allowed_price)?.value_with_tax,
          currency
        );
        result.maximumSellerAllowedPrice = money(
          firstScheduleValue(consumerOffer?.maximum_seller_allowed_price)?.value_with_tax,
          currency
        );

        const listPrices = (attributes.list_price as ListPriceAttr[] | undefined) ?? [];
        const listPrice =
          listPrices.find((l) => !l.marketplace_id || l.marketplace_id === marketplaceId) ?? null;
        result.listPrice = listPrice
          ? money(listPrice.value_with_tax ?? listPrice.value, listPrice.currency ?? currency)
          : null;

        if (!asin) {
          notes.push('No ASIN in listing summaries for this marketplace.');
        }
      } catch (error) {
        errors.push(toCallError('listingsItems', 'Product Listing', error));
      }

      // 2. Product Pricing API v0 - getItemOffers (needs the ASIN from step 1)
      if (asin) {
        try {
          const offers = await client.get<ItemOffersResponse>(
            `/products/pricing/v0/items/${encodeURIComponent(asin)}/offers`,
            { MarketplaceId: marketplaceId, ItemCondition: 'New' },
            // ~0.5 req/s; 429s are retried with exponential backoff (2s, 4s, 8s).
            { rateLimitCategory: 'itemOffers', retries: 3, retryDelay: 2000, getOnly: true }
          );

          const payload = offers.payload;
          if (payload?.status === 'NoBuyableOffers') {
            // Not a failure: the ASIN currently has no buyable offer, so there is no Buy Box.
            result.buyBoxPrice = null;
            result.buyBoxIsMine = false;
            result.numberOfOffers = payload.Summary?.TotalOfferCount ?? 0;
            result.offers = (payload.Offers ?? []).map(toOfferSummary);
            notes.push('Product Pricing reports no buyable offers for this ASIN right now.');
          } else if (payload?.status && payload.status !== 'Success') {
            const apiError = offers.errors?.[0];
            errors.push({
              call: 'itemOffers',
              status: null,
              code: apiError?.code ?? payload.status,
              message:
                apiError?.message ??
                `Product Pricing returned status "${payload.status}" for ASIN ${asin}.`,
            });
          } else {
            const buyBox =
              payload?.Summary?.BuyBoxPrices?.find(
                (b) => (b.condition ?? '').toLowerCase() === 'new'
              ) ?? payload?.Summary?.BuyBoxPrices?.[0];
            result.buyBoxPrice = buyBox
              ? {
                  landedPrice: buyBox.LandedPrice
                    ? money(buyBox.LandedPrice.Amount, buyBox.LandedPrice.CurrencyCode)
                    : null,
                  listingPrice: buyBox.ListingPrice
                    ? money(buyBox.ListingPrice.Amount, buyBox.ListingPrice.CurrencyCode)
                    : null,
                }
              : null;

            const allOffers = payload?.Offers ?? [];
            // The seller can have more than one offer on the ASIN (e.g. FBA and FBM); any of them
            // holding the Buy Box counts. Amazon does not always send MyOffer (it was absent on a
            // live single-offer FBA listing), so an offer from the configured seller ID counts too.
            const myOffers = allOffers.filter(
              (o) => o.MyOffer === true || o.SellerId === config.SELLER_ID
            );
            const anyWinner = allOffers.some((o) => o.IsBuyBoxWinner === true);
            if (myOffers.length) {
              result.buyBoxIsMine = myOffers.some((o) => o.IsBuyBoxWinner === true);
            } else if (anyWinner) {
              result.buyBoxIsMine = false;
            } else {
              result.buyBoxIsMine = null;
              notes.push('No Buy Box winner among the returned offers (Buy Box may be suppressed).');
            }
            result.numberOfOffers = payload?.Summary?.TotalOfferCount ?? allOffers.length;
            result.offers = allOffers.map(toOfferSummary);
          }
        } catch (error) {
          errors.push(toCallError('itemOffers', 'Pricing', error));
        }
      } else {
        errors.push({
          call: 'itemOffers',
          status: null,
          code: 'SKIPPED',
          message: 'Not called: no ASIN, because the Listings Items call did not return one.',
        });
      }

      if (notes.length) result.notes = notes;
      if (errors.length) result.errors = errors;

      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
      };
    },
  },
];
