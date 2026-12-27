import { gzipSync } from 'node:zlib';
import { Readable } from 'node:stream';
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
const { orderTools } = await import('../src/tools/orders.js');
const { salesTools } = await import('../src/tools/sales.js');
const { inventoryTools } = await import('../src/tools/inventory.js');
const { streamJsonArray } = await import('../src/utils/json-array-stream.js');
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
let rawFiles: Record<string, Buffer>;
let compressed: boolean;
let reportStatus: string;
let post: ReturnType<typeof jest.spyOn>;
let listed: Listed[];
let get: ReturnType<typeof jest.spyOn>;
let download: ReturnType<typeof jest.spyOn>;

beforeEach(() => {
  files = {};
  rawFiles = {};
  compressed = false;
  reportStatus = 'DONE';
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
    if (path.includes('/documents/'))
      return {
        url: `https://files.test/${path.split('/').pop()}`,
        compressionAlgorithm: compressed ? 'GZIP' : undefined,
      };
    if (path.includes('/reports/'))
      return { processingStatus: reportStatus, reportDocumentId: 'only' };
    return { asin: 'B000TEST01' };
  }) as never);
  post = jest.spyOn(client, 'post').mockImplementation((async () => ({ reportId: 'R' })) as never);
  download = jest.spyOn(axios, 'get').mockImplementation((async (
    url: string,
    options: { responseType: string }
  ) => {
    const name = url.split('/').pop() as string;
    if (!(name in files) && !(name in rawFiles)) throw new Error('download failed');
    const plain = rawFiles[name] ?? Buffer.from(files[name]);
    const data = compressed ? gzipSync(plain) : plain;
    // One Buffer per chunk: Readable.from(buffer) would iterate over single bytes.
    return { data: options.responseType === 'stream' ? Readable.from([data]) : data };
  }) as never);
});

afterEach(() => {
  jest.restoreAllMocks();
});

async function run(
  name: string,
  params: unknown = { startDate: '2026-11-01', endDate: '2026-11-30' }
): Promise<any> {
  const tool = [
    ...allReportTools,
    ...catalogTools,
    ...orderTools,
    ...salesTools,
    ...inventoryTools,
  ].find((t) => t.name === name);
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
      amt: 'amount-charged',
    },
  ];

  it.each(cases)('$tool keeps currencies apart', async ({ tool, field, cur, amt }) => {
    const extra = ['estimated-total-item-volume', 'qty-charged'];
    files = {
      only: tsv(
        ['sku', 'product-size-tier', cur, amt, ...extra],
        ['A', 'Std', 'MXN', '225.50', '', ''],
        ['B', 'Std', 'USD', '4.41', '', '']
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
      const extra = ['estimated-total-item-volume', 'qty-charged'];
      files = {
        only: tsv(
          ['sku', 'product-size-tier', cur, amt, ...extra],
          ['A', 'Std', 'USD', '1.50', '', ''],
          ['B', 'Std', 'USD', '4.41', '', '']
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

describe('strict report reading', () => {
  const header = ['sku', 'product-name', 'product-size-tier', 'currency', 'estimated-fee-total'];

  it('keeps the amount when a product name contains a bare quote', async () => {
    files = {
      only: tsv(
        header,
        ['A', '12" Pan', 'Std', 'USD', '7.00'],
        ['B', '"Quoted ""name"" x"', 'Std', 'USD', '5.00']
      ),
    };
    const out = await run('get_fba_fee_estimates');
    expect(out.summary).toMatchObject({ currency: 'USD', totalEstimatedFees: '12.00' });
    expect(out.feeEstimates.map((r: any) => r.productName)).toEqual(['12" Pan', 'Quoted "name" x']);
  });

  it('reads thousands separators and counts "--" as nothing', async () => {
    files = {
      only: tsv(header, ['A', 'x', 'Std', 'USD', '1,234.56'], ['B', 'y', 'Std', 'USD', '--']),
    };
    expect((await run('get_fba_fee_estimates')).summary.totalEstimatedFees).toBe('1234.56');
  });

  it.each([
    ['an unreadable amount', tsv(header, ['A', 'x', 'Std', 'USD', '12,34']), /Unreadable value/],
    [
      'a missing amount column',
      tsv(header.slice(0, 4), ['A', 'x', 'Std', 'USD']),
      /no "estimated_fee_total" column/,
    ],
  ])('fails visibly on %s', async (_name, file, message) => {
    files = { only: file };
    await expect(run('get_fba_fee_estimates')).rejects.toThrow(message);
  });

  it('reads Windows-1252 text', async () => {
    rawFiles.only = Buffer.from(
      tsv(header, ['A', 'Manta t\u00e9rmica 122\u00b0F', 'Std', 'USD', '1']),
      'latin1'
    );
    expect((await run('get_fba_fee_estimates')).feeEstimates[0].productName).toBe(
      'Manta t\u00e9rmica 122\u00b0F'
    );
  });

  it("passes on Amazon's reason when a report fails", async () => {
    reportStatus = 'FATAL';
    files = { only: 'Report was requested too often' };
    await expect(run('get_fba_fee_estimates')).rejects.toThrow(
      /Amazon says: Report was requested too often/
    );
  });
});

describe('documents that are not the report', () => {
  it.each([
    'get_fba_fee_estimates',
    'get_storage_fees',
    'get_longterm_storage_fees',
    'get_fba_reimbursements',
    'get_inventory_ledger',
  ])('%s fails instead of reporting zero', async (tool) => {
    files = { only: '{"errorDetails":"Report generation failed"}' };
    await expect(run(tool)).rejects.toThrow(/Unexpected report format/);
  });

  it('fails when a line break in a name cuts a row in two', async () => {
    files = { only: 'sku\tproduct-name\tcurrency\testimated-fee-total\nA\tTwo\nlines\tUSD\t5.00' };
    await expect(run('get_fba_fee_estimates')).rejects.toThrow(/cut short/);
  });
});

describe('fee details', () => {
  it('averages only the SKUs that have an estimate', async () => {
    files = {
      only: tsv(
        ['sku', 'currency', 'estimated-fee-total'],
        ['A', 'USD', '5.00'],
        ['B', 'USD', '--']
      ),
    };
    expect((await run('get_fba_fee_estimates')).summary).toMatchObject({
      averageFeePerSku: '5.00',
      skusWithoutEstimate: 1,
    });
  });

  it('keeps the largest charge in the top 50', async () => {
    const rows = Array.from({ length: 50 }, (_, i) => [`S${i}`, 'USD', '1', '2.00']);
    files = {
      only: tsv(['sku', 'currency', 'qty-charged', 'amount-charged'], ...rows, [
        'BIG',
        'USD',
        '1',
        '1,234.56',
      ]),
    };
    expect((await run('get_longterm_storage_fees')).ltsfDetails[0].sku).toBe('BIG');
  });
});

describe('request timeouts', () => {
  it.each([
    ['get', true],
    ['post', false],
  ])('repeats a timed-out %s: %s', (method, retryable) => {
    const error = new axios.AxiosError('timeout', 'ECONNABORTED', { method } as never);
    expect((client as any).handleError(error).retryable).toBe(retryable);
  });
});

describe('get_longterm_storage_fees', () => {
  const header = [
    'snapshot-date',
    'sku',
    'currency',
    'qty-charged',
    'amount-charged',
    'surcharge-age-tier',
  ];

  it('adds up the charged amounts by age tier', async () => {
    files = {
      only: tsv(
        header,
        ['d', 'A', 'USD', '3', '1.50', '181-210 days'],
        ['d', 'A', 'USD', '2', '4.00', '365+ days']
      ),
    };
    const out = await run('get_longterm_storage_fees');
    expect(out.summary).toMatchObject({
      totalSkusWithLTSF: 1,
      currency: 'USD',
      totalFees: '5.50',
      unitsCharged: 5,
    });
    expect(out.byAgeTier).toHaveLength(2);
  });

  it('refuses more than one month before asking Amazon', async () => {
    await expect(
      run('get_longterm_storage_fees', { startDate: '2026-10-01', endDate: '2026-12-20' })
    ).rejects.toThrow(/same calendar month/);
    expect(post).not.toHaveBeenCalled();
  });
});

describe('get_sales_traffic_report', () => {
  const day = (date: string, sessions: number, units: number, amount: number) => ({
    date,
    salesByDate: {
      orderedProductSales: { amount, currencyCode: 'USD' },
      unitsOrdered: units,
      totalOrderItems: units,
    },
    trafficByDate: {
      sessions,
      pageViews: sessions * 2,
      buyBoxPercentage: 98.5,
      unitSessionPercentage: 5,
    },
  });

  it('reads the JSON report', async () => {
    files = {
      only: JSON.stringify({
        salesAndTrafficByDate: [day('2026-12-01', 100, 5, 50.5), day('2026-12-02', 100, 7, 70)],
        salesAndTrafficByAsin: [
          {
            parentAsin: 'P',
            childAsin: 'C',
            salesByAsin: {
              orderedProductSales: { amount: 120.5, currencyCode: 'USD' },
              unitsOrdered: 12,
              totalOrderItems: 12,
            },
            trafficByAsin: {
              sessions: 210,
              pageViews: 400,
              buyBoxPercentage: 98,
              unitSessionPercentage: 5.71,
            },
          },
        ],
      }),
    };
    const out = await run('get_sales_traffic_report');
    expect(out.summary).toMatchObject({
      totalSessions: 200,
      totalUnitsOrdered: 12,
      currency: 'USD',
      totalSales: '120.50',
      averageConversionRate: '6.00%',
    });
    expect(out.topProducts[0]).toMatchObject({
      asin: 'C',
      sales: '120.50',
      conversionRate: '5.71%',
    });
    expect(out.dailyData).toHaveLength(2);
  });

  it.each(['date\tsessions\n1\t2', '{}', 'null'])(
    'fails visibly on another format: %j',
    async (file) => {
      files = { only: file };
      await expect(run('get_sales_traffic_report')).rejects.toThrow(/Unexpected sales and traffic/);
    }
  );

  it('warns when there is no data', async () => {
    files = { only: JSON.stringify({ salesAndTrafficByDate: [], salesAndTrafficByAsin: [] }) };
    expect((await run('get_sales_traffic_report')).summary.warning).toBeDefined();
  });
});

describe('get_search_terms_report', () => {
  const row = (term: string, rank: number, asin: string, clickShareRank: number) => ({
    departmentName: 'Amazon.com',
    searchTerm: term,
    searchFrequencyRank: rank,
    clickedAsin: asin,
    clickedItemName: 'Pad } "x" {',
    clickShareRank,
    clickShare: 0.0771,
    conversionShare: 0.1,
  });
  const doc = (rows: unknown[]) =>
    JSON.stringify(
      {
        reportSpecification: { reportOptions: { reportPeriod: 'WEEK' } },
        dataByDepartmentAndSearchTerm: rows,
      },
      null,
      1
    );
  const week = { startDate: '2026-12-06', endDate: '2026-12-12' };
  const rows = [
    row('heating pad', 1, 'B1', 1),
    row('heating pad', 1, 'B2', 2),
    row('caf\u00e9 mug', 2, 'B3', 1),
  ];

  it.each([false, true])('groups rows into terms (gzip: %s)', async (gzip) => {
    files = { only: doc(rows) };
    compressed = gzip;
    const out = await run('get_search_terms_report', week);
    expect((post.mock.calls[0][1] as any).reportOptions).toEqual({ reportPeriod: 'WEEK' });
    expect(out.searchTerms.map((t: any) => [t.searchTerm, t.topClickedAsins.length])).toEqual([
      ['heating pad', 2],
      ['caf\u00e9 mug', 1],
    ]);
    expect(out.searchTerms[0].topClickedAsins[0]).toMatchObject({
      asin: 'B1',
      clickShare: '7.71%',
    });
  });

  it.each([
    [{ searchTerm: 'HEATING' }, ['heating pad']],
    [{ asin: 'b3' }, ['caf\u00e9 mug']],
    [{ searchTerm: 'nothing' }, []],
  ])('filters by %j', async (filter, expected) => {
    files = { only: doc(rows) };
    const out = await run('get_search_terms_report', { ...week, ...filter });
    expect(out.searchTerms.map((t: any) => t.searchTerm)).toEqual(expected);
  });

  it('stops at 100 terms and says so', async () => {
    files = { only: doc(Array.from({ length: 5000 }, (_, i) => row(`t${i}`, i + 1, 'B1', 1))) };
    compressed = true;
    const out = await run('get_search_terms_report', week);
    expect(out.summary).toMatchObject({ searchTermsReturned: 100, limitReached: true });
  });

  it('fails visibly when the download is cut off', async () => {
    files = { only: doc(rows).slice(0, -20) };
    await expect(run('get_search_terms_report', { ...week, searchTerm: 'x' })).rejects.toThrow(
      /before|Unexpected/
    );
  });

  it.each([
    ['2026-12-07', '2026-12-13'], // Monday to Sunday
    ['2026-12-01', '2026-12-10'],
    ['2026-02-01', '2026-04-30'], // three months, not a quarter
    ['2026-02-30', '2026-02-30'],
  ])('refuses %s to %s before asking Amazon', async (startDate, endDate) => {
    await expect(run('get_search_terms_report', { startDate, endDate })).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    ['2026-12-07', '2026-12-07', 'DAY'],
    ['2026-02-01', '2026-02-28', 'MONTH'],
    ['2026-10-01', '2026-12-31', 'QUARTER'],
  ])('%s to %s is a %s', async (startDate, endDate, period) => {
    files = { only: doc([]) };
    expect(
      (await run('get_search_terms_report', { startDate, endDate })).summary.reportPeriod
    ).toBe(period);
  });
});

describe('streamJsonArray', () => {
  it('gives the same rows wherever the chunks are split', async () => {
    const rows = [{ a: 'x}y' }, { a: '\u00e9"\\{' }, { a: ']' }];
    const bytes = Buffer.from(JSON.stringify({ first: 1, rows, last: [{ a: 'no' }] }));
    for (let size = 1; size <= bytes.length; size++) {
      const source = (async function* () {
        for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
      })();
      const got: unknown[] = [];
      for await (const r of streamJsonArray(source, 'rows')) got.push(r);
      expect(got).toEqual(rows);
    }
  });
});

describe('get_inventory_ledger', () => {
  const header = [
    'Date',
    'FNSKU',
    'ASIN',
    'MSKU',
    'Disposition',
    'Starting Warehouse Balance',
    'Receipts',
    'Customer Shipments',
    'Customer Returns',
    'Found',
    'Lost',
    'Damaged',
    'Disposed',
    'Other Events',
    'Vendor Returns',
    'Warehouse Transfer In/Out',
    'Ending Warehouse Balance',
    'Unknown Events',
    'Location',
    'Store',
  ];
  const line = (
    date: string,
    disposition: string,
    start: number,
    shipped: number,
    lost: number,
    end: number,
    removed = 0
  ) =>
    [
      date,
      'F',
      'B1',
      'S',
      disposition,
      start,
      0,
      shipped,
      0,
      0,
      lost,
      0,
      0,
      0,
      removed,
      0,
      end,
      0,
      'US',
      '',
    ].map(String);

  it('asks for daily rows for part of a month, and does not add up daily balances', async () => {
    files = {
      only: tsv(
        header,
        line('12/02/2026', 'SELLABLE', 90, -5, -1, 84),
        line('12/01/2026', 'SELLABLE', 100, -10, 0, 90),
        line('12/01/2026', 'DEFECTIVE', 3, 0, 0, 3)
      ),
    };
    const out = await run('get_inventory_ledger', {
      startDate: '2026-12-01',
      endDate: '2026-12-02',
    });
    expect((post.mock.calls[0][1] as any).reportOptions).toEqual({
      aggregatedByTimePeriod: 'DAILY',
    });
    expect(out.byAsin[0]).toMatchObject({
      startingBalance: 103,
      endingBalance: 87,
      shipments: -15,
      netAdjustments: -1,
    });
  });

  it('uses monthly rows for whole months', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-02-01T00:00:00Z'));
    files = {
      only: tsv(
        header,
        line('11/2026', 'SELLABLE', 100, -10, 0, 90),
        line('12/2026', 'SELLABLE', 90, -10, 0, 80)
      ),
    };
    const out = await run('get_inventory_ledger', {
      startDate: '2026-11-01',
      endDate: '2026-12-31',
    });
    expect(out.summary.timePeriod).toBe('MONTHLY');
    expect(out.byAsin[0]).toMatchObject({ startingBalance: 100, endingBalance: 80 });
  });

  it('shows removals, and any change the movements do not explain', async () => {
    files = { only: tsv(header, line('11/2026', 'SELLABLE', 100, -10, 0, 45, -50)) };
    const out = await run('get_inventory_ledger');
    expect(out.byAsin[0]).toMatchObject({ removals: -50, netAdjustments: 0, unexplainedChange: 5 });
  });

  it('asks for daily rows, up to today, while the last month is not over', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-25T12:00:00Z'));
    files = { only: tsv(header, line('12/20/2026', 'SELLABLE', 100, -10, 0, 90)) };
    const out = await run('get_inventory_ledger', {
      startDate: '2026-11-01',
      endDate: '2026-12-31',
    });
    now.mockRestore();
    expect(post.mock.calls[0][1]).toMatchObject({
      dataEndTime: '2026-12-25T12:00:00Z',
      reportOptions: { aggregatedByTimePeriod: 'DAILY' },
    });
    expect(out.summary.warning).toMatch(/no rows after 2026-12-20/);
  });

  it('warns when there are no rows', async () => {
    files = { only: tsv(header) };
    expect((await run('get_inventory_ledger')).summary.warning).toBeDefined();
  });
});

describe('orders, sales summary and inventory', () => {
  const order = (id: string, status: string, amount?: string) => ({
    AmazonOrderId: id,
    OrderStatus: status,
    PurchaseDate: '2026-12-01T10:00:00Z',
    NumberOfItemsShipped: 0,
    NumberOfItemsUnshipped: 1,
    OrderTotal: amount && { Amount: amount, CurrencyCode: 'USD' },
    ShippingAddress: { Name: 'Jane Doe' },
    BuyerInfo: { BuyerEmail: 'jane@example.com' },
  });

  it('never returns buyer details', async () => {
    get.mockImplementation((async () => ({
      payload: order('111-1111111-1111111', 'Shipped', '10.00'),
    })) as never);
    const text = JSON.stringify(await run('get_order_details', { orderId: '111-1111111-1111111' }));
    expect(text).toContain('111-1111111-1111111');
    expect(text).not.toMatch(/jane|shippingAddress|buyerInfo/i);
  });

  it('counts unshipped orders and leaves out canceled and pending ones', async () => {
    get.mockImplementation((async () => ({
      payload: {
        Orders: [
          order('1', 'Pending'),
          order('2', 'Shipped', '10.00'),
          order('3', 'Unshipped', '20.00'),
          order('4', 'Canceled', '5.00'),
        ],
      },
    })) as never);
    const { summary } = await run('get_sales_summary');
    expect(summary).toMatchObject({
      totalOrders: 2,
      pendingOrders: 1,
      totalSales: { amount: '30.00', currencyCode: 'USD' },
    });
    expect(summary.incomplete).toBeUndefined();
  });

  it('says when it stopped before the last order', async () => {
    get.mockImplementation((async () => ({
      payload: { Orders: [order('2', 'Shipped', '10.00')], NextToken: 'more' },
    })) as never);
    expect((await run('get_sales_summary')).summary.incomplete).toBe(true);
  });

  it('finds an ASIN on a later inventory page', async () => {
    get.mockImplementation((async (_path: string, params: any) =>
      params.nextToken
        ? { payload: { inventorySummaries: [{ asin: 'B000TEST02', totalQuantity: 4 }] } }
        : {
            payload: { inventorySummaries: [{ asin: 'B000TEST01' }] },
            pagination: { nextToken: 'p2' },
          }) as never);
    const out = await run('get_fba_inventory_details', { asin: 'b000test02' });
    expect(out).toMatchObject({ totalItems: 1, inventoryDetails: [{ totalQuantity: 4 }] });
  });

  it('refuses more than 50 SKUs instead of dropping the rest', async () => {
    await expect(run('get_inventory_summary', { sellerSkus: Array(51).fill('S') })).rejects.toThrow(
      /At most 50/
    );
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
    ['1,234.56', 1234.56],
    ['1,234', null],
    ['9.0E-4', 0.0009],
  ])('%p -> %p', (text, value) => expect(parseAmount(text as string)).toBe(value));
});
