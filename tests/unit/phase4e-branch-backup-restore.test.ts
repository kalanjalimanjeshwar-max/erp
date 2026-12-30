import { describe, it, expect } from 'vitest';
import { BACKUP_COMPANY_MODELS } from '../../src/server/services/backup-schema-registry.js';

describe('CoreERP Phase 4E — Multi-Branch Accounting Backup, Restore & Data Integrity', () => {
  it('includes Branch before dependent accounting models in topological backup registry order', () => {
    const branchIndex = BACKUP_COMPANY_MODELS.findIndex((m) => m.modelName === 'Branch');
    const ledgerIndex = BACKUP_COMPANY_MODELS.findIndex((m) => m.modelName === 'AccountLedger');
    const bankAccountIndex = BACKUP_COMPANY_MODELS.findIndex((m) => m.modelName === 'CompanyBankAccount');
    const journalIndex = BACKUP_COMPANY_MODELS.findIndex((m) => m.modelName === 'JournalEntry');
    const invoiceIndex = BACKUP_COMPANY_MODELS.findIndex((m) => m.modelName === 'Invoice');
    const receiptIndex = BACKUP_COMPANY_MODELS.findIndex((m) => m.modelName === 'CustomerReceipt');
    const voucherIndex = BACKUP_COMPANY_MODELS.findIndex((m) => m.modelName === 'PaymentVoucher');
    const claimIndex = BACKUP_COMPANY_MODELS.findIndex((m) => m.modelName === 'ExpenseClaim');

    expect(branchIndex).toBeGreaterThan(-1);
    expect(ledgerIndex).toBeGreaterThan(branchIndex);
    expect(bankAccountIndex).toBeGreaterThan(branchIndex);
    expect(journalIndex).toBeGreaterThan(branchIndex);
    expect(invoiceIndex).toBeGreaterThan(branchIndex);
    expect(receiptIndex).toBeGreaterThan(branchIndex);
    expect(voucherIndex).toBeGreaterThan(branchIndex);
    expect(claimIndex).toBeGreaterThan(branchIndex);
  });

  it('preserves all 53 company-scoped models including branch, multi-branch accounting, Phase 5E-A F&F, and Phase 5E-B2-A advance allocation tables', () => {
    expect(BACKUP_COMPANY_MODELS.length).toBe(53);
    const modelNames = BACKUP_COMPANY_MODELS.map((m) => m.modelName);
    expect(modelNames).toContain('Branch');
    expect(modelNames).toContain('UserBranchAccess');
    expect(modelNames).toContain('AccountLedger');
    expect(modelNames).toContain('CompanyBankAccount');
    expect(modelNames).toContain('DocumentNumberSequence');
    expect(modelNames).toContain('JournalEntry');
    expect(modelNames).toContain('JournalLine');
    expect(modelNames).toContain('Invoice');
    expect(modelNames).toContain('CustomerReceipt');
    expect(modelNames).toContain('PaymentVoucher');
    expect(modelNames).toContain('ExpenseClaim');
    expect(modelNames).toContain('FinalSettlement');
    expect(modelNames).toContain('FinalSettlementLine');
    expect(modelNames).toContain('EmployeeAdvanceAllocation');
    expect(modelNames).toContain('FinalSettlementAdvanceRecovery');
    expect(modelNames).toContain('FinalSettlementWriteOff');
    expect(modelNames).toContain('EmployeeRecoveryReceipt');
  });
});
