/** Label for rows whose currency Amazon left blank. Never guess: a wrong currency is a wrong total. */
export const UNKNOWN_CURRENCY = 'UNKNOWN';

/**
 * Parse a report amount strictly. Returns null for anything that is not a plain decimal number, so
 * a value like "12,34" is reported instead of being silently truncated to 12 by parseFloat.
 */
export function parseAmount(value: string | undefined): number | null {
  const text = (value ?? '').trim();
  return /^[+-]?(\d+\.?\d*|\.\d+)$/.test(text) ? Number(text) : null;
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
