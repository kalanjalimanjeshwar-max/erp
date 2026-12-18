import { createZipArchive, ZipArchiveEntry } from './zip-writer.js';
import { neutralizeFormulaCell } from './csv-builder.js';

export type XlsxCellValue = string | number | boolean | null | undefined;

export interface ReportXlsxSheet {
  name: string;
  title?: string;
  subtitle?: string;
  headers: string[];
  rows: ReadonlyArray<ReadonlyArray<XlsxCellValue>>;
  summaryRows?: ReadonlyArray<ReadonlyArray<XlsxCellValue>>;
}

function escapeXml(raw: string): string {
  // Remove XML 1.0 illegal control characters (except tab, LF, CR)
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '');
  return cleaned
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function sanitizeSheetName(raw: string, usedNames: Set<string>): string {
  const base = (raw || 'Sheet')
    .replace(/[:\\/?*[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 31) || 'Sheet';

  let candidate = base;
  let counter = 2;
  while (usedNames.has(candidate.toLowerCase())) {
    const suffix = ` ${counter}`;
    candidate = `${base.slice(0, 31 - suffix.length)}${suffix}`;
    counter++;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

function columnIndexToLetter(colIdx0: number): string {
  let n = colIdx0 + 1;
  let letters = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

function buildCellXml(
  colIdx0: number,
  rowNumber1: number,
  value: XlsxCellValue,
  styleIndex: number
): string {
  const ref = `${columnIndexToLetter(colIdx0)}${rowNumber1}`;
  if (value === null || value === undefined || value === '') {
    return `<c r="${ref}" s="${styleIndex}"/>`;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return `<c r="${ref}" t="n" s="${styleIndex}"><v>${value}</v></c>`;
  }
  if (typeof value === 'boolean') {
    return `<c r="${ref}" t="b" s="${styleIndex}"><v>${value ? 1 : 0}</v></c>`;
  }
  const safeText = escapeXml(neutralizeFormulaCell(String(value)));
  return `<c r="${ref}" t="inlineStr" s="${styleIndex}"><is><t xml:space="preserve">${safeText}</t></is></c>`;
}

function buildWorksheetXml(sheet: ReportXlsxSheet): string {
  const xmlRows: string[] = [];
  let rowNum = 1;

  if (sheet.title) {
    xmlRows.push(
      `<row r="${rowNum}">${buildCellXml(0, rowNum, sheet.title, 2)}</row>`
    );
    rowNum++;
  }
  if (sheet.subtitle) {
    xmlRows.push(
      `<row r="${rowNum}">${buildCellXml(0, rowNum, sheet.subtitle, 0)}</row>`
    );
    rowNum++;
  }
  if (sheet.title || sheet.subtitle) {
    rowNum++; // blank spacer row
  }

  // Header row (style 1: bold fill)
  const headerCells = sheet.headers
    .map((h, idx) => buildCellXml(idx, rowNum, h, 1))
    .join('');
  xmlRows.push(`<row r="${rowNum}">${headerCells}</row>`);
  rowNum++;

  // Data rows (style 0)
  for (const row of sheet.rows) {
    const cells = row.map((val, idx) => buildCellXml(idx, rowNum, val, 0)).join('');
    xmlRows.push(`<row r="${rowNum}">${cells}</row>`);
    rowNum++;
  }

  // Optional summary/total rows (style 1: bold)
  if (sheet.summaryRows && sheet.summaryRows.length > 0) {
    for (const sRow of sheet.summaryRows) {
      const cells = sRow.map((val, idx) => buildCellXml(idx, rowNum, val, 1)).join('');
      xmlRows.push(`<row r="${rowNum}">${cells}</row>`);
      rowNum++;
    }
  }

  const colCount = Math.max(1, sheet.headers.length);
  const colsXml = Array.from({ length: colCount }, (_, i) => {
    const width = Math.min(40, Math.max(14, (sheet.headers[i]?.length || 12) + 6));
    return `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`;
  }).join('');

  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<cols>${colsXml}</cols>` +
    `<sheetData>${xmlRows.join('')}</sheetData>` +
    `</worksheet>`
  );
}

/**
 * Generates a standards-compliant OOXML SpreadsheetML (.xlsx) workbook buffer
 * without external dependencies using CoreERP's PKZIP archive writer.
 */
export function buildReportXlsxBuffer(sheets: ReportXlsxSheet[]): Buffer {
  const safeSheets = sheets.length > 0
    ? sheets
    : [{ name: 'Report', headers: ['Status'], rows: [['No data']] }];

  const usedNames = new Set<string>();
  const normalized = safeSheets.map((s) => ({
    ...s,
    safeName: sanitizeSheetName(s.name, usedNames),
  }));

  const encoder = new TextEncoder();
  const entries: ZipArchiveEntry[] = [];

  const sheetContentTypes = normalized
    .map(
      (_, idx) =>
        `<Override PartName="/xl/worksheets/sheet${idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
    )
    .join('');

  const contentTypesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
    sheetContentTypes +
    `</Types>`;

  const rootRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`;

  const workbookSheetsXml = normalized
    .map(
      (s, idx) =>
        `<sheet name="${escapeXml(s.safeName)}" sheetId="${idx + 1}" r:id="rId${idx + 1}"/>`
    )
    .join('');

  const workbookXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets>${workbookSheetsXml}</sheets>` +
    `</workbook>`;

  const workbookRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    normalized
      .map(
        (_, idx) =>
          `<Relationship Id="rId${idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${idx + 1}.xml"/>`
      )
      .join('') +
    `<Relationship Id="rId${normalized.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `</Relationships>`;

  // Styles: 0 = default, 1 = bold header/summary with subtle shading, 2 = title bold 13pt
  const stylesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<fonts count="3">` +
    `<font><sz val="10"/><name val="Calibri"/></font>` +
    `<font><b/><sz val="10"/><name val="Calibri"/></font>` +
    `<font><b/><sz val="13"/><name val="Calibri"/></font>` +
    `</fonts>` +
    `<fills count="3">` +
    `<fill><patternFill patternType="none"/></fill>` +
    `<fill><patternFill patternType="gray125"/></fill>` +
    `<fill><patternFill patternType="solid"><fgColor rgb="FFF1F5F9"/></patternFill></fill>` +
    `</fills>` +
    `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="3">` +
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
    `<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>` +
    `<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>` +
    `</cellXfs>` +
    `</styleSheet>`;

  entries.push({ name: '[Content_Types].xml', data: encoder.encode(contentTypesXml) });
  entries.push({ name: '_rels/.rels', data: encoder.encode(rootRelsXml) });
  entries.push({ name: 'xl/workbook.xml', data: encoder.encode(workbookXml) });
  entries.push({ name: 'xl/_rels/workbook.xml.rels', data: encoder.encode(workbookRelsXml) });
  entries.push({ name: 'xl/styles.xml', data: encoder.encode(stylesXml) });

  normalized.forEach((s, idx) => {
    entries.push({
      name: `xl/worksheets/sheet${idx + 1}.xml`,
      data: encoder.encode(buildWorksheetXml(s)),
    });
  });

  const archive = createZipArchive(entries);
  return Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength);
}
