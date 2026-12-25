import { z } from 'zod';
import { getConfig } from '../../config/index.js';
import { requestAndDownloadReport } from '../../utils/report-poller.js';
import { parseCSV } from '../../utils/csv-parser.js';
import { groupByCurrency, headlineTotals, parseAmount, sumColumn } from '../../utils/money.js';
import { REPORT_TYPES } from '../../types/sp-api.js';

// Input schemas
const getFbaFeeEstimatesSchema = z.object({
  // No date range needed - this is a point-in-time snapshot
});

const getStorageFeesSchema = z.object({
  startDate: z.string().describe('Start date in YYYY-MM-DD format'),
  endDate: z.string().describe('End date in YYYY-MM-DD format'),
});

// Fee estimate record type
interface FeeEstimateRecord {
  sku: string;
  fnsku: string;
  asin: string;
  product_name: string;
  product_group: string;
  brand: string;
  fulfilled_by: string;
  has_local_inventory: string;
  your_price: string;
  sales_price: string;
  longest_side: string;
  median_side: string;
  shortest_side: string;
  length_and_girth: string;
  unit_of_dimension: string;
  item_package_weight: string;
  unit_of_weight: string;
  product_size_tier: string;
  currency: string;
  estimated_fee_total: string;
  estimated_referral_fee_per_unit: string;
  estimated_variable_closing_fee: string;
  estimated_order_handling_fee_per_order: string;
  estimated_pick_pack_fee_per_unit: string;
  estimated_weight_handling_fee_per_unit: string;
  expected_fulfillment_fee_per_unit: string;
}

// Storage fee record type
interface StorageFeeRecord {
  asin: string;
  fnsku: string;
  product_name: string;
  fulfillment_center: string;
  country_code: string;
  longest_side: string;
  median_side: string;
  shortest_side: string;
  measurement_units: string;
  weight: string;
  weight_units: string;
  item_volume: string;
  volume_units: string;
  product_size_tier: string;
  average_quantity_on_hand: string;
  average_quantity_pending_removal: string;
  estimated_total_item_volume: string;
  month_of_charge: string;
  storage_utilization_ratio: string;
  storage_utilization_ratio_units: string;
  base_rate: string;
  utilization_surcharge_rate: string;
  currency: string;
  estimated_monthly_storage_fee: string;
  dangerous_goods_storage_type: string;
  eligible_for_inventory_discount: string;
  qualifies_for_inventory_discount: string;
}

// Long-term storage fee record type
interface LongTermStorageFeeRecord {
  snapshot_date: string;
  sku: string;
  fnsku: string;
  asin: string;
  product_name: string;
  condition: string;
  per_unit_volume: string;
  currency: string;
  volume_unit: string;
  country: string;
  qty_charged: string;
  amount_charged: string;
  surcharge_age_tier: string;
  rate_surcharge: string;
}

// The reports hold several rows per product (one per month, warehouse or age tier).
function countDistinct<T>(rows: T[], keyOf: (row: T) => string): number {
  return new Set(rows.map(keyOf)).size;
}

// Average over the SKUs that have an estimate; Amazon writes "--" for those it cannot estimate.
function averageFee(rows: FeeEstimateRecord[]): string {
  const known = rows.filter((r) => parseAmount(r.estimated_fee_total) !== null);
  return (known.length > 0 ? sumColumn(known, 'estimated_fee_total') / known.length : 0).toFixed(2);
}

// Split rows by currency and product size tier, so no line adds two currencies together.
function groupByCurrencyAndTier<T extends { currency: string; product_size_tier: string }>(
  records: T[]
): Array<{ currency: string; tier: string; rows: T[] }> {
  return [...groupByCurrency(records, (r) => r.currency)].flatMap(([currency, rows]) => {
    const tiers = new Map<string, T[]>();
    for (const r of rows) {
      const tier = r.product_size_tier || 'Unknown';
      tiers.set(tier, [...(tiers.get(tier) ?? []), r]);
    }
    return [...tiers].map(([tier, tierRows]) => ({ currency, tier, rows: tierRows }));
  });
}

export const feeTools = [
  {
    name: 'get_fba_fee_estimates',
    description:
      'Get estimated FBA fees per SKU including referral fees, fulfillment fees, and other charges. Helpful for understanding per-unit costs and profitability analysis.',
    inputSchema: {
      type: 'object' as const,
      properties: {},
    },
    handler: async (params: unknown) => {
      getFbaFeeEstimatesSchema.parse(params);
      const config = getConfig();

      // Request and download the report
      const { data } = await requestAndDownloadReport(REPORT_TYPES.FBA_FEE_ESTIMATES, {
        marketplaceIds: [config.MARKETPLACE_ID],
        pollOptions: {
          maxWaitMs: 300000,
          pollIntervalMs: 15000,
        },
      });

      // Parse the CSV data
      const records = parseCSV<FeeEstimateRecord>(data, {
        delimiter: '\t',
        requiredColumns: ['estimated_fee_total'],
      });

      // Calculate summary statistics
      const totalsByCurrency = [...groupByCurrency(records, (r) => r.currency)].map(
        ([currency, rows]) => {
          const total = sumColumn(rows, 'estimated_fee_total');
          return {
            currency,
            skuCount: rows.length,
            totalEstimatedFees: total.toFixed(2),
            averageFeePerSku: averageFee(rows),
          };
        }
      );

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                summary: {
                  totalSkus: records.length,
                  skusWithoutEstimate: records.filter(
                    (r) => parseAmount(r.estimated_fee_total) === null
                  ).length,
                  ...headlineTotals(totalsByCurrency, {
                    totalEstimatedFees: '0.00',
                    averageFeePerSku: '0.00',
                  }),
                  totalsByCurrency,
                },
                byProductSizeTier: groupByCurrencyAndTier(records)
                  .map(({ currency, tier, rows }) => {
                    const total = sumColumn(rows, 'estimated_fee_total');
                    return {
                      tier,
                      currency,
                      skuCount: rows.length,
                      averageFee: averageFee(rows),
                      totalFee: total.toFixed(2),
                    };
                  })
                  .sort((a, b) => parseFloat(b.totalFee) - parseFloat(a.totalFee)),
                feeEstimates: records.slice(0, 50).map((r) => ({
                  sku: r.sku,
                  asin: r.asin,
                  productName: r.product_name,
                  productSizeTier: r.product_size_tier,
                  currency: r.currency,
                  yourPrice: r.your_price,
                  estimatedFeeTotal: r.estimated_fee_total,
                  feeBreakdown: {
                    referralFee: r.estimated_referral_fee_per_unit,
                    fulfillmentFee: r.expected_fulfillment_fee_per_unit,
                    pickPackFee: r.estimated_pick_pack_fee_per_unit,
                    weightHandlingFee: r.estimated_weight_handling_fee_per_unit,
                    variableClosingFee: r.estimated_variable_closing_fee,
                  },
                  dimensions: {
                    longest: r.longest_side,
                    median: r.median_side,
                    shortest: r.shortest_side,
                    unit: r.unit_of_dimension,
                  },
                  weight: {
                    value: r.item_package_weight,
                    unit: r.unit_of_weight,
                  },
                })),
              },
              null,
              2
            ),
          },
        ],
      };
    },
  },
  {
    name: 'get_storage_fees',
    description:
      'Get FBA monthly storage fee charges by SKU. Shows storage costs, volume, and utilization for each product in Amazon fulfillment centers.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        startDate: {
          type: 'string',
          description: 'Start date in YYYY-MM-DD format',
        },
        endDate: {
          type: 'string',
          description: 'End date in YYYY-MM-DD format',
        },
      },
      required: ['startDate', 'endDate'],
    },
    handler: async (params: unknown) => {
      const input = getStorageFeesSchema.parse(params);
      const config = getConfig();

      // Request and download the report
      const { data } = await requestAndDownloadReport(REPORT_TYPES.FBA_STORAGE_FEES, {
        dataStartTime: `${input.startDate}T00:00:00Z`,
        dataEndTime: `${input.endDate}T23:59:59Z`,
        marketplaceIds: [config.MARKETPLACE_ID],
        pollOptions: {
          maxWaitMs: 300000,
          pollIntervalMs: 15000,
        },
      });

      // Parse the CSV data
      const records = parseCSV<StorageFeeRecord>(data, {
        delimiter: '\t',
        requiredColumns: ['estimated_monthly_storage_fee', 'estimated_total_item_volume'],
      });

      // Calculate summary statistics
      const totalVolume = sumColumn(records, 'estimated_total_item_volume');

      const totalsByCurrency = [...groupByCurrency(records, (r) => r.currency)].map(
        ([currency, rows]) => ({
          currency,
          totalStorageFees: sumColumn(rows, 'estimated_monthly_storage_fee').toFixed(2),
        })
      );

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                summary: {
                  dateRange: { start: input.startDate, end: input.endDate },
                  totalSkus: countDistinct(records, (r) => r.fnsku),
                  ...headlineTotals(totalsByCurrency, { totalStorageFees: '0.00' }),
                  totalsByCurrency,
                  totalVolume: totalVolume.toFixed(2),
                },
                byProductSizeTier: groupByCurrencyAndTier(records)
                  .map(({ currency, tier, rows }) => ({
                    tier,
                    currency,
                    skuCount: countDistinct(rows, (r) => r.fnsku),
                    totalFee: sumColumn(rows, 'estimated_monthly_storage_fee').toFixed(2),
                    totalVolume: sumColumn(rows, 'estimated_total_item_volume').toFixed(2),
                  }))
                  .sort((a, b) => parseFloat(b.totalFee) - parseFloat(a.totalFee)),
                storageFees: records
                  .sort(
                    (a, b) =>
                      (parseAmount(b.estimated_monthly_storage_fee) ?? 0) -
                      (parseAmount(a.estimated_monthly_storage_fee) ?? 0)
                  )
                  .slice(0, 50)
                  .map((r) => ({
                    asin: r.asin,
                    fnsku: r.fnsku,
                    productName: r.product_name,
                    productSizeTier: r.product_size_tier,
                    avgQuantityOnHand: r.average_quantity_on_hand,
                    estimatedVolume: r.estimated_total_item_volume,
                    volumeUnits: r.volume_units,
                    monthOfCharge: r.month_of_charge,
                    storageUtilizationRatio: r.storage_utilization_ratio,
                    baseRate: r.base_rate,
                    currency: r.currency,
                    estimatedMonthlyStorageFee: r.estimated_monthly_storage_fee,
                  })),
              },
              null,
              2
            ),
          },
        ],
      };
    },
  },
  {
    name: 'get_longterm_storage_fees',
    description:
      'Get the aged inventory surcharge (formerly long-term storage fees) that Amazon charged, by product and age tier. Covers one month per call: both dates must be in the same calendar month.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        startDate: {
          type: 'string',
          description: 'Start date in YYYY-MM-DD format',
        },
        endDate: {
          type: 'string',
          description: 'End date in YYYY-MM-DD format',
        },
      },
      required: ['startDate', 'endDate'],
    },
    handler: async (params: unknown) => {
      const input = getStorageFeesSchema.parse(params);
      if (
        input.startDate.slice(0, 7) !== input.endDate.slice(0, 7) ||
        input.startDate > input.endDate
      ) {
        throw new Error(
          'Amazon provides this report for one month at a time: both dates must be in the same calendar month.'
        );
      }
      const config = getConfig();

      // Request and download the report
      const { data } = await requestAndDownloadReport(REPORT_TYPES.FBA_LONGTERM_STORAGE_FEES, {
        dataStartTime: `${input.startDate}T00:00:00Z`,
        dataEndTime: `${input.endDate}T23:59:59Z`,
        marketplaceIds: [config.MARKETPLACE_ID],
        pollOptions: {
          maxWaitMs: 300000,
          pollIntervalMs: 15000,
        },
      });

      // Parse the CSV data
      const records = parseCSV<LongTermStorageFeeRecord>(data, {
        delimiter: '\t',
        requiredColumns: ['amount_charged', 'qty_charged'],
      });

      const charges = (rows: LongTermStorageFeeRecord[]) => ({
        totalFees: sumColumn(rows, 'amount_charged').toFixed(2),
        unitsCharged: sumColumn(rows, 'qty_charged'),
      });

      const byCurrency = [...groupByCurrency(records, (r) => r.currency)];
      const totalsByCurrency = byCurrency.map(([currency, rows]) => ({
        currency,
        ...charges(rows),
      }));

      const byAgeTier = byCurrency.flatMap(([currency, rows]) =>
        [...new Set(rows.map((r) => r.surcharge_age_tier))].map((tier) => ({
          ageTier: tier || 'Unknown',
          currency,
          ...charges(rows.filter((r) => r.surcharge_age_tier === tier)),
        }))
      );

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                summary: {
                  dateRange: { start: input.startDate, end: input.endDate },
                  totalSkusWithLTSF: countDistinct(records, (r) => r.sku),
                  ...headlineTotals(totalsByCurrency, { totalFees: '0.00', unitsCharged: 0 }),
                  totalsByCurrency,
                },
                byAgeTier,
                ltsfDetails: [...records]
                  .sort(
                    (a, b) =>
                      (parseAmount(b.amount_charged) ?? 0) - (parseAmount(a.amount_charged) ?? 0)
                  )
                  .slice(0, 50)
                  .map((r) => ({
                    snapshotDate: r.snapshot_date,
                    sku: r.sku,
                    asin: r.asin,
                    productName: r.product_name,
                    condition: r.condition,
                    country: r.country,
                    ageTier: r.surcharge_age_tier,
                    quantityCharged: r.qty_charged,
                    amountCharged: r.amount_charged,
                    currency: r.currency,
                    surchargeRate: r.rate_surcharge,
                    perUnitVolume: r.per_unit_volume,
                    volumeUnit: r.volume_unit,
                  })),
              },
              null,
              2
            ),
          },
        ],
      };
    },
  },
];
