import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';
import {
  BACKUP_COMPANY_MODELS,
  CURRENT_BACKUP_MIGRATION_COUNT,
  CURRENT_BACKUP_SCHEMA_VERSION,
} from '../../src/server/services/backup-schema-registry.js';
import { BackupCryptoService } from '../../src/server/security/backup-crypto.service.js';
import {
  RestoreValidatorService,
  RestoreValidationError,
} from '../../src/server/services/restore-validator.service.js';
import {
  RestoreAccountingVerifier,
  RestoreAccountingVerificationError,
} from '../../src/server/services/restore-accounting-verifier.service.js';
import {
  PAYMENT_LEDGER_CLASSIFICATION_MAP,
  isClassificationCompatibleWithRootType,
  isValidPaymentLedgerClassification,
} from '../../src/shared/payment-classification.js';
import { DEFAULT_DOCUMENT_PREFIXES } from '../../src/server/services/document-sequence.service.js';

const COMPANY_A = '11111111-1111-4111-a111-111111111111';
const USER_1 = '22222222-2222-4222-a222-222222222201';
const USER_2 = '22222222-2222-4222-a222-222222222202';
const USER_3 = '22222222-2222-4222-a222-222222222203';
const EMP_1 = '33333333-3333-4333-a333-333333333301';
const EMP_2 = '33333333-3333-4333-a333-333333333302';
const GROUP_ASSET = '44444444-4444-4444-a444-444444444401';
const GROUP_EXP = '44444444-4444-4444-a444-444444444402';
const LEDGER_BANK = '55555555-5555-4555-a555-555555555501';
const LEDGER_RECOVERABLE = '55555555-5555-4555-a555-555555555502';
const LEDGER_BAD_DEBT = '55555555-5555-4555-a555-555555555503';
const LEDGER_ADV = '55555555-5555-4555-a555-555555555504';
const JE_1 = '66666666-6666-4666-a666-666666666601';
const JE_2 = '66666666-6666-4666-a666-666666666602';
const JE_3 = '66666666-6666-4666-a666-666666666603';
const JE_4 = '66666666-6666-4666-a666-666666666604';
const FS_1 = '77777777-7777-4777-a777-777777777701';
const FS_2 = '77777777-7777-4777-a777-777777777702';
const PV_1 = '88888888-8888-4888-a888-888888888801';
const WO_1 = '99999999-9999-4999-a999-999999999901';
const RCP_1 = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaa01';

const PASSPHRASE = 'Phase5eA-Test-Passphrase-2026!';
const FAST_KDF = { N: 1024, r: 8, p: 1 };
const nowIso = '2026-12-30T00:00:00.000Z';
const dateIso = '2026-12-15T00:00:00.000Z';

function baseRows(): Map<string, Record<string, unknown>[]> {
  const m = new Map<string, Record<string, unknown>[]>();
  m.set('Company', [
    {
      id: COMPANY_A,
      code: 'ACME',
      name: 'Acme Corp',
      currency: 'USD',
      timezone: 'UTC',
      isConfigured: true,
      country: 'US',
      fiscalYearStartMonth: 1,
      defaultDocumentLanguage: 'EN',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ]);
  m.set('User', [
    {
      id: USER_1,
      companyId: COMPANY_A,
      email: 'maker@acme.test',
      fullName: 'Maker Admin',
      passwordHash: '$2a$10$abcdefghijklmnopqrstuu',
      role: 'ADMIN',
      isActive: true,
      tokenVersion: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: USER_2,
      companyId: COMPANY_A,
      email: 'checker@acme.test',
      fullName: 'Checker Admin',
      passwordHash: '$2a$10$abcdefghijklmnopqrstuu',
      role: 'SUPER_ADMIN',
      isActive: true,
      tokenVersion: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: USER_3,
      companyId: COMPANY_A,
      email: 'poster@acme.test',
      fullName: 'Poster Admin',
      passwordHash: '$2a$10$abcdefghijklmnopqrstuu',
      role: 'ADMIN',
      isActive: true,
      tokenVersion: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ]);
  m.set('AccountGroup', [
    {
      id: GROUP_ASSET,
      companyId: COMPANY_A,
      code: '1000',
      name: 'Assets',
      rootType: 'ASSET',
      isSystem: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: GROUP_EXP,
      companyId: COMPANY_A,
      code: '5000',
      name: 'Expenses',
      rootType: 'EXPENSE',
      isSystem: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ]);
  m.set('AccountLedger', [
    {
      id: LEDGER_BANK,
      companyId: COMPANY_A,
      groupId: GROUP_ASSET,
      name: 'Main Bank',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'DEBIT',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: LEDGER_RECOVERABLE,
      companyId: COMPANY_A,
      groupId: GROUP_ASSET,
      name: 'Employee Recoverable Control',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'DEBIT',
      paymentClassification: 'EMPLOYEE_RECOVERABLE',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: LEDGER_BAD_DEBT,
      companyId: COMPANY_A,
      groupId: GROUP_EXP,
      name: 'Bad Debt Expense',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'DEBIT',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: LEDGER_ADV,
      companyId: COMPANY_A,
      groupId: GROUP_ASSET,
      name: 'Employee Advance Pool',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'DEBIT',
      paymentClassification: 'EMPLOYEE_ADVANCE',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ]);
  m.set('JournalEntry', [
    {
      id: JE_1,
      companyId: COMPANY_A,
      voucherNumber: 'JV-2026-00001',
      entryDate: dateIso,
      narration: 'F&F Posting',
      status: 'POSTED',
      totalDebit: '500.0000',
      totalCredit: '500.0000',
      createdByUserId: USER_1,
      postedByUserId: USER_2,
      postedAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: JE_2,
      companyId: COMPANY_A,
      voucherNumber: 'JV-2026-00002',
      entryDate: dateIso,
      narration: 'Write-off Posting',
      status: 'POSTED',
      totalDebit: '100.0000',
      totalCredit: '100.0000',
      createdByUserId: USER_1,
      postedByUserId: USER_2,
      postedAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: JE_3,
      companyId: COMPANY_A,
      voucherNumber: 'JV-2026-00003',
      entryDate: dateIso,
      narration: 'Recovery Receipt Posting',
      status: 'POSTED',
      totalDebit: '250.0000',
      totalCredit: '250.0000',
      createdByUserId: USER_1,
      postedByUserId: USER_2,
      postedAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: JE_4,
      companyId: COMPANY_A,
      voucherNumber: 'JV-2026-00004',
      entryDate: dateIso,
      narration: 'Advance PV Posting',
      status: 'POSTED',
      totalDebit: '1000.0000',
      totalCredit: '1000.0000',
      createdByUserId: USER_1,
      postedByUserId: USER_2,
      postedAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ]);
  m.set('JournalLine', [
    {
      id: '67676767-6767-4676-a676-676767676701',
      companyId: COMPANY_A,
      journalId: JE_2,
      lineNumber: 1,
      ledgerId: LEDGER_BAD_DEBT,
      debit: '100.0000',
      credit: '0.0000',
      createdAt: nowIso,
    },
    {
      id: '67676767-6767-4676-a676-676767676702',
      companyId: COMPANY_A,
      journalId: JE_2,
      lineNumber: 2,
      ledgerId: LEDGER_RECOVERABLE,
      debit: '0.0000',
      credit: '100.0000',
      createdAt: nowIso,
    },
    {
      id: '67676767-6767-4676-a676-676767676703',
      companyId: COMPANY_A,
      journalId: JE_3,
      lineNumber: 1,
      ledgerId: LEDGER_BANK,
      debit: '250.0000',
      credit: '0.0000',
      createdAt: nowIso,
    },
    {
      id: '67676767-6767-4676-a676-676767676704',
      companyId: COMPANY_A,
      journalId: JE_3,
      lineNumber: 2,
      ledgerId: LEDGER_RECOVERABLE,
      debit: '0.0000',
      credit: '250.0000',
      createdAt: nowIso,
    },
  ]);
  m.set('Employee', [
    {
      id: EMP_1,
      companyId: COMPANY_A,
      employeeCode: 'E1-001',
      fullName: 'Alice First Tenure',
      dateOfJoining: '2024-01-01T00:00:00.000Z',
      employmentType: 'FULL_TIME',
      status: 'EXITED',
      lastWorkingDate: '2026-12-15T00:00:00.000Z',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: EMP_2,
      companyId: COMPANY_A,
      employeeCode: 'E2-001',
      fullName: 'Alice Rehire Tenure',
      dateOfJoining: '2026-12-20T00:00:00.000Z',
      employmentType: 'FULL_TIME',
      status: 'EXITED',
      lastWorkingDate: '2026-12-28T00:00:00.000Z',
      previousEmployeeId: EMP_1,
      rehireApprovedById: USER_2,
      rehireApprovedAt: '2026-12-20T00:00:00.000Z',
      rehireReason: 'Rehired',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ]);
  m.set('PaymentVoucher', [
    {
      id: PV_1,
      companyId: COMPANY_A,
      voucherNumber: 'PV-2026-00001',
      voucherDate: dateIso,
      category: 'EMPLOYEE_ADVANCE',
      paidToLedgerId: LEDGER_ADV,
      paymentFromLedgerId: LEDGER_BANK,
      currency: 'USD',
      amount: '1000.0000',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Salary advance',
      status: 'POSTED',
      journalEntryId: JE_4,
      createdByUserId: USER_1,
      approvedByUserId: USER_1,
      postedByUserId: USER_2,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ]);
  return m;
}

function makeRecoverableSettlement(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: FS_1,
    companyId: COMPANY_A,
    settlementNumber: 'FNF-2026-00001',
    employeeId: EMP_1,
    status: 'POSTED',
    outcome: 'RECOVERABLE',
    currency: 'USD',
    periodStartDate: '2026-12-01T00:00:00.000Z',
    lastWorkingDate: '2026-12-15T00:00:00.000Z',
    settlementDate: dateIso,
    postingDate: dateIso,
    recoverableLedgerId: LEDGER_RECOVERABLE,
    grossEarnings: '700.0000',
    totalDeductions: '200.0000',
    advanceRecoveryTotal: '1000.0000',
    netSettlementAmount: '-500.0000',
    netPayableAmount: '0.0000',
    settledPaidAmount: '0.0000',
    recoverableInitialAmount: '500.0000',
    recoverableCollectedAmount: '250.0000',
    recoverableWrittenOffAmount: '100.0000',
    recoverableRemainingAmount: '150.0000',
    leaveEncashmentEnabled: false,
    noticePayEnabled: false,
    noticeRecoveryEnabled: false,
    gratuityEnabled: false,
    journalEntryId: JE_1,
    createdByUserId: USER_1,
    accountsApprovedByUserId: USER_2,
    postedByUserId: USER_3,
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides,
  };
}

async function buildArchive(tempDir: string, rowsByModel: Map<string, Record<string, unknown>[]>) {
  const archivePath = path.join(tempDir, `phase5ea-${crypto.randomUUID()}.coreerp-backup`);
  await BackupCryptoService.writeEncryptedArchive({
    outputPath: archivePath,
    passphrase: PASSPHRASE,
    metadata: {
      backupId: crypto.randomUUID(),
      companyId: COMPANY_A,
      companyCode: 'ACME',
      companyName: 'Acme Corp',
      createdAt: nowIso,
      schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
      migrationCount: CURRENT_BACKUP_MIGRATION_COUNT,
      encryptionMode: 'PASSPHRASE',
      exportedModels: BACKUP_COMPANY_MODELS.map((m) => m.modelName),
      excludedGlobalModels: ['SystemSetting'],
      bankSecretCount: 0,
      kdfParamsOverride: FAST_KDF,
    },
    writeEntries: async (writer) => {
      for (const desc of BACKUP_COMPANY_MODELS) {
        const rows = rowsByModel.get(desc.modelName) || [];
        const ndjson = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length > 0 ? '\n' : '');
        await writer.writeBufferEntry({
          path: `db/${desc.modelName}.ndjson`,
          kind: 'database',
          content: Buffer.from(ndjson, 'utf8'),
          rowCount: rows.length,
        });
      }
      await writer.writeBufferEntry({
        path: 'secrets/bank-secrets.json',
        kind: 'secrets',
        content: Buffer.from(
          JSON.stringify({ version: 1, companyId: COMPANY_A, secretCount: 0, secrets: {} }),
          'utf8'
        ),
      });
    },
  });
  return archivePath;
}

describe('CoreERP Phase 5E-A — Final Settlement Schema & Backup Foundation', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coreerp-phase5ea-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('registers FINAL_SETTLEMENT numbering prefix and EMPLOYEE_RECOVERABLE ASSET classification', () => {
    expect(DEFAULT_DOCUMENT_PREFIXES.FINAL_SETTLEMENT).toBe('FNF');
    expect(isValidPaymentLedgerClassification('EMPLOYEE_RECOVERABLE')).toBe(true);
    expect(PAYMENT_LEDGER_CLASSIFICATION_MAP.EMPLOYEE_RECOVERABLE.allowedRootTypes).toEqual([
      'ASSET',
    ]);
    expect(isClassificationCompatibleWithRootType('EMPLOYEE_RECOVERABLE', 'ASSET')).toBe(true);
    expect(isClassificationCompatibleWithRootType('EMPLOYEE_RECOVERABLE', 'LIABILITY')).toBe(false);
    expect(isClassificationCompatibleWithRootType('EMPLOYEE_RECOVERABLE', 'INCOME')).toBe(false);
  });

  it('preserves CustomerReceipt.customerId NOT NULL and AccountLedger @@unique([companyId, employeeId]) invariants in schema.prisma', () => {
    const schema = fs.readFileSync(path.resolve(process.cwd(), 'prisma/schema.prisma'), 'utf-8');

    const receiptBlock = schema.slice(
      schema.indexOf('model CustomerReceipt {'),
      schema.indexOf('model CustomerReceiptLine {')
    );
    expect(receiptBlock).toMatch(/customerId\s+String\s+@db\.Uuid/);
    expect(receiptBlock).not.toMatch(/customerId\s+String\?/);

    const ledgerBlock = schema.slice(
      schema.indexOf('model AccountLedger {'),
      schema.indexOf('model JournalEntry {')
    );
    expect(ledgerBlock).toContain('@@unique([companyId, employeeId])');

    // Policy flags default OFF
    const fsBlock = schema.slice(
      schema.indexOf('model FinalSettlement {'),
      schema.indexOf('model FinalSettlementLine {')
    );
    expect(fsBlock).toMatch(/leaveEncashmentEnabled\s+Boolean\s+@default\(false\)/);
    expect(fsBlock).toMatch(/noticePayEnabled\s+Boolean\s+@default\(false\)/);
    expect(fsBlock).toMatch(/noticeRecoveryEnabled\s+Boolean\s+@default\(false\)/);
    expect(fsBlock).toMatch(/gratuityEnabled\s+Boolean\s+@default\(false\)/);
  });

  it('validates a complete Phase 5E-A backup archive with recoverable F&F, line, advance recovery, write-off, and separate recovery receipt', async () => {
    const rows = baseRows();
    rows.set('FinalSettlement', [makeRecoverableSettlement()]);
    rows.set('FinalSettlementLine', [
      {
        id: 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbb01',
        companyId: COMPANY_A,
        finalSettlementId: FS_1,
        lineNumber: 1,
        lineType: 'PRORATED_SALARY',
        description: 'Prorated salary through lastWorkingDate',
        isDeduction: false,
        amount: '700.0000',
        createdAt: nowIso,
      },
    ]);
    rows.set('FinalSettlementAdvanceRecovery', [
      {
        id: 'cccccccc-cccc-4ccc-accc-cccccccccc01',
        companyId: COMPANY_A,
        finalSettlementId: FS_1,
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        voucherAmountSnapshot: '1000.0000',
        recoveryAmount: '1000.0000',
        createdAt: nowIso,
      },
    ]);
    rows.set('FinalSettlementWriteOff', [
      {
        id: WO_1,
        companyId: COMPANY_A,
        finalSettlementId: FS_1,
        writeOffNumber: 'WO-2026-00001',
        currency: 'USD',
        amount: '100.0000',
        writeOffDate: dateIso,
        reason: 'Uncollectible balance',
        expenseLedgerId: LEDGER_BAD_DEBT,
        recoverableLedgerId: LEDGER_RECOVERABLE,
        status: 'APPROVED',
        journalEntryId: JE_2,
        requestedByUserId: USER_1,
        requestedAt: nowIso,
        approvedByUserId: USER_2,
        approvedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ]);
    rows.set('EmployeeRecoveryReceipt', [
      {
        id: RCP_1,
        companyId: COMPANY_A,
        receiptNumber: 'ERR-2026-00001',
        receiptDate: dateIso,
        employeeId: EMP_1,
        finalSettlementId: FS_1,
        currency: 'USD',
        amount: '250.0000',
        paymentMethod: 'BANK_TRANSFER',
        bankAccountId: null,
        bankAccountUnidentified: true,
        counterpartyName: 'Alice Employee',
        unidentifiedBankExplanation: 'Receiving company bank account not identified on archive fixture.',
        receivingLedgerId: LEDGER_BANK,
        recoverableLedgerId: LEDGER_RECOVERABLE,
        journalEntryId: JE_3,
        status: 'POSTED',
        createdByUserId: USER_1,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ]);

    const archive = await buildArchive(tempDir, rows);
    const validated = await RestoreValidatorService.validateAndParseArchive({
      archivePath: archive,
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    expect(validated.hydratedRowsByModel.get('FinalSettlement')).toHaveLength(1);
    expect(validated.hydratedRowsByModel.get('EmployeeRecoveryReceipt')).toHaveLength(1);
    validated.dispose();
  });

  it('rejects duplicate active FinalSettlement for same Employee while allowing separate settlements for E1 and E2', async () => {
    const noChildrenTotals = {
      recoverableCollectedAmount: '0.0000',
      recoverableWrittenOffAmount: '0.0000',
      recoverableRemainingAmount: '500.0000',
    };
    const rowsOk = baseRows();
    rowsOk.set('FinalSettlement', [
      makeRecoverableSettlement({
        id: FS_1,
        employeeId: EMP_1,
        settlementNumber: 'FNF-2026-00001',
        ...noChildrenTotals,
      }),
      makeRecoverableSettlement({
        id: FS_2,
        employeeId: EMP_2,
        settlementNumber: 'FNF-2026-00002',
        journalEntryId: JE_2,
        ...noChildrenTotals,
      }),
    ]);
    const valid = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(tempDir, rowsOk),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    valid.dispose();

    const rowsDup = baseRows();
    rowsDup.set('FinalSettlement', [
      makeRecoverableSettlement({
        id: FS_1,
        employeeId: EMP_1,
        settlementNumber: 'FNF-2026-00001',
        ...noChildrenTotals,
      }),
      makeRecoverableSettlement({
        id: FS_2,
        employeeId: EMP_1,
        settlementNumber: 'FNF-2026-00002',
        journalEntryId: JE_2,
        ...noChildrenTotals,
      }),
    ]);
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, rowsDup),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toBeInstanceOf(RestoreValidationError);
  });

  it('rejects four-eyes violations and broken recoverable balance math in RestoreValidatorService', async () => {
    // 1. Same accountsApprovedByUserId and postedByUserId
    const rowsSoD = baseRows();
    rowsSoD.set('FinalSettlement', [
      makeRecoverableSettlement({ accountsApprovedByUserId: USER_1, postedByUserId: USER_1 }),
    ]);
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, rowsSoD),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/four-eyes/i);

    // 2. Write-off same requester and approver
    const rowsWoSoD = baseRows();
    rowsWoSoD.set('FinalSettlement', [makeRecoverableSettlement()]);
    rowsWoSoD.set('FinalSettlementWriteOff', [
      {
        id: WO_1,
        companyId: COMPANY_A,
        finalSettlementId: FS_1,
        writeOffNumber: 'WO-2026-00001',
        amount: '100.0000',
        writeOffDate: dateIso,
        reason: 'Self-approved',
        expenseLedgerId: LEDGER_BAD_DEBT,
        recoverableLedgerId: LEDGER_RECOVERABLE,
        status: 'APPROVED',
        journalEntryId: JE_2,
        requestedByUserId: USER_1,
        requestedAt: nowIso,
        approvedByUserId: USER_1,
        approvedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ]);
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, rowsWoSoD),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/four-eyes/i);

    // 3. Broken recoverableRemainingAmount math
    const rowsMath = baseRows();
    rowsMath.set('FinalSettlement', [
      makeRecoverableSettlement({ recoverableRemainingAmount: '999.0000' }),
    ]);
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, rowsMath),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/recoverableRemainingAmount/);

    // 4. Advance recovery exceeds voucherAmountSnapshot
    const rowsAdv = baseRows();
    rowsAdv.set('FinalSettlement', [makeRecoverableSettlement()]);
    rowsAdv.set('FinalSettlementAdvanceRecovery', [
      {
        id: 'cccccccc-cccc-4ccc-accc-cccccccccc01',
        companyId: COMPANY_A,
        finalSettlementId: FS_1,
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        voucherAmountSnapshot: '500.0000',
        recoveryAmount: '600.0000',
        createdAt: nowIso,
      },
    ]);
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, rowsAdv),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/recoveryAmount/);
  });

  it('verifies Phase 5E-A accounting invariants in RestoreAccountingVerifier (and rejects employee mismatch)', async () => {
    const makeTx = (receiptEmployeeId: string) => ({
      branch: { findMany: async () => [] },
      accountGroup: { findMany: async () => [{ id: GROUP_ASSET, code: '1000', parentGroupId: null }] },
      accountLedger: {
        findMany: async () => [
          { id: LEDGER_BANK, name: 'Bank', branchId: null, groupId: GROUP_ASSET, employeeId: null },
          {
            id: LEDGER_RECOVERABLE,
            name: 'Recoverable',
            branchId: null,
            groupId: GROUP_ASSET,
            employeeId: null,
          },
        ],
      },
      companyBankAccount: { findMany: async () => [] },
      journalEntry: {
        findMany: async () => [
          {
            id: JE_1,
            branchId: null,
            voucherNumber: 'JV-1',
            status: 'POSTED',
            totalDebit: new Prisma.Decimal('100.0000'),
            totalCredit: new Prisma.Decimal('100.0000'),
            reversalOfId: null,
          },
          {
            id: JE_3,
            branchId: null,
            voucherNumber: 'JV-3',
            status: 'POSTED',
            totalDebit: new Prisma.Decimal('40.0000'),
            totalCredit: new Prisma.Decimal('40.0000'),
            reversalOfId: null,
          },
        ],
      },
      journalLine: {
        findMany: async () => [
          {
            id: 'jl-1',
            branchId: null,
            journalId: JE_1,
            ledgerId: LEDGER_RECOVERABLE,
            debit: new Prisma.Decimal('100.0000'),
            credit: new Prisma.Decimal('0.0000'),
          },
          {
            id: 'jl-2',
            branchId: null,
            journalId: JE_1,
            ledgerId: LEDGER_BANK,
            debit: new Prisma.Decimal('0.0000'),
            credit: new Prisma.Decimal('100.0000'),
          },
          {
            id: 'jl-3',
            branchId: null,
            journalId: JE_3,
            ledgerId: LEDGER_BANK,
            debit: new Prisma.Decimal('40.0000'),
            credit: new Prisma.Decimal('0.0000'),
          },
          {
            id: 'jl-4',
            branchId: null,
            journalId: JE_3,
            ledgerId: LEDGER_RECOVERABLE,
            debit: new Prisma.Decimal('0.0000'),
            credit: new Prisma.Decimal('40.0000'),
          },
        ],
      },
      customer: { findMany: async () => [] },
      quotation: { findMany: async () => [] },
      quotationLine: { findMany: async () => [] },
      invoice: { findMany: async () => [] },
      invoiceLine: { findMany: async () => [] },
      customerReceipt: { findMany: async () => [] },
      customerReceiptLine: { findMany: async () => [] },
      receiptAllocation: { findMany: async () => [] },
      employee: {
        findMany: async () => [
          { id: EMP_1, employeeCode: 'E1', ledgerId: null },
          { id: EMP_2, employeeCode: 'E2', ledgerId: null },
        ],
      },
      payslip: { findMany: async () => [] },
      expenseClaim: { findMany: async () => [] },
      expenseClaimLine: { findMany: async () => [] },
      paymentVoucher: { findMany: async () => [] },
      paymentVoucherLine: { findMany: async () => [] },
      documentNumberSequence: { findMany: async () => [] },
      finalSettlement: {
        findMany: async () => [
          {
            id: FS_1,
            branchId: null,
            settlementNumber: 'FNF-2026-00001',
            employeeId: EMP_1,
            status: 'POSTED',
            outcome: 'RECOVERABLE',
            employeePayableLedgerId: null,
            recoverableLedgerId: LEDGER_RECOVERABLE,
            grossEarnings: new Prisma.Decimal('0.0000'),
            totalDeductions: new Prisma.Decimal('100.0000'),
            advanceRecoveryTotal: new Prisma.Decimal('0.0000'),
            netSettlementAmount: new Prisma.Decimal('-100.0000'),
            netPayableAmount: new Prisma.Decimal('0.0000'),
            settledPaidAmount: new Prisma.Decimal('0.0000'),
            recoverableInitialAmount: new Prisma.Decimal('100.0000'),
            recoverableCollectedAmount: new Prisma.Decimal('40.0000'),
            recoverableWrittenOffAmount: new Prisma.Decimal('0.0000'),
            recoverableRemainingAmount: new Prisma.Decimal('60.0000'),
            journalEntryId: JE_1,
            reversalJournalEntryId: null,
            createdByUserId: USER_1,
            accountsApprovedByUserId: USER_2,
            postedByUserId: USER_3,
          },
        ],
      },
      finalSettlementLine: { findMany: async () => [] },
      finalSettlementAdvanceRecovery: { findMany: async () => [] },
      finalSettlementWriteOff: { findMany: async () => [] },
      employeeRecoveryReceipt: {
        findMany: async () => [
          {
            id: RCP_1,
            branchId: null,
            receiptNumber: 'ERR-2026-00001',
            receiptDate: new Date(dateIso),
            employeeId: receiptEmployeeId,
            finalSettlementId: FS_1,
            amount: new Prisma.Decimal('40.0000'),
            paymentMethod: 'BANK_TRANSFER',
            bankAccountId: null,
            bankAccountUnidentified: true,
            counterpartyName: 'Alice Employee',
            unidentifiedBankExplanation: 'Receiving company bank account not identified on verifier fixture.',
            receivingLedgerId: LEDGER_BANK,
            recoverableLedgerId: LEDGER_RECOVERABLE,
            journalEntryId: JE_3,
            reversalJournalEntryId: null,
            status: 'POSTED',
          },
        ],
      },
    });

    const report = await RestoreAccountingVerifier.verifyCompanyInTransaction(
      makeTx(EMP_1) as unknown as Prisma.TransactionClient,
      COMPANY_A
    );
    expect(report.verified).toBe(true);
    expect(report.finalSettlementCount).toBe(1);
    expect(report.employeeRecoveryReceiptCount).toBe(1);

    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeTx(EMP_2) as unknown as Prisma.TransactionClient,
        COMPANY_A
      )
    ).rejects.toBeInstanceOf(RestoreAccountingVerificationError);
  });
});
