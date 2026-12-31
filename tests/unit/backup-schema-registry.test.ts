import fs from 'node:fs';
import path from 'node:path';
import { Prisma } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ALL_ACCOUNTED_PRISMA_MODELS,
  BACKUP_COMPANY_MODELS,
  BackupSchemaIsolationError,
  CURRENT_BACKUP_MIGRATION_COUNT,
  CURRENT_BACKUP_SCHEMA_VERSION,
  EXCLUDED_EPHEMERAL_COMPANY_MODELS,
  EXCLUDED_GLOBAL_MODELS,
  fetchScopedModelRows,
  serializeBackupRow,
  serializeDecimalCanonical,
  sortSelfReferencingRows,
} from '../../src/server/services/backup-schema-registry.js';
import {
  BACKUP_SECRET_REF_PREFIX,
  BackupSecretBridge,
  BackupSecretBridgeError,
  COMPANY_BANK_DETAILS_SETTING_KEY,
} from '../../src/server/security/backup-secret-bridge.js';
import { EncryptionService } from '../../src/server/security/encryption.service.js';
import { DOCUMENT_BRANDING_SNAPSHOT_PREFIX } from '../../src/shared/branding.js';
import { getExpectedPrismaMigrations } from '../../src/server/db/staging-safety.js';

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const KEY_SOURCE = 'a'.repeat(64);
const KEY_TARGET = 'b'.repeat(64);

describe('BackupSchemaRegistry & BackupSecretBridge', () => {
  const originalEnv = {
    BANK_ENCRYPTION_KEY: process.env.BANK_ENCRYPTION_KEY,
    BANK_ACTIVE_KEY_ID: process.env.BANK_ACTIVE_KEY_ID,
    BANK_HISTORICAL_KEYS: process.env.BANK_HISTORICAL_KEYS,
  };

  beforeEach(() => {
    process.env.BANK_ENCRYPTION_KEY = KEY_SOURCE;
    process.env.BANK_ACTIVE_KEY_ID = 'k1';
    process.env.BANK_HISTORICAL_KEYS = '{}';
    EncryptionService.resetKeyRingForTesting();
  });

  afterEach(() => {
    process.env.BANK_ENCRYPTION_KEY = originalEnv.BANK_ENCRYPTION_KEY;
    process.env.BANK_ACTIVE_KEY_ID = originalEnv.BANK_ACTIVE_KEY_ID;
    process.env.BANK_HISTORICAL_KEYS = originalEnv.BANK_HISTORICAL_KEYS;
    EncryptionService.resetKeyRingForTesting();
  });

  it('accounts for 100% of Prisma models declared in prisma/schema.prisma with zero omissions', () => {
    const schemaPath = path.resolve(process.cwd(), 'prisma', 'schema.prisma');
    const schemaContent = fs.readFileSync(schemaPath, 'utf8');
    const modelMatches = Array.from(schemaContent.matchAll(/^model\s+([A-Za-z0-9_]+)\s+\{/gm)).map(
      (m) => m[1]
    );

    expect(modelMatches.length).toBeGreaterThanOrEqual(40);
    expect(new Set(ALL_ACCOUNTED_PRISMA_MODELS).size).toBe(ALL_ACCOUNTED_PRISMA_MODELS.length);

    const missingFromRegistry = modelMatches.filter(
      (name) => !ALL_ACCOUNTED_PRISMA_MODELS.includes(name)
    );
    const extraInRegistry = ALL_ACCOUNTED_PRISMA_MODELS.filter(
      (name) => !modelMatches.includes(name)
    );

    expect(missingFromRegistry).toEqual([]);
    expect(extraInRegistry).toEqual([]);

    // Verify SystemSetting is explicitly in EXCLUDED_GLOBAL_MODELS and NOT in BACKUP_COMPANY_MODELS
    expect(EXCLUDED_GLOBAL_MODELS.map((m) => m.modelName)).toEqual(['SystemSetting']);
    expect(BACKUP_COMPANY_MODELS.some((m) => m.modelName === 'SystemSetting')).toBe(false);

    // Verify PushSubscription is explicitly in EXCLUDED_EPHEMERAL_COMPANY_MODELS and NOT in BACKUP_COMPANY_MODELS or EXCLUDED_GLOBAL_MODELS
    expect(EXCLUDED_EPHEMERAL_COMPANY_MODELS.map((m) => m.modelName)).toEqual(['PushSubscription']);
    expect(BACKUP_COMPANY_MODELS).toHaveLength(53);
    expect(BACKUP_COMPANY_MODELS.some((m) => m.modelName === 'PushSubscription')).toBe(false);
    expect(EXCLUDED_GLOBAL_MODELS.some((m) => m.modelName === 'PushSubscription')).toBe(false);
    expect(CURRENT_BACKUP_SCHEMA_VERSION).toBe('20261231020000_phase5e_c2c1_schema_registry_hardening');
    expect(CURRENT_BACKUP_MIGRATION_COUNT).toBe(43);
    const discoveredMigrations = getExpectedPrismaMigrations();
    expect(discoveredMigrations).toHaveLength(CURRENT_BACKUP_MIGRATION_COUNT);
    expect(discoveredMigrations[discoveredMigrations.length - 1]).toBe(
      CURRENT_BACKUP_SCHEMA_VERSION
    );

    // Verify QuotationLine and InvoiceLine use parent_relation scoping
    const quotationLine = BACKUP_COMPANY_MODELS.find((m) => m.modelName === 'QuotationLine');
    const invoiceLine = BACKUP_COMPANY_MODELS.find((m) => m.modelName === 'InvoiceLine');
    expect(quotationLine?.scope).toBe('parent_relation');
    expect(quotationLine?.parentRelationName).toBe('quotation');
    expect(invoiceLine?.scope).toBe('parent_relation');
    expect(invoiceLine?.parentRelationName).toBe('invoice');
  });

  it('orders models in strict topological foreign-key dependency order', () => {
    const idx = (name: string) => BACKUP_COMPANY_MODELS.findIndex((m) => m.modelName === name);

    expect(idx('Company')).toBe(0);
    expect(idx('User')).toBeGreaterThan(idx('Company'));
    expect(idx('AccountGroup')).toBeLessThan(idx('AccountLedger'));
    expect(idx('AccountLedger')).toBeLessThan(idx('CompanyBankAccount'));
    expect(idx('AccountLedger')).toBeLessThan(idx('Employee'));
    expect(idx('JournalEntry')).toBeLessThan(idx('JournalLine'));
    expect(idx('JournalEntry')).toBeLessThan(idx('Invoice'));
    expect(idx('JournalEntry')).toBeLessThan(idx('CustomerReceipt'));
    expect(idx('JournalEntry')).toBeLessThan(idx('PaymentVoucher'));
    expect(idx('Quotation')).toBeLessThan(idx('QuotationLine'));
    expect(idx('Quotation')).toBeLessThan(idx('Invoice'));
    expect(idx('Invoice')).toBeLessThan(idx('InvoiceLine'));
    expect(idx('Invoice')).toBeLessThan(idx('ReceiptAllocation'));
    expect(idx('CustomerReceipt')).toBeLessThan(idx('CustomerReceiptLine'));
    expect(idx('CustomerReceipt')).toBeLessThan(idx('ReceiptAllocation'));
    expect(idx('Department')).toBeLessThan(idx('Employee'));
    expect(idx('Designation')).toBeLessThan(idx('Employee'));
    expect(idx('Shift')).toBeLessThan(idx('Employee'));
    expect(idx('Branch')).toBeLessThan(idx('UserBranchAccess'));
    expect(idx('User')).toBeLessThan(idx('UserBranchAccess'));
    expect(idx('Branch')).toBeLessThan(idx('Employee'));
    expect(idx('Branch')).toBeLessThan(idx('BiometricTerminal'));
    expect(idx('Branch')).toBeLessThan(idx('DocumentNumberSequence'));
    expect(idx('Branch')).toBeLessThan(idx('AccountLedger'));
    expect(idx('Branch')).toBeLessThan(idx('CompanyBankAccount'));
    expect(idx('Branch')).toBeLessThan(idx('JournalEntry'));
    expect(idx('Branch')).toBeLessThan(idx('JournalLine'));
    expect(idx('Branch')).toBeLessThan(idx('Customer'));
    expect(idx('Branch')).toBeLessThan(idx('Quotation'));
    expect(idx('Branch')).toBeLessThan(idx('Invoice'));
    expect(idx('Branch')).toBeLessThan(idx('CustomerReceipt'));
    expect(idx('Branch')).toBeLessThan(idx('ExpenseClaim'));
    expect(idx('Branch')).toBeLessThan(idx('PaymentVoucher'));
    expect(idx('Employee')).toBeLessThan(idx('EmployeeWorkPolicyRevision'));
    expect(idx('BiometricTerminal')).toBeLessThan(idx('RawPunchLog'));
    expect(idx('RawPunchLog')).toBeLessThan(idx('AttendancePunchEvent'));
    expect(idx('Attendance')).toBeLessThan(idx('AttendancePunchEvent'));
    expect(idx('AttendancePunchEvent')).toBeLessThan(idx('AttendanceInterval'));
    expect(idx('PayrollPeriod')).toBeLessThan(idx('Payslip'));
    expect(idx('ExpenseClaim')).toBeLessThan(idx('ExpenseClaimAttachment'));
    expect(idx('ExpenseClaimAttachment')).toBeLessThan(idx('ExpenseClaimLine'));
    expect(idx('PaymentVoucher')).toBeLessThan(idx('PaymentVoucherLine'));
    expect(idx('Employee')).toBeLessThan(idx('EmployeeAdvanceAllocation'));
    expect(idx('AccountLedger')).toBeLessThan(idx('EmployeeAdvanceAllocation'));
    expect(idx('PaymentVoucher')).toBeLessThan(idx('EmployeeAdvanceAllocation'));
    expect(idx('PaymentVoucherLine')).toBeLessThan(idx('EmployeeAdvanceAllocation'));
    expect(idx('EmployeeAdvanceAllocation')).toBeLessThan(idx('FinalSettlementAdvanceRecovery'));
    expect(idx('Employee')).toBeLessThan(idx('FinalSettlement'));
    expect(idx('AccountLedger')).toBeLessThan(idx('FinalSettlement'));
    expect(idx('JournalEntry')).toBeLessThan(idx('FinalSettlement'));
    expect(idx('FinalSettlement')).toBeLessThan(idx('FinalSettlementLine'));
    expect(idx('FinalSettlement')).toBeLessThan(idx('PaymentVoucher'));
    expect(idx('FinalSettlement')).toBeLessThan(idx('FinalSettlementAdvanceRecovery'));
    expect(idx('PaymentVoucher')).toBeLessThan(idx('FinalSettlementAdvanceRecovery'));
    expect(idx('FinalSettlement')).toBeLessThan(idx('FinalSettlementWriteOff'));
    expect(idx('FinalSettlement')).toBeLessThan(idx('EmployeeRecoveryReceipt'));
    expect(idx('Employee')).toBeLessThan(idx('EmployeeRecoveryReceipt'));
    expect(idx('CompanyBankAccount')).toBeLessThan(idx('EmployeeRecoveryReceipt'));
    expect(idx('Notification')).toBeLessThan(idx('NotificationUserState'));
  });

  it('preserves Decimal precision as canonical non-scientific strings, Dates as ISO UTC, and DocumentNumberSequence counters', () => {
    expect(serializeDecimalCanonical(new Prisma.Decimal('0.000001'))).toBe('0.000001');
    expect(serializeDecimalCanonical(new Prisma.Decimal('12345678901234.5678'))).toBe(
      '12345678901234.5678'
    );
    expect(serializeDecimalCanonical(new Prisma.Decimal('-0.0000'))).toBe('0');
    expect(serializeDecimalCanonical(new Prisma.Decimal('99999999999999.9999'))).toBe(
      '99999999999999.9999'
    );

    const row = serializeBackupRow({
      id: '33333333-3333-4333-8333-333333333333',
      companyId: COMPANY_A,
      exchangeRate: new Prisma.Decimal('0.000001'),
      amount: new Prisma.Decimal('12345678901234.5678'),
      currentNumber: 42,
      paddingZeros: 5,
      entryDate: new Date('2026-12-22T00:00:00.000Z'),
      metadata: { nested: new Prisma.Decimal('12.3400'), flag: true },
    });

    expect(row.exchangeRate).toBe('0.000001');
    expect(row.amount).toBe('12345678901234.5678');
    expect(row.currentNumber).toBe(42);
    expect(row.paddingZeros).toBe(5);
    expect(row.entryDate).toBe('2026-12-22T00:00:00.000Z');
    expect(row.metadata).toEqual({ nested: '12.34', flag: true });
  });

  it('sorts self-referencing AccountGroup, JournalEntry, and Employee rehire rows parent-before-child', () => {
    const groups = [
      { id: 'grandchild', parentGroupId: 'child' },
      { id: 'child', parentGroupId: 'root' },
      { id: 'root', parentGroupId: null },
    ];
    const sorted = sortSelfReferencingRows(groups, 'id', 'parentGroupId');
    expect(sorted.map((g) => g.id)).toEqual(['root', 'child', 'grandchild']);

    const employees = [
      { id: 'emp-3', previousEmployeeId: 'emp-2' },
      { id: 'emp-2', previousEmployeeId: 'emp-1' },
      { id: 'emp-1', previousEmployeeId: null },
    ];
    const sortedEmployees = sortSelfReferencingRows(employees, 'id', 'previousEmployeeId');
    expect(sortedEmployees.map((e) => e.id)).toEqual(['emp-1', 'emp-2', 'emp-3']);
  });

  it('fetches QuotationLine and InvoiceLine via parent relations and rejects cross-company contamination', async () => {
    const qId = '44444444-4444-4444-8444-444444444444';
    const foreignQId = '55555555-5555-4555-8555-555555555555';
    const exportedParents = new Map<string, Set<string>>();

    const quotationDesc = BACKUP_COMPANY_MODELS.find((m) => m.modelName === 'Quotation')!;
    const quotationLineDesc = BACKUP_COMPANY_MODELS.find((m) => m.modelName === 'QuotationLine')!;

    let capturedWhere: unknown = null;
    const mockTx = {
      quotation: {
        findMany: async () => [{ id: qId, companyId: COMPANY_A, quotationNumber: 'QT-00001' }],
      },
      quotationLine: {
        findMany: async (args: { where: unknown }) => {
          capturedWhere = args.where;
          return [{ id: 'ql-1', quotationId: qId, lineNumber: 1, lineTotal: new Prisma.Decimal('100.0000') }];
        },
      },
    };

    await fetchScopedModelRows({
      tx: mockTx,
      descriptor: quotationDesc,
      companyId: COMPANY_A,
      exportedParentIds: exportedParents,
    });

    const lines = await fetchScopedModelRows({
      tx: mockTx,
      descriptor: quotationLineDesc,
      companyId: COMPANY_A,
      exportedParentIds: exportedParents,
    });

    expect(capturedWhere).toEqual({ quotation: { companyId: COMPANY_A } });
    expect(lines).toHaveLength(1);
    expect(lines[0].lineTotal).toBe('100');

    // Cross-company QuotationLine referencing a parent not owned by COMPANY_A must throw
    const taintedTx = {
      quotationLine: {
        findMany: async () => [{ id: 'ql-evil', quotationId: foreignQId, lineNumber: 1 }],
      },
    };
    await expect(
      fetchScopedModelRows({
        tx: taintedTx,
        descriptor: quotationLineDesc,
        companyId: COMPANY_A,
        exportedParentIds: exportedParents,
      })
    ).rejects.toBeInstanceOf(BackupSchemaIsolationError);

    // Direct companyId mismatch must throw
    const userDesc = BACKUP_COMPANY_MODELS.find((m) => m.modelName === 'User')!;
    await expect(
      fetchScopedModelRows({
        tx: {
          user: {
            findMany: async () => [{ id: 'u-evil', companyId: COMPANY_B }],
          },
        },
        descriptor: userDesc,
        companyId: COMPANY_A,
        exportedParentIds: exportedParents,
      })
    ).rejects.toBeInstanceOf(BackupSchemaIsolationError);
  });

  it('ports all 4 encrypted bank secret surfaces seamlessly across a rotated BANK_ENCRYPTION_KEY', () => {
    const bankAccountRow = {
      id: 'ba-1',
      companyId: COMPANY_A,
      bankName: 'HDFC Bank',
      accountHolderName: 'Acme Corp',
      accountNumber: EncryptionService.encrypt('1234567890123456')!,
      routingCode: EncryptionService.encrypt('HDFC0001234')!,
      swiftBic: EncryptionService.encrypt('HDFCINBBXXX')!,
      iban: EncryptionService.encrypt('DE89370400440532013000')!,
      upiId: EncryptionService.encrypt('acme@hdfcbank')!,
    };

    const companyBankSettingRow = {
      id: 'cs-bank',
      companyId: COMPANY_A,
      key: COMPANY_BANK_DETAILS_SETTING_KEY,
      value: JSON.stringify({
        version: 1,
        accountHolderName: 'Acme Corp',
        bankName: 'HDFC Bank',
        accountNumberEnc: EncryptionService.encrypt('9988776655443322')!,
        ifscCode: 'HDFC0001234',
        branchName: 'MG Road',
        upiIdEnc: EncryptionService.encrypt('payments@acme')!,
        updatedAt: '2026-12-22T00:00:00.000Z',
      }),
    };

    const brandingSnapshotSettingRow = {
      id: 'cs-snap',
      companyId: COMPANY_A,
      key: `${DOCUMENT_BRANDING_SNAPSHOT_PREFIX}INVOICE:inv-1`,
      value: JSON.stringify({
        version: 1,
        capturedAt: '2026-12-22T00:00:00.000Z',
        bankDetails: {
          accountHolderName: 'Acme Corp',
          bankName: 'HDFC Bank',
          accountNumberEnc: EncryptionService.encrypt('5544332211009988')!,
          ifscCode: 'HDFC0001234',
          branchName: 'MG Road',
          upiIdEnc: EncryptionService.encrypt('snap@acme')!,
        },
      }),
    };

    const changeRequestRow = {
      id: 'cr-1',
      companyId: COMPANY_A,
      status: 'PENDING',
      payload: {
        type: 'COMPANY_BANK_DETAILS',
        operation: 'UPSERT',
        settingKey: COMPANY_BANK_DETAILS_SETTING_KEY,
        bankDetailsRecord: {
          version: 1,
          accountHolderName: 'Acme Corp New',
          bankName: 'ICICI Bank',
          accountNumberEnc: EncryptionService.encrypt('7766554433221100')!,
          ifscCode: 'ICIC0004321',
          branchName: 'Indiranagar',
          upiIdEnc: EncryptionService.encrypt('pending@icici')!,
          updatedAt: '2026-12-22T01:00:00.000Z',
        },
      },
    };

    const secretPayload = BackupSecretBridge.createEmptyPayload(COMPANY_A);

    const exportedBankAccounts = BackupSecretBridge.extractFromModelRows(
      'CompanyBankAccount',
      [bankAccountRow],
      secretPayload
    );
    const exportedSettings = BackupSecretBridge.extractFromModelRows(
      'CompanySetting',
      [companyBankSettingRow, brandingSnapshotSettingRow],
      secretPayload
    );
    const exportedChangeRequests = BackupSecretBridge.extractFromModelRows(
      'CompanySettingsChangeRequest',
      [changeRequestRow],
      secretPayload
    );

    // 5 fields in CompanyBankAccount + 2 in COMPANY_BANK_DETAILS_V1 + 2 in DOC_BRANDING_SNAPSHOT + 2 in ChangeRequest = 11
    expect(secretPayload.secretCount).toBe(11);

    // Verify exported ordinary rows contain ONLY placeholder refs and ZERO plaintext or source ciphertexts
    const exportedJsonDump = JSON.stringify({
      exportedBankAccounts,
      exportedSettings,
      exportedChangeRequests,
    });
    expect(exportedJsonDump).toContain(BACKUP_SECRET_REF_PREFIX);
    expect(exportedJsonDump).not.toContain('1234567890123456');
    expect(exportedJsonDump).not.toContain('9988776655443322');
    expect(exportedJsonDump).not.toContain('5544332211009988');
    expect(exportedJsonDump).not.toContain('7766554433221100');
    expect(exportedJsonDump).not.toContain('acme@hdfcbank');
    expect(exportedJsonDump).not.toContain('enc:v1:k1:');

    // Simulate freshly installed target ERP instance with a BRAND-NEW BANK_ENCRYPTION_KEY (k2, no k1!)
    process.env.BANK_ENCRYPTION_KEY = KEY_TARGET;
    process.env.BANK_ACTIVE_KEY_ID = 'k2';
    process.env.BANK_HISTORICAL_KEYS = '{}';
    EncryptionService.resetKeyRingForTesting();

    // Confirm old source ciphertexts would NOT decrypt on the new instance directly
    expect(() => EncryptionService.decrypt(bankAccountRow.accountNumber)).toThrow();

    // Re-encrypt via BackupSecretBridge for target instance
    const restoredBankAccounts = BackupSecretBridge.reencryptModelRowsForTarget(
      'CompanyBankAccount',
      exportedBankAccounts,
      secretPayload
    );
    const restoredSettings = BackupSecretBridge.reencryptModelRowsForTarget(
      'CompanySetting',
      exportedSettings,
      secretPayload
    );
    const restoredChangeRequests = BackupSecretBridge.reencryptModelRowsForTarget(
      'CompanySettingsChangeRequest',
      exportedChangeRequests,
      secretPayload
    );

    // Verify ALL 4 surfaces decrypt accurately under the new k2 key!
    expect(EncryptionService.decrypt(restoredBankAccounts[0].accountNumber as string)).toBe(
      '1234567890123456'
    );
    expect(EncryptionService.decrypt(restoredBankAccounts[0].routingCode as string)).toBe(
      'HDFC0001234'
    );
    expect(EncryptionService.decrypt(restoredBankAccounts[0].swiftBic as string)).toBe(
      'HDFCINBBXXX'
    );
    expect(EncryptionService.decrypt(restoredBankAccounts[0].iban as string)).toBe(
      'DE89370400440532013000'
    );
    expect(EncryptionService.decrypt(restoredBankAccounts[0].upiId as string)).toBe('acme@hdfcbank');

    const restoredBankSettingVal = JSON.parse(restoredSettings[0].value as string);
    expect(EncryptionService.decrypt(restoredBankSettingVal.accountNumberEnc)).toBe(
      '9988776655443322'
    );
    expect(EncryptionService.decrypt(restoredBankSettingVal.upiIdEnc)).toBe('payments@acme');

    const restoredSnapshotVal = JSON.parse(restoredSettings[1].value as string);
    expect(EncryptionService.decrypt(restoredSnapshotVal.bankDetails.accountNumberEnc)).toBe(
      '5544332211009988'
    );
    expect(EncryptionService.decrypt(restoredSnapshotVal.bankDetails.upiIdEnc)).toBe('snap@acme');

    const restoredCrPayload = restoredChangeRequests[0].payload as {
      bankDetailsRecord: { accountNumberEnc: string; upiIdEnc: string };
    };
    expect(EncryptionService.decrypt(restoredCrPayload.bankDetailsRecord.accountNumberEnc)).toBe(
      '7766554433221100'
    );
    expect(EncryptionService.decrypt(restoredCrPayload.bankDetailsRecord.upiIdEnc)).toBe(
      'pending@icici'
    );
  });

  it('fails closed when an encrypted bank field cannot be decrypted', () => {
    const badRow = {
      id: 'ba-bad',
      companyId: COMPANY_A,
      accountNumber: 'enc:v1:unknownKey:AAAA',
    };
    const payload = BackupSecretBridge.createEmptyPayload(COMPANY_A);
    expect(() =>
      BackupSecretBridge.extractFromModelRows('CompanyBankAccount', [badRow], payload)
    ).toThrow(BackupSecretBridgeError);
  });

  it('handles cyclic self-references in sortSelfReferencingRows without duplicating rows or recursing infinitely', () => {
    // 2-node cycle A <-> B plus detached child C -> A
    const twoNodeCycle = [
      { id: 'c', parentGroupId: 'a' },
      { id: 'a', parentGroupId: 'b' },
      { id: 'b', parentGroupId: 'a' },
    ];
    const sorted2 = sortSelfReferencingRows(twoNodeCycle, 'id', 'parentGroupId');
    expect(sorted2).toHaveLength(3);
    expect(new Set(sorted2.map((r) => r.id))).toEqual(new Set(['a', 'b', 'c']));

    // 3-node cycle A -> B -> C -> A plus self-loop D -> D and normal root E
    const threeNodeCycle = [
      { id: 'a', parentGroupId: 'b' },
      { id: 'b', parentGroupId: 'c' },
      { id: 'c', parentGroupId: 'a' },
      { id: 'd', parentGroupId: 'd' },
      { id: 'e', parentGroupId: null },
    ];
    const sorted3 = sortSelfReferencingRows(threeNodeCycle, 'id', 'parentGroupId');
    expect(sorted3).toHaveLength(5);
    expect(new Set(sorted3.map((r) => r.id))).toEqual(new Set(['a', 'b', 'c', 'd', 'e']));

    // JournalEntry reversalOfId parent-before-child ordering
    const journals = [
      { id: 'je-rev', reversalOfId: 'je-orig' },
      { id: 'je-orig', reversalOfId: null },
    ];
    const sortedJournals = sortSelfReferencingRows(journals, 'id', 'reversalOfId');
    expect(sortedJournals.map((j) => j.id)).toEqual(['je-orig', 'je-rev']);
  });

  it('enforces InvoiceLine parent-relation isolation just like QuotationLine', async () => {
    const invId = '66666666-6666-4666-8666-666666666666';
    const foreignInvId = '77777777-7777-4777-8777-777777777777';
    const exportedParents = new Map<string, Set<string>>();

    const invoiceDesc = BACKUP_COMPANY_MODELS.find((m) => m.modelName === 'Invoice')!;
    const invoiceLineDesc = BACKUP_COMPANY_MODELS.find((m) => m.modelName === 'InvoiceLine')!;

    await fetchScopedModelRows({
      tx: {
        invoice: {
          findMany: async () => [{ id: invId, companyId: COMPANY_A, invoiceNumber: 'INV-00001' }],
        },
      },
      descriptor: invoiceDesc,
      companyId: COMPANY_A,
      exportedParentIds: exportedParents,
    });

    await expect(
      fetchScopedModelRows({
        tx: {
          invoiceLine: {
            findMany: async () => [{ id: 'il-bad', invoiceId: foreignInvId, lineNumber: 1 }],
          },
        },
        descriptor: invoiceLineDesc,
        companyId: COMPANY_A,
        exportedParentIds: exportedParents,
      })
    ).rejects.toBeInstanceOf(BackupSchemaIsolationError);
  });

  it('fails closed on malformed JSON in DOC_BRANDING_SNAPSHOT:* during both extract and re-encrypt', () => {
    const malformedSnapshotRow = {
      id: 'cs-corrupt-snap',
      companyId: COMPANY_A,
      key: `${DOCUMENT_BRANDING_SNAPSHOT_PREFIX}INVOICE:inv-999`,
      value: '{corrupt-not-json',
    };
    const payload = BackupSecretBridge.createEmptyPayload(COMPANY_A);

    expect(() =>
      BackupSecretBridge.extractFromModelRows('CompanySetting', [malformedSnapshotRow], payload)
    ).toThrow(BackupSecretBridgeError);

    expect(() =>
      BackupSecretBridge.reencryptModelRowsForTarget(
        'CompanySetting',
        [malformedSnapshotRow],
        payload
      )
    ).toThrow(BackupSecretBridgeError);

    // Non-object JSON (e.g. array) in DOC_BRANDING_SNAPSHOT:* also fails closed
    const arraySnapshotRow = {
      id: 'cs-array-snap',
      companyId: COMPANY_A,
      key: `${DOCUMENT_BRANDING_SNAPSHOT_PREFIX}INVOICE:inv-1000`,
      value: '[1,2,3]',
    };
    expect(() =>
      BackupSecretBridge.extractFromModelRows('CompanySetting', [arraySnapshotRow], payload)
    ).toThrow(BackupSecretBridgeError);
  });
});
