/** Longest single row accepted. Real rows are a few hundred bytes. */
const MAX_ROW_CHARS = 1_000_000;

/**
 * Yield the rows of one array in a JSON document, without ever holding the whole document.
 *
 * Works for `{ ..., "<key>": [ {...}, {...} ], ... }` where the rows are flat objects, which is how
 * Amazon's largest report (search terms, up to about 12 million rows) is laid out.
 * Throws when the array is missing, malformed or cut off, so partial data is never taken for complete.
 */
export async function* streamJsonArray<T>(
  source: AsyncIterable<Uint8Array>,
  key: string
): AsyncGenerator<T> {
  const decoder = new TextDecoder('utf-8');
  const opening = new RegExp(`"${key}"\\s*:\\s*\\[`);
  let buffer = '';
  let inArray = false;

  for await (const chunk of source) {
    buffer += decoder.decode(chunk, { stream: true });

    if (!inArray) {
      const match = opening.exec(buffer);
      if (!match) {
        if (buffer.length > MAX_ROW_CHARS) {
          throw new Error(`Unexpected report format: "${key}" was not found.`);
        }
        continue;
      }
      buffer = buffer.slice(match.index + match[0].length);
      inArray = true;
    }

    let position = 0;
    for (;;) {
      const start = buffer.indexOf('{', position);
      const between = buffer.slice(position, start === -1 ? undefined : start);
      if (between.includes(']')) {
        return;
      }
      if (/[^\s,]/.test(between)) {
        throw new Error(`Unexpected report format inside "${key}".`);
      }
      if (start === -1) {
        position = buffer.length;
        break;
      }

      // A "}" can also occur inside a text value, so try each one until the row parses.
      let row: T | undefined;
      let end = start;
      while (row === undefined && (end = buffer.indexOf('}', end + 1)) !== -1) {
        try {
          row = JSON.parse(buffer.slice(start, end + 1)) as T;
        } catch {
          // not the end of the row yet
        }
      }
      if (row === undefined) {
        position = start; // the rest of this row is in the next chunk
        break;
      }
      yield row;
      position = end + 1;
    }

    buffer = buffer.slice(position);
    if (buffer.length > MAX_ROW_CHARS) {
      throw new Error(`Unexpected report format inside "${key}".`);
    }
  }

  throw new Error(
    inArray
      ? `The report ended before "${key}" was complete.`
      : `Unexpected report format: "${key}" was not found.`
  );
}
