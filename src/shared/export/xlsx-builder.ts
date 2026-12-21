/**
 * Zero-dependency pure-TypeScript OOXML SpreadsheetML (.xlsx) exporter.
 * Produces structured spreadsheet workbooks with real numeric cells using exact stored
 * CoreERP document figures (never recalculating accounting, tax, or payment values).
 */

import {
  type CurrencyDisplayMode,
  getCurrencyMeta,
  normalizeCurrencyCode,
} from '../currency.ts';
import {
  DocumentExportContext,
  formatBankDetailsBlock,
  formatCompanyAddressLines,
  formatCopyLabelText,
  resolveCompanyContactParts,
  resolveCompanyTaxId,
  resolveDocumentEffectiveBranding,
  resolveDocumentVisualGeometry,
  resolveEffectivePrintLayout,
  resolveInvoiceTableColumnValues,
  resolvePrintableBankDetails,
} from './document-branding.ts';
import { getDocumentLabel } from '../print-translations.ts';
import { PAYMENT_VOUCHER_CATEGORY_LABELS } from '../payment-classification.ts';
import type { CompanyProfile, DocumentPrintLayoutConfig, PaymentVoucherItem } from '../types.ts';
import { createZipArchive } from './zip-writer.ts';

type CellValue =
  | { kind: 'text'; value: string; style?: number }
  | { kind: 'number'; value: number; style?: number }
  | { kind: 'empty'; style?: number };

// Style indices defined in xl/styles.xml
const STYLE_DEFAULT = 0;
const STYLE_TITLE = 1;
const STYLE_SECTION = 2;
const STYLE_TABLE_HEADER = 3;
const STYLE_LABEL_BOLD = 4;
const STYLE_NUMBER = 5;
const STYLE_NUMBER_BOLD = 6;
const STYLE_PERCENT = 7;
const STYLE_CURRENCY = 8;
const STYLE_CURRENCY_BOLD = 9;

function escapeXml(raw: string): string {
  // Strip characters forbidden in XML 1.0 (control chars except TAB/LF/CR, plus U+FFFE/U+FFFF)
  const sanitized = String(raw).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '');
  return sanitized
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function columnIndexToLetter(index: number): string {
  let n = index + 1;
  let letters = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

function toFiniteNumber(val: string | number | null | undefined): number {
  const n = Number(val ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function textCell(value: string | null | undefined, style = STYLE_DEFAULT): CellValue {
  return { kind: 'text', value: String(value ?? ''), style };
}

function numberCell(value: string | number | null | undefined, style = STYLE_NUMBER): CellValue {
  return { kind: 'number', value: toFiniteNumber(value), style };
}

function emptyCell(style = STYLE_DEFAULT): CellValue {
  return { kind: 'empty', style };
}

function buildWorksheetXml(rows: CellValue[][], colWidths: number[]): string {
  const colsXml = colWidths
    .map(
      (w, idx) =>
        `<col min="${idx + 1}" max="${idx + 1}" width="${w}" customWidth="1"/>`
    )
    .join('');

  const rowsXml = rows
    .map((cells, rIdx) => {
      const rowNum = rIdx + 1;
      const cellsXml = cells
        .map((cell, cIdx) => {
          const ref = `${columnIndexToLetter(cIdx)}${rowNum}`;
          const styleAttr = cell.style ? ` s="${cell.style}"` : '';
          if (cell.kind === 'empty') {
            return styleAttr ? `<c r="${ref}"${styleAttr}/>` : '';
          }
          if (cell.kind === 'number') {
            return `<c r="${ref}" t="n"${styleAttr}><v>${cell.value}</v></c>`;
          }
          // inlineStr stores literal text (immune to spreadsheet formula injection)
          return `<c r="${ref}" t="inlineStr"${styleAttr}><is><t xml:space="preserve">${escapeXml(cell.value)}</t></is></c>`;
        })
        .filter(Boolean)
        .join('');
      return `<row r="${rowNum}">${cellsXml}</row>`;
    })
    .join('');

  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<cols>${colsXml}</cols>` +
    `<sheetData>${rowsXml}</sheetData>` +
    `</worksheet>`
  );
}

function buildExcelCurrencyFormatCode(
  currencyCode: string,
  displayMode: CurrencyDisplayMode,
  decimals: number
): string {
  const code = normalizeCurrencyCode(currencyCode);
  const meta = getCurrencyMeta(code);
  const clampedDecimals =
    Number.isInteger(decimals) && decimals >= 0 && decimals <= 6 ? decimals : meta.defaultDecimals;
  const numPattern =
    clampedDecimals > 0 ? `#,##0.${'0'.repeat(clampedDecimals)}` : '#,##0';

  if (displayMode === 'code' || meta.symbol === code) {
    return `"${code} "${numPattern};-"${code} "${numPattern}`;
  }
  if (displayMode === 'both') {
    return `"${meta.symbol}"${numPattern}" (${code})";-"${meta.symbol}"${numPattern}" (${code})"`;
  }
  return `"${meta.symbol}"${numPattern};-"${meta.symbol}"${numPattern}`;
}

function buildStylesXml(currencyFormatCode: string): string {
  const escapedCurrencyFmt = escapeXml(currencyFormatCode);
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<numFmts count="3">` +
    `<numFmt numFmtId="164" formatCode="#,##0.00"/>` +
    `<numFmt numFmtId="165" formatCode="0.00&quot;%&quot;"/>` +
    `<numFmt numFmtId="166" formatCode="${escapedCurrencyFmt}"/>` +
    `</numFmts>` +
    `<fonts count="4">` +
    `<font><sz val="10"/><name val="Calibri"/></font>` +
    `<font><b/><sz val="14"/><color rgb="FF0F172A"/><name val="Calibri"/></font>` +
    `<font><b/><sz val="10"/><color rgb="FF0F172A"/><name val="Calibri"/></font>` +
    `<font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>` +
    `</fonts>` +
    `<fills count="4">` +
    `<fill><patternFill patternType="none"/></fill>` +
    `<fill><patternFill patternType="gray125"/></fill>` +
    `<fill><patternFill patternType="solid"><fgColor rgb="FFF1F5F9"/></patternFill></fill>` +
    `<fill><patternFill patternType="solid"><fgColor rgb="FF0F172A"/></patternFill></fill>` +
    `</fills>` +
    `<borders count="2">` +
    `<border><left/><right/><top/><bottom/><diagonal/></border>` +
    `<border>` +
    `<left style="thin"><color rgb="FFCBD5E1"/></left>` +
    `<right style="thin"><color rgb="FFCBD5E1"/></right>` +
    `<top style="thin"><color rgb="FFCBD5E1"/></top>` +
    `<bottom style="thin"><color rgb="FFCBD5E1"/></bottom>` +
    `<diagonal/>` +
    `</border>` +
    `</borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="10">` +
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
    `<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0"/>` +
    `<xf numFmtId="0" fontId="2" fillId="2" borderId="1" xfId="0"/>` +
    `<xf numFmtId="0" fontId="3" fillId="3" borderId="1" xfId="0"/>` +
    `<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0"/>` +
    `<xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1"/>` +
    `<xf numFmtId="164" fontId="2" fillId="2" borderId="1" xfId="0" applyNumberFormat="1"/>` +
    `<xf numFmtId="165" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1"/>` +
    `<xf numFmtId="166" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1"/>` +
    `<xf numFmtId="166" fontId="2" fillId="2" borderId="1" xfId="0" applyNumberFormat="1"/>` +
    `</cellXfs>` +
    `</styleSheet>`
  );
}

/**
 * Generates structured spreadsheet rows for a Quotation, Invoice, or Receipt
 * directly from existing stored financial values (zero recalculation).
 */
export function buildDocumentSpreadsheetRows(context: DocumentExportContext): {
  sheetName: string;
  rows: CellValue[][];
  colWidths: number[];
  currencyFormatCode: string;
} {
  const { document: docPayload, layoutOverride, bankAccount, isDraftPreview, copyLabel } = context;
  const { effectiveProfile: companyProfile, layout } = resolveDocumentEffectiveBranding(
    docPayload,
    context.companyProfile,
    layoutOverride,
    isDraftPreview
  );

  const companyName = companyProfile?.name || 'CoreERP Enterprise';
  const docCurrency = normalizeCurrencyCode(
    docPayload.data.currency || companyProfile?.currency,
    companyProfile?.currency || 'INR'
  );
  const currencyMeta = getCurrencyMeta(docCurrency);
  const currencyDecimals =
    typeof companyProfile?.roundingPrecision === 'number'
      ? companyProfile.roundingPrecision
      : currencyMeta.defaultDecimals;
  const currencyFormatCode = buildExcelCurrencyFormatCode(
    docCurrency,
    layout.currencyDisplayMode ?? 'symbol',
    currencyDecimals
  );
  const docNumber =
    docPayload.type === 'QUOTATION'
      ? docPayload.data.quotationNumber
      : docPayload.type === 'INVOICE'
      ? docPayload.data.invoiceNumber
      : docPayload.data.receiptNumber;

  const docTypeLabel =
    docPayload.type === 'QUOTATION'
      ? 'QUOTATION'
      : docPayload.type === 'INVOICE'
      ? 'TAX INVOICE'
      : 'PAYMENT RECEIPT';

  const resolvedCopyLabel = formatCopyLabelText(copyLabel);
  const rows: CellValue[][] = [];

  // Title Row
  const titleSuffix = [
    resolvedCopyLabel,
    isDraftPreview ? 'DRAFT PREVIEW' : null,
  ]
    .filter(Boolean)
    .join(' · ');

  rows.push([
    textCell(titleSuffix ? `${docTypeLabel} (${titleSuffix})` : docTypeLabel, STYLE_TITLE),
    emptyCell(),
    emptyCell(),
    emptyCell(),
    emptyCell(),
    emptyCell(),
    emptyCell(),
    emptyCell(),
  ]);
  rows.push([]);

  // Document & Company Details Section
  rows.push([
    textCell('Company Details', STYLE_SECTION),
    emptyCell(STYLE_SECTION),
    emptyCell(STYLE_SECTION),
    emptyCell(STYLE_SECTION),
    textCell('Document Information', STYLE_SECTION),
    emptyCell(STYLE_SECTION),
    emptyCell(STYLE_SECTION),
    emptyCell(STYLE_SECTION),
  ]);

  const useVisual = Boolean(layout.visualLayoutEnabled);
  const docGeo = useVisual ? resolveDocumentVisualGeometry(layout) : null;
  const showCompanyName =
    layout.showCompanyName &&
    (!useVisual || Boolean(docGeo?.elements.companyName.configured && docGeo.elements.companyName.visible));
  const showCompanyHeader =
    !useVisual || Boolean(docGeo?.elements.companyHeader.configured && docGeo.elements.companyHeader.visible);
  const showTerms =
    layout.showTermsAndConditions &&
    (!useVisual ||
      Boolean(docGeo?.elements.termsAndConditions.configured && docGeo.elements.termsAndConditions.visible));
  const showCustomerDetails =
    !useVisual ||
    Boolean(docGeo?.elements.customerDetails.configured && docGeo.elements.customerDetails.visible);
  const showBankDetails =
    !useVisual ||
    Boolean(docGeo?.elements.bankDetails.configured && docGeo.elements.bankDetails.visible);

  const companyInfoRows: Array<[string, string]> = [];
  if (showCompanyName) {
    companyInfoRows.push(['Company Name', companyName]);
    if (companyProfile?.legalName && companyProfile.legalName !== companyName) {
      companyInfoRows.push(['Legal Name', companyProfile.legalName]);
    }
  }
  if (showCompanyHeader && layout.showCompanyContact) {
    const addrLines = formatCompanyAddressLines(companyProfile);
    if (addrLines.length > 0) {
      companyInfoRows.push(['Company Address', addrLines.join(', ')]);
    }
    const contactParts = resolveCompanyContactParts(companyProfile);
    if (contactParts.length > 0) {
      companyInfoRows.push(['Contact Details', contactParts.join(' | ')]);
    }
  }
  const taxId = resolveCompanyTaxId(companyProfile);
  if (showCompanyHeader && layout.showCompanyTaxId && taxId) {
    companyInfoRows.push(['GSTIN / Tax ID', taxId]);
  }

  const docMetaRows: Array<[string, string]> = [
    ['Document Number', docNumber || 'DRAFT PREVIEW'],
    ['Status', docPayload.data.status],
    ['Currency', docCurrency],
  ];
  if (docPayload.type === 'INVOICE') {
    docMetaRows.push(['Invoice Date', docPayload.data.invoiceDate]);
    docMetaRows.push(['Due Date', docPayload.data.dueDate]);
  } else if (docPayload.type === 'QUOTATION') {
    docMetaRows.push(['Quotation Date', docPayload.data.quotationDate]);
    docMetaRows.push(['Valid Until', docPayload.data.validUntilDate]);
  } else {
    docMetaRows.push(['Receipt Date', docPayload.data.receiptDate]);
    docMetaRows.push(['Payment Method', docPayload.data.paymentMethod.replace(/_/g, ' ')]);
    if (docPayload.data.referenceNumber) {
      docMetaRows.push(['Reference Number', docPayload.data.referenceNumber]);
    }
  }
  if (resolvedCopyLabel) {
    docMetaRows.push(['Copy Type', resolvedCopyLabel]);
  }

  const headerPairCount = Math.max(companyInfoRows.length, docMetaRows.length);
  for (let i = 0; i < headerPairCount; i++) {
    const left = companyInfoRows[i];
    const right = docMetaRows[i];
    rows.push([
      left ? textCell(left[0], STYLE_LABEL_BOLD) : emptyCell(),
      left ? textCell(left[1]) : emptyCell(),
      emptyCell(),
      emptyCell(),
      right ? textCell(right[0], STYLE_LABEL_BOLD) : emptyCell(),
      right ? textCell(right[1]) : emptyCell(),
    ]);
  }
  rows.push([]);

  // Customer Section (omitted in visual layout mode when customerDetails is unconfigured or hidden)
  if (showCustomerDetails) {
    rows.push([
      textCell('Customer Details', STYLE_SECTION),
      emptyCell(STYLE_SECTION),
      emptyCell(STYLE_SECTION),
      emptyCell(STYLE_SECTION),
    ]);
    rows.push([textCell('Customer Name', STYLE_LABEL_BOLD), textCell(docPayload.data.customerName)]);
    if (docPayload.type !== 'RECEIPT') {
      if (layout.showCustomerAddress && docPayload.data.customerAddress) {
        rows.push([
          textCell('Customer Address', STYLE_LABEL_BOLD),
          textCell(docPayload.data.customerAddress),
        ]);
      }
      if (layout.showCustomerContact) {
        const custContact = [docPayload.data.customerPhone, docPayload.data.customerEmail]
          .filter(Boolean)
          .join(' | ');
        if (custContact) {
          rows.push([textCell('Customer Contact', STYLE_LABEL_BOLD), textCell(custContact)]);
        }
      }
      if (layout.showCustomerTaxId && docPayload.data.customerTaxId) {
        rows.push([
          textCell('Customer Tax ID', STYLE_LABEL_BOLD),
          textCell(docPayload.data.customerTaxId),
        ]);
      }
    }
    rows.push([]);
  }

  // Line Items / Receipt Allocations Table
  const tableColValues = docGeo ? resolveInvoiceTableColumnValues(layout, docGeo) : null;
  const includeDateCol = Boolean(tableColValues?.date.renderIndependently);
  const includeDiscCol = !tableColValues?.disc.explicitlyHidden;
  const includeTaxCol = !tableColValues?.tax.explicitlyHidden;
  const includeAmtCol = !tableColValues?.amt.explicitlyHidden;
  const mmToExcelWidth = (widthMm: number, fallback: number): number =>
    Number.isFinite(widthMm) && widthMm > 0
      ? Math.max(12, Math.min(60, Math.round(widthMm * 0.75)))
      : fallback;

  const computedColWidths: number[] = [10, 42];
  if (includeDateCol) {
    computedColWidths.push(mmToExcelWidth(tableColValues?.date.geometry.widthMm ?? 0, 16));
  }
  computedColWidths.push(14, 20);
  if (includeDiscCol) {
    computedColWidths.push(
      tableColValues?.disc.hasIndependentGeometry
        ? Math.max(20, mmToExcelWidth(tableColValues.disc.geometry.widthMm, 20))
        : 20
    );
  }
  if (includeTaxCol) {
    computedColWidths.push(
      16,
      tableColValues?.tax.hasIndependentGeometry
        ? Math.max(20, mmToExcelWidth(tableColValues.tax.geometry.widthMm, 22))
        : 22
    );
  }
  if (includeAmtCol) {
    computedColWidths.push(
      tableColValues?.amt.hasIndependentGeometry
        ? Math.max(20, mmToExcelWidth(tableColValues.amt.geometry.widthMm, 22))
        : 22
    );
  }

  if (docPayload.type !== 'RECEIPT') {
    const docDateValue =
      docPayload.type === 'INVOICE'
        ? docPayload.data.invoiceDate
        : docPayload.data.quotationDate;
    const headerRow: CellValue[] = [
      textCell('#', STYLE_TABLE_HEADER),
      textCell('Description', STYLE_TABLE_HEADER),
    ];
    if (includeDateCol) {
      headerRow.push(textCell('Date', STYLE_TABLE_HEADER));
    }
    headerRow.push(
      textCell('Qty / Hrs', STYLE_TABLE_HEADER),
      textCell(`Unit Rate (${docCurrency})`, STYLE_TABLE_HEADER)
    );
    if (includeDiscCol) {
      headerRow.push(textCell(`Discount (${docCurrency})`, STYLE_TABLE_HEADER));
    }
    if (includeTaxCol) {
      headerRow.push(
        textCell('Tax Rate (%)', STYLE_TABLE_HEADER),
        textCell(`Tax Amount (${docCurrency})`, STYLE_TABLE_HEADER)
      );
    }
    if (includeAmtCol) {
      headerRow.push(textCell(`Line Total (${docCurrency})`, STYLE_TABLE_HEADER));
    }
    rows.push(headerRow);

    docPayload.data.lines.forEach((line, idx) => {
      const dataRow: CellValue[] = [
        numberCell(line.lineNumber || idx + 1, STYLE_DEFAULT),
        textCell(line.itemDescription),
      ];
      if (includeDateCol) {
        dataRow.push(textCell(docDateValue));
      }
      dataRow.push(
        numberCell(line.quantity, STYLE_NUMBER),
        numberCell(line.unitPrice, STYLE_CURRENCY)
      );
      if (includeDiscCol) {
        dataRow.push(numberCell(line.discountAmount, STYLE_CURRENCY));
      }
      if (includeTaxCol) {
        dataRow.push(
          numberCell(line.taxRate, STYLE_PERCENT),
          numberCell(line.taxAmount, STYLE_CURRENCY)
        );
      }
      if (includeAmtCol) {
        dataRow.push(numberCell(line.lineTotal, STYLE_CURRENCY));
      }
      rows.push(dataRow);
    });

    rows.push([]);

    // Financial Summary (exact stored values; no independent recalculation)
    rows.push([
      emptyCell(),
      emptyCell(),
      emptyCell(),
      emptyCell(),
      emptyCell(),
      textCell('Financial Summary', STYLE_SECTION),
      emptyCell(STYLE_SECTION),
      emptyCell(STYLE_SECTION),
    ]);
    rows.push([
      emptyCell(),
      emptyCell(),
      emptyCell(),
      emptyCell(),
      emptyCell(),
      textCell('Subtotal', STYLE_LABEL_BOLD),
      emptyCell(),
      numberCell(docPayload.data.subtotal, STYLE_CURRENCY),
    ]);
    rows.push([
      emptyCell(),
      emptyCell(),
      emptyCell(),
      emptyCell(),
      emptyCell(),
      textCell('Discount Total', STYLE_LABEL_BOLD),
      emptyCell(),
      numberCell(docPayload.data.discountTotal, STYLE_CURRENCY),
    ]);
    rows.push([
      emptyCell(),
      emptyCell(),
      emptyCell(),
      emptyCell(),
      emptyCell(),
      textCell('Tax Total', STYLE_LABEL_BOLD),
      emptyCell(),
      numberCell(docPayload.data.taxTotal, STYLE_CURRENCY),
    ]);
    rows.push([
      emptyCell(),
      emptyCell(),
      emptyCell(),
      emptyCell(),
      emptyCell(),
      textCell(`Grand Total (${docCurrency})`, STYLE_LABEL_BOLD),
      emptyCell(),
      numberCell(docPayload.data.total, STYLE_CURRENCY_BOLD),
    ]);

    if (docPayload.type === 'INVOICE') {
      rows.push([
        emptyCell(),
        emptyCell(),
        emptyCell(),
        emptyCell(),
        emptyCell(),
        textCell('Amount Paid', STYLE_LABEL_BOLD),
        emptyCell(),
        numberCell(docPayload.data.amountPaid, STYLE_CURRENCY),
      ]);
      rows.push([
        emptyCell(),
        emptyCell(),
        emptyCell(),
        emptyCell(),
        emptyCell(),
        textCell(`Balance Due (${docCurrency})`, STYLE_LABEL_BOLD),
        emptyCell(),
        numberCell(docPayload.data.balanceDue, STYLE_CURRENCY_BOLD),
      ]);
    }
  } else {
    const receiptLines = Array.isArray(docPayload.data.lines) ? docPayload.data.lines : [];
    const showReceiptLedgerLines =
      receiptLines.length > 1 ||
      receiptLines.some((l) => l.lineType !== 'CUSTOMER_RECEIVABLE');

    if (showReceiptLedgerLines) {
      const lbl = (key: Parameters<typeof getDocumentLabel>[0]) => {
        const entry = getDocumentLabel(key, layout.language);
        return entry.secondary ? `${entry.primary} / ${entry.secondary}` : entry.primary;
      };
      rows.push([
        textCell(lbl('ledgerAllocations'), STYLE_SECTION),
        emptyCell(STYLE_SECTION),
        emptyCell(STYLE_SECTION),
        emptyCell(STYLE_SECTION),
      ]);
      rows.push([
        textCell(lbl('ledgerAccount'), STYLE_TABLE_HEADER),
        textCell(lbl('referenceNumber'), STYLE_TABLE_HEADER),
        textCell(lbl('narration'), STYLE_TABLE_HEADER),
        textCell(`${lbl('amount')} (${docCurrency})`, STYLE_TABLE_HEADER),
      ]);
      receiptLines.forEach((line) => {
        const ledgerLabel = line.ledgerCode
          ? `[${line.ledgerCode}] ${line.ledgerName}`
          : line.ledgerName;
        rows.push([
          textCell(ledgerLabel),
          textCell(line.referenceNumber || ''),
          textCell(line.description || ''),
          numberCell(line.amount, STYLE_CURRENCY),
        ]);
      });
      rows.push([]);
    }

    rows.push([
      textCell('#', STYLE_TABLE_HEADER),
      textCell('Invoice Number', STYLE_TABLE_HEADER),
      textCell(`Invoice Total (${docCurrency})`, STYLE_TABLE_HEADER),
      textCell(`Allocated Amount (${docCurrency})`, STYLE_TABLE_HEADER),
    ]);
    (Array.isArray(docPayload.data.allocations) ? docPayload.data.allocations : []).forEach((alloc, idx) => {
      rows.push([
        numberCell(idx + 1, STYLE_DEFAULT),
        textCell(alloc.invoiceNumber),
        numberCell(alloc.invoiceTotal, STYLE_CURRENCY),
        numberCell(alloc.allocatedAmount, STYLE_CURRENCY),
      ]);
    });
    rows.push([]);
    rows.push([
      textCell('Amount Received', STYLE_LABEL_BOLD),
      numberCell(docPayload.data.amount, STYLE_CURRENCY_BOLD),
    ]);
    rows.push([
      textCell('Allocated Total', STYLE_LABEL_BOLD),
      numberCell(docPayload.data.allocatedTotal, STYLE_CURRENCY),
    ]);
    rows.push([
      textCell('Unallocated Credit', STYLE_LABEL_BOLD),
      numberCell(docPayload.data.unallocatedAmount, STYLE_CURRENCY),
    ]);
  }

  // Bank Details (if enabled, configured in visual mode, and authorized; omits completely when OFF/unconfigured)
  const resolvedBankData = showBankDetails
    ? resolvePrintableBankDetails({
        document: docPayload,
        layout,
        companyBankDetails: context.companyBankDetails,
        bankAccount,
        isDraftPreview: context.isDraftPreview,
      })
    : null;
  const bankBlock = formatBankDetailsBlock(resolvedBankData, layout, 'EN');
  if (bankBlock) {
    rows.push([]);
    rows.push([textCell(bankBlock.heading, STYLE_SECTION), emptyCell(STYLE_SECTION)]);
    for (const row of bankBlock.rows) {
      rows.push([textCell(row.label, STYLE_LABEL_BOLD), textCell(row.value)]);
    }
  }

  // Notes & Terms
  const notesText = docPayload.data.notes;
  const termsText =
    (docPayload.type !== 'RECEIPT' ? docPayload.data.terms : null) || layout.defaultTermsText;
  if (notesText) {
    rows.push([]);
    rows.push([textCell('Notes', STYLE_LABEL_BOLD), textCell(notesText)]);
  }
  if (showTerms && termsText) {
    rows.push([textCell('Terms & Conditions', STYLE_LABEL_BOLD), textCell(termsText)]);
  }

  const sheetName =
    docPayload.type === 'QUOTATION'
      ? 'Quotation'
      : docPayload.type === 'INVOICE'
      ? 'Invoice'
      : 'Receipt';

  return {
    sheetName,
    rows,
    colWidths: docPayload.type === 'RECEIPT' ? [10, 42, 22, 22] : computedColWidths,
    currencyFormatCode,
  };
}

/**
 * Generates a valid binary `.xlsx` file (Uint8Array) using pure OOXML SpreadsheetML.
 */
export function generateXlsxBytes(context: DocumentExportContext): Uint8Array {
  const { sheetName, rows, colWidths, currencyFormatCode } = buildDocumentSpreadsheetRows(context);
  const enc = new TextEncoder();

  const contentTypesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
    `</Types>`;

  const rootRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`;

  const workbookXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets><sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/></sheets>` +
    `</workbook>`;

  const workbookRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
    `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `</Relationships>`;

  const stylesXml = buildStylesXml(currencyFormatCode);
  const sheetXml = buildWorksheetXml(rows, colWidths);

  return createZipArchive([
    { name: '[Content_Types].xml', data: enc.encode(contentTypesXml) },
    { name: '_rels/.rels', data: enc.encode(rootRelsXml) },
    { name: 'xl/workbook.xml', data: enc.encode(workbookXml) },
    { name: 'xl/_rels/workbook.xml.rels', data: enc.encode(workbookRelsXml) },
    { name: 'xl/styles.xml', data: enc.encode(stylesXml) },
    { name: 'xl/worksheets/sheet1.xml', data: enc.encode(sheetXml) },
  ]);
}

export function generateXlsxBlob(context: DocumentExportContext): Blob {
  const bytes = generateXlsxBytes(context);
  return new Blob([bytes.buffer as ArrayBuffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
}

export interface PaymentVoucherXlsxContext {
  voucher: PaymentVoucherItem;
  companyProfile?: CompanyProfile | null;
  layoutOverride?: DocumentPrintLayoutConfig;
}

/**
 * Generates structured spreadsheet rows for a Payment Voucher (single or multi-ledger)
 * using exact stored figures and bilingual headings matching saved print settings.
 */
export function buildPaymentVoucherSpreadsheetRows(context: PaymentVoucherXlsxContext): {
  sheetName: string;
  rows: CellValue[][];
  colWidths: number[];
  currencyFormatCode: string;
} {
  const { voucher: pv, companyProfile, layoutOverride } = context;
  const layout = resolveEffectivePrintLayout('PAYMENT_VOUCHER', companyProfile, layoutOverride);
  const docCurrency = normalizeCurrencyCode(
    pv.currency || companyProfile?.currency,
    companyProfile?.currency || 'INR'
  );
  const currencyMeta = getCurrencyMeta(docCurrency);
  const currencyDecimals =
    typeof companyProfile?.roundingPrecision === 'number'
      ? companyProfile.roundingPrecision
      : currencyMeta.defaultDecimals;
  const currencyFormatCode = buildExcelCurrencyFormatCode(
    docCurrency,
    layout.currencyDisplayMode ?? 'symbol',
    currencyDecimals
  );

  const lbl = (key: Parameters<typeof getDocumentLabel>[0]) => {
    const entry = getDocumentLabel(key, layout.language);
    return entry.secondary ? `${entry.primary} / ${entry.secondary}` : entry.primary;
  };

  const rows: CellValue[][] = [];
  rows.push([textCell(lbl('paymentVoucher'), STYLE_TITLE), emptyCell(), emptyCell(), emptyCell()]);
  rows.push([]);
  rows.push([textCell(lbl('voucherNumber'), STYLE_LABEL_BOLD), textCell(pv.voucherNumber)]);
  rows.push([textCell(lbl('voucherDate'), STYLE_LABEL_BOLD), textCell(pv.voucherDate)]);
  rows.push([
    textCell(lbl('category'), STYLE_LABEL_BOLD),
    textCell(PAYMENT_VOUCHER_CATEGORY_LABELS[pv.category] || pv.category),
  ]);
  if (pv.payeeName) {
    rows.push([textCell(lbl('paidTo'), STYLE_LABEL_BOLD), textCell(pv.payeeName)]);
  } else {
    const paidToLabel = pv.paidToLedgerCode
      ? `[${pv.paidToLedgerCode}] ${pv.paidToLedgerName}`
      : pv.paidToLedgerName;
    rows.push([textCell(lbl('paidTo'), STYLE_LABEL_BOLD), textCell(paidToLabel)]);
  }
  rows.push([
    textCell(lbl('paymentFrom'), STYLE_LABEL_BOLD),
    textCell(
      [
        pv.bankAccountName,
        pv.paymentFromLedgerCode
          ? `[${pv.paymentFromLedgerCode}] ${pv.paymentFromLedgerName}`
          : pv.paymentFromLedgerName,
      ]
        .filter(Boolean)
        .join(' | ')
    ),
  ]);
  rows.push([textCell(lbl('status'), STYLE_LABEL_BOLD), textCell(pv.status)]);
  rows.push([]);

  const pvLines = Array.isArray(pv.lines) ? pv.lines : [];
  if (pvLines.length > 1) {
    rows.push([
      textCell(lbl('ledgerAllocations'), STYLE_SECTION),
      emptyCell(STYLE_SECTION),
      emptyCell(STYLE_SECTION),
      emptyCell(STYLE_SECTION),
    ]);
    rows.push([
      textCell(lbl('ledgerAccount'), STYLE_TABLE_HEADER),
      textCell(lbl('referenceNumber'), STYLE_TABLE_HEADER),
      textCell(lbl('narration'), STYLE_TABLE_HEADER),
      textCell(`${lbl('amount')} (${docCurrency})`, STYLE_TABLE_HEADER),
    ]);
    pvLines.forEach((line) => {
      const ledgerLabel = line.ledgerCode
        ? `[${line.ledgerCode}] ${line.ledgerName}`
        : line.ledgerName;
      rows.push([
        textCell(ledgerLabel),
        textCell(line.referenceNumber || ''),
        textCell(line.description || ''),
        numberCell(line.amount, STYLE_CURRENCY),
      ]);
    });
    rows.push([]);
  }

  rows.push([
    textCell(`${lbl('total')} (${docCurrency})`, STYLE_LABEL_BOLD),
    emptyCell(),
    emptyCell(),
    numberCell(pv.amount, STYLE_CURRENCY_BOLD),
  ]);

  if (pv.narration) {
    rows.push([]);
    rows.push([textCell(lbl('narration'), STYLE_LABEL_BOLD), textCell(pv.narration)]);
  }

  return {
    sheetName: 'PaymentVoucher',
    rows,
    colWidths: [34, 20, 36, 22],
    currencyFormatCode,
  };
}

export function generatePaymentVoucherXlsxBytes(context: PaymentVoucherXlsxContext): Uint8Array {
  const { sheetName, rows, colWidths, currencyFormatCode } =
    buildPaymentVoucherSpreadsheetRows(context);
  const enc = new TextEncoder();

  const contentTypesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
    `</Types>`;

  const rootRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`;

  const workbookXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets><sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/></sheets>` +
    `</workbook>`;

  const workbookRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
    `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `</Relationships>`;

  const stylesXml = buildStylesXml(currencyFormatCode);
  const sheetXml = buildWorksheetXml(rows, colWidths);

  return createZipArchive([
    { name: '[Content_Types].xml', data: enc.encode(contentTypesXml) },
    { name: '_rels/.rels', data: enc.encode(rootRelsXml) },
    { name: 'xl/workbook.xml', data: enc.encode(workbookXml) },
    { name: 'xl/_rels/workbook.xml.rels', data: enc.encode(workbookRelsXml) },
    { name: 'xl/styles.xml', data: enc.encode(stylesXml) },
    { name: 'xl/worksheets/sheet1.xml', data: enc.encode(sheetXml) },
  ]);
}
