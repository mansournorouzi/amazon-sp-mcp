/**
 * Simple CSV parser for SP-API report data
 * Handles tab-delimited and comma-delimited formats
 */

export interface CSVParseOptions {
  delimiter?: string;
  hasHeader?: boolean;
  trimValues?: boolean;
  /**
   * Columns (normalized names) the caller cannot do without. A header that lacks one, or a row too
   * short to reach one, throws. Also checked when there are no rows, so that some other document is
   * not mistaken for an empty report.
   */
  requiredColumns?: string[];
}

export function parseCSV<T = Record<string, string>>(
  csvData: string,
  options: CSVParseOptions = {}
): T[] {
  const { delimiter = '\t', hasHeader = true, trimValues = true, requiredColumns = [] } = options;

  const lines = csvData.split(/\r?\n/).filter((line) => line.trim().length > 0);

  if (lines.length === 0) {
    return [];
  }

  const headerLine = hasHeader ? lines[0] : null;
  const dataLines = hasHeader ? lines.slice(1) : lines;

  // Parse header
  const headers = headerLine
    ? parseCSVLine(headerLine, delimiter).map((h) => normalizeHeader(h))
    : [];

  const missing = requiredColumns.filter((column) => !headers.includes(column));
  if (missing.length > 0) {
    throw new Error(`Unexpected report format: no "${missing.join('", "')}" column.`);
  }
  const fieldsNeeded = Math.max(0, ...requiredColumns.map((c) => headers.indexOf(c) + 1));

  // Parse data rows
  const results: T[] = [];

  for (const line of dataLines) {
    const values = parseCSVLine(line, delimiter);

    if (values.length === 0) {
      continue;
    }

    if (values.length < fieldsNeeded) {
      throw new Error('Unexpected report format: a row is cut short.');
    }

    const row: Record<string, string> = {};

    if (hasHeader && headers.length > 0) {
      headers.forEach((header, index) => {
        let value = values[index] || '';
        if (trimValues) {
          value = value.trim();
        }
        row[header] = value;
      });
    } else {
      // No header - use numeric indices
      values.forEach((value, index) => {
        row[`col_${index}`] = trimValues ? value.trim() : value;
      });
    }

    results.push(row as T);
  }

  return results;
}

/**
 * Split one line into fields.
 *
 * Amazon's tab-delimited reports contain bare quotes in ordinary text (a product called `12" Pan`),
 * so for tabs a quote only counts when it wraps the whole field; otherwise it is kept as text.
 * Treating it as an opening quote would swallow the following columns, amounts included.
 */
function parseCSVLine(line: string, delimiter: string): string[] {
  if (delimiter === '\t') {
    return line
      .split('\t')
      .map((field) =>
        field.length >= 2 && field.startsWith('"') && field.endsWith('"')
          ? field.slice(1, -1).replace(/""/g, '"')
          : field
      );
  }
  return parseQuotedLine(line, delimiter);
}

/**
 * Parse a single CSV line, handling quoted values
 */
function parseQuotedLine(line: string, delimiter: string): string[] {
  const values: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    const nextChar = line[i + 1];

    if (inQuotes) {
      if (char === '"' && nextChar === '"') {
        // Escaped quote
        current += '"';
        i++;
      } else if (char === '"') {
        // End of quoted value
        inQuotes = false;
      } else {
        current += char;
      }
    } else {
      if (char === '"') {
        // Start of quoted value
        inQuotes = true;
      } else if (char === delimiter) {
        // End of field
        values.push(current);
        current = '';
      } else {
        current += char;
      }
    }
  }

  // Push the last value
  values.push(current);

  return values;
}

/**
 * Normalize header names to be valid JavaScript identifiers
 */
function normalizeHeader(header: string): string {
  return header
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/**
 * Convert CSV row values to appropriate types
 */
export function parseCSVRow<T>(
  row: Record<string, string>,
  schema: Record<keyof T, 'string' | 'number' | 'boolean' | 'date'>
): T {
  const result: Record<string, unknown> = {};

  for (const [key, type] of Object.entries(schema)) {
    const value = row[key];

    if (value === undefined || value === '') {
      result[key] = null;
      continue;
    }

    switch (type) {
      case 'number':
        result[key] = parseFloat(value) || 0;
        break;
      case 'boolean':
        result[key] =
          value.toLowerCase() === 'true' || value === '1' || value.toLowerCase() === 'yes';
        break;
      case 'date':
        result[key] = new Date(value);
        break;
      default:
        result[key] = value;
    }
  }

  return result as T;
}
