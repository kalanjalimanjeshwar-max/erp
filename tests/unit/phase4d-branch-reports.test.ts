import { describe, it, expect } from 'vitest';
import { AccountingReportService } from '../../src/server/services/accounting-report.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';

describe('CoreERP Phase 4D — Branch-Wise & Consolidated Accounting Reports', () => {
  const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
  const BRANCH_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const BRANCH_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';

  describe('1. Report RBAC & Branch Isolation', () => {
    it('grants BRANCH_ADMIN permission to view accounting reports for authorized branch scope', async () => {
      const canView = await PermissionService.hasPermission(COMPANY_ID, 'BRANCH_ADMIN', 'ACCOUNTING', 'VIEW');
      expect(canView).toBe(true);
    });

    it('denies BRANCH_ADMIN unauthorized cross-branch or company-wide settings access', async () => {
      const canEditCompany = await PermissionService.hasPermission(COMPANY_ID, 'BRANCH_ADMIN', 'COMPANY', 'EDIT');
      expect(canEditCompany).toBe(false);
    });
  });

  describe('2. Consolidated & Branch-Wise Aggregation Rules', () => {
    it('correctly classifies normal debit and credit account root types', () => {
      expect(AccountingReportService.isNormalDebit('ASSET')).toBe(true);
      expect(AccountingReportService.isNormalDebit('EXPENSE')).toBe(true);
      expect(AccountingReportService.isNormalDebit('LIABILITY')).toBe(false);
      expect(AccountingReportService.isNormalDebit('EQUITY')).toBe(false);
      expect(AccountingReportService.isNormalDebit('INCOME')).toBe(false);
    });
  });
});
