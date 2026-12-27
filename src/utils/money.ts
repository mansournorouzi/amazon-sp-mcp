/** Label for rows whose currency Amazon left blank. Never guess: a wrong currency is a wrong total. */
export const UNKNOWN_CURRENCY = 'UNKNOWN';

/**
 * Parse a report amount strictly: a decimal number (also as "9.0E-4"), or one with thousands
 * separators and a decimal point ("1,234.56"). Returns null for anything else, so a value like
 * "12,34" is reported instead of being silently truncated to 12 by parseFloat.
 */
export function parseAmount(value: string | undefined): number | null {
  const text = (value ?? '').trim();
  if (/^[+-]?\d{1,3}(,\d{3})+\.\d+$/.test(text)) {
    return Number(text.replace(/,/g, ''));
  }
  return /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(text) ? Number(text) : null;
}

/**
 * Sum one numeric report column. Blank and "--" (Amazon's "not available") count as 0. A missing
 * column or an unreadable value throws, so a changed report format cannot pass as a 0.00 total.
 */
export function sumColumn<T>(rows: T[], column: keyof T & string): number {
  return rows.reduce((sum, row) => {
    const raw = row[column] as unknown as string | undefined;
    if (raw === undefined) {
      throw new Error(`Unexpected report format: no "${column}" column.`);
    }
    const text = raw.trim();
    if (text === '' || text === '--') {
      return sum;
    }
    const value = parseAmount(text);
    if (value === null) {
      throw new Error(`Unreadable value "${text}" in report column "${column}".`);
    }
    return sum + value;
  }, 0);
}

/** Split rows by currency. Amounts in different currencies must never be added together. */
export function groupByCurrency<T>(
  rows: T[],
  currencyOf: (row: T) => string | undefined
): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const currency = currencyOf(row)?.trim() || UNKNOWN_CURRENCY;
    const group = groups.get(currency);
    if (group) {
      group.push(row);
    } else {
      groups.set(currency, [row]);
    }
  }
  return groups;
}

/**
 * Headline figures for a summary: the single currency's totals when there is only one, `whenEmpty`
 * when there are none, and no combined total at all when currencies are mixed.
 */
export function headlineTotals<T extends { currency: string }>(
  totalsByCurrency: T[],
  whenEmpty: Partial<T>
): Record<string, unknown> {
  if (totalsByCurrency.length === 0) {
    return { ...whenEmpty };
  }
  if (totalsByCurrency.length === 1) {
    return { ...totalsByCurrency[0] };
  }
  return {
    mixedCurrencies: true,
    note: 'Amounts are in more than one currency and are not added together. See totalsByCurrency.',
  };
}
