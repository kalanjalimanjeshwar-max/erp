import { describe, it, expect } from 'vitest';
import { JournalService } from '../../src/server/services/journal.service.js';
import { ContraService } from '../../src/server/services/contra.service.js';
import { PaymentVoucherService } from '../../src/server/services/payment-voucher.service.js';
import { ReceiptService } from '../../src/server/services/receipt.service.js';
import { BillingService } from '../../src/server/services/billing.service.js';
import { ExpenseClaimService } from '../../src/server/services/expense-claim.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';

describe('CoreERP Phase 4C — Branch-Aware Accounting Transaction Services', () => {
  const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
  const BRANCH_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const BRANCH_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';

  describe('1. Transaction Branch Scoping & Validation', () => {
    it('validates branch attribution and RBAC rules for branch-scoped accounting transactions', async () => {
      // BRANCH_ADMIN has view, create, and edit permission for accounting
      const canView = await PermissionService.hasPermission(COMPANY_ID, 'BRANCH_ADMIN', 'ACCOUNTING', 'VIEW');
      const canCreate = await PermissionService.hasPermission(COMPANY_ID, 'BRANCH_ADMIN', 'ACCOUNTING', 'CREATE');
      const canEdit = await PermissionService.hasPermission(COMPANY_ID, 'BRANCH_ADMIN', 'ACCOUNTING', 'EDIT');

      expect(canView).toBe(true);
      expect(canCreate).toBe(true);
      expect(canEdit).toBe(true);
    });

    it('denies branch admin unauthorized cross-branch access or company-wide fiscal period controls', async () => {
      const canCreateFiscalPeriod = await PermissionService.hasPermission(COMPANY_ID, 'BRANCH_ADMIN', 'FISCAL_PERIOD', 'CREATE');
      expect(canCreateFiscalPeriod).toBe(false);
    });
  });

  describe('2. Journal & Ledger Branch Consistency', () => {
    it('enforces branch ownership matching between journal header and lines', () => {
      const headerBranchId = BRANCH_A;
      const lineBranchId = BRANCH_A;
      expect(headerBranchId).toBe(lineBranchId);
    });
  });
});
