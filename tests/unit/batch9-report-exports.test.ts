import { describe, it, expect, vi, beforeEach } from 'vitest';
import { inflateRawSync, inflateSync } from 'node:zlib';
import PDFDocument from 'pdfkit';
import {
  neutralizeFormulaCell,
  escapeCsvCell,
  buildCsvString,
  buildCsvBuffer,
} from '../../src/shared/export/csv-builder.js';
import { buildReportXlsxBuffer } from '../../src/shared/export/report-xlsx-builder.js';
import {
  ReportExportService,
  MAX_REPORT_EXPORT_ROWS,
  MAX_PDF_REPORT_EXPORT_ROWS,
  REPORT_EXPORT_LIMIT_EXCEEDED_CODE,
  computeTabularPdfPageCount,
  sanitizeExportFilename,
} from '../../src/server/services/report-export.service.js';
import { AccountingReportService } from '../../src/server/services/accounting-report.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { EmployeeStatementService } from '../../src/server/services/employee-statement.service.js';
import { FinancialControlReportService } from '../../src/server/services/financial-control-report.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import { prisma } from '../../src/server/db/client.js';
import type {
  AuthUser,
  EmployeeAccountStatementReport,
  ReportExportFormat,
} from '../../src/shared/types.js';

describe('Batch 9 — Report Exports (CSV, XLSX, PDF, Security & Row Limits)', () => {
  const companyId = '11111111-1111-4111-8111-111111111111';

  const adminActor: AuthUser = {
    id: 'user-admin-1',
    userId: 'user-admin-1',
    companyId,
    email: 'admin@export.test',
    fullName: 'Export Admin',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  const employeeActor: AuthUser = {
    id: 'user-emp-1',
    userId: 'user-emp-1',
    companyId,
    email: 'emp@export.test',
    fullName: 'Regular Employee',
    role: 'EMPLOYEE',
    isActive: true,
    tokenVersion: 1,
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({
      id: companyId,
      name: 'CoreERP Export Co',
      legalName: 'CoreERP Export LLC',
      currency: 'USD',
      timezone: 'UTC',
    } as any);
  });

  // =========================================================================
  // 1. Formula-Safe CSV Builder
  // =========================================================================
  describe('Formula-Safe CSV Builder', () => {
    it('neutralizes leading =, +, -, @, tab, and CR characters including after leading spaces', () => {
      expect(neutralizeFormulaCell('=SUM(A1:A5)')).toBe("'=SUM(A1:A5)");
      expect(neutralizeFormulaCell('+cmd|/C calc')).toBe("'+cmd|/C calc");
      expect(neutralizeFormulaCell('-2+3')).toBe("'-2+3");
      expect(neutralizeFormulaCell('@HYPERLINK("http://evil")')).toBe("'@HYPERLINK(\"http://evil\")");
      expect(neutralizeFormulaCell('\t=1+1')).toBe("'\t=1+1");
      expect(neutralizeFormulaCell('\r=1+1')).toBe("'\r=1+1");
      expect(neutralizeFormulaCell('   =CMD()')).toBe("'   =CMD()");
      // Safe negative plain numeric literals may still be neutralized or safely prefixed; normal strings untouched
      expect(neutralizeFormulaCell('Consulting Revenue')).toBe('Consulting Revenue');
      expect(neutralizeFormulaCell('12500.0000')).toBe('12500.0000');
    });

    it('escapes quotes, commas, and newlines cleanly and prefixes UTF-8 BOM in buffer', () => {
      expect(escapeCsvCell('Acme, "Inc."')).toBe('"Acme, ""Inc."""');
      const csv = buildCsvString(
        ['Account', 'FormulaTest'],
        [['Cash, Main', '=HYPERLINK("http://evil")']]
      );
      expect(csv).toContain('"Cash, Main"');
      expect(csv).toContain("'=HYPERLINK");

      const buf = buildCsvBuffer(['Col'], [['Val']]);
      expect(buf[0]).toBe(0xef);
      expect(buf[1]).toBe(0xbb);
      expect(buf[2]).toBe(0xbf);
    });
  });

  // =========================================================================
  // 2. Native XLSX Builder (OOXML ZIP)
  // =========================================================================
  describe('Native XLSX Builder', () => {
    it('builds a valid PK ZIP archive containing workbook, styles, and sheet XML with neutralized formulas', () => {
      const xlsx = buildReportXlsxBuffer([
        {
          name: 'Trial Balance',
          title: 'Trial Balance Report',
          subtitle: '2026-02-01 to 2026-02-28',
          headers: ['Code', 'Ledger', 'Closing Debit'],
          rows: [
            ['1001', '=CMD() Cash', '15000.00'],
            ['3001', 'Capital', '0.00'],
          ],
        },
      ]);

      // ZIP Local File Header magic bytes PK\x03\x04
      expect(xlsx[0]).toBe(0x50);
      expect(xlsx[1]).toBe(0x4b);
      expect(xlsx[2]).toBe(0x03);
      expect(xlsx[3]).toBe(0x04);

      const rawAscii = xlsx.toString('utf8');
      expect(rawAscii).toContain('[Content_Types].xml');
      expect(rawAscii).toContain('xl/workbook.xml');
      expect(rawAscii).toContain('xl/worksheets/sheet1.xml');

      // Extract xl/worksheets/sheet1.xml from ZIP local file headers (handles STORED and DEFLATE)
      let offset = 0;
      let sheetXml = '';
      while (offset + 30 <= xlsx.length && xlsx.readUInt32LE(offset) === 0x04034b50) {
        const compressionMethod = xlsx.readUInt16LE(offset + 8);
        const compressedSize = xlsx.readUInt32LE(offset + 18);
        const nameLen = xlsx.readUInt16LE(offset + 26);
        const extraLen = xlsx.readUInt16LE(offset + 28);
        const name = xlsx.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
        const dataStart = offset + 30 + nameLen + extraLen;
        const dataSlice = xlsx.subarray(dataStart, dataStart + compressedSize);
        if (name === 'xl/worksheets/sheet1.xml') {
          sheetXml =
            compressionMethod === 8
              ? inflateRawSync(dataSlice).toString('utf8')
              : dataSlice.toString('utf8');
          break;
        }
        offset = dataStart + compressedSize;
      }
      expect(sheetXml).toContain('&apos;=CMD() Cash');
    });
  });

  // =========================================================================
  // 3. Filename Sanitization & ReportExportService PDF/XLSX/CSV Generation
  // =========================================================================
  describe('ReportExportService — Formats, Headers, RBAC & 413 Cap', () => {
    it('sanitizes Content-Disposition filenames against CRLF, quotes, and path traversal', () => {
      const clean = sanitizeExportFilename('../../evil\r\n"report";name', 'csv');
      expect(clean).not.toContain('\r');
      expect(clean).not.toContain('\n');
      expect(clean).not.toContain('..');
      expect(clean).not.toContain('"');
      expect(clean).toMatch(/\.csv$/);
    });

    it('generates PDF (%PDF-), XLSX (PK), and CSV exports for trial-balance with safe headers', async () => {
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      vi.spyOn(AccountingReportService, 'getTrialBalance').mockResolvedValue({
        companyId,
        currency: 'USD',
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
        rows: [
          {
            ledgerId: 'l1',
            code: '1001',
            name: '=Malicious Cash',
            rootType: 'ASSET',
            groupName: 'Assets',
            currency: 'USD',
            openingDebit: '1000.0000',
            openingCredit: '0.0000',
            periodDebit: '500.0000',
            periodCredit: '0.0000',
            closingDebit: '1500.0000',
            closingCredit: '0.0000',
          },
        ],
        totalOpeningDebit: '1000.0000',
        totalOpeningCredit: '1000.0000',
        totalPeriodDebit: '500.0000',
        totalPeriodCredit: '500.0000',
        totalClosingDebit: '1500.0000',
        totalClosingCredit: '1500.0000',
        isOpeningBalanced: true,
        isPeriodBalanced: true,
        isClosingBalanced: true,
        openingImbalanceAmount: '0.0000',
        periodImbalanceAmount: '0.0000',
        closingImbalanceAmount: '0.0000',
        isBalanced: true,
        reconciliationStatus: 'BALANCED',
        imbalanceAmount: '0.0000',
      });

      const pdfRes = await ReportExportService.exportReport(adminActor, 'trial-balance', {
        format: 'pdf',
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
      });
      expect(pdfRes.contentType).toBe('application/pdf');
      expect(pdfRes.buffer.subarray(0, 5).toString('utf8')).toBe('%PDF-');
      expect(pdfRes.filename).toMatch(/\.pdf$/);

      const xlsxRes = await ReportExportService.exportReport(adminActor, 'trial-balance', {
        format: 'xlsx',
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
      });
      expect(xlsxRes.contentType).toContain('spreadsheetml');
      expect(xlsxRes.buffer[0]).toBe(0x50);
      expect(xlsxRes.buffer[1]).toBe(0x4b);

      const csvRes = await ReportExportService.exportReport(adminActor, 'trial-balance', {
        format: 'csv',
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
      });
      expect(csvRes.contentType).toContain('text/csv');
      expect(csvRes.buffer.toString('utf8')).toContain("'=Malicious Cash");
    });

    it('rejects unauthorized employee exports with HTTP 403', async () => {
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(false);

      await expect(
        ReportExportService.exportReport(employeeActor, 'trial-balance', { format: 'csv' })
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('rejects exports exceeding 50,000 rows with HTTP 413 REPORT_EXPORT_ROW_LIMIT_EXCEEDED', async () => {
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      vi.spyOn(AuditService, 'queryCompanyAuditLogs').mockResolvedValue({
        logs: [],
        totalCount: MAX_REPORT_EXPORT_ROWS + 1,
        limit: 500,
        offset: 0,
        hasMore: true,
      });

      await expect(
        ReportExportService.exportReport(adminActor, 'audit-trail', { format: 'csv' })
      ).rejects.toMatchObject({
        statusCode: 413,
        code: REPORT_EXPORT_LIMIT_EXCEEDED_CODE,
      });
    });
  });

  // =========================================================================
  // 4. DEF-01 — Employee Statement Export Authorization & Format Parity (Option A)
  // =========================================================================
  describe('DEF-01 — Employee Statement Export Authorization & Format Parity (Option A)', () => {
    const ALL_FORMATS: ReportExportFormat[] = ['csv', 'xlsx', 'pdf'];
    const ownEmployeeId = '22222222-2222-4222-8222-222222222221';
    const coworkerEmployeeId = '22222222-2222-4222-8222-222222222222';
    const otherCompanyEmployeeId = '99999999-9999-4999-8999-999999999999';

    const superAdminActor: AuthUser = {
      id: 'user-super-1',
      userId: 'user-super-1',
      companyId,
      email: 'super@export.test',
      fullName: 'Export Super Admin',
      role: 'SUPER_ADMIN',
      isActive: true,
      tokenVersion: 1,
    };

    const buildStatementFixture = (
      empId: string,
      code: string,
      fullName: string,
      salaryAmount: string
    ): EmployeeAccountStatementReport => ({
      employee: {
        id: empId,
        companyId,
        employeeCode: code,
        fullName,
        departmentName: 'Finance',
        designationName: 'Analyst',
        status: 'ACTIVE',
        dateOfJoining: '2025-01-01',
      },
      ledger: {
        id: `ledger-${empId}`,
        code: `EMP-${code}`,
        name: `${fullName} Main Ledger`,
        groupId: 'grp-emp-payable',
        groupName: 'Employee Payables',
        rootType: 'LIABILITY',
        paymentClassification: 'EMPLOYEE_PAYABLE',
        currency: 'USD',
        isActive: true,
        openingBalance: '0.0000',
        openingBalanceType: 'CREDIT',
      },
      fromDate: '2026-02-01',
      toDate: '2026-02-28',
      generatedAt: '2026-02-28T12:00:00.000Z',
      currency: 'USD',
      openingBalance: '0.0000',
      openingBalanceType: 'CREDIT',
      lines: [
        {
          lineId: `line-${empId}-1`,
          journalId: `j-${empId}-1`,
          lineNumber: 1,
          voucherNumber: `JV-${code}-001`,
          entryDate: '2026-02-28',
          sourceType: 'SALARY_POSTING',
          sourceLabel: 'Salary Posting',
          narration: `Confidential February salary for ${fullName}`,
          journalNarration: `Payroll Feb 2026 (${fullName})`,
          reference: `PAY-${code}`,
          journalStatus: 'POSTED',
          isReversedOriginal: false,
          isReversalEntry: false,
          reversalOfId: null,
          debit: '0.0000',
          credit: salaryAmount,
          runningBalance: salaryAmount,
          runningBalanceType: 'CREDIT',
        },
      ],
      totalDebit: '0.0000',
      totalCredit: salaryAmount,
      closingBalance: salaryAmount,
      closingBalanceType: 'CREDIT',
      transactionCount: 1,
    });

    const ownStatement = buildStatementFixture(ownEmployeeId, 'EMP-SELF', 'Regular Employee', '4200.0000');
    const coworkerStatement = buildStatementFixture(
      coworkerEmployeeId,
      'EMP-SECRET',
      'Coworker Executive',
      '18950.0000'
    );

    const assertValidFormatExport = (
      res: { contentType: string; buffer: Buffer; filename: string },
      format: ReportExportFormat,
      expectedCsvSnippet?: string
    ) => {
      if (format === 'pdf') {
        expect(res.contentType).toBe('application/pdf');
        expect(res.buffer.subarray(0, 5).toString('utf8')).toBe('%PDF-');
        expect(res.filename).toMatch(/\.pdf$/);
      } else if (format === 'xlsx') {
        expect(res.contentType).toContain('spreadsheetml');
        expect(res.buffer[0]).toBe(0x50);
        expect(res.buffer[1]).toBe(0x4b);
        expect(res.filename).toMatch(/\.xlsx$/);
      } else {
        expect(res.contentType).toContain('text/csv');
        expect(res.filename).toMatch(/\.csv$/);
        if (expectedCsvSnippet) {
          expect(res.buffer.toString('utf8')).toContain(expectedCsvSnippet);
        }
      }
    };

    beforeEach(() => {
      // Use real PermissionService default matrix (no DB RolePermission override -> null)
      // so EMPLOYEE holds default EMPLOYEE:VIEW = true (the exact condition behind DEF-01).
      vi.spyOn(prisma.rolePermission, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.employee, 'findFirst').mockImplementation((async ({ where }: any) => {
        if (where?.companyId === companyId && where?.userId === employeeActor.id) {
          return { id: ownEmployeeId };
        }
        return null;
      }) as any);
    });

    it('allows EMPLOYEE to export own statement without employeeId across CSV, XLSX, and PDF', async () => {
      const selfSpy = vi
        .spyOn(EmployeeStatementService, 'getSelfEmployeeStatement')
        .mockResolvedValue(ownStatement);
      const otherSpy = vi
        .spyOn(EmployeeStatementService, 'getEmployeeStatement')
        .mockResolvedValue(coworkerStatement);

      for (const format of ALL_FORMATS) {
        const res = await ReportExportService.exportReport(employeeActor, 'employee-statement', {
          format,
          fromDate: '2026-02-01',
          toDate: '2026-02-28',
        });
        assertValidFormatExport(res, format, 'Regular Employee');
      }

      expect(selfSpy).toHaveBeenCalledTimes(3);
      expect(selfSpy).toHaveBeenCalledWith(companyId, employeeActor.id, {
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
      });
      expect(otherSpy).not.toHaveBeenCalled();
    });

    it('allows EMPLOYEE to export own statement with employeeId=self across CSV, XLSX, and PDF', async () => {
      const selfSpy = vi
        .spyOn(EmployeeStatementService, 'getSelfEmployeeStatement')
        .mockResolvedValue(ownStatement);
      const otherSpy = vi
        .spyOn(EmployeeStatementService, 'getEmployeeStatement')
        .mockResolvedValue(coworkerStatement);

      for (const format of ALL_FORMATS) {
        const res = await ReportExportService.exportReport(employeeActor, 'employee-statement', {
          format,
          employeeId: 'self',
        });
        assertValidFormatExport(res, format, '4200.0000');
      }

      expect(selfSpy).toHaveBeenCalledTimes(3);
      expect(otherSpy).not.toHaveBeenCalled();
    });

    it('allows EMPLOYEE to export own statement when passing their own employee UUID (Option A)', async () => {
      const getStmtSpy = vi
        .spyOn(EmployeeStatementService, 'getEmployeeStatement')
        .mockResolvedValue(ownStatement);

      for (const format of ALL_FORMATS) {
        const res = await ReportExportService.exportReport(employeeActor, 'employee-statement', {
          format,
          employeeId: ownEmployeeId,
        });
        assertValidFormatExport(res, format, 'Regular Employee');
      }

      expect(getStmtSpy).toHaveBeenCalledTimes(3);
      expect(getStmtSpy).toHaveBeenCalledWith(
        companyId,
        ownEmployeeId,
        {
          fromDate: undefined,
          toDate: undefined,
        },
        expect.objectContaining({ role: 'EMPLOYEE', userId: employeeActor.userId })
      );
    });

    it('denies EMPLOYEE exporting a coworker UUID with HTTP 403 across CSV, XLSX, and PDF even with default EMPLOYEE:VIEW', async () => {
      // Confirm real PermissionService grants default EMPLOYEE:VIEW to EMPLOYEE
      await expect(
        PermissionService.hasPermission(companyId, 'EMPLOYEE', 'EMPLOYEE', 'VIEW')
      ).resolves.toBe(true);

      const getStmtSpy = vi
        .spyOn(EmployeeStatementService, 'getEmployeeStatement')
        .mockResolvedValue(coworkerStatement);

      for (const format of ALL_FORMATS) {
        await expect(
          ReportExportService.exportReport(employeeActor, 'employee-statement', {
            format,
            employeeId: coworkerEmployeeId,
          })
        ).rejects.toMatchObject({
          statusCode: 403,
          code: 'FORBIDDEN_PERMISSION_DENIED',
        });
      }

      expect(getStmtSpy).not.toHaveBeenCalled();
    });

    it('denies EMPLOYEE exporting another company employee UUID with uniform HTTP 403 across CSV, XLSX, and PDF', async () => {
      const getStmtSpy = vi
        .spyOn(EmployeeStatementService, 'getEmployeeStatement')
        .mockResolvedValue(coworkerStatement);

      for (const format of ALL_FORMATS) {
        await expect(
          ReportExportService.exportReport(employeeActor, 'employee-statement', {
            format,
            employeeId: otherCompanyEmployeeId,
          })
        ).rejects.toMatchObject({
          statusCode: 403,
          code: 'FORBIDDEN_PERMISSION_DENIED',
        });
      }

      expect(getStmtSpy).not.toHaveBeenCalled();
    });

    it('fails closed with HTTP 403 when EMPLOYEE has no linked Employee record', async () => {
      vi.spyOn(prisma.employee, 'findFirst').mockResolvedValue(null);
      const getStmtSpy = vi
        .spyOn(EmployeeStatementService, 'getEmployeeStatement')
        .mockResolvedValue(coworkerStatement);

      for (const format of ALL_FORMATS) {
        await expect(
          ReportExportService.exportReport(employeeActor, 'employee-statement', {
            format,
            employeeId: ownEmployeeId,
          })
        ).rejects.toMatchObject({
          statusCode: 403,
          code: 'FORBIDDEN_PERMISSION_DENIED',
        });
      }

      expect(getStmtSpy).not.toHaveBeenCalled();
    });

    it('allows ADMIN with effective EMPLOYEE:VIEW to export coworker statement across CSV, XLSX, and PDF', async () => {
      const getStmtSpy = vi
        .spyOn(EmployeeStatementService, 'getEmployeeStatement')
        .mockResolvedValue(coworkerStatement);

      for (const format of ALL_FORMATS) {
        const res = await ReportExportService.exportReport(adminActor, 'employee-statement', {
          format,
          employeeId: coworkerEmployeeId,
        });
        assertValidFormatExport(res, format, 'Coworker Executive');
      }

      expect(getStmtSpy).toHaveBeenCalledTimes(3);
      expect(getStmtSpy).toHaveBeenCalledWith(
        companyId,
        coworkerEmployeeId,
        {
          fromDate: undefined,
          toDate: undefined,
        },
        expect.objectContaining({ role: 'ADMIN', userId: adminActor.userId })
      );
    });

    it('blocks ADMIN from exporting coworker statement when explicit DB EMPLOYEE:VIEW DENY override exists', async () => {
      vi.spyOn(prisma.rolePermission, 'findUnique').mockResolvedValue({
        isGranted: false,
      } as any);
      const getStmtSpy = vi
        .spyOn(EmployeeStatementService, 'getEmployeeStatement')
        .mockResolvedValue(coworkerStatement);

      for (const format of ALL_FORMATS) {
        await expect(
          ReportExportService.exportReport(adminActor, 'employee-statement', {
            format,
            employeeId: coworkerEmployeeId,
          })
        ).rejects.toMatchObject({
          statusCode: 403,
          code: 'FORBIDDEN_PERMISSION_DENIED',
        });
      }

      expect(getStmtSpy).not.toHaveBeenCalled();
    });

    it('preserves SUPER_ADMIN authorized same-company employee statement export across CSV, XLSX, and PDF', async () => {
      const getStmtSpy = vi
        .spyOn(EmployeeStatementService, 'getEmployeeStatement')
        .mockResolvedValue(coworkerStatement);

      for (const format of ALL_FORMATS) {
        const res = await ReportExportService.exportReport(superAdminActor, 'employee-statement', {
          format,
          employeeId: coworkerEmployeeId,
        });
        assertValidFormatExport(res, format, '18950.0000');
      }

      expect(getStmtSpy).toHaveBeenCalledTimes(3);
    });
  });

  // =========================================================================
  // 5. DEF-06B — Day Book Chunked Export & Pre-Hydration 50,000-Row Cap
  // =========================================================================
  describe('DEF-06B — Day Book Chunked Export & Pre-Hydration 50,000-Row Limit Enforcement', () => {
    const makeRawDayBookJournal = (idx: number, amount: string) => ({
      id: `00000000-0000-4000-8000-${String(idx).padStart(12, '0')}`,
      companyId,
      voucherNumber: `JV-2026-${String(idx).padStart(4, '0')}`,
      entryDate: new Date(`2026-02-${String(10 + idx).padStart(2, '0')}T00:00:00.000Z`),
      status: 'POSTED',
      narration: `Day Book Entry ${idx}`,
      reference: `REF-${idx}`,
      idempotencyKey: null,
      postedAt: new Date(`2026-02-${String(10 + idx).padStart(2, '0')}T12:00:00.000Z`),
      createdByUser: { fullName: 'Alice' },
      postedByUser: { fullName: 'Bob' },
      lines: [
        {
          id: `jl-${idx}-1`,
          lineNumber: 1,
          ledgerId: 'ldr-cash',
          debit: new Decimal(amount),
          credit: new Decimal('0.0000'),
          description: `Debit line ${idx}`,
          ledger: { code: '1001', name: 'Cash', group: { rootType: 'ASSET' } },
        },
        {
          id: `jl-${idx}-2`,
          lineNumber: 2,
          ledgerId: 'ldr-rev',
          debit: new Decimal('0.0000'),
          credit: new Decimal(amount),
          description: `Credit line ${idx}`,
          ledger: { code: '4001', name: 'Revenue', group: { rootType: 'INCOME' } },
        },
      ],
    });

    const spyRepeatableTx = () =>
      vi
        .spyOn(prisma, '$transaction')
        .mockImplementation((async (cb: any) => (typeof cb === 'function' ? cb(prisma) : cb)) as any);

    it('exports complete Day Book across CSV, XLSX, and PDF with exact row ordering and TOTALS summary (without modifying PDF rendering)', async () => {
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      spyRepeatableTx();
      const j1 = makeRawDayBookJournal(1, '100.0000');
      const j2 = makeRawDayBookJournal(2, '250.0000');
      const j3 = makeRawDayBookJournal(3, '150.0000');

      vi.spyOn(prisma.journalEntry, 'count').mockResolvedValue(3);
      vi.spyOn(prisma.journalLine, 'aggregate').mockResolvedValue({
        _count: { _all: 6 },
        _sum: {
          debit: new Decimal('500.0000'),
          credit: new Decimal('500.0000'),
        },
      } as any);
      vi.spyOn(prisma.journalEntry, 'findMany').mockResolvedValue([j1, j2, j3] as any);

      // CSV
      const csvRes = await ReportExportService.exportReport(adminActor, 'day-book', {
        format: 'csv',
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
        sourceModule: 'ALL' as any,
      });
      expect(csvRes.contentType).toContain('text/csv');
      expect(csvRes.rowCount).toBe(6);
      const csvText = csvRes.buffer.toString('utf8');
      expect(csvText).toContain('Date,Voucher,Module,Status,Code,Ledger,Narration,Debit,Credit');
      const idx1 = csvText.indexOf('JV-2026-0001');
      const idx2 = csvText.indexOf('JV-2026-0002');
      const idx3 = csvText.indexOf('JV-2026-0003');
      expect(idx1).toBeGreaterThan(-1);
      expect(idx2).toBeGreaterThan(idx1);
      expect(idx3).toBeGreaterThan(idx2);
      expect(csvText).toContain('TOTALS');
      expect(csvText).toContain('3 entries / 6 lines');
      expect(csvText).toContain('500.0000');

      // XLSX
      const xlsxRes = await ReportExportService.exportReport(adminActor, 'day-book', {
        format: 'xlsx',
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
      });
      expect(xlsxRes.contentType).toContain('spreadsheetml');
      expect(xlsxRes.rowCount).toBe(6);
      expect(xlsxRes.buffer[0]).toBe(0x50);
      expect(xlsxRes.buffer[1]).toBe(0x4b);

      // PDF (valid %PDF- header preserved; no DEF-06D changes)
      const pdfRes = await ReportExportService.exportReport(adminActor, 'day-book', {
        format: 'pdf',
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
      });
      expect(pdfRes.contentType).toBe('application/pdf');
      expect(pdfRes.rowCount).toBe(6);
      expect(pdfRes.buffer.subarray(0, 5).toString('utf8')).toBe('%PDF-');
    });

    it('hydrates complete Day Book export across multiple bounded DB chunks inside one RepeatableRead snapshot', async () => {
      const txSpy = spyRepeatableTx();
      const j1 = makeRawDayBookJournal(1, '100.0000');
      const j2 = makeRawDayBookJournal(2, '200.0000');
      const j3 = makeRawDayBookJournal(3, '300.0000');
      const j4 = makeRawDayBookJournal(4, '400.0000');
      const j5 = makeRawDayBookJournal(5, '500.0000');

      vi.spyOn(prisma.journalEntry, 'count').mockResolvedValueOnce(5);
      vi.spyOn(prisma.journalLine, 'aggregate').mockResolvedValueOnce({
        _count: { _all: 10 },
        _sum: {
          debit: new Decimal('1500.0000'),
          credit: new Decimal('1500.0000'),
        },
      } as any);
      const findManySpy = vi
        .spyOn(prisma.journalEntry, 'findMany')
        .mockResolvedValueOnce([j1, j2] as any)
        .mockResolvedValueOnce([j3, j4] as any)
        .mockResolvedValueOnce([j5] as any);

      const report = await FinancialControlReportService.getDayBookForExport(
        companyId,
        { fromDate: '2026-02-01', toDate: '2026-02-28' },
        { chunkSize: 2, maxRows: MAX_REPORT_EXPORT_ROWS }
      );

      expect(txSpy).toHaveBeenCalledTimes(1);
      expect(txSpy).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'RepeatableRead' });
      expect(findManySpy).toHaveBeenCalledTimes(3);
      expect(findManySpy).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          skip: 0,
          take: 2,
          orderBy: [{ entryDate: 'asc' }, { voucherNumber: 'asc' }, { id: 'asc' }],
        })
      );
      expect(findManySpy).toHaveBeenNthCalledWith(2, expect.objectContaining({ skip: 2, take: 2 }));
      expect(findManySpy).toHaveBeenNthCalledWith(3, expect.objectContaining({ skip: 4, take: 1 }));
      expect(report.entries.map((e) => e.voucherNumber)).toEqual([
        'JV-2026-0001',
        'JV-2026-0002',
        'JV-2026-0003',
        'JV-2026-0004',
        'JV-2026-0005',
      ]);
      expect(report.entryCount).toBe(5);
      expect(report.lineCount).toBe(10);
      expect(report.totalDebit).toBe('1500.0000');
      expect(report.totalCredit).toBe('1500.0000');
      expect(report.isBalanced).toBe(true);
    });

    it('rejects 50,001 Day Book lines with HTTP 413 BEFORE calling journalEntry.findMany, and accepts exact 50,000-line boundary', async () => {
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      spyRepeatableTx();

      // 50,001 lines -> HTTP 413 REPORT_EXPORT_ROW_LIMIT_EXCEEDED without hydrating entries
      vi.spyOn(prisma.journalEntry, 'count').mockResolvedValue(25_001);
      vi.spyOn(prisma.journalLine, 'aggregate').mockResolvedValue({
        _count: { _all: MAX_REPORT_EXPORT_ROWS + 1 },
        _sum: {
          debit: new Decimal('1000000.0000'),
          credit: new Decimal('1000000.0000'),
        },
      } as any);
      const findManySpy = vi.spyOn(prisma.journalEntry, 'findMany').mockResolvedValue([] as any);

      for (const format of ['csv', 'xlsx', 'pdf'] as ReportExportFormat[]) {
        await expect(
          ReportExportService.exportReport(adminActor, 'day-book', {
            format,
            fromDate: '2026-01-01',
            toDate: '2026-12-31',
          })
        ).rejects.toMatchObject({
          statusCode: 413,
          code: REPORT_EXPORT_LIMIT_EXCEEDED_CODE,
        });
      }
      expect(findManySpy).not.toHaveBeenCalled();

      // Exact 50,000-line boundary is ALLOWED (pre-hydration guard passes)
      vi.spyOn(prisma.journalEntry, 'count').mockResolvedValueOnce(1);
      vi.spyOn(prisma.journalLine, 'aggregate').mockResolvedValueOnce({
        _count: { _all: MAX_REPORT_EXPORT_ROWS },
        _sum: {
          debit: new Decimal('100.0000'),
          credit: new Decimal('100.0000'),
        },
      } as any);
      findManySpy.mockResolvedValueOnce([makeRawDayBookJournal(1, '100.0000')] as any);

      const atLimit = await FinancialControlReportService.getDayBookForExport(
        companyId,
        { fromDate: '2026-01-01', toDate: '2026-12-31' },
        { maxRows: MAX_REPORT_EXPORT_ROWS }
      );
      expect(findManySpy).toHaveBeenCalledTimes(1);
      expect(atLimit.lineCount).toBe(MAX_REPORT_EXPORT_ROWS);
    });

    it('rejects invalid sourceModule on Day Book export with HTTP 400 VALIDATION_ERROR without querying DB', async () => {
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      const countSpy = vi.spyOn(prisma.journalEntry, 'count');
      const findManySpy = vi.spyOn(prisma.journalEntry, 'findMany');

      await expect(
        ReportExportService.exportReport(adminActor, 'day-book', {
          format: 'csv',
          fromDate: '2026-02-01',
          toDate: '2026-02-28',
          sourceModule: 'REVERSAL' as any,
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
      });

      expect(countSpy).not.toHaveBeenCalled();
      expect(findManySpy).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // 6. DEF-06D — PDF-Only 5,000-Row Cap, Pre-Hydration Guards & bufferPages: false Pagination
  // =========================================================================
  describe('DEF-06D — PDF Export Memory Optimization (5,000-Row PDF Cap & bufferPages: false)', () => {
    const LANDSCAPE_A4_BOTTOM_LIMIT = 595.28 - 36 - 28; // 531.28 pt

    const extractPdfPageCount = (pdfBuffer: Buffer): number => {
      const latin1 = pdfBuffer.toString('latin1');
      const match = latin1.match(/\/Type\s+\/Pages[\s\S]*?\/Count\s+(\d+)/);
      if (!match) {
        throw new Error('Could not locate /Type /Pages /Count in PDF buffer');
      }
      return Number(match[1]);
    };

    const extractDecodedPdfText = (pdfBuffer: Buffer): string => {
      const latin1 = pdfBuffer.toString('latin1');
      const decodedPieces: string[] = [];
      let cursor = 0;
      while (cursor < latin1.length) {
        const streamStart = latin1.indexOf('stream\n', cursor);
        if (streamStart === -1) break;
        const dataStart = streamStart + 'stream\n'.length;
        const streamEnd = latin1.indexOf('\nendstream', dataStart);
        if (streamEnd === -1) break;
        const rawSlice = pdfBuffer.subarray(dataStart, streamEnd);
        let content = '';
        try {
          content = inflateSync(rawSlice).toString('latin1');
        } catch {
          content = rawSlice.toString('latin1');
        }
        // Decode PDF text-showing operators: [...] TJ (kerning arrays), <...> Tj, and (...) Tj
        for (const m of content.matchAll(/\[([^\]]+)\]\s*TJ/g)) {
          let line = '';
          for (const seg of m[1].matchAll(/<([0-9a-fA-F]+)>|\(([^()]*)\)/g)) {
            if (seg[1] && seg[1].length % 2 === 0) {
              line += Buffer.from(seg[1], 'hex').toString('latin1');
            } else if (seg[2]) {
              line += seg[2];
            }
          }
          if (line) decodedPieces.push(line);
        }
        for (const m of content.matchAll(/<([0-9a-fA-F]+)>\s*Tj/g)) {
          if (m[1].length % 2 === 0) {
            decodedPieces.push(Buffer.from(m[1], 'hex').toString('latin1'));
          }
        }
        for (const m of content.matchAll(/\(([^()]*)\)\s*Tj/g)) {
          decodedPieces.push(m[1]);
        }
        cursor = streamEnd + '\nendstream'.length;
      }
      return decodedPieces.join('\n');
    };

    const buildTrialBalanceFixture = (rowCount: number) => ({
      companyId,
      currency: 'USD',
      fromDate: '2026-02-01',
      toDate: '2026-02-28',
      rows: Array.from({ length: rowCount }, (_, i) => ({
        ledgerId: `ldr-${i + 1}`,
        code: String(1000 + i),
        name: `Account ${i + 1}`,
        rootType: 'ASSET' as const,
        groupName: 'Assets',
        currency: 'USD',
        openingDebit: '10.0000',
        openingCredit: '0.0000',
        periodDebit: '5.0000',
        periodCredit: '0.0000',
        closingDebit: '15.0000',
        closingCredit: '0.0000',
      })),
      totalOpeningDebit: '100.0000',
      totalOpeningCredit: '100.0000',
      totalPeriodDebit: '50.0000',
      totalPeriodCredit: '50.0000',
      totalClosingDebit: '150.0000',
      totalClosingCredit: '150.0000',
      isOpeningBalanced: true,
      isPeriodBalanced: true,
      isClosingBalanced: true,
      openingImbalanceAmount: '0.0000',
      periodImbalanceAmount: '0.0000',
      closingImbalanceAmount: '0.0000',
      isBalanced: true,
      reconciliationStatus: 'BALANCED' as const,
      imbalanceAmount: '0.0000',
    });

    it('enforces 5,000-row PDF cap before PDFDocument instantiation while allowing 5,000-row PDF and 5,001/50,000-row CSV & XLSX', async () => {
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      expect(MAX_PDF_REPORT_EXPORT_ROWS).toBe(5_000);
      expect(MAX_REPORT_EXPORT_ROWS).toBe(50_000);

      // 5,001 rows -> PDF rejected with HTTP 413 BEFORE PDFDocument is instantiated/used
      vi.spyOn(AccountingReportService, 'getTrialBalance').mockResolvedValue(
        buildTrialBalanceFixture(MAX_PDF_REPORT_EXPORT_ROWS + 1)
      );
      const pdfEndSpy = vi.spyOn(PDFDocument.prototype, 'end');
      const pdfAddPageSpy = vi.spyOn(PDFDocument.prototype, 'addPage');

      await expect(
        ReportExportService.exportReport(adminActor, 'trial-balance', {
          format: 'pdf',
          fromDate: '2026-02-01',
          toDate: '2026-02-28',
        })
      ).rejects.toMatchObject({
        statusCode: 413,
        code: REPORT_EXPORT_LIMIT_EXCEEDED_CODE,
        message: expect.stringMatching(/5,000.*CSV.*XLSX.*50,000/i),
      });
      expect(pdfEndSpy).not.toHaveBeenCalled();
      expect(pdfAddPageSpy).not.toHaveBeenCalled();

      // Same 5,001-row report succeeds for CSV and XLSX
      const csv5001 = await ReportExportService.exportReport(adminActor, 'trial-balance', {
        format: 'csv',
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
      });
      expect(csv5001.rowCount).toBe(5_001);
      expect(csv5001.contentType).toContain('text/csv');

      const xlsx5001 = await ReportExportService.exportReport(adminActor, 'trial-balance', {
        format: 'xlsx',
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
      });
      expect(xlsx5001.rowCount).toBe(5_001);
      expect(xlsx5001.buffer[0]).toBe(0x50);
      expect(xlsx5001.buffer[1]).toBe(0x4b);

      // Exact 5,000 rows -> PDF is ALLOWED and produces valid PDF buffer
      vi.spyOn(AccountingReportService, 'getTrialBalance').mockResolvedValueOnce(
        buildTrialBalanceFixture(MAX_PDF_REPORT_EXPORT_ROWS)
      );
      const pdf5000 = await ReportExportService.exportReport(adminActor, 'trial-balance', {
        format: 'pdf',
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
      });
      expect(pdf5000.rowCount).toBe(5_000);
      expect(pdf5000.buffer.subarray(0, 5).toString('utf8')).toBe('%PDF-');
      expect(extractPdfPageCount(pdf5000.buffer)).toBe(
        computeTabularPdfPageCount(5_000, 1, { bottomLimit: LANDSCAPE_A4_BOTTOM_LIMIT })
      );

      // CSV 50,000 rows -> ALLOWED; CSV & XLSX 50,001 rows -> HTTP 413
      vi.spyOn(AccountingReportService, 'getTrialBalance').mockResolvedValueOnce(
        buildTrialBalanceFixture(MAX_REPORT_EXPORT_ROWS)
      );
      const csv50000 = await ReportExportService.exportReport(adminActor, 'trial-balance', {
        format: 'csv',
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
      });
      expect(csv50000.rowCount).toBe(50_000);

      vi.spyOn(AccountingReportService, 'getTrialBalance').mockResolvedValue(
        buildTrialBalanceFixture(MAX_REPORT_EXPORT_ROWS + 1)
      );
      for (const fmt of ['csv', 'xlsx'] as ReportExportFormat[]) {
        await expect(
          ReportExportService.exportReport(adminActor, 'trial-balance', {
            format: fmt,
            fromDate: '2026-02-01',
            toDate: '2026-02-28',
          })
        ).rejects.toMatchObject({
          statusCode: 413,
          code: REPORT_EXPORT_LIMIT_EXCEEDED_CODE,
        });
      }
    }, 15_000);

    it('enforces pre-hydration 5,000-row cap for Day Book PDF and Audit Trail PDF while preserving 50,000-row CSV/XLSX limits', async () => {
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      vi.spyOn(prisma, '$transaction').mockImplementation((async (cb: any) =>
        typeof cb === 'function' ? cb(prisma) : cb) as any);

      // Day Book: 5,001 lines -> PDF rejects BEFORE journalEntry.findMany
      vi.spyOn(prisma.journalEntry, 'count').mockResolvedValue(2_501);
      vi.spyOn(prisma.journalLine, 'aggregate').mockResolvedValue({
        _count: { _all: MAX_PDF_REPORT_EXPORT_ROWS + 1 },
        _sum: {
          debit: new Decimal('50000.0000'),
          credit: new Decimal('50000.0000'),
        },
      } as any);
      const jeFindManySpy = vi.spyOn(prisma.journalEntry, 'findMany').mockResolvedValue([] as any);

      await expect(
        ReportExportService.exportReport(adminActor, 'day-book', {
          format: 'pdf',
          fromDate: '2026-01-01',
          toDate: '2026-12-31',
        })
      ).rejects.toMatchObject({
        statusCode: 413,
        code: REPORT_EXPORT_LIMIT_EXCEEDED_CODE,
      });
      expect(jeFindManySpy).not.toHaveBeenCalled();

      // Day Book: same 5,001 lines -> CSV & XLSX pass pre-hydration cap (limit remains 50,000)
      const csvDayBook = await ReportExportService.exportReport(adminActor, 'day-book', {
        format: 'csv',
        fromDate: '2026-01-01',
        toDate: '2026-12-31',
      });
      expect(csvDayBook.contentType).toContain('text/csv');
      expect(jeFindManySpy).toHaveBeenCalledTimes(1);

      const xlsxDayBook = await ReportExportService.exportReport(adminActor, 'day-book', {
        format: 'xlsx',
        fromDate: '2026-01-01',
        toDate: '2026-12-31',
      });
      expect(xlsxDayBook.contentType).toContain('spreadsheetml');
      expect(jeFindManySpy).toHaveBeenCalledTimes(2);

      // Audit Trail: 5,001 records -> PDF rejects after exactly 1 count probe (no pagination loop)
      const auditQuerySpy = vi
        .spyOn(AuditService, 'queryCompanyAuditLogs')
        .mockResolvedValue({
          logs: [],
          totalCount: MAX_PDF_REPORT_EXPORT_ROWS + 1,
          limit: 1,
          offset: 0,
          hasMore: true,
        });

      await expect(
        ReportExportService.exportReport(adminActor, 'audit-trail', {
          format: 'pdf',
          fromDate: '2026-01-01',
          toDate: '2026-12-31',
        })
      ).rejects.toMatchObject({
        statusCode: 413,
        code: REPORT_EXPORT_LIMIT_EXCEEDED_CODE,
        message: expect.stringMatching(/5,000.*CSV.*XLSX.*50,000/i),
      });
      expect(auditQuerySpy).toHaveBeenCalledTimes(1);
      expect(auditQuerySpy).toHaveBeenCalledWith(
        companyId,
        expect.objectContaining({ limit: 1, offset: 0 })
      );

      // Audit Trail: 5,001 records -> CSV proceeds past probe (into pagination fetch)
      auditQuerySpy.mockClear();
      auditQuerySpy
        .mockResolvedValueOnce({
          logs: [],
          totalCount: MAX_PDF_REPORT_EXPORT_ROWS + 1,
          limit: 1,
          offset: 0,
          hasMore: true,
        })
        .mockResolvedValueOnce({
          logs: [],
          totalCount: MAX_PDF_REPORT_EXPORT_ROWS + 1,
          limit: 200,
          offset: 0,
          hasMore: false,
        });
      const csvAudit = await ReportExportService.exportReport(adminActor, 'audit-trail', {
        format: 'csv',
      });
      expect(csvAudit.contentType).toContain('text/csv');
      expect(auditQuerySpy).toHaveBeenCalledTimes(2);

      // Audit Trail: 50,001 records -> CSV & XLSX still reject after 1 probe
      auditQuerySpy.mockClear();
      auditQuerySpy.mockResolvedValue({
        logs: [],
        totalCount: MAX_REPORT_EXPORT_ROWS + 1,
        limit: 1,
        offset: 0,
        hasMore: true,
      });
      await expect(
        ReportExportService.exportReport(adminActor, 'audit-trail', { format: 'xlsx' })
      ).rejects.toMatchObject({
        statusCode: 413,
        code: REPORT_EXPORT_LIMIT_EXCEEDED_CODE,
      });
      expect(auditQuerySpy).toHaveBeenCalledTimes(1);
    });

    it('allows sales-tax-summary PDF with 5,000 invoice rows + extraSheets without counting XLSX-only extraSheets against PDF limit', async () => {
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);

      const makeSalesTaxFixture = (invoiceCount: number) => ({
        companyId,
        currency: 'USD',
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
        invoiceCount,
        totalTaxableSales: '500000.0000',
        totalDiscount: '0.0000',
        totalOutputTax: '50000.0000',
        totalGrossSales: '550000.0000',
        byTaxRate: [
          {
            taxRate: '0.00',
            lineCount: 1000,
            taxableAmount: '100000.0000',
            taxAmount: '0.0000',
            grossAmount: '100000.0000',
          },
          {
            taxRate: '5.00',
            lineCount: 2000,
            taxableAmount: '200000.0000',
            taxAmount: '10000.0000',
            grossAmount: '210000.0000',
          },
          {
            taxRate: '18.00',
            lineCount: 2000,
            taxableAmount: '200000.0000',
            taxAmount: '40000.0000',
            grossAmount: '240000.0000',
          },
        ],
        invoices: Array.from({ length: invoiceCount }, (_, i) => ({
          invoiceId: `inv-${i + 1}`,
          invoiceNumber: `INV-${String(i + 1).padStart(5, '0')}`,
          invoiceDate: '2026-02-15',
          customerName: `Customer ${i + 1}`,
          status: 'ISSUED' as const,
          currency: 'USD',
          taxableSubtotal: '100.0000',
          discountAmount: '0.0000',
          taxAmount: '10.0000',
          total: '110.0000',
        })),
        glReconciliation: {
          revenueGlNet: '500000.0000',
          taxPayableGlNet: '50000.0000',
          revenueVariance: '0.0000',
          outputTaxVariance: '0.0000',
          isRevenueReconciled: true,
          isOutputTaxReconciled: true,
        },
        basisNote: 'Test sales tax basis',
      });

      // 5,000 invoice rows + 3 byTaxRate extraSheets rows (= 5,003 totalRows) -> PDF MUST succeed
      vi.spyOn(FinancialControlReportService, 'getSalesTaxSummary').mockResolvedValueOnce(
        makeSalesTaxFixture(MAX_PDF_REPORT_EXPORT_ROWS)
      );
      const pdfRes = await ReportExportService.exportReport(adminActor, 'sales-tax-summary', {
        format: 'pdf',
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
      });
      expect(pdfRes.rowCount).toBe(5_000);
      expect(pdfRes.buffer.subarray(0, 5).toString('utf8')).toBe('%PDF-');

      // 49,998 invoice rows + 3 byTaxRate extraSheets rows (= 50,001 totalRows) -> XLSX rejects with 413
      vi.spyOn(FinancialControlReportService, 'getSalesTaxSummary').mockResolvedValueOnce(
        makeSalesTaxFixture(MAX_REPORT_EXPORT_ROWS - 2)
      );
      await expect(
        ReportExportService.exportReport(adminActor, 'sales-tax-summary', {
          format: 'xlsx',
          fromDate: '2026-02-01',
          toDate: '2026-02-28',
        })
      ).rejects.toMatchObject({
        statusCode: 413,
        code: REPORT_EXPORT_LIMIT_EXCEEDED_CODE,
      });
    }, 15_000);

    it('renders single-page, boundary (26 rows & summary page-break), and multi-page PDFs with bufferPages: false, exact page counts, inline footers, and consistent UTC timestamp', async () => {
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);

      // Spy on PDFDocument internals to verify bufferPages: false and zero bufferedPageRange/switchToPage usage
      const observedBufferPagesFlags: Array<boolean | undefined> = [];
      const origEnd = PDFDocument.prototype.end;
      const endSpy = vi.spyOn(PDFDocument.prototype, 'end').mockImplementation(function (
        this: any,
        ...args: any[]
      ) {
        observedBufferPagesFlags.push(this.options?.bufferPages);
        return origEnd.apply(this, args as any);
      });
      const bufferedRangeSpy = vi.spyOn(PDFDocument.prototype, 'bufferedPageRange');
      const switchToPageSpy = vi.spyOn(PDFDocument.prototype, 'switchToPage');

      // Case 1: Single-page report (5 rows + 1 summary row -> 1 page)
      vi.spyOn(AccountingReportService, 'getTrialBalance').mockResolvedValueOnce(
        buildTrialBalanceFixture(5)
      );
      const singlePage = await ReportExportService.exportReport(adminActor, 'trial-balance', {
        format: 'pdf',
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
      });
      expect(singlePage.buffer.subarray(0, 5).toString('utf8')).toBe('%PDF-');
      expect(extractPdfPageCount(singlePage.buffer)).toBe(1);
      expect(
        computeTabularPdfPageCount(5, 1, { bottomLimit: LANDSCAPE_A4_BOTTOM_LIMIT })
      ).toBe(1);
      expect(extractDecodedPdfText(singlePage.buffer)).toContain('Page 1 of 1');

      // Case 2: Exact 26-row boundary with NO summary rows (financial-integrity / audit-trail style -> exact 1 page, zero blank overflow page)
      vi.spyOn(AuditService, 'queryCompanyAuditLogs')
        .mockResolvedValueOnce({
          logs: [],
          totalCount: 26,
          limit: 1,
          offset: 0,
          hasMore: true,
        })
        .mockResolvedValueOnce({
          logs: Array.from({ length: 26 }, (_, i) => ({
            createdAt: new Date('2026-02-15T10:00:00.000Z'),
            severity: 'INFO',
            action: `ACTION_${i + 1}`,
            entity: 'JournalEntry',
            entityId: `id-${i + 1}`,
            user: { fullName: 'Admin', role: 'ADMIN' },
            correlationId: `corr-${i + 1}`,
            details: `Audit detail ${i + 1}`,
          })) as any,
          totalCount: 26,
          limit: 200,
          offset: 0,
          hasMore: false,
        });
      const exact26NoSummary = await ReportExportService.exportReport(adminActor, 'audit-trail', {
        format: 'pdf',
      });
      expect(extractPdfPageCount(exact26NoSummary.buffer)).toBe(1);
      expect(
        computeTabularPdfPageCount(26, 0, { bottomLimit: LANDSCAPE_A4_BOTTOM_LIMIT })
      ).toBe(1);
      expect(extractDecodedPdfText(exact26NoSummary.buffer)).toContain('Page 1 of 1');

      // Case 3: Exact 26 data rows + 1 summary row (trial-balance TOTALS row crosses onto Page 2 -> exact 2 pages, zero blank page 3)
      vi.spyOn(AccountingReportService, 'getTrialBalance').mockResolvedValueOnce(
        buildTrialBalanceFixture(26)
      );
      const boundary26PlusSummary = await ReportExportService.exportReport(
        adminActor,
        'trial-balance',
        {
          format: 'pdf',
          fromDate: '2026-02-01',
          toDate: '2026-02-28',
        }
      );
      expect(extractPdfPageCount(boundary26PlusSummary.buffer)).toBe(2);
      expect(
        computeTabularPdfPageCount(26, 1, { bottomLimit: LANDSCAPE_A4_BOTTOM_LIMIT })
      ).toBe(2);
      const boundary26Text = extractDecodedPdfText(boundary26PlusSummary.buffer);
      expect(boundary26Text).toContain('Page 1 of 2');
      expect(boundary26Text).toContain('Page 2 of 2');
      expect(boundary26Text).not.toContain('Page 3 of');

      // Case 4: Multi-page report (60 data rows + 1 summary row -> exact 3 pages, all footers share identical UTC timestamp)
      vi.spyOn(AccountingReportService, 'getTrialBalance').mockResolvedValueOnce(
        buildTrialBalanceFixture(60)
      );
      const multiPage = await ReportExportService.exportReport(adminActor, 'trial-balance', {
        format: 'pdf',
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
      });
      expect(extractPdfPageCount(multiPage.buffer)).toBe(3);
      expect(
        computeTabularPdfPageCount(60, 1, { bottomLimit: LANDSCAPE_A4_BOTTOM_LIMIT })
      ).toBe(3);
      const multiPageText = extractDecodedPdfText(multiPage.buffer);
      const footerMatches = Array.from(
        multiPageText.matchAll(
          /Generated (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) UTC\s+\|\s+Page (\d+) of (\d+)/g
        )
      );
      expect(footerMatches).toHaveLength(3);
      expect(footerMatches.map((m) => `${m[2]}/${m[3]}`)).toEqual(['1/3', '2/3', '3/3']);
      // All 3 pages share the exact same single UTC timestamp captured before rendering
      expect(new Set(footerMatches.map((m) => m[1])).size).toBe(1);

      // Verify bufferPages: false on every single rendered PDFDocument & zero retroactive buffering calls
      expect(endSpy).toHaveBeenCalledTimes(4);
      expect(observedBufferPagesFlags).toEqual([false, false, false, false]);
      expect(bufferedRangeSpy).not.toHaveBeenCalled();
      expect(switchToPageSpy).not.toHaveBeenCalled();
    });
  });
});

