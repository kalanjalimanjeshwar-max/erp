import { describe, it, expect, vi, beforeEach } from 'vitest';
import { inflateRawSync } from 'node:zlib';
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
  REPORT_EXPORT_LIMIT_EXCEEDED_CODE,
  sanitizeExportFilename,
} from '../../src/server/services/report-export.service.js';
import { AccountingReportService } from '../../src/server/services/accounting-report.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { EmployeeStatementService } from '../../src/server/services/employee-statement.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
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
      expect(getStmtSpy).toHaveBeenCalledWith(companyId, ownEmployeeId, {
        fromDate: undefined,
        toDate: undefined,
      });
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
      expect(getStmtSpy).toHaveBeenCalledWith(companyId, coworkerEmployeeId, {
        fromDate: undefined,
        toDate: undefined,
      });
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
});
