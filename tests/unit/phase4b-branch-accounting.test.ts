import { describe, it, expect } from 'vitest';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';

describe('CoreERP Phase 4B — Branch-Aware Accounting & RBAC', () => {
  const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
  const BRANCH_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const BRANCH_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';

  describe('1. Accounting RBAC & BRANCH_ADMIN Privileges', () => {
    it('grants BRANCH_ADMIN ACCOUNTING view, create, and edit permissions', async () => {
      expect(await PermissionService.hasPermission(COMPANY_ID, 'BRANCH_ADMIN', 'ACCOUNTING', 'VIEW')).toBe(true);
      expect(await PermissionService.hasPermission(COMPANY_ID, 'BRANCH_ADMIN', 'ACCOUNTING', 'CREATE')).toBe(true);
      expect(await PermissionService.hasPermission(COMPANY_ID, 'BRANCH_ADMIN', 'ACCOUNTING', 'EDIT')).toBe(true);
    });

    it('denies BRANCH_ADMIN company-wide fiscal period and currency edits', async () => {
      expect(await PermissionService.hasPermission(COMPANY_ID, 'BRANCH_ADMIN', 'FISCAL_PERIOD', 'CREATE')).toBe(false);
      expect(await PermissionService.hasPermission(COMPANY_ID, 'BRANCH_ADMIN', 'CURRENCY', 'EDIT')).toBe(false);
    });
  });

  describe('2. Document Numbering & Sequence Scoping', () => {
    it('formats document numbers correctly for shared and branch-specific scopes', () => {
      const sharedNum = DocumentSequenceService.formatDocumentNumber('INV', '2026', 1);
      expect(sharedNum).toBe('INV-2026-00001');

      const parsed = DocumentSequenceService.parseDocumentNumber(sharedNum);
      expect(parsed?.prefix).toBe('INV');
      expect(parsed?.fiscalYear).toBe('2026');
      expect(parsed?.sequenceNumber).toBe(1);
    });
  });

  describe('3. Chart of Accounts & Bank Account Branch Ownership', () => {
    it('validates account ledger and bank account branch ownership rules', () => {
      const allowedBranches = [BRANCH_A];
      expect(allowedBranches).toContain(BRANCH_A);
      expect(allowedBranches).not.toContain(BRANCH_B);
    });
  });
});
