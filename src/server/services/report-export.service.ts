import PDFDocument from 'pdfkit';
import { prisma } from '../db/client.js';
import {
  AuditSeverity,
  AuthUser,
  JournalSourceModule,
  ReportExportFormat,
  ReportExportQueryParams,
  ReportExportType,
} from '../../shared/types.js';
import { buildCsvBuffer } from '../../shared/export/csv-builder.js';
import { buildReportXlsxBuffer, ReportXlsxSheet } from '../../shared/export/report-xlsx-builder.js';
import { AccountingReportService } from './accounting-report.service.js';
import { AuditService } from './audit.service.js';
import { EmployeeStatementService } from './employee-statement.service.js';
import { FinancialControlReportService } from './financial-control-report.service.js';
import { PermissionService } from './permission.service.js';
import { BranchScopePolicy } from '../security/branch-scope.policy.js';
import { isCanonicalUuid } from '../db/tx-safety.js';

export const MAX_REPORT_EXPORT_ROWS = 50_000;
export const MAX_PDF_REPORT_EXPORT_ROWS = 5_000;
export const REPORT_EXPORT_LIMIT_EXCEEDED_CODE = 'REPORT_EXPORT_ROW_LIMIT_EXCEEDED';

const TABULAR_PDF_HEADER_START_Y = 82;
const TABULAR_PDF_HEADER_HEIGHT = 22;
const TABULAR_PDF_FIRST_ROW_Y = TABULAR_PDF_HEADER_START_Y + TABULAR_PDF_HEADER_HEIGHT;
const TABULAR_PDF_ROW_HEIGHT = 16;
const TABULAR_PDF_SUMMARY_GAP = 4;
const TABULAR_PDF_FOOTER_RESERVE = 28;

const VALID_DAY_BOOK_SOURCE_MODULES = new Set<JournalSourceModule>([
  'MANUAL',
  'CONTRA',
  'INVOICE',
  'RECEIPT',
  'PAYMENT_VOUCHER',
  'EXPENSE_CLAIM',
  'PAYROLL',
  'FINAL_SETTLEMENT',
]);

export interface TabularReportExportModel {
  reportTitle: string;
  subtitle: string;
  baseFilename: string;
  companyName: string;
  headers: string[];
  rows: Array<Array<string | number | null>>;
  summaryRows?: Array<Array<string | number | null>>;
  extraSheets?: ReportXlsxSheet[];
}

export interface RenderedReportExport {
  buffer: Buffer;
  contentType: string;
  filename: string;
  rowCount: number;
}

function createExportError(message: string, statusCode: number, code: string): Error {
  const err = new Error(message);
  (err as { statusCode?: number; code?: string }).statusCode = statusCode;
  (err as { statusCode?: number; code?: string }).code = code;
  return err;
}

/**
 * Strictly sanitizes download filenames for Content-Disposition headers.
 * Strips path separators, quotes, CR/LF, and non-safe characters.
 */
export function sanitizeExportFilename(rawName: string, extension: string): string {
  const cleaned = String(rawName || 'report')
    .replace(/[\r\n"\\/:*?<>;|]/g, '_')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 96);
  const safeBase = cleaned || 'report';
  const safeExt = extension.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'bin';
  return `${safeBase}.${safeExt}`;
}

/**
 * Deterministically computes the exact page count for `renderTabularPdf()` before rendering.
 * Mirrors the exact header start position, fixed row height, bottom limit, summary section gap,
 * and page-break arithmetic used during drawing so `Page X of Y` footers can be stamped inline
 * without `bufferPages: true`.
 */
export function computeTabularPdfPageCount(
  rowCount: number,
  summaryRowCount: number,
  options: {
    startY?: number;
    bottomLimit: number;
    rowHeight?: number;
    summaryGap?: number;
  }
): number {
  const startY = options.startY ?? TABULAR_PDF_FIRST_ROW_Y;
  const rowHeight = options.rowHeight ?? TABULAR_PDF_ROW_HEIGHT;
  const summaryGap = options.summaryGap ?? TABULAR_PDF_SUMMARY_GAP;
  const bottomLimit = options.bottomLimit;

  let pageCount = 1;
  let y = startY;

  for (let i = 0; i < rowCount; i++) {
    if (y + rowHeight > bottomLimit) {
      pageCount++;
      y = startY;
    }
    y += rowHeight;
  }

  if (summaryRowCount > 0) {
    y += summaryGap;
    for (let i = 0; i < summaryRowCount; i++) {
      if (y + rowHeight > bottomLimit) {
        pageCount++;
        y = startY;
      }
      y += rowHeight;
    }
  }

  return pageCount;
}

async function renderTabularPdf(model: TabularReportExportModel): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      layout: 'landscape',
      margin: 36,
      bufferPages: false,
    });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const pageWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const colCount = Math.max(1, model.headers.length);
    const colWidth = pageWidth / colCount;
    const startX = doc.page.margins.left;
    const bottomLimit = doc.page.height - doc.page.margins.bottom - TABULAR_PDF_FOOTER_RESERVE;
    const summaryRows = model.summaryRows || [];
    const totalPages = computeTabularPdfPageCount(model.rows.length, summaryRows.length, {
      startY: TABULAR_PDF_FIRST_ROW_Y,
      bottomLimit,
      rowHeight: TABULAR_PDF_ROW_HEIGHT,
      summaryGap: TABULAR_PDF_SUMMARY_GAP,
    });
    const generatedAtUtc = new Date().toISOString().slice(0, 19).replace('T', ' ');
    let currentPage = 1;

    const drawFooter = (pageNumber: number) => {
      const savedBottomMargin = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      doc
        .font('Helvetica')
        .fontSize(7.5)
        .fillColor('#64748b')
        .text(
          `Generated ${generatedAtUtc} UTC  |  Page ${pageNumber} of ${totalPages}`,
          startX,
          doc.page.height - 26,
          { width: pageWidth, align: 'right', lineBreak: false }
        );
      doc.page.margins.bottom = savedBottomMargin;
    };

    const drawHeader = (pageNumber: number) => {
      doc.font('Helvetica-Bold').fontSize(13).fillColor('#0f172a').text(model.companyName, startX, 28);
      doc.font('Helvetica-Bold').fontSize(11).fillColor('#1e293b').text(model.reportTitle, startX, 46);
      doc.font('Helvetica').fontSize(8.5).fillColor('#475569').text(model.subtitle, startX, 61);
      doc
        .moveTo(startX, 75)
        .lineTo(startX + pageWidth, 75)
        .strokeColor('#cbd5e1')
        .lineWidth(0.75)
        .stroke();

      const headerY = TABULAR_PDF_HEADER_START_Y;
      doc.rect(startX, headerY, pageWidth, 18).fill('#f1f5f9');
      doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#0f172a');
      model.headers.forEach((h, idx) => {
        doc.text(String(h), startX + idx * colWidth + 3, headerY + 5, {
          width: colWidth - 6,
          ellipsis: true,
          lineBreak: false,
        });
      });

      drawFooter(pageNumber);
      return headerY + TABULAR_PDF_HEADER_HEIGHT;
    };

    let y = drawHeader(currentPage);

    const drawRow = (cells: Array<string | number | null>, isSummary = false) => {
      const rowHeight = TABULAR_PDF_ROW_HEIGHT;
      if (y + rowHeight > bottomLimit) {
        doc.addPage();
        currentPage++;
        y = drawHeader(currentPage);
      }
      if (isSummary) {
        doc.rect(startX, y - 2, pageWidth, rowHeight).fill('#f8fafc');
        doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#0f172a');
      } else {
        doc.font('Helvetica').fontSize(7.5).fillColor('#334155');
      }
      cells.forEach((cell, idx) => {
        const text = cell === null || cell === undefined ? '' : String(cell);
        doc.text(text, startX + idx * colWidth + 3, y + 2, {
          width: colWidth - 6,
          ellipsis: true,
          lineBreak: false,
        });
      });
      doc
        .moveTo(startX, y + rowHeight - 2)
        .lineTo(startX + pageWidth, y + rowHeight - 2)
        .strokeColor('#e2e8f0')
        .lineWidth(0.4)
        .stroke();
      y += rowHeight;
    };

    for (const row of model.rows) {
      drawRow(row, false);
    }

    if (summaryRows.length > 0) {
      y += TABULAR_PDF_SUMMARY_GAP;
      for (const sRow of summaryRows) {
        drawRow(sRow, true);
      }
    }

    doc.end();
  });
}

async function resolveCompanyName(companyId: string): Promise<string> {
  if (typeof prisma.company?.findUnique === 'function') {
    const company = await prisma.company.findUnique({
      where: { id: companyId },
      select: { name: true },
    });
    if (company?.name) return company.name;
  }
  return 'CoreERP Company';
}

export class ReportExportService {
  /**
   * Authoritative, strictly read-only, tenant-scoped report export engine.
   * Re-hydrates data from server services, enforces RBAC and anti-truncation HTTP 413 cap,
   * and renders PDF, XLSX, or formula-safe CSV.
   */
  static async exportReport(
    actor: AuthUser,
    reportType: ReportExportType,
    query: ReportExportQueryParams
  ): Promise<RenderedReportExport> {
    const format: ReportExportFormat = query.format || 'pdf';
    if (format !== 'pdf' && format !== 'xlsx' && format !== 'csv') {
      throw createExportError(
        `Invalid export format "${String(format)}". Supported formats: pdf, xlsx, csv.`,
        400,
        'INVALID_EXPORT_FORMAT'
      );
    }

    const maxRows =
      format === 'pdf' ? MAX_PDF_REPORT_EXPORT_ROWS : MAX_REPORT_EXPORT_ROWS;

    const model = await this.hydrateReportModel(actor, reportType, query, format, maxRows);

    if (format === 'pdf') {
      if (model.rows.length > MAX_PDF_REPORT_EXPORT_ROWS) {
        throw createExportError(
          `PDF export contains ${model.rows.length.toLocaleString()} rows, exceeding the maximum PDF limit of ${MAX_PDF_REPORT_EXPORT_ROWS.toLocaleString()} rows. Narrow the date range or filters, or export as CSV or XLSX (supports up to ${MAX_REPORT_EXPORT_ROWS.toLocaleString()} rows).`,
          413,
          REPORT_EXPORT_LIMIT_EXCEEDED_CODE
        );
      }
    } else {
      const totalRows =
        model.rows.length +
        (model.extraSheets?.reduce((acc, s) => acc + s.rows.length, 0) || 0);

      if (totalRows > MAX_REPORT_EXPORT_ROWS) {
        throw createExportError(
          `Export contains ${totalRows.toLocaleString()} rows, exceeding the maximum allowed limit of ${MAX_REPORT_EXPORT_ROWS.toLocaleString()} rows. Narrow the date range or filters to export without truncation.`,
          413,
          REPORT_EXPORT_LIMIT_EXCEEDED_CODE
        );
      }
    }

    const filename = sanitizeExportFilename(model.baseFilename, format);

    if (format === 'csv') {
      const combinedRows = model.summaryRows
        ? [...model.rows, ...model.summaryRows]
        : model.rows;
      const buffer = buildCsvBuffer(model.headers, combinedRows);
      return {
        buffer,
        contentType: 'text/csv; charset=utf-8',
        filename,
        rowCount: model.rows.length,
      };
    }

    if (format === 'xlsx') {
      const sheets: ReportXlsxSheet[] = [
        {
          name: model.reportTitle.slice(0, 31),
          title: `${model.companyName} — ${model.reportTitle}`,
          subtitle: model.subtitle,
          headers: model.headers,
          rows: model.rows,
          summaryRows: model.summaryRows,
        },
        ...(model.extraSheets || []),
      ];
      const buffer = buildReportXlsxBuffer(sheets);
      return {
        buffer,
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        filename,
        rowCount: model.rows.length,
      };
    }

    const buffer = await renderTabularPdf(model);
    return {
      buffer,
      contentType: 'application/pdf',
      filename,
      rowCount: model.rows.length,
    };
  }

  private static async requirePermission(
    actor: AuthUser,
    module: 'ACCOUNTING' | 'AUDIT_LOG' | 'EMPLOYEE',
    action: 'VIEW'
  ): Promise<void> {
    if (actor.role === 'SUPER_ADMIN') return;
    const allowed = await PermissionService.hasPermission(
      actor.companyId,
      actor.role,
      module,
      action
    );
    if (!allowed) {
      throw createExportError(
        `Forbidden: ${module}:${action} permission is required to export this report.`,
        403,
        'FORBIDDEN_PERMISSION_DENIED'
      );
    }
  }

  private static async hydrateReportModel(
    actor: AuthUser,
    reportType: ReportExportType,
    query: ReportExportQueryParams,
    format: ReportExportFormat,
    maxRows: number
  ): Promise<TabularReportExportModel> {
    const companyId = actor.companyId;

    // Fail-closed RBAC check BEFORE any database read (including company metadata)
    if (reportType === 'audit-trail') {
      await this.requirePermission(actor, 'AUDIT_LOG', 'VIEW');
    } else if (reportType !== 'employee-statement') {
      await this.requirePermission(actor, 'ACCOUNTING', 'VIEW');
    }

    const companyName = await resolveCompanyName(companyId);

    switch (reportType) {
      case 'trial-balance': {
        await this.requirePermission(actor, 'ACCOUNTING', 'VIEW');
        const report = await AccountingReportService.getTrialBalance(companyId, {
          fromDate: query.fromDate,
          toDate: query.toDate,
        });
        return {
          reportTitle: 'Trial Balance',
          subtitle: `Period: ${report.fromDate} to ${report.toDate} | Currency: ${report.currency || 'USD'} | Balanced: ${report.isBalanced ? 'YES' : 'NO'}`,
          baseFilename: `trial-balance_${report.fromDate}_to_${report.toDate}`,
          companyName,
          headers: [
            'Code',
            'Ledger',
            'Group',
            'Type',
            'Opening Dr',
            'Opening Cr',
            'Period Dr',
            'Period Cr',
            'Closing Dr',
            'Closing Cr',
          ],
          rows: report.rows.map((r) => [
            r.code || '',
            r.name,
            r.groupName,
            r.rootType,
            r.openingDebit,
            r.openingCredit,
            r.periodDebit,
            r.periodCredit,
            r.closingDebit,
            r.closingCredit,
          ]),
          summaryRows: [
            [
              '',
              'TOTALS',
              '',
              '',
              report.totalOpeningDebit || '0.0000',
              report.totalOpeningCredit || '0.0000',
              report.totalPeriodDebit || '0.0000',
              report.totalPeriodCredit || '0.0000',
              report.totalClosingDebit || '0.0000',
              report.totalClosingCredit || '0.0000',
            ],
          ],
        };
      }

      case 'profit-and-loss': {
        await this.requirePermission(actor, 'ACCOUNTING', 'VIEW');
        const report = await AccountingReportService.getProfitAndLoss(companyId, {
          fromDate: query.fromDate,
          toDate: query.toDate,
        });
        const rows: Array<Array<string | number | null>> = [];
        for (const grp of report.incomeGroups) {
          for (const inc of grp.ledgers) {
            rows.push(['INCOME', inc.code || '', inc.name, grp.groupName, inc.amount]);
          }
        }
        for (const grp of report.expenseGroups) {
          for (const exp of grp.ledgers) {
            rows.push(['EXPENSE', exp.code || '', exp.name, grp.groupName, exp.amount]);
          }
        }
        return {
          reportTitle: 'Profit & Loss Statement',
          subtitle: `Period: ${report.fromDate} to ${report.toDate} | Currency: ${report.currency || 'USD'}`,
          baseFilename: `profit-and-loss_${report.fromDate}_to_${report.toDate}`,
          companyName,
          headers: ['Section', 'Code', 'Ledger', 'Group', 'Period Amount'],
          rows,
          summaryRows: [
            ['SUMMARY', '', 'Total Income', '', report.totalIncome],
            ['SUMMARY', '', 'Total Expenses', '', report.totalExpense],
            ['SUMMARY', '', `Net ${report.isProfitable ? 'Profit' : 'Loss'}`, '', report.netProfit],
          ],
        };
      }

      case 'balance-sheet': {
        await this.requirePermission(actor, 'ACCOUNTING', 'VIEW');
        const report = await AccountingReportService.getBalanceSheet(companyId, {
          asOfDate: query.asOfDate,
        });
        const rows: Array<Array<string | number | null>> = [];
        for (const grp of report.assetGroups) {
          for (const a of grp.ledgers) {
            rows.push(['ASSET', a.code || '', a.name, grp.groupName, a.amount]);
          }
        }
        for (const grp of report.liabilityGroups) {
          for (const l of grp.ledgers) {
            rows.push(['LIABILITY', l.code || '', l.name, grp.groupName, l.amount]);
          }
        }
        for (const grp of report.equityGroups) {
          for (const eq of grp.ledgers) {
            rows.push(['EQUITY', eq.code || '', eq.name, grp.groupName, eq.amount]);
          }
        }
        return {
          reportTitle: 'Balance Sheet',
          subtitle: `As Of: ${report.asOfDate} | Currency: ${report.currency || 'USD'} | Balanced: ${report.isBalanced ? 'YES' : 'NO'}`,
          baseFilename: `balance-sheet_${report.asOfDate}`,
          companyName,
          headers: ['Section', 'Code', 'Ledger', 'Group', 'Balance'],
          rows,
          summaryRows: [
            ['SUMMARY', '', 'Total Assets', '', report.totalAssets],
            ['SUMMARY', '', 'Total Liabilities', '', report.totalLiabilities],
            ['SUMMARY', '', 'Total Equity (incl. Net Profit)', '', report.totalEquity],
            ['SUMMARY', '', 'Total Liabilities + Equity', '', report.totalLiabilitiesAndEquity],
          ],
        };
      }

      case 'ledger-statement': {
        await this.requirePermission(actor, 'ACCOUNTING', 'VIEW');
        if (!query.ledgerId || !isCanonicalUuid(query.ledgerId)) {
          throw createExportError('Valid ledgerId (UUID) is required for Ledger Statement export.', 400, 'INVALID_LEDGER_ID');
        }
        const report = await AccountingReportService.getLedgerStatement(companyId, query.ledgerId, {
          fromDate: query.fromDate,
          toDate: query.toDate,
        });
        return {
          reportTitle: `Ledger Statement — ${report.ledger.name}`,
          subtitle: `Code: ${report.ledger.code || '-'} | Period: ${report.fromDate} to ${report.toDate} | Opening: ${report.openingBalance} ${report.openingBalanceType}`,
          baseFilename: `ledger-statement_${report.ledger.code || report.ledger.id}_${report.fromDate}`,
          companyName,
          headers: ['Date', 'Voucher', 'Reference', 'Narration', 'Debit', 'Credit', 'Running Balance', 'Type'],
          rows: report.lines.map((l) => [
            l.entryDate,
            l.voucherNumber,
            l.reference || '',
            l.narration,
            l.debit,
            l.credit,
            l.runningBalance,
            l.runningBalanceType,
          ]),
          summaryRows: [
            [
              '',
              'CLOSING',
              '',
              'Period Totals & Closing Balance',
              report.totalDebit,
              report.totalCredit,
              report.closingBalance,
              report.closingBalanceType,
            ],
          ],
        };
      }

      case 'cash-book':
      case 'bank-book': {
        await this.requirePermission(actor, 'ACCOUNTING', 'VIEW');
        if (query.ledgerId && !isCanonicalUuid(query.ledgerId)) {
          throw createExportError('Valid ledgerId (UUID) is required.', 400, 'INVALID_LEDGER_ID');
        }
        const report =
          reportType === 'cash-book'
            ? await AccountingReportService.getCashBook(companyId, {
                ledgerId: query.ledgerId,
                fromDate: query.fromDate,
                toDate: query.toDate,
              })
            : await AccountingReportService.getBankBook(companyId, {
                ledgerId: query.ledgerId,
                fromDate: query.fromDate,
                toDate: query.toDate,
              });
        const label = reportType === 'cash-book' ? 'Cash Book' : 'Bank Book';
        return {
          reportTitle: `${label} — ${report.ledger?.name || 'All'}`,
          subtitle: `Period: ${report.fromDate} to ${report.toDate} | Opening: ${report.openingBalance} ${report.openingBalanceType}`,
          baseFilename: `${reportType}_${report.fromDate}_to_${report.toDate}`,
          companyName,
          headers: ['Date', 'Voucher', 'Counterparty', 'Reference', 'Narration', 'Receipt (Dr)', 'Payment (Cr)', 'Balance'],
          rows: report.lines.map((l) => [
            l.entryDate,
            l.voucherNumber,
            l.counterpartyAccount,
            l.reference || '',
            l.narration,
            l.debit,
            l.credit,
            `${l.runningBalance} ${l.runningBalanceType}`,
          ]),
          summaryRows: [
            [
              '',
              'TOTALS',
              '',
              '',
              'Closing Balance',
              report.totalDebit,
              report.totalCredit,
              `${report.closingBalance} ${report.closingBalanceType}`,
            ],
          ],
        };
      }

      case 'day-book': {
        await this.requirePermission(actor, 'ACCOUNTING', 'VIEW');
        const rawSourceModule =
          typeof query.sourceModule === 'string' && query.sourceModule.trim()
            ? query.sourceModule.trim()
            : undefined;
        let sourceModule: JournalSourceModule | undefined;
        if (rawSourceModule && rawSourceModule !== 'ALL') {
          if (!VALID_DAY_BOOK_SOURCE_MODULES.has(rawSourceModule as JournalSourceModule)) {
            throw createExportError(
              `Invalid sourceModule filter "${rawSourceModule}".`,
              400,
              'VALIDATION_ERROR'
            );
          }
          sourceModule = rawSourceModule as JournalSourceModule;
        }
        const report = await FinancialControlReportService.getDayBookForExport(
          companyId,
          {
            fromDate: query.fromDate,
            toDate: query.toDate,
            sourceModule,
          },
          { maxRows }
        );
        const rows: Array<Array<string | number | null>> = [];
        for (const entry of report.entries) {
          for (const line of entry.lines) {
            rows.push([
              entry.entryDate,
              entry.voucherNumber,
              entry.sourceModule,
              entry.status,
              line.ledgerCode || '',
              line.ledgerName,
              line.description || entry.narration,
              line.debit,
              line.credit,
            ]);
          }
        }
        return {
          reportTitle: 'Day Book',
          subtitle: `Period: ${report.fromDate} to ${report.toDate} | Module: ${report.sourceModule} | Entries: ${report.entryCount} | Currency: ${report.currency}`,
          baseFilename: `day-book_${report.fromDate}_to_${report.toDate}`,
          companyName,
          headers: ['Date', 'Voucher', 'Module', 'Status', 'Code', 'Ledger', 'Narration', 'Debit', 'Credit'],
          rows,
          summaryRows: [
            ['', 'TOTALS', '', '', '', `${report.entryCount} entries / ${report.lineCount} lines`, '', report.totalDebit, report.totalCredit],
          ],
        };
      }

      case 'receivables-aging': {
        await this.requirePermission(actor, 'ACCOUNTING', 'VIEW');
        const report = await FinancialControlReportService.getCustomerReceivablesAging(companyId, {
          asOfDate: query.asOfDate,
        });
        return {
          reportTitle: 'Customer Receivables & Aging',
          subtitle: `As Of: ${report.asOfDate} | Currency: ${report.currency} | AR GL: ${report.glReconciliation.arGlBalance} | Variance: ${report.glReconciliation.variance}`,
          baseFilename: `receivables-aging_${report.asOfDate}`,
          companyName,
          headers: ['Customer Code', 'Customer', 'Invoices', 'Current', '1-30 Days', '31-60 Days', '61-90 Days', '90+ Days', 'Unallocated', 'Net Receivable'],
          rows: report.customers.map((c) => [
            c.customerCode || '',
            c.customerName,
            c.invoiceCount,
            c.buckets.current,
            c.buckets.days1To30,
            c.buckets.days31To60,
            c.buckets.days61To90,
            c.buckets.days90Plus,
            c.unallocatedCredits,
            c.netReceivable,
          ]),
          summaryRows: [
            [
              '',
              'TOTALS',
              report.customers.reduce((acc, c) => acc + c.invoiceCount, 0),
              report.totals.current,
              report.totals.days1To30,
              report.totals.days31To60,
              report.totals.days61To90,
              report.totals.days90Plus,
              report.totals.totalUnallocatedCredits,
              report.totals.totalNetReceivable,
            ],
          ],
        };
      }

      case 'supplier-payables': {
        await this.requirePermission(actor, 'ACCOUNTING', 'VIEW');
        const report = await FinancialControlReportService.getSupplierPayables(companyId, {
          asOfDate: query.asOfDate,
        });
        const rows: Array<Array<string | number | null>> = [];
        for (const p of report.payableLedgers) {
          rows.push([
            'PAYABLE',
            p.code || '',
            p.name,
            p.paymentClassification || '',
            p.openingBalance,
            p.periodDebit,
            p.periodCredit,
            `${p.closingBalance} ${p.closingBalanceType}`,
            p.netAmount,
            p.lastActivityDate || '',
          ]);
        }
        for (const a of report.vendorAdvanceLedgers) {
          rows.push([
            'VENDOR_ADVANCE',
            a.code || '',
            a.name,
            a.paymentClassification || '',
            a.openingBalance,
            a.periodDebit,
            a.periodCredit,
            `${a.closingBalance} ${a.closingBalanceType}`,
            a.netAmount,
            a.lastActivityDate || '',
          ]);
        }
        return {
          reportTitle: 'Supplier Payables & Vendor Advances',
          subtitle: `As Of: ${report.asOfDate} | Currency: ${report.currency} | Basis: GL-backed (no invoice-level supplier aging)`,
          baseFilename: `supplier-payables_${report.asOfDate}`,
          companyName,
          headers: ['Section', 'Code', 'Ledger', 'Classification', 'Opening', 'Total Dr', 'Total Cr', 'Closing', 'Net Amount', 'Last Activity'],
          rows,
          summaryRows: [
            ['SUMMARY', '', 'Total Supplier Payables', '', '', '', '', '', report.totalSupplierPayables, ''],
            ['SUMMARY', '', 'Less: Vendor Advances', '', '', '', '', '', report.totalVendorAdvances, ''],
            ['SUMMARY', '', 'Net Payable Position', '', '', '', '', '', report.netPayablePosition, ''],
          ],
        };
      }

      case 'sales-tax-summary': {
        await this.requirePermission(actor, 'ACCOUNTING', 'VIEW');
        const report = await FinancialControlReportService.getSalesTaxSummary(companyId, {
          fromDate: query.fromDate,
          toDate: query.toDate,
        });
        return {
          reportTitle: 'Sales & Output-Tax Summary',
          subtitle: `Period: ${report.fromDate} to ${report.toDate} | Invoices: ${report.invoiceCount} | Currency: ${report.currency} | Tax GL Variance: ${report.glReconciliation.outputTaxVariance}`,
          baseFilename: `sales-tax-summary_${report.fromDate}_to_${report.toDate}`,
          companyName,
          headers: ['Invoice #', 'Date', 'Customer', 'Status', 'Taxable Sales', 'Discount', 'Output Tax', 'Gross Total'],
          rows: report.invoices.map((i) => [
            i.invoiceNumber,
            i.invoiceDate,
            i.customerName,
            i.status,
            i.taxableSubtotal,
            i.discountAmount,
            i.taxAmount,
            i.total,
          ]),
          summaryRows: [
            [
              'TOTALS',
              '',
              `${report.invoiceCount} invoice(s)`,
              '',
              report.totalTaxableSales,
              report.totalDiscount,
              report.totalOutputTax,
              report.totalGrossSales,
            ],
          ],
          extraSheets: [
            {
              name: 'By Tax Rate',
              title: 'Tax Rate Breakdown',
              headers: ['Tax Rate (%)', 'Line Count', 'Taxable Amount', 'Tax Amount', 'Gross Amount'],
              rows: report.byTaxRate.map((r) => [
                r.taxRate,
                r.lineCount,
                r.taxableAmount,
                r.taxAmount,
                r.grossAmount,
              ]),
            },
          ],
        };
      }

      case 'financial-integrity': {
        await this.requirePermission(actor, 'ACCOUNTING', 'VIEW');
        const report = await FinancialControlReportService.getFinancialIntegrityDiagnostics(
          companyId,
          { asOfDate: query.asOfDate }
        );
        return {
          reportTitle: 'Financial Integrity Diagnostics (Read-Only)',
          subtitle: `As Of: ${report.asOfDate} | Overall Status: ${report.overallStatus} | Read-Only (No Auto-Repair)`,
          baseFilename: `financial-integrity_${report.asOfDate}`,
          companyName,
          headers: ['Check Code', 'Title', 'Status', 'Findings Count', 'Summary'],
          rows: report.checks.map((c) => [c.code, c.title, c.status, c.count, c.summary]),
        };
      }

      case 'audit-trail': {
        await this.requirePermission(actor, 'AUDIT_LOG', 'VIEW');
        if (query.userId && !isCanonicalUuid(query.userId)) {
          throw createExportError('userId filter must be a valid UUID.', 400, 'INVALID_USER_ID');
        }
        // Check totalCount first via limit:1 to enforce HTTP 413 anti-truncation cap cleanly
        const probe = await AuditService.queryCompanyAuditLogs(companyId, {
          fromDate: query.fromDate,
          toDate: query.toDate,
          action: query.action,
          entity: query.entity,
          severity: query.severity as AuditSeverity | undefined,
          userId: query.userId,
          correlationId: query.correlationId,
          limit: 1,
          offset: 0,
        });
        if (probe.totalCount > maxRows) {
          const message =
            format === 'pdf'
              ? `PDF audit trail export contains ${probe.totalCount.toLocaleString()} records, exceeding the maximum PDF limit of ${MAX_PDF_REPORT_EXPORT_ROWS.toLocaleString()} rows. Narrow the filters, or export as CSV or XLSX (supports up to ${MAX_REPORT_EXPORT_ROWS.toLocaleString()} rows).`
              : `Audit trail export contains ${probe.totalCount.toLocaleString()} records, exceeding the maximum allowed limit of ${MAX_REPORT_EXPORT_ROWS.toLocaleString()} rows. Narrow the filters to export without truncation.`;
          throw createExportError(message, 413, REPORT_EXPORT_LIMIT_EXCEEDED_CODE);
        }
        // Fetch all matching records in pages of 200
        const allLogs: any[] = [];
        let offset = 0;
        while (offset < probe.totalCount) {
          const page = await AuditService.queryCompanyAuditLogs(companyId, {
            fromDate: query.fromDate,
            toDate: query.toDate,
            action: query.action,
            entity: query.entity,
            severity: query.severity as AuditSeverity | undefined,
            userId: query.userId,
            correlationId: query.correlationId,
            limit: 200,
            offset,
          });
          if (!page.logs.length) break;
          allLogs.push(...page.logs);
          offset += page.logs.length;
        }
        return {
          reportTitle: 'Audit Trail Export',
          subtitle: `Records: ${allLogs.length} | Date Filter: ${query.fromDate || 'Any'} to ${query.toDate || 'Any'}`,
          baseFilename: `audit-trail_${query.fromDate || 'all'}_to_${query.toDate || 'latest'}`,
          companyName,
          headers: ['Timestamp (UTC)', 'Severity', 'Action', 'Entity', 'Entity ID', 'Actor', 'Role', 'Correlation ID', 'Details'],
          rows: allLogs.map((log) => [
            log.createdAt instanceof Date ? log.createdAt.toISOString() : String(log.createdAt || ''),
            log.severity || 'INFO',
            log.action || '',
            log.entity || '',
            log.entityId || '',
            log.user?.fullName || log.user?.email || 'System',
            log.user?.role || '',
            log.correlationId || '',
            log.details || '',
          ]),
        };
      }

      case 'employee-statement': {
        const actorUserId = actor.id || actor.userId;
        const targetEmployeeId = query.employeeId?.trim();
        let report;
        if (!targetEmployeeId || targetEmployeeId === 'self') {
          report = await EmployeeStatementService.getSelfEmployeeStatement(
            companyId,
            actorUserId,
            { fromDate: query.fromDate, toDate: query.toDate }
          );
        } else {
          if (!isCanonicalUuid(targetEmployeeId)) {
            throw createExportError('Valid employeeId (UUID) is required.', 400, 'INVALID_EMPLOYEE_ID');
          }
          if (actor.role === 'BRANCH_ADMIN') {
            throw createExportError(
              'Forbidden: Branch Admins cannot export employee account statements by employeeId. Use self export for your own linked account.',
              403,
              'FORBIDDEN_PERMISSION_DENIED'
            );
          }
          // DEF-01: EMPLOYEE role is strictly self-only; default EMPLOYEE:VIEW must never
          // grant cross-employee export access. Non-EMPLOYEE roles retain SUPER_ADMIN and
          // PermissionService checks (respecting explicit DB RolePermission overrides).
          const canViewAnyEmployee =
            actor.role !== 'EMPLOYEE' &&
            (actor.role === 'SUPER_ADMIN' ||
              (await PermissionService.hasPermission(companyId, actor.role, 'EMPLOYEE', 'VIEW')));
          if (!canViewAnyEmployee) {
            const selfEmp = actorUserId
              ? await prisma.employee.findFirst({
                  where: { companyId, userId: actorUserId },
                  select: { id: true },
                })
              : null;
            if (!selfEmp || selfEmp.id !== targetEmployeeId) {
              throw createExportError(
                'Forbidden: You are only authorized to export your own employee account statement.',
                403,
                'FORBIDDEN_PERMISSION_DENIED'
              );
            }
          } else if (!BranchScopePolicy.getActorBranchContext(actor).isCompanyWide) {
            BranchScopePolicy.resolveReadScope(actor);
            const targetEmp = await prisma.employee.findFirst({
              where: { id: targetEmployeeId, companyId },
              select: { id: true, userId: true, branchId: true },
            });
            if (targetEmp && targetEmp.userId !== actorUserId) {
              BranchScopePolicy.assertCanAccessRecordBranch(actor, targetEmp.branchId, {
                action: 'READ',
                resourceName: 'employee account statement export',
              });
            }
          }
          report = await EmployeeStatementService.getEmployeeStatement(
            companyId,
            targetEmployeeId,
            { fromDate: query.fromDate, toDate: query.toDate },
            actor
          );
        }
        return {
          reportTitle: `Employee Account Statement — ${report.employee.fullName} (${report.employee.employeeCode})`,
          subtitle: `Ledger: ${report.ledger.code || ''} ${report.ledger.name} | Period: ${report.fromDate} to ${report.toDate} | Currency: ${report.ledger.currency}`,
          baseFilename: `employee-statement_${report.employee.employeeCode}_${report.fromDate}`,
          companyName,
          headers: ['Date', 'Voucher', 'Source', 'Narration', 'Debit', 'Credit', 'Running Balance', 'Type'],
          rows: report.lines.map((l) => [
            l.entryDate,
            l.voucherNumber,
            l.sourceLabel,
            l.narration,
            l.debit,
            l.credit,
            l.runningBalance,
            l.runningBalanceType,
          ]),
          summaryRows: [
            [
              '',
              'CLOSING',
              '',
              `Opening: ${report.openingBalance} ${report.openingBalanceType} | Closing Balance`,
              report.totalDebits,
              report.totalCredits,
              report.closingBalance,
              report.closingBalanceType,
            ],
          ],
        };
      }

      default:
        throw createExportError(
          `Unsupported report export type "${String(reportType)}".`,
          400,
          'INVALID_REPORT_TYPE'
        );
    }
  }
}
