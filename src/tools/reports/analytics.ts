import { z } from 'zod';
import { getConfig } from '../../config/index.js';
import {
  requestAndDownloadReport,
  requestReport,
  streamReportDocument,
} from '../../utils/report-poller.js';
import { streamJsonArray } from '../../utils/json-array-stream.js';
import { headlineTotals, groupByCurrency, sumColumn } from '../../utils/money.js';
import { parseCSV } from '../../utils/csv-parser.js';
import { REPORT_TYPES } from '../../types/sp-api.js';

// Input schemas
const getSalesTrafficSchema = z.object({
  startDate: z.string().describe('Start date in YYYY-MM-DD format'),
  endDate: z.string().describe('End date in YYYY-MM-DD format'),
  reportOptions: z
    .object({
      dateGranularity: z.enum(['DAY', 'WEEK', 'MONTH']).optional().default('DAY'),
      asinGranularity: z.enum(['PARENT', 'CHILD', 'SKU']).optional().default('PARENT'),
    })
    .optional(),
});

type ReportPeriod = 'DAY' | 'WEEK' | 'MONTH' | 'QUARTER';

const getBrandAnalyticsSchema = z.object({
  startDate: z.string().describe('First day of the period in YYYY-MM-DD format'),
  endDate: z.string().describe('Last day of the period in YYYY-MM-DD format'),
  searchTerm: z.string().trim().min(1).optional().describe('Only terms containing this text'),
  asin: z
    .string()
    .trim()
    .min(1)
    .toUpperCase()
    .optional()
    .describe('Only terms where this ASIN is among the most clicked'),
});

const getInventoryLedgerSchema = z.object({
  startDate: z.string().describe('Start date in YYYY-MM-DD format'),
  endDate: z.string().describe('End date in YYYY-MM-DD format'),
});

// Sales & Traffic report (JSON). Only the fields used here; see sellerSalesAndTrafficReport.json in
// github.com/amzn/selling-partner-api-models.
interface Amount {
  amount: number;
  currencyCode: string;
}

interface SalesTrafficReport {
  salesAndTrafficByDate: Array<{
    date: string;
    salesByDate: { orderedProductSales: Amount; unitsOrdered: number; totalOrderItems: number };
    trafficByDate: {
      sessions: number;
      pageViews: number;
      buyBoxPercentage: number;
      unitSessionPercentage: number;
    };
  }>;
  salesAndTrafficByAsin: Array<{
    parentAsin: string;
    childAsin?: string;
    sku?: string;
    salesByAsin: { orderedProductSales: Amount; unitsOrdered: number; totalOrderItems: number };
    trafficByAsin: {
      sessions: number;
      pageViews: number;
      buyBoxPercentage: number;
      unitSessionPercentage: number;
    };
  }>;
}

function parseSalesTrafficReport(data: string): SalesTrafficReport {
  let report: Partial<SalesTrafficReport> | null;
  try {
    report = JSON.parse(data);
  } catch {
    throw new Error('Unexpected sales and traffic report format: it is not JSON.');
  }
  if (
    !Array.isArray(report?.salesAndTrafficByDate) ||
    !Array.isArray(report?.salesAndTrafficByAsin)
  ) {
    throw new Error('Unexpected sales and traffic report format: the data is missing.');
  }
  return report as SalesTrafficReport;
}

// Brand Analytics Search Terms row (JSON): one row per search term and clicked product
interface SearchTermRow {
  departmentName: string;
  searchTerm: string;
  searchFrequencyRank: number;
  clickedAsin: string;
  clickedItemName?: string;
  clickShareRank: number;
  clickShare: number; // fraction, 0 to 1
  conversionShare: number; // fraction, 0 to 1
}

const MAX_SEARCH_TERMS = 100;
const SEARCH_TERMS_TIMEOUT_MS = 10 * 60 * 1000;

const DAY_MS = 86_400_000;

// Strict: rejects impossible dates such as 2026-02-30, which Date would roll over to March.
function parseDay(text: string): Date {
  const date = new Date(`${text}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text) {
    throw new Error(`Invalid date "${text}" (expected YYYY-MM-DD).`);
  }
  return date;
}

const isMonthStart = (d: Date) => d.getUTCDate() === 1;
const isMonthEnd = (d: Date) => isMonthStart(new Date(d.getTime() + DAY_MS));

/** The one Amazon reporting period these dates cover exactly, or null. */
function reportPeriodOf(startDate: string, endDate: string): ReportPeriod | null {
  const start = parseDay(startDate);
  const end = parseDay(endDate);
  const days = (end.getTime() - start.getTime()) / DAY_MS + 1;
  if (days === 1) return 'DAY';
  if (days === 7 && start.getUTCDay() === 0) return 'WEEK'; // Sunday to Saturday
  if (isMonthStart(start) && isMonthEnd(end)) {
    if (days >= 28 && days <= 31) return 'MONTH';
    if (days >= 90 && days <= 92 && start.getUTCMonth() % 3 === 0) return 'QUARTER';
  }
  return null;
}

// Inventory Ledger record type
interface InventoryLedgerRecord {
  date: string;
  fnsku: string;
  asin: string;
  msku: string;
  title: string;
  disposition: string;
  starting_warehouse_balance: string;
  in_transit_between_warehouses: string;
  receipts: string;
  customer_shipments: string;
  customer_returns: string;
  vendor_returns: string;
  warehouse_transfer_in_out: string;
  found: string;
  lost: string;
  damaged: string;
  disposed: string;
  other_events: string;
  ending_warehouse_balance: string;
  unknown_events: string;
  location: string;
  store: string;
}

/** Sortable form of the ledger's dates: "11/2026" (monthly) or "11/30/2026" (daily). */
function ledgerDateKey(date: string): string {
  const parts = date.split('/');
  const year = parts.pop();
  if (!/^\d{4}$/.test(year ?? '') || parts.length < 1 || parts.length > 2) {
    throw new Error(`Unexpected date "${date}" in the inventory ledger.`);
  }
  return [year, ...parts.map((p) => p.padStart(2, '0'))].join('-');
}

/**
 * Stock at the start and end of the whole range. Each stock line (product, condition, place) has one
 * row per day or month, so only its first opening and its last closing balance count.
 */
function ledgerBalances(records: InventoryLedgerRecord[]): { starting: number; ending: number } {
  const lines = new Map<string, InventoryLedgerRecord[]>();
  for (const r of records) {
    const key = JSON.stringify([r.fnsku, r.msku, r.disposition, r.location, r.store]);
    lines.set(key, [...(lines.get(key) ?? []), r]);
  }
  const first: InventoryLedgerRecord[] = [];
  const last: InventoryLedgerRecord[] = [];
  for (const rows of lines.values()) {
    rows.sort((a, b) => ledgerDateKey(a.date).localeCompare(ledgerDateKey(b.date)));
    first.push(rows[0]);
    last.push(rows[rows.length - 1]);
  }
  return {
    starting: sumColumn(first, 'starting_warehouse_balance'),
    ending: sumColumn(last, 'ending_warehouse_balance'),
  };
}

/** Movements as Amazon signs them: positive adds stock, negative (such as shipments) removes it. */
function ledgerMovements(records: InventoryLedgerRecord[]) {
  return {
    receipts: sumColumn(records, 'receipts'),
    customerShipments: sumColumn(records, 'customer_shipments'),
    customerReturns: sumColumn(records, 'customer_returns'),
    found: sumColumn(records, 'found'),
    lost: sumColumn(records, 'lost'),
    damaged: sumColumn(records, 'damaged'),
    disposed: sumColumn(records, 'disposed'),
    otherEvents: sumColumn(records, 'other_events'),
    unknownEvents: sumColumn(records, 'unknown_events'),
    removals: sumColumn(records, 'vendor_returns'),
    warehouseTransfers: sumColumn(records, 'warehouse_transfer_in_out'),
  };
}

export const analyticsTools = [
  {
    name: 'get_sales_traffic_report',
    description:
      'Get detailed sales and traffic data including sessions, page views, conversion rate (unit session percentage), buy box percentage, and sales by ASIN. Essential for understanding product performance and conversion optimization.',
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
        reportOptions: {
          type: 'object',
          properties: {
            dateGranularity: {
              type: 'string',
              enum: ['DAY', 'WEEK', 'MONTH'],
              description: 'Time granularity for the data',
              default: 'DAY',
            },
            asinGranularity: {
              type: 'string',
              enum: ['PARENT', 'CHILD', 'SKU'],
              description: 'Product granularity level',
              default: 'PARENT',
            },
          },
        },
      },
      required: ['startDate', 'endDate'],
    },
    handler: async (params: unknown) => {
      const input = getSalesTrafficSchema.parse(params);
      const config = getConfig();

      const reportOptions: Record<string, string> = {
        dateGranularity: input.reportOptions?.dateGranularity || 'DAY',
        asinGranularity: input.reportOptions?.asinGranularity || 'PARENT',
      };

      // Request and download the report
      const { data } = await requestAndDownloadReport(REPORT_TYPES.SALES_TRAFFIC, {
        dataStartTime: `${input.startDate}T00:00:00Z`,
        dataEndTime: `${input.endDate}T23:59:59Z`,
        marketplaceIds: [config.MARKETPLACE_ID],
        reportOptions,
        pollOptions: {
          maxWaitMs: 300000,
          pollIntervalMs: 15000,
        },
      });

      const report = parseSalesTrafficReport(data);
      const byDate = report.salesAndTrafficByDate;

      const sum = (pick: (d: (typeof byDate)[number]) => number) =>
        byDate.reduce((total, d) => total + pick(d), 0);

      // The totals come from the by-date rows. Sessions cannot be added up per product: one visit
      // that opens two products counts for both.
      const totalSessions = sum((d) => d.trafficByDate.sessions);
      const totalUnitsOrdered = sum((d) => d.salesByDate.unitsOrdered);

      const salesByCurrency = [
        ...groupByCurrency(byDate, (d) => d.salesByDate.orderedProductSales.currencyCode),
      ].map(([currency, days]) => ({
        currency,
        totalSales: days
          .reduce((total, d) => total + d.salesByDate.orderedProductSales.amount, 0)
          .toFixed(2),
      }));

      const lastDate = byDate
        .map((d) => d.date)
        .sort()
        .at(-1);
      const daysMissing =
        reportOptions.dateGranularity === 'DAY' &&
        lastDate !== undefined &&
        lastDate < input.endDate;

      const percent = (value: number) => `${value.toFixed(2)}%`;

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                summary: {
                  dateRange: { start: input.startDate, end: input.endDate },
                  granularity: reportOptions,
                  totalSessions,
                  totalPageViews: sum((d) => d.trafficByDate.pageViews),
                  totalUnitsOrdered,
                  totalOrderItems: sum((d) => d.salesByDate.totalOrderItems),
                  ...headlineTotals(salesByCurrency, { totalSales: '0.00' }),
                  averageConversionRate: percent(
                    totalSessions > 0 ? (totalUnitsOrdered / totalSessions) * 100 : 0
                  ),
                  ...(byDate.length === 0 && {
                    warning:
                      'Amazon returned no data for these dates. The most recent days can still be missing.',
                  }),
                  ...(daysMissing && {
                    warning: `The data ends on ${lastDate}; the totals leave out the days after it.`,
                  }),
                },
                topProducts: [...report.salesAndTrafficByAsin]
                  .sort(
                    (a, b) =>
                      b.salesByAsin.orderedProductSales.amount -
                      a.salesByAsin.orderedProductSales.amount
                  )
                  .slice(0, 20)
                  .map((r) => ({
                    asin: r.childAsin || r.parentAsin,
                    parentAsin: r.parentAsin,
                    sku: r.sku,
                    sessions: r.trafficByAsin.sessions,
                    pageViews: r.trafficByAsin.pageViews,
                    unitsOrdered: r.salesByAsin.unitsOrdered,
                    sales: r.salesByAsin.orderedProductSales.amount.toFixed(2),
                    currency: r.salesByAsin.orderedProductSales.currencyCode,
                    conversionRate: percent(r.trafficByAsin.unitSessionPercentage),
                    buyBoxPercentage: percent(r.trafficByAsin.buyBoxPercentage),
                  })),
                dailyData: byDate.map((d) => ({
                  date: d.date,
                  sessions: d.trafficByDate.sessions,
                  pageViews: d.trafficByDate.pageViews,
                  buyBoxPercentage: percent(d.trafficByDate.buyBoxPercentage),
                  unitsOrdered: d.salesByDate.unitsOrdered,
                  conversionRate: percent(d.trafficByDate.unitSessionPercentage),
                  sales: d.salesByDate.orderedProductSales.amount.toFixed(2),
                  currency: d.salesByDate.orderedProductSales.currencyCode,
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
    name: 'get_search_terms_report',
    description:
      'Get the Brand Analytics search term report: the most popular Amazon search terms with their rank and the click and conversion share of the most clicked products. Requires Brand Registry. The dates must cover exactly one period: a single day, a week from Sunday to Saturday, a calendar month, or a calendar quarter. Data appears 2 to 5 days after the period ends. The report covers all of Amazon and is very large, so filter by searchTerm or asin where possible; at most 100 terms are returned.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        startDate: {
          type: 'string',
          description: 'First day of the period in YYYY-MM-DD format',
        },
        endDate: {
          type: 'string',
          description: 'Last day of the period in YYYY-MM-DD format',
        },
        searchTerm: {
          type: 'string',
          description: 'Only return search terms that contain this text',
        },
        asin: {
          type: 'string',
          description:
            'Only return search terms where this ASIN is among the most clicked products',
        },
      },
      required: ['startDate', 'endDate'],
    },
    handler: async (params: unknown) => {
      const input = getBrandAnalyticsSchema.parse(params);
      const config = getConfig();

      const reportPeriod = reportPeriodOf(input.startDate, input.endDate);
      if (!reportPeriod) {
        throw new Error(
          'The dates must cover exactly one day, one week (Sunday to Saturday), one calendar month or one calendar quarter.'
        );
      }

      const { reportDocumentId } = await requestReport(REPORT_TYPES.BRAND_ANALYTICS_SEARCH_TERMS, {
        dataStartTime: `${input.startDate}T00:00:00Z`,
        dataEndTime: `${input.endDate}T23:59:59Z`,
        marketplaceIds: [config.MARKETPLACE_ID],
        reportOptions: { reportPeriod },
        pollOptions: {
          maxWaitMs: 600000,
          pollIntervalMs: 15000,
        },
      });

      const wantedText = input.searchTerm?.toLowerCase();

      // The rows of one term (one per clicked product) follow each other. Collect them into a term,
      // keep the term if it matches, and stop reading as soon as there are enough.
      const { terms, limitReached } = await streamReportDocument(
        reportDocumentId,
        async (chunks) => {
          const terms: SearchTermRow[][] = [];
          let current: SearchTermRow[] = [];
          const finishTerm = () => {
            if (
              current.length > 0 &&
              (!wantedText || current[0].searchTerm.toLowerCase().includes(wantedText)) &&
              (!input.asin || current.some((r) => r.clickedAsin === input.asin))
            ) {
              terms.push(current);
            }
            current = [];
          };

          for await (const row of streamJsonArray<SearchTermRow>(
            chunks,
            'dataByDepartmentAndSearchTerm'
          )) {
            if (typeof row.searchTerm !== 'string') {
              throw new Error('Unexpected search term report format: a row has no search term.');
            }
            if (
              row.searchTerm !== current[0]?.searchTerm ||
              row.departmentName !== current[0]?.departmentName
            ) {
              finishTerm();
              if (terms.length >= MAX_SEARCH_TERMS) {
                return { terms, limitReached: true };
              }
            }
            current.push(row);
          }
          finishTerm();
          return { terms, limitReached: false };
        },
        SEARCH_TERMS_TIMEOUT_MS
      );

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                summary: {
                  dateRange: { start: input.startDate, end: input.endDate },
                  reportPeriod,
                  filter: { searchTerm: input.searchTerm, asin: input.asin },
                  searchTermsReturned: terms.length,
                  ...(limitReached && {
                    limitReached: true,
                    note: `Only the first ${MAX_SEARCH_TERMS} matching terms are shown; there may be more.`,
                  }),
                },
                searchTerms: terms.map((rows) => ({
                  searchTerm: rows[0].searchTerm,
                  department: rows[0].departmentName,
                  searchFrequencyRank: rows[0].searchFrequencyRank,
                  topClickedAsins: rows.map((r) => ({
                    asin: r.clickedAsin,
                    title: r.clickedItemName,
                    clickShare: `${(r.clickShare * 100).toFixed(2)}%`,
                    conversionShare: `${(r.conversionShare * 100).toFixed(2)}%`,
                  })),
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
    name: 'get_inventory_ledger',
    description:
      'Get inventory ledger summary showing inventory movements including receipts, shipments, returns, adjustments, and balance changes over time. Helps track where inventory went. Quantities are signed: negative means stock left, so customer shipments are negative.',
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
      const input = getInventoryLedgerSchema.parse(params);
      const config = getConfig();

      // By default Amazon answers per month, and returns nothing unless the range is made of whole
      // months. Ask for daily rows in every other case.
      const start = parseDay(input.startDate);
      const end = parseDay(input.endDate);
      if (end < start) {
        throw new Error('The end date is before the start date.');
      }
      const now = Date.now();
      if (start.getTime() > now) {
        throw new Error('The start date is in the future.');
      }
      // A month that is not over, or only just, has no monthly row yet, but it does have daily rows.
      const settled = now - end.getTime() > 4 * DAY_MS;
      const timePeriod = settled && isMonthStart(start) && isMonthEnd(end) ? 'MONTHLY' : 'DAILY';
      // Never ask for a time that is still to come.
      const lastMoment = Math.min(end.getTime() + DAY_MS - 1000, now);
      const dataEndTime = new Date(lastMoment).toISOString().replace(/\.\d+Z$/, 'Z');
      const endDate = dataEndTime.slice(0, 10);

      // Request and download the report
      const { data } = await requestAndDownloadReport(REPORT_TYPES.FBA_INVENTORY_LEDGER_SUMMARY, {
        dataStartTime: `${input.startDate}T00:00:00Z`,
        dataEndTime,
        marketplaceIds: [config.MARKETPLACE_ID],
        reportOptions: { aggregatedByTimePeriod: timePeriod },
        pollOptions: {
          maxWaitMs: 300000,
          pollIntervalMs: 15000,
        },
      });

      // Parse the CSV data
      const records = parseCSV<InventoryLedgerRecord>(data, {
        delimiter: '\t',
        requiredColumns: [
          'date',
          'starting_warehouse_balance',
          'customer_shipments',
          'ending_warehouse_balance',
        ],
      });

      const lastPeriod = records
        .map((r) => ledgerDateKey(r.date))
        .sort()
        .at(-1);

      const byAsin = new Map<string, InventoryLedgerRecord[]>();
      for (const r of records) {
        const asin = r.asin || 'Unknown';
        byAsin.set(asin, [...(byAsin.get(asin) ?? []), r]);
      }

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                summary: {
                  dateRange: { start: input.startDate, end: input.endDate },
                  timePeriod,
                  lastPeriodWithData: lastPeriod,
                  totalProducts: byAsin.size,
                  totals: ledgerMovements(records),
                  ...(records.length === 0 && {
                    warning:
                      'Amazon returned no ledger rows for these dates. This does not prove that nothing moved: the most recent days can still be missing.',
                  }),
                  ...(lastPeriod !== undefined &&
                    lastPeriod < endDate.slice(0, lastPeriod.length) && {
                      warning: `The ledger has no rows after ${lastPeriod}. Later movements can still be missing, and the ending balance is from that date.`,
                    }),
                },
                byAsin: [...byAsin]
                  .map(([asin, rows]) => {
                    const m = ledgerMovements(rows);
                    const balances = ledgerBalances(rows);
                    const explained = Object.values(m).reduce((total, n) => total + n, 0);
                    return {
                      asin,
                      title: rows[0].title,
                      startingBalance: balances.starting,
                      endingBalance: balances.ending,
                      receipts: m.receipts,
                      shipments: m.customerShipments,
                      returns: m.customerReturns,
                      netAdjustments:
                        m.found + m.lost + m.damaged + m.disposed + m.otherEvents + m.unknownEvents,
                      removals: m.removals,
                      warehouseTransfers: m.warehouseTransfers,
                      // What the movements above do not explain, such as stock between warehouses.
                      unexplainedChange: balances.ending - balances.starting - explained,
                    };
                  })
                  .sort((a, b) => a.shipments - b.shipments) // most shipped first
                  .slice(0, 30),
                totalLedgerRows: records.length,
                ledgerDetails: records.slice(0, 50).map((r) => ({
                  date: r.date,
                  asin: r.asin,
                  fnsku: r.fnsku,
                  sku: r.msku,
                  title: r.title,
                  disposition: r.disposition,
                  startingBalance: r.starting_warehouse_balance,
                  endingBalance: r.ending_warehouse_balance,
                  inTransitBetweenWarehouses: r.in_transit_between_warehouses,
                  movements: {
                    receipts: r.receipts,
                    customerShipments: r.customer_shipments,
                    customerReturns: r.customer_returns,
                    found: r.found,
                    lost: r.lost,
                    damaged: r.damaged,
                    disposed: r.disposed,
                    other: r.other_events,
                    unknown: r.unknown_events,
                    removals: r.vendor_returns,
                    warehouseTransfers: r.warehouse_transfer_in_out,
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
];
