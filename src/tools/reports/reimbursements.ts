import { z } from 'zod';
import { getConfig } from '../../config/index.js';
import { requestAndDownloadReport } from '../../utils/report-poller.js';
import { parseCSV } from '../../utils/csv-parser.js';
import { groupByCurrency, headlineTotals, sumColumn } from '../../utils/money.js';
import { REPORT_TYPES } from '../../types/sp-api.js';

// Input schema
const getReimbursementsSchema = z.object({
  startDate: z.string().describe('Start date in YYYY-MM-DD format'),
  endDate: z.string().describe('End date in YYYY-MM-DD format'),
});

// Reimbursement record type
interface ReimbursementRecord {
  approval_date: string;
  reimbursement_id: string;
  case_id: string;
  amazon_order_id: string;
  reason: string;
  sku: string;
  fnsku: string;
  asin: string;
  product_name: string;
  condition: string;
  currency_unit: string;
  amount_per_unit: string;
  amount_total: string;
  quantity_reimbursed_cash: string;
  quantity_reimbursed_inventory: string;
  quantity_reimbursed_total: string;
  original_reimbursement_id: string;
  original_reimbursement_type: string;
}

export const reimbursementTools = [
  {
    name: 'get_fba_reimbursements',
    description:
      'Get FBA reimbursements for lost, damaged, or returned inventory within a date range. Shows reimbursement amounts, reasons, and affected products. Useful for tracking Amazon credits for inventory issues.',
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
      const input = getReimbursementsSchema.parse(params);
      const config = getConfig();

      // Request and download the report
      const { data } = await requestAndDownloadReport(REPORT_TYPES.FBA_REIMBURSEMENTS, {
        dataStartTime: `${input.startDate}T00:00:00Z`,
        dataEndTime: `${input.endDate}T23:59:59Z`,
        marketplaceIds: [config.MARKETPLACE_ID],
        pollOptions: {
          maxWaitMs: 300000, // 5 minutes
          pollIntervalMs: 15000, // 15 seconds
        },
      });

      // Parse the CSV data
      const records = parseCSV<ReimbursementRecord>(data, {
        delimiter: '\t',
        requiredColumns: ['amount_total'],
      });

      // Calculate summary statistics
      const byCurrency = [...groupByCurrency(records, (r) => r.currency_unit)];
      const sumAmounts = (rows: ReimbursementRecord[]) => sumColumn(rows, 'amount_total');

      const totalsByCurrency = byCurrency.map(([currency, rows]) => ({
        currency,
        count: rows.length,
        totalAmount: { amount: sumAmounts(rows).toFixed(2), currencyCode: currency },
      }));

      // Break down within each currency, so no line adds two currencies together.
      const breakdown = (keyOf: (r: ReimbursementRecord) => string) =>
        byCurrency
          .flatMap(([currency, rows]) => {
            const groups = new Map<string, ReimbursementRecord[]>();
            for (const r of rows) {
              const key = keyOf(r) || 'Unknown';
              groups.set(key, [...(groups.get(key) ?? []), r]);
            }
            return [...groups].map(([key, group]) => ({
              key,
              productName: group[0].product_name,
              count: group.length,
              currency,
              amount: sumAmounts(group).toFixed(2),
            }));
          })
          .sort((x, y) => parseFloat(y.amount) - parseFloat(x.amount));

      const skuTotals = breakdown((r) => r.sku).map(
        ({ key, productName, count, currency, amount }) => ({
          sku: key,
          productName,
          count,
          currency,
          amount,
        })
      );

      const { totalAmount, mixedCurrencies, note } = headlineTotals(totalsByCurrency, {
        totalAmount: { amount: '0.00', currencyCode: 'USD' },
      });

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                summary: {
                  dateRange: { start: input.startDate, end: input.endDate },
                  totalReimbursements: records.length,
                  totalAmount,
                  mixedCurrencies,
                  note,
                  totalsByCurrency,
                },
                byReason: breakdown((r) => r.reason).map(({ key, count, currency, amount }) => ({
                  reason: key,
                  count,
                  currency,
                  amount,
                })),
                // Top 20 SKUs of each currency: amounts in different currencies cannot be ranked.
                bySku: byCurrency.flatMap(([topCurrency]) =>
                  skuTotals.filter((r) => r.currency === topCurrency).slice(0, 20)
                ),
                recentReimbursements: records.slice(0, 50).map((r) => ({
                  reimbursementId: r.reimbursement_id,
                  approvalDate: r.approval_date,
                  reason: r.reason,
                  sku: r.sku,
                  asin: r.asin,
                  productName: r.product_name,
                  quantity: r.quantity_reimbursed_total,
                  amount: r.amount_total,
                  currency: r.currency_unit,
                  amazonOrderId: r.amazon_order_id,
                  caseId: r.case_id,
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
