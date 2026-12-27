import { z } from 'zod';
import { getConfig } from '../../config/index.js';
import { getSPAPIClient } from '../../client/sp-api-client.js';
import { downloadReportDocument } from '../../utils/report-poller.js';
import { parseCSV } from '../../utils/csv-parser.js';
import {
  UNKNOWN_CURRENCY,
  groupByCurrency,
  headlineTotals,
  parseAmount,
} from '../../utils/money.js';
import { REPORT_TYPES } from '../../types/sp-api.js';
import type { GetReportsResponse, Report } from '../../types/sp-api.js';

// Input schema
const getSettlementReportSchema = z.object({
  startDate: z.string().describe('Start date in YYYY-MM-DD format'),
  endDate: z.string().describe('End date in YYYY-MM-DD format'),
});

// Settlement record type (flat file format)
interface SettlementRecord {
  settlement_id: string;
  settlement_start_date: string;
  settlement_end_date: string;
  deposit_date: string;
  total_amount: string;
  currency: string;
  transaction_type: string;
  order_id: string;
  merchant_order_id: string;
  adjustment_id: string;
  shipment_id: string;
  marketplace_name: string;
  amount_type: string;
  amount_description: string;
  amount: string;
  fulfillment_id: string;
  posted_date: string;
  posted_date_time: string;
  order_item_code: string;
  merchant_order_item_id: string;
  merchant_adjustment_item_id: string;
  sku: string;
  quantity_purchased: string;
  promotion_id: string;
}

// One settlement: its transaction rows plus the figures from Amazon's summary row.
interface Settlement {
  settlementId: string;
  currency: string;
  periodStart?: string;
  periodEnd?: string;
  depositDate?: string;
  /** The payout Amazon states for the whole settlement; null when the file does not carry it. */
  statedTotal: number | null;
  transactions: Array<SettlementRecord & { value: number }>;
}

function sumValues(rows: Array<{ value: number }>): number {
  return rows.reduce((sum, r) => sum + r.value, 0);
}

/**
 * Turn one V2 flat file into settlements. Throws instead of defaulting to 0 when amounts cannot be
 * read, so an unexpected file format can never be reported as a zero payout.
 *
 * The first row of each settlement is a summary: it alone carries the currency, deposit date and
 * total-amount, and has no amount of its own. Every other row is a transaction.
 */
function parseSettlementFile(data: string): Settlement[] {
  const rows = parseCSV<SettlementRecord>(data, { delimiter: '\t' });
  if (rows.length === 0) {
    throw new Error('The settlement file has no rows.');
  }
  if (!('amount' in rows[0]) || !('settlement_id' in rows[0])) {
    throw new Error('Unexpected settlement file format: no "amount" or "settlement-id" column.');
  }

  const settlements = new Map<string, Settlement>();
  for (const row of rows) {
    if (!row.settlement_id) {
      throw new Error('A settlement row has no settlement ID.');
    }
    let settlement = settlements.get(row.settlement_id);
    if (!settlement) {
      settlement = {
        settlementId: row.settlement_id,
        currency: UNKNOWN_CURRENCY,
        statedTotal: null,
        transactions: [],
      };
      settlements.set(row.settlement_id, settlement);
    }

    if (row.currency && settlement.currency === UNKNOWN_CURRENCY) {
      settlement.currency = row.currency;
    }
    settlement.periodStart ||= row.settlement_start_date;
    settlement.periodEnd ||= row.settlement_end_date;
    settlement.depositDate ||= row.deposit_date;
    settlement.statedTotal ??= parseAmount(row.total_amount);

    if (!row.amount && !row.transaction_type) {
      continue; // summary row
    }
    // A blank amount counts as 0; if it should not have, the check against total-amount shows it.
    const value = row.amount ? parseAmount(row.amount) : 0;
    if (value === null) {
      throw new Error(`Unreadable amount "${row.amount}" in settlement ${row.settlement_id}.`);
    }
    settlement.transactions.push({ ...row, value });
  }
  return [...settlements.values()];
}

/** Whether the rows add up to the total Amazon states; null when Amazon states none. */
function matchesStatedTotal(s: Settlement): boolean | null {
  return s.statedTotal === null
    ? null
    : Math.abs(sumValues(s.transactions) - s.statedTotal) < 0.005;
}

// Break transactions down by a key within each currency, so no line adds two currencies together.
function breakdown(
  settlements: Settlement[],
  keyOf: (r: SettlementRecord) => string
): Array<{ type: string; currency: string; count: number; amount: string }> {
  return [...groupByCurrency(settlements, (s) => s.currency)]
    .flatMap(([currency, group]) => {
      const totals = new Map<string, { count: number; amount: number }>();
      for (const r of group.flatMap((s) => s.transactions)) {
        const type = keyOf(r) || 'Other';
        const total = totals.get(type) ?? { count: 0, amount: 0 };
        total.count++;
        total.amount += r.value;
        totals.set(type, total);
      }
      return [...totals].map(([type, t]) => ({
        type,
        currency,
        count: t.count,
        amount: t.amount.toFixed(2),
      }));
    })
    .sort((a, b) => parseFloat(b.amount) - parseFloat(a.amount));
}

const periodOf = (r: Report): string => `${r.dataStartTime} -> ${r.dataEndTime}`;

export const settlementTools = [
  {
    name: 'get_settlement_report',
    description:
      'Get settlement reports showing payment disbursements (order sales, refunds, fees, other charges). Settlement reports are auto-generated by Amazon on its own disbursement schedule and CANNOT be requested on demand, so this lists the already-generated settlement reports created within the date range and aggregates them. Totals are kept separate per currency, and each settlement is checked against the payout total Amazon states for it.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        startDate: {
          type: 'string',
          description:
            'Start of the window (YYYY-MM-DD) for when settlement reports were generated',
        },
        endDate: {
          type: 'string',
          description: 'End of the window (YYYY-MM-DD) for when settlement reports were generated',
        },
      },
      required: ['startDate', 'endDate'],
    },
    handler: async (params: unknown) => {
      const input = getSettlementReportSchema.parse(params);
      const config = getConfig();
      const client = getSPAPIClient();

      // Settlement reports are auto-generated on Amazon's schedule; createReport is rejected for
      // them ("Request for report type ... not allowed at this time"). Instead, LIST the already-
      // generated DONE settlement reports created within the requested window, then download them.
      // Page through nextToken so a wide window is not silently truncated at the first 100 reports.
      const available: Report[] = [];
      let nextToken: string | undefined;
      let page = 0;
      const maxPages = 20; // safety bound (20 x 100 = 2000 reports)

      do {
        const listResp = await client.get<GetReportsResponse>(
          '/reports/2021-06-30/reports',
          // When paging, SP-API requires nextToken to be the ONLY query parameter.
          nextToken
            ? { nextToken }
            : {
                reportTypes: [
                  REPORT_TYPES.SETTLEMENT_FLAT_FILE_V2,
                  REPORT_TYPES.SETTLEMENT_FLAT_FILE,
                ].join(','),
                processingStatuses: 'DONE',
                marketplaceIds: config.MARKETPLACE_ID,
                createdSince: `${input.startDate}T00:00:00Z`,
                createdUntil: `${input.endDate}T23:59:59Z`,
                pageSize: 100,
              },
          { rateLimitCategory: 'getReports' }
        );

        for (const r of listResp.reports || []) {
          if (r.processingStatus === 'DONE' && r.reportDocumentId) {
            available.push(r);
          }
        }
        nextToken = listResp.nextToken;
        page++;
      } while (nextToken && page < maxPages);

      if (available.length === 0) {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  summary: {
                    dateRange: { start: input.startDate, end: input.endDate },
                    settlementReportsFound: 0,
                  },
                  note: "No settlement reports were generated by Amazon in this window. Settlement reports are produced on Amazon's disbursement schedule (typically every ~2 weeks) and cannot be requested on demand. Try a wider date range, or check back after the next settlement. For granular fee/charge data in the meantime, use get_financial_events.",
                },
                null,
                2
              ),
            },
          ],
        };
      }

      // Amazon publishes every settlement twice: a V2 flat file and an older one. Only V2 has the
      // `amount` column, so only V2 is read. The older file still proves that a settlement exists:
      // one without a V2 file for the same period is reported below rather than silently left out.
      const v2Reports = available.filter(
        (r) => r.reportType === REPORT_TYPES.SETTLEMENT_FLAT_FILE_V2
      );
      // Files are counted per period, because two settlements can share the same period.
      const unmatchedV2 = new Map<string, number>();
      for (const r of v2Reports) {
        unmatchedV2.set(periodOf(r), (unmatchedV2.get(periodOf(r)) ?? 0) + 1);
      }
      const failedReports: Array<{ reportId: string; error: string }> = [];
      for (const r of available) {
        if (r.reportType === REPORT_TYPES.SETTLEMENT_FLAT_FILE_V2) {
          continue;
        }
        const left = unmatchedV2.get(periodOf(r)) ?? 0;
        if (left > 0) {
          unmatchedV2.set(periodOf(r), left - 1);
        } else {
          failedReports.push({
            reportId: r.reportId,
            error: `A settlement for the period ${periodOf(r)} has no V2 file.`,
          });
        }
      }

      // Download + parse each settlement file and aggregate across them.
      const settlements = new Map<string, Settlement>();
      const reportsMeta: Array<{ reportId: string; period?: string }> = [];

      for (const r of v2Reports) {
        try {
          const data = await downloadReportDocument(r.reportDocumentId as string);
          for (const settlement of parseSettlementFile(data)) {
            // The same settlement can be published again; never count it twice. Keep the first
            // copy unless only the later one adds up to the total Amazon states.
            const known = settlements.get(settlement.settlementId);
            if (!known || (!matchesStatedTotal(known) && matchesStatedTotal(settlement))) {
              settlements.set(settlement.settlementId, settlement);
            }
          }
        } catch (err) {
          // Record the failure and keep going so one flaky download does not discard the rest;
          // the failure is surfaced in the response (and the totals flagged) rather than hidden.
          failedReports.push({
            reportId: r.reportId,
            error: err instanceof Error ? err.message : String(err),
          });
          continue;
        }
        reportsMeta.push({
          reportId: r.reportId,
          period: r.dataStartTime && r.dataEndTime ? periodOf(r) : undefined,
        });
      }

      const all = [...settlements.values()];

      const totalsByCurrency = [...groupByCurrency(all, (s) => s.currency)].map(
        ([currency, group]) => {
          const transactions = group.flatMap((s) => s.transactions);
          return {
            currency,
            totalCredits: sumValues(transactions.filter((r) => r.value > 0)).toFixed(2),
            totalDebits: sumValues(transactions.filter((r) => r.value < 0)).toFixed(2),
            netAmount: sumValues(transactions).toFixed(2),
          };
        }
      );

      const settlementSummaries = all.map((s) => {
        const net = sumValues(s.transactions);
        return {
          settlementId: s.settlementId,
          currency: s.currency,
          periodStart: s.periodStart,
          periodEnd: s.periodEnd,
          depositDate: s.depositDate,
          transactionCount: s.transactions.length,
          netAmount: net.toFixed(2),
          amazonStatedTotal: s.statedTotal?.toFixed(2) ?? null,
          matchesAmazonTotal: matchesStatedTotal(s),
        };
      });

      const incomplete = failedReports.length > 0 || nextToken !== undefined;
      const warnings: string[] = [];
      if (failedReports.length > 0) {
        warnings.push(
          'One or more settlements could not be read (see failedReports); the totals may be incomplete. Retry, or widen the date range.'
        );
      }
      if (nextToken !== undefined) {
        warnings.push(
          'There are more settlement reports than this tool reads at once; the totals are incomplete. Use a narrower date range.'
        );
      }
      if (settlementSummaries.some((s) => s.matchesAmazonTotal !== true)) {
        warnings.push(
          'One or more settlements do not match, or could not be checked against, the total Amazon states (see matchesAmazonTotal). Do not use those amounts for bookkeeping without checking them.'
        );
      }

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                summary: {
                  dateRange: { start: input.startDate, end: input.endDate },
                  settlementReportsFound: v2Reports.length,
                  settlementCount: all.length,
                  totalTransactions: all.reduce((n, s) => n + s.transactions.length, 0),
                  // No figure at all when nothing could be read: a "0.00" would look like a payout.
                  ...headlineTotals(totalsByCurrency, {}),
                  totalsByCurrency,
                  ...(incomplete && {
                    incomplete: true,
                    failedReportCount: failedReports.length,
                  }),
                },
                ...(warnings.length > 0 && { warnings }),
                settlements: settlementSummaries,
                reports: reportsMeta,
                ...(failedReports.length > 0 && { failedReports }),
                byTransactionType: breakdown(all, (r) => r.transaction_type),
                byAmountType: breakdown(all, (r) => r.amount_type),
                settlementIds: all.map((s) => s.settlementId),
                recentTransactions: all
                  .flatMap((s) => s.transactions.map((r) => ({ ...r, currency: s.currency })))
                  .slice(0, 50)
                  .map((r) => ({
                    settlementId: r.settlement_id,
                    postedDate: r.posted_date,
                    transactionType: r.transaction_type,
                    amountType: r.amount_type,
                    amountDescription: r.amount_description,
                    amount: r.amount,
                    currency: r.currency,
                    orderId: r.order_id,
                    sku: r.sku,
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
