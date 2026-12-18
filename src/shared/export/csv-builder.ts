/**
 * RFC 4180 CSV builder with strict formula-injection neutralization (OWASP CSV Injection mitigation).
 * Any cell beginning with (or whitespace-prefixed with) '=', '+', '-', '@', '\t', or '\r'
 * is neutralized with a leading single quote (') so spreadsheet applications cannot execute formulas.
 */

const FORMULA_TRIGGER_PATTERN = /^[\u0000-\u0020]*[=+\-@\t\r]/;

export function neutralizeFormulaCell(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  const str = String(value);
  if (str.length === 0) {
    return '';
  }
  if (
    str.startsWith('=') ||
    str.startsWith('+') ||
    str.startsWith('-') ||
    str.startsWith('@') ||
    str.startsWith('\t') ||
    str.startsWith('\r') ||
    FORMULA_TRIGGER_PATTERN.test(str)
  ) {
    return `'${str}`;
  }
  return str;
}

export function escapeCsvCell(value: unknown): string {
  const safe = neutralizeFormulaCell(value);
  if (
    safe.includes(',') ||
    safe.includes('"') ||
    safe.includes('\n') ||
    safe.includes('\r')
  ) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function buildCsvString(
  headers: string[],
  rows: ReadonlyArray<ReadonlyArray<unknown>>,
  options?: { includeBom?: boolean }
): string {
  const lines: string[] = [];
  lines.push(headers.map((h) => escapeCsvCell(h)).join(','));
  for (const row of rows) {
    lines.push(row.map((cell) => escapeCsvCell(cell)).join(','));
  }
  const content = lines.join('\r\n') + '\r\n';
  return options?.includeBom === false ? content : `\uFEFF${content}`;
}

export function buildCsvBuffer(
  headers: string[],
  rows: ReadonlyArray<ReadonlyArray<unknown>>,
  options?: { includeBom?: boolean }
): Buffer {
  return Buffer.from(buildCsvString(headers, rows, options), 'utf8');
}
