import { jest, describe, it, expect, beforeAll, beforeEach, afterEach } from '@jest/globals';

// Config is read from the environment on first use; dummy values, no network is ever reached.
process.env.LWA_CLIENT_ID = 'test-client-id';
process.env.LWA_CLIENT_SECRET = 'test-client-secret';
process.env.LWA_REFRESH_TOKEN = 'test-refresh-token';
process.env.SELLER_ID = 'TESTSELLER';
process.env.MARKETPLACE_ID = 'ATVPDKIKX0DER';

const { getSPAPIClient, SPAPIError } = await import('../src/client/sp-api-client.js');
const { pricingTools } = await import('../src/tools/pricing.js');
const { getConfig } = await import('../src/config/index.js');

type AnyClient = Record<string, unknown> & { client: { request: unknown } };

const client = getSPAPIClient();
const getMyPrice = pricingTools[0].handler;

async function run(params: unknown): Promise<Record<string, any>> {
  const res = await getMyPrice(params);
  return JSON.parse(res.content[0].text);
}

describe('SPAPIClient getOnly guard', () => {
  let networkCall: jest.Mock;

  beforeEach(() => {
    networkCall = jest.fn();
    (client as unknown as AnyClient).client.request = networkCall;
  });

  it.each([
    ['PUT', () => client.put('/listings/2021-08-01/items/S/K', {}, { getOnly: true })],
    ['POST', () => client.post('/x', {}, { getOnly: true })],
    ['DELETE', () => client.delete('/x', { getOnly: true })],
  ])('refuses %s before any network call', async (_method, call) => {
    await expect(call()).rejects.toMatchObject({ errorCode: 'READ_ONLY_VIOLATION' });
    expect(networkCall).not.toHaveBeenCalled();
  });

  it('lets GET through', async () => {
    networkCall.mockImplementation(async () => ({ data: { ok: true } }));
    await expect(client.get('/x', undefined, { getOnly: true })).resolves.toEqual({ ok: true });
    expect(networkCall).toHaveBeenCalledTimes(1);
    expect((networkCall.mock.calls[0][0] as { method: string }).method).toBe('GET');
  });
});

describe('get_my_price', () => {
  const listing = {
    sku: 'SKU-1',
    summaries: [{ marketplaceId: 'ATVPDKIKX0DER', asin: 'B000TEST01', status: ['BUYABLE', 'DISCOVERABLE'] }],
    issues: [{ severity: 'WARNING', code: '18027', message: 'Example issue' }],
    offers: [
      { marketplaceId: 'ATVPDKIKX0DER', offerType: 'B2B', price: { currencyCode: 'USD', amount: '12.00' } },
      { marketplaceId: 'ATVPDKIKX0DER', offerType: 'B2C', price: { currencyCode: 'USD', amount: '13.90' } },
    ],
    attributes: {
      purchasable_offer: [
        {
          marketplace_id: 'ATVPDKIKX0DER',
          currency: 'USD',
          audience: 'ALL',
          our_price: [{ schedule: [{ value_with_tax: 13.9 }] }],
          discounted_price: [
            { schedule: [{ value_with_tax: 11.5, start_at: '2000-01-01T00:00:00Z', end_at: '2999-01-01T00:00:00Z' }] },
          ],
          minimum_seller_allowed_price: [{ schedule: [{ value_with_tax: 9 }] }],
        },
      ],
      list_price: [{ marketplace_id: 'ATVPDKIKX0DER', currency: 'USD', value: 9.9 }],
    },
  };

  const offers = {
    payload: {
      ASIN: 'B000TEST01',
      status: 'Success',
      Summary: {
        TotalOfferCount: 3,
        BuyBoxPrices: [
          {
            condition: 'New',
            LandedPrice: { CurrencyCode: 'USD', Amount: 13.9 },
            ListingPrice: { CurrencyCode: 'USD', Amount: 13.9 },
          },
        ],
      },
      Offers: [
        { SellerId: 'OTHER', MyOffer: false, IsBuyBoxWinner: false },
        {
          SellerId: 'TESTSELLER',
          MyOffer: true,
          IsBuyBoxWinner: true,
          IsFulfilledByAmazon: true,
          SubCondition: 'new',
          ListingPrice: { CurrencyCode: 'USD', Amount: 13.9 },
          Shipping: { CurrencyCode: 'USD', Amount: 0 },
        },
      ],
    },
  };

  let getMock: jest.Mock;

  beforeAll(() => {
    // The tool may only use get(); make any other method fail loudly.
    for (const m of ['post', 'put', 'delete'] as const) {
      (client as unknown as Record<string, unknown>)[m] = () => {
        throw new Error(`get_my_price must not call ${m}`);
      };
    }
  });

  beforeEach(() => {
    getMock = jest.fn();
    (client as unknown as Record<string, unknown>).get = getMock;
  });

  it('combines listing and Buy Box data, GET-only', async () => {
    getMock.mockImplementation(async (path: unknown) =>
      String(path).startsWith('/listings/') ? listing : offers
    );

    const out = await run({ sellerSku: 'SKU-1' });

    expect(out.asin).toBe('B000TEST01');
    expect(out.yourPrice).toEqual({ amount: 13.9, currency: 'USD' });
    expect(out.salePrice).toMatchObject({ amount: 11.5, currency: 'USD', activeNow: true });
    expect(out.listPrice).toEqual({ amount: 9.9, currency: 'USD' });
    expect(out.minimumSellerAllowedPrice).toEqual({ amount: 9, currency: 'USD' });
    expect(out.maximumSellerAllowedPrice).toBeNull();
    expect(out.status).toEqual(['BUYABLE', 'DISCOVERABLE']);
    expect(out.issues).toEqual([{ severity: 'WARNING', code: '18027', message: 'Example issue' }]);
    expect(out.buyBoxPrice).toEqual({
      landedPrice: { amount: 13.9, currency: 'USD' },
      listingPrice: { amount: 13.9, currency: 'USD' },
    });
    expect(out.buyBoxIsMine).toBe(true);
    expect(out.numberOfOffers).toBe(3);
    expect(out.offers).toEqual([
      {
        sellerId: 'OTHER',
        myOffer: false,
        isBuyBoxWinner: false,
        isFulfilledByAmazon: null,
        subCondition: null,
        listingPrice: null,
        shipping: null,
      },
      {
        sellerId: 'TESTSELLER',
        myOffer: true,
        isBuyBoxWinner: true,
        isFulfilledByAmazon: true,
        subCondition: 'new',
        listingPrice: { amount: 13.9, currency: 'USD' },
        shipping: { amount: 0, currency: 'USD' },
      },
    ]);
    expect(out.errors).toBeUndefined();

    for (const call of getMock.mock.calls) {
      expect((call[2] as { getOnly?: boolean }).getOnly).toBe(true);
    }
    expect(getMock.mock.calls[0][0]).toBe('/listings/2021-08-01/items/TESTSELLER/SKU-1');
    expect(getMock.mock.calls[1][0]).toBe('/products/pricing/v0/items/B000TEST01/offers');
  });

  describe('marketplace', () => {
    const CA = 'A2EUQ1WTGCTBG2';
    const US = 'ATVPDKIKX0DER';
    const config = getConfig();
    const original = config.MARKETPLACE_ID;

    beforeEach(() => {
      config.MARKETPLACE_ID = CA;
      getMock.mockImplementation(async (path: unknown) =>
        String(path).startsWith('/listings/') ? listing : offers
      );
    });

    afterEach(() => {
      config.MARKETPLACE_ID = original;
    });

    it.each([
      ['defaults to the configured MARKETPLACE_ID', {}, CA],
      ['uses an explicit marketplaceId over the configured one', { marketplaceId: US }, US],
    ])('%s', async (_name, extra, expected) => {
      const out = await run({ sellerSku: 'SKU-1', ...extra });

      expect(out.marketplaceId).toBe(expected);
      expect(getMock.mock.calls[0][1]).toMatchObject({ marketplaceIds: expected });
      expect(getMock.mock.calls[1][1]).toMatchObject({ MarketplaceId: expected });
    });
  });

  it('names the missing role on a Listings 403 and skips pricing without an ASIN', async () => {
    getMock.mockImplementation(async () => {
      throw new SPAPIError('Access forbidden. Please verify your seller permissions.', 403, 'Unauthorized');
    });

    const out = await run({ sellerSku: 'SKU-1' });

    expect(out.yourPrice).toBeNull();
    expect(out.errors).toHaveLength(2);
    expect(out.errors[0]).toMatchObject({ call: 'listingsItems', status: 403, missingRole: 'Product Listing' });
    expect(out.errors[0].message).toContain('Product Listing');
    expect(out.errors[1]).toMatchObject({ call: 'itemOffers', code: 'SKIPPED' });
    expect(getMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the listing part when the Pricing call fails with 403', async () => {
    getMock.mockImplementation(async (path: unknown) => {
      if (String(path).startsWith('/listings/')) return listing;
      throw new SPAPIError('Access forbidden.', 403, 'Unauthorized');
    });

    const out = await run({ sellerSku: 'SKU-1' });

    expect(out.yourPrice).toEqual({ amount: 13.9, currency: 'USD' });
    expect(out.buyBoxPrice).toBeNull();
    expect(out.errors).toEqual([
      expect.objectContaining({ call: 'itemOffers', status: 403, missingRole: 'Pricing' }),
    ]);
  });

  it('treats NoBuyableOffers as an empty result, not an error', async () => {
    getMock.mockImplementation(async (path: unknown) =>
      String(path).startsWith('/listings/')
        ? listing
        : { payload: { ASIN: 'B000TEST01', status: 'NoBuyableOffers', Summary: { TotalOfferCount: 0 } } }
    );

    const out = await run({ sellerSku: 'SKU-1' });

    expect(out.errors).toBeUndefined();
    expect(out.buyBoxPrice).toBeNull();
    expect(out.buyBoxIsMine).toBe(false);
    expect(out.numberOfOffers).toBe(0);
    expect(out.offers).toEqual([]);
  });

  it('reports the Buy Box as mine when any of my offers wins it', async () => {
    getMock.mockImplementation(async (path: unknown) =>
      String(path).startsWith('/listings/')
        ? listing
        : {
            payload: {
              ASIN: 'B000TEST01',
              status: 'Success',
              Offers: [
                { SellerId: 'TESTSELLER', MyOffer: true, IsBuyBoxWinner: false },
                { SellerId: 'TESTSELLER', MyOffer: true, IsBuyBoxWinner: true },
              ],
            },
          }
    );

    const out = await run({ sellerSku: 'SKU-1' });

    expect(out.buyBoxIsMine).toBe(true);
  });

  it('matches my offer by seller ID when Amazon omits MyOffer', async () => {
    getMock.mockImplementation(async (path: unknown) =>
      String(path).startsWith('/listings/')
        ? listing
        : {
            payload: {
              ASIN: 'B000TEST01',
              status: 'Success',
              Offers: [{ SellerId: 'TESTSELLER', IsBuyBoxWinner: true, IsFulfilledByAmazon: true }],
            },
          }
    );

    const out = await run({ sellerSku: 'SKU-1' });

    expect(out.buyBoxIsMine).toBe(true);
    expect(out.offers[0]).toMatchObject({ sellerId: 'TESTSELLER', myOffer: null, isBuyBoxWinner: true });
  });
});
