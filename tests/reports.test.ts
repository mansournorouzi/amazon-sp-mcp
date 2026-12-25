import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';

// Config is read from the environment on first use; dummy values, no network is ever reached.
process.env.LWA_CLIENT_ID = 'test-client-id';
process.env.LWA_CLIENT_SECRET = 'test-client-secret';
process.env.LWA_REFRESH_TOKEN = 'test-refresh-token';
process.env.SELLER_ID = 'TESTSELLER';
process.env.MARKETPLACE_ID = 'ATVPDKIKX0DER';

const { default: axios } = await import('axios');
const { getSPAPIClient } = await import('../src/client/sp-api-client.js');
const { allReportTools } = await import('../src/tools/reports/index.js');
const { catalogTools } = await import('../src/tools/catalog.js');
const { parseAmount } = await import('../src/utils/money.js');

const client = getSPAPIClient();

const V1 = 'GET_V2_SETTLEMENT_REPORT_DATA_FLAT_FILE';
const V2 = 'GET_V2_SETTLEMENT_REPORT_DATA_FLAT_FILE_V2';

const tsv = (...rows: string[][]) => rows.map((r) => r.join('\t')).join('\n');

const V2_HEADER = [
  'settlement-id',
  'settlement-start-date',
  'settlement-end-date',
  'deposit-date',
  'total-amount',
  'currency',
  'transaction-type',
  'amount-type',
  'amount',
  'sku',
];
function v2File(id: string, currency: string, total: string, amounts: string[]) {
  return tsv(
    V2_HEADER,
    [id, '2026-11-12', '2026-11-26', '2026-11-28', total, currency, '', '', '', ''],
    ...amounts.map((a) => [id, '', '', '', '', '', 'Order', 'ItemPrice', a, 'SKU-1'])
  );
}
// The older format has price-amount / item-related-fee-amount columns and no `amount` column.
const v1File = (id: string) =>
  tsv(
    ['settlement-id', 'total-amount', 'currency', 'transaction-type', 'price-amount'],
    [id, '100.00', 'USD', '', ''],
    [id, '', '', 'Order', '100.00']
  );

type Listed = { type: string; doc: string; period?: number };

let files: Record<string, string>;
let listed: Listed[];
let get: ReturnType<typeof jest.spyOn>;
let download: ReturnType<typeof jest.spyOn>;

beforeEach(() => {
  files = {};
  listed = [];
  get = jest.spyOn(client, 'get').mockImplementation((async (path: string) => {
    if (path === '/reports/2021-06-30/reports') {
      return {
        reports: listed.map((l, i) => ({
          reportId: `R${i}`,
          reportType: l.type,
          processingStatus: 'DONE',
          reportDocumentId: l.doc,
          dataStartTime: `2026-11-${10 + (l.period ?? 0)}T00:00:00Z`,
          dataEndTime: `2026-11-${20 + (l.period ?? 0)}T00:00:00Z`,
        })),
      };
    }
    if (path.includes('/documents/')) return { url: `https://files.test/${path.split('/').pop()}` };
    if (path.includes('/reports/')) return { processingStatus: 'DONE', reportDocumentId: 'only' };
    return { asin: 'B000TEST01' };
  }) as never);
  jest.spyOn(client, 'post').mockImplementation((async () => ({ reportId: 'R' })) as never);
  download = jest.spyOn(axios, 'get').mockImplementation((async (url: string) => {
    const name = url.split('/').pop() as string;
    if (!(name in files)) throw new Error('download failed');
    return { data: Buffer.from(files[name]) };
  }) as never);
});

afterEach(() => {
  jest.restoreAllMocks();
});

async function run(
  name: string,
  params: unknown = { startDate: '2026-11-01', endDate: '2026-11-30' }
): Promise<any> {
  const tool = [...allReportTools, ...catalogTools].find((t) => t.name === name);
  const res = await tool!.handler(params);
  return JSON.parse(res.content[0].text);
}

describe('get_settlement_report', () => {
  it.each([
    ['old format first', [V1, V2]],
    ['V2 first', [V2, V1]],
  ])('reads the V2 file whatever the listing order: %s', async (_name, order) => {
    files = { old: v1File('S1'), new: v2File('S1', 'USD', '107.50', ['150.00', '-42.50']) };
    listed = order.map((type) => ({ type, doc: type === V1 ? 'old' : 'new' }));

    const out = await run('get_settlement_report');

    expect(out.summary).toMatchObject({
      currency: 'USD',
      totalCredits: '150.00',
      totalDebits: '-42.50',
      netAmount: '107.50',
      settlementCount: 1,
      totalTransactions: 2,
    });
    expect(out.settlements[0]).toMatchObject({
      amazonStatedTotal: '107.50',
      matchesAmazonTotal: true,
    });
    expect(out.warnings).toBeUndefined();
    expect(download).toHaveBeenCalledTimes(1);
  });

  it('never adds two currencies together', async () => {
    files = {
      us: v2File('S1', 'USD', '100.00', ['100.00']),
      mx: v2File('S2', 'MXN', '-350.25', ['-350.25']),
    };
    listed = [
      { type: V2, doc: 'us' },
      { type: V2, doc: 'mx', period: 1 },
    ];

    const out = await run('get_settlement_report');

    expect(out.summary.netAmount).toBeUndefined();
    expect(out.summary.mixedCurrencies).toBe(true);
    expect(out.summary.totalsByCurrency).toEqual([
      expect.objectContaining({ currency: 'USD', netAmount: '100.00' }),
      expect.objectContaining({ currency: 'MXN', netAmount: '-350.25' }),
    ]);
    expect(out.byTransactionType).toHaveLength(2);
  });

  it('reports a settlement that has no V2 file', async () => {
    files = { us: v2File('S1', 'USD', '100.00', ['100.00']) };
    listed = [
      { type: V2, doc: 'us' },
      { type: V1, doc: 'old', period: 1 },
    ];

    const out = await run('get_settlement_report');

    expect(out.summary).toMatchObject({
      netAmount: '100.00',
      incomplete: true,
      failedReportCount: 1,
    });
    expect(out.failedReports[0]).toMatchObject({ reportId: 'R1' });
  });

  it.each([
    ['no amount column', () => v1File('S1')],
    ['an unreadable amount', () => v2File('S1', 'USD', '12.34', ['12,34'])],
    ['an empty file', () => ''],
  ])('fails visibly instead of reporting 0.00: %s', async (_name, file) => {
    files = { bad: file() };
    listed = [{ type: V2, doc: 'bad' }];

    const out = await run('get_settlement_report');

    expect(out.summary.netAmount).toBeUndefined();
    expect(out.summary.incomplete).toBe(true);
    expect(out.failedReports).toHaveLength(1);
  });

  it('warns when the rows do not add up to the total Amazon states', async () => {
    files = { us: v2File('S1', 'USD', '100.00', ['60.00']) };
    listed = [{ type: V2, doc: 'us' }];

    const out = await run('get_settlement_report');

    expect(out.settlements[0].matchesAmazonTotal).toBe(false);
    expect(out.warnings).toHaveLength(1);
  });

  it('reports a missing V2 file even when another settlement has the same period', async () => {
    files = { us: v2File('S1', 'USD', '100.00', ['100.00']) };
    listed = [
      { type: V2, doc: 'us' },
      { type: V1, doc: 'old' },
      { type: V1, doc: 'old2' },
    ];

    expect((await run('get_settlement_report')).summary).toMatchObject({
      incomplete: true,
      failedReportCount: 1,
    });
  });

  it('prefers the copy that matches the total Amazon states', async () => {
    files = {
      bad: v2File('S1', 'USD', '100.00', ['60.00']),
      good: v2File('S1', 'USD', '100.00', ['100.00']),
    };
    for (const order of [
      ['bad', 'good'],
      ['good', 'bad'],
    ]) {
      listed = order.map((doc) => ({ type: V2, doc }));
      const out = await run('get_settlement_report');
      expect(out.summary.netAmount).toBe('100.00');
      expect(out.warnings).toBeUndefined();
    }
  });

  it('accepts a transaction row with a blank amount', async () => {
    files = { us: v2File('S1', 'USD', '100.00', ['100.00', '']) };
    listed = [{ type: V2, doc: 'us' }];

    const out = await run('get_settlement_report');

    expect(out.summary).toMatchObject({ netAmount: '100.00', totalTransactions: 2 });
    expect(out.settlements[0].matchesAmazonTotal).toBe(true);
  });

  it('keeps the other settlements when one download fails, and says so', async () => {
    files = { us: v2File('S1', 'USD', '100.00', ['100.00']) };
    listed = [
      { type: V2, doc: 'missing', period: 1 },
      { type: V2, doc: 'us' },
    ];

    expect((await run('get_settlement_report')).summary).toMatchObject({
      netAmount: '100.00',
      incomplete: true,
      failedReportCount: 1,
    });
  });

  it('counts a settlement published twice only once', async () => {
    files = { us: v2File('S1', 'USD', '100.00', ['100.00']) };
    listed = [
      { type: V2, doc: 'us' },
      { type: V2, doc: 'us' },
    ];

    expect((await run('get_settlement_report')).summary.netAmount).toBe('100.00');
  });
});

describe('report totals per currency', () => {
  const cases = [
    {
      tool: 'get_fba_fee_estimates',
      field: 'totalEstimatedFees',
      cur: 'currency',
      amt: 'estimated-fee-total',
    },
    {
      tool: 'get_storage_fees',
      field: 'totalStorageFees',
      cur: 'currency',
      amt: 'estimated-monthly-storage-fee',
    },
    {
      tool: 'get_longterm_storage_fees',
      field: 'totalFees',
      cur: 'currency',
      amt: '12-mo-long-terms-storage-fee',
    },
  ];

  it.each(cases)('$tool keeps currencies apart', async ({ tool, field, cur, amt }) => {
    files = {
      only: tsv(
        ['sku', 'product-size-tier', cur, amt],
        ['A', 'Std', 'MXN', '225.50'],
        ['B', 'Std', 'USD', '4.41']
      ),
    };

    const { summary } = await run(tool);

    expect(summary[field]).toBeUndefined();
    expect(summary.mixedCurrencies).toBe(true);
    expect(summary.totalsByCurrency.map((t: any) => [t.currency, t[field]])).toEqual([
      ['MXN', '225.50'],
      ['USD', '4.41'],
    ]);
  });

  it.each(cases)(
    '$tool keeps its plain total for one currency',
    async ({ tool, field, cur, amt }) => {
      files = {
        only: tsv(
          ['sku', 'product-size-tier', cur, amt],
          ['A', 'Std', 'USD', '1.50'],
          ['B', 'Std', 'USD', '4.41']
        ),
      };

      expect((await run(tool)).summary).toMatchObject({ currency: 'USD', [field]: '5.91' });
    }
  );

  it('get_fba_reimbursements keeps currencies apart', async () => {
    const header = ['sku', 'reason', 'currency-unit', 'amount-total'];
    files = { only: tsv(header, ['A', 'Lost', 'USD', '12.50'], ['A', 'Lost', 'MXN', '50.00']) };
    const mixed = await run('get_fba_reimbursements');
    expect(mixed.summary.totalAmount).toBeUndefined();
    expect(mixed.bySku.map((r: any) => [r.currency, r.amount])).toEqual([
      ['USD', '12.50'],
      ['MXN', '50.00'],
    ]);

    const many = Array.from({ length: 21 }, (_, i) => [`M${i}`, 'Lost', 'MXN', '500.00']);
    files = { only: tsv(header, ...many, ['A', 'Lost', 'USD', '100.00']) };
    const top = (await run('get_fba_reimbursements')).bySku;
    expect(top).toHaveLength(21);
    expect(top[20]).toMatchObject({ sku: 'A', currency: 'USD' });

    files = { only: tsv(header, ['A', 'Lost', 'USD', '12.50']) };
    expect((await run('get_fba_reimbursements')).summary.totalAmount).toEqual({
      amount: '12.50',
      currencyCode: 'USD',
    });
  });
});

describe('get_catalog_item', () => {
  it.each([
    '../../../orders/v0/orders/111-1111111-1111111/address?x=',
    'B000TEST0',
    'B000TEST01/x',
    '',
  ])('refuses %p before any request', async (asin) => {
    await expect(run('get_catalog_item', { asin })).rejects.toThrow(/Invalid ASIN/);
    expect(get).not.toHaveBeenCalled();
  });

  it('accepts a valid ASIN', async () => {
    await run('get_catalog_item', { asin: 'b000test01' });
    expect(get.mock.calls[0][0]).toBe('/catalog/2022-04-01/items/B000TEST01');
  });
});

describe('parseAmount', () => {
  it.each([
    ['12.50', 12.5],
    ['-3', -3],
    ['.5', 0.5],
    ['', null],
    ['12,34', null],
    ['--', null],
    ['1e3', null],
  ])('%p -> %p', (text, value) => expect(parseAmount(text as string)).toBe(value));
});
