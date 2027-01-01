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
import { RestoreValidatorService } from '../../src/server/services/restore-validator.service.js';
import {
  RestoreAccountingVerifier,
  RestoreAccountingVerificationError,
} from '../../src/server/services/restore-accounting-verifier.service.js';
import {
  REQUIRED_PHASE5E_CHECK_CONSTRAINTS,
  REQUIRED_PHASE5E_COMPOSITE_FKS,
  REQUIRED_PHASE5E_PARTIAL_UNIQUE_INDEXES,
  buildValidDatabaseParityCatalogMocks,
  verifyDatabaseConstraintParity,
} from '../../src/server/services/restore.service.js';
import { getExpectedPrismaMigrations } from '../../src/server/db/staging-safety.js';

const COMPANY_A = '11111111-1111-4111-a111-111111111111';
const COMPANY_B = '11111111-1111-4111-b111-111111111112';
const BRANCH_1 = '12121212-1212-4121-a121-121212121201';
const BRANCH_2 = '12121212-1212-4121-a121-121212121202';
const USER_1 = '22222222-2222-4222-a222-222222222201';
const USER_2 = '22222222-2222-4222-a222-222222222202';
const USER_3 = '22222222-2222-4222-a222-222222222203';
const EMP_1 = '33333333-3333-4333-a333-333333333301';
const GROUP_ASSET = '44444444-4444-4444-a444-444444444401';
const GROUP_LIAB = '44444444-4444-4444-a444-444444444402';
const GROUP_EXP = '44444444-4444-4444-a444-444444444403';
const LEDGER_BANK = '55555555-5555-4555-a555-555555555501';
const LEDGER_OTHER_BANK = '55555555-5555-4555-a555-555555555502';
const LEDGER_RECOVERABLE = '55555555-5555-4555-a555-555555555503';
const LEDGER_BAD_DEBT = '55555555-5555-4555-a555-555555555504';
const LEDGER_EMP_PAYABLE = '55555555-5555-4555-a555-555555555505';
const BANK_ACC_1 = '56565656-5656-4565-a565-565656565601';
const BANK_ACC_OTHER_CO = '56565656-5656-4565-a565-565656565602';
const JE_1 = '66666666-6666-4666-a666-666666666601';
const JE_2 = '66666666-6666-4666-a666-666666666602';
const JE_3 = '66666666-6666-4666-a666-666666666603';
const FS_1 = '77777777-7777-4777-a777-777777777701';
const PV_1 = '88888888-8888-4888-a888-888888888801';
const WO_1 = 'cccccccc-cccc-4ccc-cccc-cccccccccc01';
const RCP_1 = 'dddddddd-dddd-4ddd-dddd-dddddddddd01';

const PASSPHRASE = 'Phase5eC2C1-Test-Passphrase-2026!';
const FAST_KDF = { N: 1024, r: 8, p: 1 };
const nowIso = '2026-12-31T10:00:00.000Z';
const dateIso = '2026-12-31T00:00:00.000Z';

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
      email: 'creator@acme.test',
      fullName: 'Creator User',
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
      email: 'approver@acme.test',
      fullName: 'Approver User',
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
      fullName: 'Poster User',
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
      id: GROUP_LIAB,
      companyId: COMPANY_A,
      code: '2000',
      name: 'Liabilities',
      rootType: 'LIABILITY',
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
      id: LEDGER_OTHER_BANK,
      companyId: COMPANY_A,
      groupId: GROUP_ASSET,
      name: 'Secondary Bank',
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
      name: 'Employee Recoverable',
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
      id: LEDGER_EMP_PAYABLE,
      companyId: COMPANY_A,
      groupId: GROUP_LIAB,
      name: 'Employee Payable',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'CREDIT',
      paymentClassification: 'EMPLOYEE_PAYABLE',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ]);
  m.set('CompanyBankAccount', [
    {
      id: BANK_ACC_1,
      companyId: COMPANY_A,
      bankName: 'Acme Bank',
      accountHolderName: 'Acme Corp',
      accountNumber: '111122223333',
      currency: 'USD',
      isDefault: true,
      isActive: true,
      showOnInvoices: true,
      showOnQuotations: false,
      ledgerId: LEDGER_BANK,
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
      postedByUserId: USER_3,
      postedAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: JE_2,
      companyId: COMPANY_A,
      voucherNumber: 'JV-2026-00002',
      entryDate: dateIso,
      narration: 'Write-off / Receipt Posting',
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
      id: JE_3,
      companyId: COMPANY_A,
      voucherNumber: 'JV-2026-00003',
      entryDate: dateIso,
      narration: 'Reversal Posting',
      status: 'POSTED',
      totalDebit: '500.0000',
      totalCredit: '500.0000',
      reversalOfId: JE_2,
      createdByUserId: USER_1,
      postedByUserId: USER_3,
      postedAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ]);
  m.set('Employee', [
    {
      id: EMP_1,
      companyId: COMPANY_A,
      employeeCode: 'E1-001',
      fullName: 'Alice Employee',
      dateOfJoining: '2024-01-01T00:00:00.000Z',
      employmentType: 'FULL_TIME',
      status: 'EXITED',
      lastWorkingDate: '2026-12-15T00:00:00.000Z',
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
    grossEarnings: '0.0000',
    totalDeductions: '500.0000',
    advanceRecoveryTotal: '0.0000',
    priorLedgerBalanceSnapshot: '0.0000',
    newEarningsTotal: '0.0000',
    newDeductionsTotal: '500.0000',
    netSettlementAmount: '-500.0000',
    netPayableAmount: '0.0000',
    settledPaidAmount: '0.0000',
    recoverableInitialAmount: '500.0000',
    recoverableCollectedAmount: '0.0000',
    recoverableWrittenOffAmount: '0.0000',
    recoverableRemainingAmount: '500.0000',
    leaveEncashmentEnabled: false,
    noticePayEnabled: false,
    noticeRecoveryEnabled: false,
    gratuityEnabled: false,
    journalEntryId: JE_1,
    reversalJournalEntryId: null,
    createdByUserId: USER_1,
    accountsApprovedByUserId: USER_2,
    postedByUserId: USER_3,
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides,
  };
}

function makePayableSettlement(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: FS_1,
    companyId: COMPANY_A,
    settlementNumber: 'FNF-2026-00002',
    employeeId: EMP_1,
    status: 'POSTED',
    outcome: 'PAYABLE',
    currency: 'USD',
    periodStartDate: '2026-12-01T00:00:00.000Z',
    lastWorkingDate: '2026-12-15T00:00:00.000Z',
    settlementDate: dateIso,
    postingDate: dateIso,
    employeePayableLedgerId: LEDGER_EMP_PAYABLE,
    grossEarnings: '500.0000',
    totalDeductions: '0.0000',
    advanceRecoveryTotal: '0.0000',
    priorLedgerBalanceSnapshot: '0.0000',
    newEarningsTotal: '500.0000',
    newDeductionsTotal: '0.0000',
    netSettlementAmount: '500.0000',
    netPayableAmount: '500.0000',
    settledPaidAmount: '0.0000',
    recoverableInitialAmount: '0.0000',
    recoverableCollectedAmount: '0.0000',
    recoverableWrittenOffAmount: '0.0000',
    recoverableRemainingAmount: '0.0000',
    leaveEncashmentEnabled: false,
    noticePayEnabled: false,
    noticeRecoveryEnabled: false,
    gratuityEnabled: false,
    journalEntryId: JE_1,
    reversalJournalEntryId: null,
    createdByUserId: USER_1,
    accountsApprovedByUserId: USER_2,
    postedByUserId: USER_3,
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides,
  };
}

async function buildArchive(
  tempDir: string,
  rowsByModel: Map<string, Record<string, unknown>[]>,
  metadataOverrides: Record<string, unknown> = {}
) {
  const archivePath = path.join(tempDir, `phase5ec2c1-${crypto.randomUUID()}.coreerp-backup`);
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
      ...metadataOverrides,
    },
    writeEntries: async (writer) => {
      for (const desc of BACKUP_COMPANY_MODELS) {
        const rows = rowsByModel.get(desc.modelName) ?? [];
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

describe('Phase 5E-C2-C1 — Schema & Backup Registry Hardening', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coreerp-phase5ec2c1-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('defines the single additive migration SQL with safe timeouts, all 7 CHECKs, and bankAccountId composite FK', () => {
    const migrationDir = path.resolve(
      process.cwd(),
      'prisma',
      'migrations',
      '20261231020000_phase5e_c2c1_schema_registry_hardening'
    );
    const sqlPath = path.join(migrationDir, 'migration.sql');
    expect(fs.existsSync(sqlPath)).toBe(true);

    const sql = fs.readFileSync(sqlPath, 'utf8');
    expect(sql).toContain("SET lock_timeout = '3s';");
    expect(sql).toContain("SET statement_timeout = '30s';");
    expect(sql).toContain('RESET statement_timeout;');
    expect(sql).toContain('RESET lock_timeout;');
    expect(sql).toContain('"CompanyBankAccount_id_companyId_key"');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS "bankAccountId" UUID');
    expect(sql).toContain('"EmployeeRecoveryReceipt_bankAccountId_idx"');
    expect(sql).toContain('"EmployeeRecoveryReceipt_bankAccountId_companyId_fkey"');
    expect(sql).toContain('"FinalSettlementWriteOff_reversed_actor_sod_chk"');
    expect(sql).toContain('"FinalSettlementWriteOff_rejected_actor_chk"');
    expect(sql).toContain('"FinalSettlementWriteOff_ledgers_distinct_chk"');
    expect(sql).toContain('"EmployeeRecoveryReceipt_void_actor_chk"');
    expect(sql).toContain('"EmployeeRecoveryReceipt_ledgers_distinct_chk"');
    expect(sql).toContain('"PaymentVoucher_fnf_single_settlement_chk"');
    expect(sql).toContain('"FinalSettlement_settled_balance_chk"');

    // Registry strictly matches discovered migrations (44)
    const discovered = getExpectedPrismaMigrations();
    expect(CURRENT_BACKUP_MIGRATION_COUNT).toBe(44);
    expect(discovered).toHaveLength(44);
    expect(discovered[discovered.length - 1]).toBe(CURRENT_BACKUP_SCHEMA_VERSION);
  });

  it('rejects legacy 42-migration C2-B manifests during restore validation', async () => {
    const rows = baseRows();
    const archivePath = await buildArchive(tempDir, rows, {
      schemaVersion: '20261231010000_phase5e_c2b_audit_hardening',
      migrationCount: 42,
    });
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath,
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toMatchObject({ code: 'INCOMPATIBLE_SCHEMA' });
  });

  it('enforces FinalSettlementWriteOff reversed SoD, rejected actor, and distinct-ledger CHECKs in RestoreValidatorService', async () => {
    const makeWoRows = (woOverride: Record<string, unknown>) => {
      const rows = baseRows();
      rows.set('JournalLine', [
        {
          id: '67676767-6767-4676-a676-676767676701',
          companyId: COMPANY_A,
          journalId: JE_2,
          lineNumber: 1,
          ledgerId: LEDGER_BAD_DEBT,
          debit: '500.0000',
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
          credit: '500.0000',
          createdAt: nowIso,
        },
        {
          id: '67676767-6767-4676-a676-676767676703',
          companyId: COMPANY_A,
          journalId: JE_3,
          lineNumber: 1,
          ledgerId: LEDGER_RECOVERABLE,
          debit: '500.0000',
          credit: '0.0000',
          createdAt: nowIso,
        },
        {
          id: '67676767-6767-4676-a676-676767676704',
          companyId: COMPANY_A,
          journalId: JE_3,
          lineNumber: 2,
          ledgerId: LEDGER_BAD_DEBT,
          debit: '0.0000',
          credit: '500.0000',
          createdAt: nowIso,
        },
      ]);
      rows.set('FinalSettlement', [makeRecoverableSettlement()]);
      rows.set('FinalSettlementWriteOff', [
        {
          id: WO_1,
          companyId: COMPANY_A,
          finalSettlementId: FS_1,
          writeOffNumber: 'WO-2026-00001',
          currency: 'USD',
          amount: '500.0000',
          writeOffDate: dateIso,
          reason: 'Uncollectible balance',
          expenseLedgerId: LEDGER_BAD_DEBT,
          recoverableLedgerId: LEDGER_RECOVERABLE,
          status: 'PENDING',
          requestedByUserId: USER_1,
          requestedAt: nowIso,
          createdAt: nowIso,
          updatedAt: nowIso,
          ...woOverride,
        },
      ]);
      return rows;
    };

    // Identical ledgers rejected
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeWoRows({ expenseLedgerId: LEDGER_RECOVERABLE })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/FinalSettlementWriteOff_ledgers_distinct_chk/);

    // REJECTED missing rejectedByUserId / self-rejection rejected
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeWoRows({ status: 'REJECTED', rejectedByUserId: null })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/FinalSettlementWriteOff_rejected_actor_chk/);

    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeWoRows({ status: 'REJECTED', rejectedByUserId: USER_1 })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/FinalSettlementWriteOff_rejected_actor_chk/);

    // REVERSED missing reversedByUserId / same as approvedByUserId rejected
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeWoRows({
            status: 'REVERSED',
            approvedByUserId: USER_2,
            journalEntryId: JE_2,
            reversalJournalEntryId: JE_3,
            reversedByUserId: null,
          })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/FinalSettlementWriteOff_reversed_actor_sod_chk/);

    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeWoRows({
            status: 'REVERSED',
            approvedByUserId: USER_2,
            journalEntryId: JE_2,
            reversalJournalEntryId: JE_3,
            reversedByUserId: USER_2,
          })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/FinalSettlementWriteOff_reversed_actor_sod_chk/);

    // Valid REVERSED with distinct reversedByUserId accepted
    const valid = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(
        tempDir,
        makeWoRows({
          status: 'REVERSED',
          approvedByUserId: USER_2,
          journalEntryId: JE_2,
          reversalJournalEntryId: JE_3,
          reversedByUserId: USER_3,
          reversedAt: nowIso,
        })
      ),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    expect(valid.hydratedRowsByModel.get('FinalSettlementWriteOff')).toHaveLength(1);
    valid.dispose();
  });

  it('enforces EmployeeRecoveryReceipt void actor, distinct ledgers, and bankAccountId relation in RestoreValidatorService', async () => {
    const makeRcpRows = (rcpOverride: Record<string, unknown>) => {
      const rows = baseRows();
      rows.set('JournalLine', [
        {
          id: '67676767-6767-4676-a676-676767676711',
          companyId: COMPANY_A,
          journalId: JE_2,
          lineNumber: 1,
          ledgerId: LEDGER_BANK,
          debit: '500.0000',
          credit: '0.0000',
          createdAt: nowIso,
        },
        {
          id: '67676767-6767-4676-a676-676767676712',
          companyId: COMPANY_A,
          journalId: JE_2,
          lineNumber: 2,
          ledgerId: LEDGER_RECOVERABLE,
          debit: '0.0000',
          credit: '500.0000',
          createdAt: nowIso,
        },
        {
          id: '67676767-6767-4676-a676-676767676713',
          companyId: COMPANY_A,
          journalId: JE_3,
          lineNumber: 1,
          ledgerId: LEDGER_RECOVERABLE,
          debit: '500.0000',
          credit: '0.0000',
          createdAt: nowIso,
        },
        {
          id: '67676767-6767-4676-a676-676767676714',
          companyId: COMPANY_A,
          journalId: JE_3,
          lineNumber: 2,
          ledgerId: LEDGER_BANK,
          debit: '0.0000',
          credit: '500.0000',
          createdAt: nowIso,
        },
      ]);
      rows.set('FinalSettlement', [
        makeRecoverableSettlement({
          status: 'SETTLED',
          recoverableCollectedAmount: '500.0000',
          recoverableRemainingAmount: '0.0000',
        }),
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
          amount: '500.0000',
          paymentMethod: 'BANK_TRANSFER',
          bankAccountId: BANK_ACC_1,
          receivingLedgerId: LEDGER_BANK,
          recoverableLedgerId: LEDGER_RECOVERABLE,
          journalEntryId: JE_2,
          status: 'POSTED',
          createdByUserId: USER_1,
          createdAt: nowIso,
          updatedAt: nowIso,
          ...rcpOverride,
        },
      ]);
      return rows;
    };

    // Valid POSTED with matching CompanyBankAccount passes
    const validBank = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(tempDir, makeRcpRows({})),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    expect(validBank.hydratedRowsByModel.get('EmployeeRecoveryReceipt')).toHaveLength(1);
    validBank.dispose();

    // Null bankAccountId (Cash) passes
    const validCash = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(
        tempDir,
        makeRcpRows({ paymentMethod: 'CASH', bankAccountId: null })
      ),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    expect(validCash.hydratedRowsByModel.get('EmployeeRecoveryReceipt')).toHaveLength(1);
    validCash.dispose();

    // Missing bankAccountId rejected
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, makeRcpRows({ bankAccountId: BANK_ACC_OTHER_CO })),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toMatchObject({ code: 'FOREIGN_KEY_VIOLATION' });

    // Mismatched bankAccount.ledgerId vs receivingLedgerId rejected
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeRcpRows({ receivingLedgerId: LEDGER_OTHER_BANK })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/does not match CompanyBankAccount/);

    // Identical receivingLedgerId and recoverableLedgerId rejected
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeRcpRows({ bankAccountId: null, receivingLedgerId: LEDGER_RECOVERABLE })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/EmployeeRecoveryReceipt_ledgers_distinct_chk/);

    // VOID missing voidedByUserId / self-void rejected
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeRcpRows({ status: 'VOID', reversalJournalEntryId: JE_3, voidedByUserId: null })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/EmployeeRecoveryReceipt_void_actor_chk/);

    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeRcpRows({ status: 'VOID', reversalJournalEntryId: JE_3, voidedByUserId: USER_1 })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/EmployeeRecoveryReceipt_void_actor_chk/);
  });

  it('enforces PaymentVoucher_fnf_single_settlement_chk and FinalSettlement_settled_balance_chk in RestoreValidatorService', async () => {
    // Non-zero excessAdvanceAmount on F&F-linked PaymentVoucher rejected
    const badPv = baseRows();
    badPv.set('FinalSettlement', [makePayableSettlement()]);
    badPv.set('PaymentVoucher', [
      {
        id: PV_1,
        companyId: COMPANY_A,
        voucherNumber: 'PV-2026-00001',
        voucherDate: dateIso,
        category: 'SALARY_EMPLOYEE',
        paidToLedgerId: LEDGER_EMP_PAYABLE,
        bankAccountId: BANK_ACC_1,
        paymentFromLedgerId: LEDGER_BANK,
        finalSettlementId: FS_1,
        currency: 'USD',
        amount: '600.0000',
        settlementAmount: '500.0000',
        excessAdvanceAmount: '100.0000',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'F&F payout with forbidden excess',
        status: 'DRAFT',
        createdByUserId: USER_1,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ]);
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, badPv),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/PaymentVoucher_fnf_single_settlement_chk/);

    // SETTLED PAYABLE with unpaid balance rejected
    const badSettledPayable = baseRows();
    badSettledPayable.set('FinalSettlement', [
      makePayableSettlement({ status: 'SETTLED', settledPaidAmount: '250.0000' }),
    ]);
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, badSettledPayable),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/FinalSettlement_settled_balance_chk/);

    // SETTLED RECOVERABLE with remaining > 0 rejected
    const badSettledRecoverable = baseRows();
    badSettledRecoverable.set('FinalSettlement', [
      makeRecoverableSettlement({
        status: 'SETTLED',
        recoverableCollectedAmount: '100.0000',
        recoverableRemainingAmount: '400.0000',
      }),
    ]);
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, badSettledRecoverable),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/FinalSettlement_settled_balance_chk/);

    // Valid SETTLED PAYABLE with full matching POSTED payout passes
    const validSettledPayable = baseRows();
    validSettledPayable.set('JournalLine', [
      {
        id: '67676767-6767-4676-a676-676767676721',
        companyId: COMPANY_A,
        journalId: JE_2,
        lineNumber: 1,
        ledgerId: LEDGER_EMP_PAYABLE,
        debit: '500.0000',
        credit: '0.0000',
        createdAt: nowIso,
      },
      {
        id: '67676767-6767-4676-a676-676767676722',
        companyId: COMPANY_A,
        journalId: JE_2,
        lineNumber: 2,
        ledgerId: LEDGER_BANK,
        debit: '0.0000',
        credit: '500.0000',
        createdAt: nowIso,
      },
    ]);
    validSettledPayable.set('FinalSettlement', [
      makePayableSettlement({ status: 'SETTLED', settledPaidAmount: '500.0000' }),
    ]);
    validSettledPayable.set('PaymentVoucher', [
      {
        id: PV_1,
        companyId: COMPANY_A,
        voucherNumber: 'PV-2026-00001',
        voucherDate: dateIso,
        category: 'SALARY_EMPLOYEE',
        paidToLedgerId: LEDGER_EMP_PAYABLE,
        bankAccountId: BANK_ACC_1,
        paymentFromLedgerId: LEDGER_BANK,
        finalSettlementId: FS_1,
        currency: 'USD',
        amount: '500.0000',
        settlementAmount: '500.0000',
        excessAdvanceAmount: '0.0000',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Full F&F settlement payout',
        status: 'POSTED',
        journalEntryId: JE_2,
        createdByUserId: USER_1,
        approvedByUserId: USER_2,
        postedByUserId: USER_3,
        approvedAt: nowIso,
        postedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ]);
    const ok = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(tempDir, validSettledPayable),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    expect(ok.hydratedRowsByModel.get('FinalSettlement')).toHaveLength(1);
    ok.dispose();
  });

  it('enforces all C2-C1 CHECKs and bankAccountId branch/ledger parity inside RestoreAccountingVerifier', async () => {
    const makeTx = (overrides: {
      fs?: Record<string, unknown>;
      pv?: Record<string, unknown>[];
      wo?: Record<string, unknown>[];
      rcp?: Record<string, unknown>[];
      banks?: Record<string, unknown>[];
    }) => ({
      branch: {
        findMany: async () => [{ id: BRANCH_1 }, { id: BRANCH_2 }],
      },
      accountGroup: {
        findMany: async () => [
          { id: GROUP_ASSET, parentGroupId: null },
          { id: GROUP_LIAB, parentGroupId: null },
          { id: GROUP_EXP, parentGroupId: null },
        ],
      },
      accountLedger: {
        findMany: async () => [
          {
            id: LEDGER_BANK,
            branchId: null,
            groupId: GROUP_ASSET,
            name: 'Main Bank',
            currency: 'USD',
            openingBalance: new Prisma.Decimal('0.0000'),
            openingBalanceType: 'DEBIT',
            employeeId: null,
          },
          {
            id: LEDGER_OTHER_BANK,
            branchId: null,
            groupId: GROUP_ASSET,
            name: 'Other Bank',
            currency: 'USD',
            openingBalance: new Prisma.Decimal('0.0000'),
            openingBalanceType: 'DEBIT',
            employeeId: null,
          },
          {
            id: LEDGER_RECOVERABLE,
            branchId: null,
            groupId: GROUP_ASSET,
            name: 'Recoverable',
            currency: 'USD',
            openingBalance: new Prisma.Decimal('0.0000'),
            openingBalanceType: 'DEBIT',
            employeeId: null,
          },
          {
            id: LEDGER_BAD_DEBT,
            branchId: null,
            groupId: GROUP_EXP,
            name: 'Bad Debt',
            currency: 'USD',
            openingBalance: new Prisma.Decimal('0.0000'),
            openingBalanceType: 'DEBIT',
            employeeId: null,
          },
        ],
      },
      companyBankAccount: {
        findMany: async () =>
          overrides.banks ?? [
            { id: BANK_ACC_1, branchId: BRANCH_1, ledgerId: LEDGER_BANK },
          ],
      },
      journalEntry: {
        findMany: async () => [
          {
            id: JE_1,
            branchId: null,
            voucherNumber: 'JV-2026-00001',
            status: 'POSTED',
            totalDebit: new Prisma.Decimal('500.0000'),
            totalCredit: new Prisma.Decimal('500.0000'),
            reversalOfId: null,
          },
          {
            id: JE_2,
            branchId: null,
            voucherNumber: 'JV-2026-00002',
            status: 'POSTED',
            totalDebit: new Prisma.Decimal('500.0000'),
            totalCredit: new Prisma.Decimal('500.0000'),
            reversalOfId: null,
          },
          {
            id: JE_3,
            branchId: null,
            voucherNumber: 'JV-2026-00003',
            status: 'POSTED',
            totalDebit: new Prisma.Decimal('500.0000'),
            totalCredit: new Prisma.Decimal('500.0000'),
            reversalOfId: JE_2,
          },
        ],
      },
      journalLine: {
        findMany: async () => [
          { id: 'jl-1', journalId: JE_1, ledgerId: LEDGER_BAD_DEBT, debit: new Prisma.Decimal('500'), credit: new Prisma.Decimal('0') },
          { id: 'jl-2', journalId: JE_1, ledgerId: LEDGER_RECOVERABLE, debit: new Prisma.Decimal('0'), credit: new Prisma.Decimal('500') },
          { id: 'jl-3', journalId: JE_2, ledgerId: LEDGER_BANK, debit: new Prisma.Decimal('500'), credit: new Prisma.Decimal('0') },
          { id: 'jl-4', journalId: JE_2, ledgerId: LEDGER_RECOVERABLE, debit: new Prisma.Decimal('0'), credit: new Prisma.Decimal('500') },
          { id: 'jl-5', journalId: JE_3, ledgerId: LEDGER_RECOVERABLE, debit: new Prisma.Decimal('500'), credit: new Prisma.Decimal('0') },
          { id: 'jl-6', journalId: JE_3, ledgerId: LEDGER_BANK, debit: new Prisma.Decimal('0'), credit: new Prisma.Decimal('500') },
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
      employee: { findMany: async () => [{ id: EMP_1, employeeCode: 'E1-001', ledgerId: null }] },
      payslip: { findMany: async () => [] },
      expenseClaim: { findMany: async () => [] },
      paymentVoucher: { findMany: async () => overrides.pv ?? [] },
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
            currency: 'USD',
            employeePayableLedgerId: null,
            recoverableLedgerId: LEDGER_RECOVERABLE,
            grossEarnings: new Prisma.Decimal('0.0000'),
            totalDeductions: new Prisma.Decimal('500.0000'),
            advanceRecoveryTotal: new Prisma.Decimal('0.0000'),
            priorLedgerBalanceSnapshot: new Prisma.Decimal('0.0000'),
            newEarningsTotal: new Prisma.Decimal('0.0000'),
            newDeductionsTotal: new Prisma.Decimal('500.0000'),
            netSettlementAmount: new Prisma.Decimal('-500.0000'),
            netPayableAmount: new Prisma.Decimal('0.0000'),
            settledPaidAmount: new Prisma.Decimal('0.0000'),
            recoverableInitialAmount: new Prisma.Decimal('500.0000'),
            recoverableCollectedAmount: new Prisma.Decimal('0.0000'),
            recoverableWrittenOffAmount: new Prisma.Decimal('0.0000'),
            recoverableRemainingAmount: new Prisma.Decimal('500.0000'),
            journalEntryId: JE_1,
            reversalJournalEntryId: null,
            createdByUserId: USER_1,
            accountsApprovedByUserId: USER_2,
            postedByUserId: USER_3,
            reversedByUserId: null,
            ...(overrides.fs ?? {}),
          },
        ],
      },
      finalSettlementLine: { findMany: async () => [] },
      finalSettlementAdvanceRecovery: { findMany: async () => [] },
      finalSettlementWriteOff: { findMany: async () => overrides.wo ?? [] },
      employeeRecoveryReceipt: { findMany: async () => overrides.rcp ?? [] },
    });

    // Valid baseline with matching bankAccountId passes
    const valid = await RestoreAccountingVerifier.verifyCompanyInTransaction(
      makeTx({
        fs: {
          status: 'SETTLED',
          postingDate: new Date(dateIso),
          recoverableCollectedAmount: new Prisma.Decimal('500.0000'),
          recoverableRemainingAmount: new Prisma.Decimal('0.0000'),
        },
        rcp: [
          {
            id: RCP_1,
            branchId: BRANCH_1,
            receiptNumber: 'ERR-2026-00001',
            receiptDate: new Date(dateIso),
            employeeId: EMP_1,
            finalSettlementId: FS_1,
            currency: 'USD',
            amount: new Prisma.Decimal('500.0000'),
            paymentMethod: 'BANK_TRANSFER',
            bankAccountId: BANK_ACC_1,
            receivingLedgerId: LEDGER_BANK,
            recoverableLedgerId: LEDGER_RECOVERABLE,
            journalEntryId: JE_2,
            reversalJournalEntryId: null,
            status: 'POSTED',
            createdByUserId: USER_1,
            voidedByUserId: null,
            voidedAt: null,
          },
        ],
      }) as unknown as Prisma.TransactionClient,
      COMPANY_A
    );
    expect(valid.verified).toBe(true);

    // Branch mismatch between EmployeeRecoveryReceipt and CompanyBankAccount fails
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeTx({
          rcp: [
            {
              id: RCP_1,
              branchId: BRANCH_2,
              receiptNumber: 'ERR-2026-00001',
              employeeId: EMP_1,
              finalSettlementId: FS_1,
              currency: 'USD',
              amount: new Prisma.Decimal('500.0000'),
              bankAccountId: BANK_ACC_1,
              receivingLedgerId: LEDGER_BANK,
              recoverableLedgerId: LEDGER_RECOVERABLE,
              journalEntryId: JE_2,
              reversalJournalEntryId: null,
              status: 'POSTED',
              createdByUserId: USER_1,
              voidedByUserId: null,
            },
          ],
        }) as unknown as Prisma.TransactionClient,
        COMPANY_A
      )
    ).rejects.toBeInstanceOf(RestoreAccountingVerificationError);

    // Non-zero excessAdvanceAmount on linked PaymentVoucher fails
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeTx({
          pv: [
            {
              id: PV_1,
              branchId: null,
              voucherNumber: 'PV-2026-00001',
              status: 'DRAFT',
              amount: new Prisma.Decimal('600.0000'),
              settlementAmount: new Prisma.Decimal('500.0000'),
              excessAdvanceAmount: new Prisma.Decimal('100.0000'),
              paidToLedgerId: LEDGER_BANK,
              advanceLedgerId: null,
              bankAccountId: BANK_ACC_1,
              paymentFromLedgerId: LEDGER_BANK,
              finalSettlementId: FS_1,
              journalEntryId: null,
              reversalJournalEntryId: null,
            },
          ],
        }) as unknown as Prisma.TransactionClient,
        COMPANY_A
      )
    ).rejects.toBeInstanceOf(RestoreAccountingVerificationError);

    // SETTLED RECOVERABLE with remaining > 0 fails
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeTx({ fs: { status: 'SETTLED' } }) as unknown as Prisma.TransactionClient,
        COMPANY_A
      )
    ).rejects.toBeInstanceOf(RestoreAccountingVerificationError);

    // WriteOff REVERSED self-reversal fails
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeTx({
          wo: [
            {
              id: WO_1,
              finalSettlementId: FS_1,
              writeOffNumber: 'WO-2026-00001',
              currency: 'USD',
              amount: new Prisma.Decimal('500.0000'),
              expenseLedgerId: LEDGER_BAD_DEBT,
              recoverableLedgerId: LEDGER_RECOVERABLE,
              status: 'REVERSED',
              journalEntryId: JE_2,
              reversalJournalEntryId: JE_3,
              requestedByUserId: USER_1,
              approvedByUserId: USER_2,
              rejectedByUserId: null,
              reversedByUserId: USER_2,
            },
          ],
        }) as unknown as Prisma.TransactionClient,
        COMPANY_A
      )
    ).rejects.toBeInstanceOf(RestoreAccountingVerificationError);

    // Receipt VOID self-void fails
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeTx({
          rcp: [
            {
              id: RCP_1,
              branchId: null,
              receiptNumber: 'ERR-2026-00001',
              employeeId: EMP_1,
              finalSettlementId: FS_1,
              currency: 'USD',
              amount: new Prisma.Decimal('500.0000'),
              bankAccountId: null,
              receivingLedgerId: LEDGER_BANK,
              recoverableLedgerId: LEDGER_RECOVERABLE,
              journalEntryId: JE_2,
              reversalJournalEntryId: JE_3,
              status: 'VOID',
              createdByUserId: USER_1,
              voidedByUserId: USER_1,
            },
          ],
        }) as unknown as Prisma.TransactionClient,
        COMPANY_A
      )
    ).rejects.toBeInstanceOf(RestoreAccountingVerificationError);
  });

  it('Phase 5E-C2-C3: enforces MED-01 branch compatibility, MED-02 non-null bankAccount.ledgerId, and MED-03 defensive createdByUserId validation', async () => {
    const makeValidatorRcpRows = (opts: {
      rcpOverride?: Record<string, unknown>;
      bankOverride?: Record<string, unknown>;
      jeBranchId?: string | null;
      includeBranches?: boolean;
    }) => {
      const rows = baseRows();
      if (opts.includeBranches) {
        rows.set('Branch', [
          {
            id: BRANCH_1,
            companyId: COMPANY_A,
            code: 'HQ',
            name: 'Headquarters',
            isHeadquarters: true,
            isActive: true,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          {
            id: BRANCH_2,
            companyId: COMPANY_A,
            code: 'BR2',
            name: 'Branch Two',
            isHeadquarters: false,
            isActive: true,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ]);
      }
      if (opts.jeBranchId !== undefined) {
        const jes = (rows.get('JournalEntry') ?? []).map((je) =>
          je.id === JE_2 ? { ...je, branchId: opts.jeBranchId } : je
        );
        rows.set('JournalEntry', jes);
      }
      rows.set('CompanyBankAccount', [
        {
          id: BANK_ACC_1,
          companyId: COMPANY_A,
          branchId: BRANCH_1,
          bankName: 'Acme Bank',
          accountHolderName: 'Acme Corp',
          accountNumber: '111122223333',
          currency: 'USD',
          isDefault: true,
          isActive: true,
          showOnInvoices: true,
          showOnQuotations: false,
          ledgerId: LEDGER_BANK,
          createdAt: nowIso,
          updatedAt: nowIso,
          ...(opts.bankOverride ?? {}),
        },
      ]);
      rows.set('JournalLine', [
        {
          id: '67676767-6767-4676-a676-676767676731',
          companyId: COMPANY_A,
          journalId: JE_2,
          lineNumber: 1,
          ledgerId: LEDGER_BANK,
          debit: '500.0000',
          credit: '0.0000',
          createdAt: nowIso,
        },
        {
          id: '67676767-6767-4676-a676-676767676732',
          companyId: COMPANY_A,
          journalId: JE_2,
          lineNumber: 2,
          ledgerId: LEDGER_RECOVERABLE,
          debit: '0.0000',
          credit: '500.0000',
          createdAt: nowIso,
        },
        {
          id: '67676767-6767-4676-a676-676767676733',
          companyId: COMPANY_A,
          journalId: JE_3,
          lineNumber: 1,
          ledgerId: LEDGER_RECOVERABLE,
          debit: '500.0000',
          credit: '0.0000',
          createdAt: nowIso,
        },
        {
          id: '67676767-6767-4676-a676-676767676734',
          companyId: COMPANY_A,
          journalId: JE_3,
          lineNumber: 2,
          ledgerId: LEDGER_BANK,
          debit: '0.0000',
          credit: '500.0000',
          createdAt: nowIso,
        },
      ]);
      rows.set('FinalSettlement', [
        makeRecoverableSettlement({
          status: 'SETTLED',
          recoverableCollectedAmount: '500.0000',
          recoverableRemainingAmount: '0.0000',
        }),
      ]);
      rows.set('EmployeeRecoveryReceipt', [
        {
          id: RCP_1,
          companyId: COMPANY_A,
          branchId: BRANCH_1,
          receiptNumber: 'ERR-2026-00001',
          receiptDate: dateIso,
          employeeId: EMP_1,
          finalSettlementId: FS_1,
          currency: 'USD',
          amount: '500.0000',
          paymentMethod: 'BANK_TRANSFER',
          bankAccountId: BANK_ACC_1,
          receivingLedgerId: LEDGER_BANK,
          recoverableLedgerId: LEDGER_RECOVERABLE,
          journalEntryId: JE_2,
          status: 'POSTED',
          createdByUserId: USER_1,
          createdAt: nowIso,
          updatedAt: nowIso,
          ...(opts.rcpOverride ?? {}),
        },
      ]);
      return rows;
    };

    // MED-01 (RestoreValidatorService): matching branch passes, null branch passes, mismatch rejects
    const okMatch = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(
        tempDir,
        makeValidatorRcpRows({ includeBranches: true })
      ),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    expect(okMatch.hydratedRowsByModel.get('EmployeeRecoveryReceipt')).toHaveLength(1);
    okMatch.dispose();

    const okNullBranch = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(
        tempDir,
        makeValidatorRcpRows({ includeBranches: true, rcpOverride: { branchId: null } })
      ),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    expect(okNullBranch.hydratedRowsByModel.get('EmployeeRecoveryReceipt')).toHaveLength(1);
    okNullBranch.dispose();

    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeValidatorRcpRows({ includeBranches: true, rcpOverride: { branchId: BRANCH_2 } })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/Cross-branch accounting mismatch.*EmployeeRecoveryReceipt.*CompanyBankAccount/);

    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeValidatorRcpRows({ includeBranches: true, jeBranchId: BRANCH_2 })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/Cross-branch accounting mismatch.*EmployeeRecoveryReceipt.*JournalEntry/);

    // MED-02 (RestoreValidatorService): null and blank bankAccount.ledgerId rejected
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeValidatorRcpRows({ includeBranches: true, bankOverride: { ledgerId: null } })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/missing a mapped ledgerId/);

    // MED-03 (RestoreValidatorService): VOID with missing/null createdByUserId rejected
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeValidatorRcpRows({
            includeBranches: true,
            rcpOverride: {
              status: 'VOID',
              reversalJournalEntryId: JE_3,
              createdByUserId: null,
              voidedByUserId: USER_2,
            },
          })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow();

    // MED-02 & MED-03 (RestoreAccountingVerifier)
    const makeVerifierTx = (overrides: {
      bankLedgerId?: string | null;
      rcpOverride?: Record<string, unknown>;
    }) => ({
      branch: { findMany: async () => [{ id: BRANCH_1 }, { id: BRANCH_2 }] },
      accountGroup: {
        findMany: async () => [
          { id: GROUP_ASSET, parentGroupId: null },
          { id: GROUP_LIAB, parentGroupId: null },
          { id: GROUP_EXP, parentGroupId: null },
        ],
      },
      accountLedger: {
        findMany: async () => [
          {
            id: LEDGER_BANK,
            branchId: null,
            groupId: GROUP_ASSET,
            name: 'Main Bank',
            currency: 'USD',
            openingBalance: new Prisma.Decimal('0.0000'),
            openingBalanceType: 'DEBIT',
            employeeId: null,
          },
          {
            id: LEDGER_RECOVERABLE,
            branchId: null,
            groupId: GROUP_ASSET,
            name: 'Recoverable',
            currency: 'USD',
            openingBalance: new Prisma.Decimal('0.0000'),
            openingBalanceType: 'DEBIT',
            employeeId: null,
          },
        ],
      },
      companyBankAccount: {
        findMany: async () => [
          {
            id: BANK_ACC_1,
            branchId: BRANCH_1,
            ledgerId: overrides.bankLedgerId === undefined ? LEDGER_BANK : overrides.bankLedgerId,
            currency: 'USD',
            isActive: true,
          },
        ],
      },
      journalEntry: {
        findMany: async () => [
          {
            id: JE_1,
            branchId: null,
            voucherNumber: 'JV-1',
            status: 'POSTED',
            totalDebit: new Prisma.Decimal('500.0000'),
            totalCredit: new Prisma.Decimal('500.0000'),
            reversalOfId: null,
          },
          {
            id: JE_2,
            branchId: null,
            voucherNumber: 'JV-2',
            status: 'POSTED',
            totalDebit: new Prisma.Decimal('500.0000'),
            totalCredit: new Prisma.Decimal('500.0000'),
            reversalOfId: null,
          },
          {
            id: JE_3,
            branchId: null,
            voucherNumber: 'JV-3',
            status: 'POSTED',
            totalDebit: new Prisma.Decimal('500.0000'),
            totalCredit: new Prisma.Decimal('500.0000'),
            reversalOfId: JE_2,
          },
        ],
      },
      journalLine: {
        findMany: async () => [
          { id: 'jl-1', journalId: JE_1, ledgerId: LEDGER_RECOVERABLE, debit: new Prisma.Decimal('500'), credit: new Prisma.Decimal('0') },
          { id: 'jl-2', journalId: JE_1, ledgerId: LEDGER_BANK, debit: new Prisma.Decimal('0'), credit: new Prisma.Decimal('500') },
          { id: 'jl-3', journalId: JE_2, ledgerId: LEDGER_BANK, debit: new Prisma.Decimal('500'), credit: new Prisma.Decimal('0') },
          { id: 'jl-4', journalId: JE_2, ledgerId: LEDGER_RECOVERABLE, debit: new Prisma.Decimal('0'), credit: new Prisma.Decimal('500') },
          { id: 'jl-5', journalId: JE_3, ledgerId: LEDGER_RECOVERABLE, debit: new Prisma.Decimal('500'), credit: new Prisma.Decimal('0') },
          { id: 'jl-6', journalId: JE_3, ledgerId: LEDGER_BANK, debit: new Prisma.Decimal('0'), credit: new Prisma.Decimal('500') },
        ],
      },
      customer: { findMany: async () => [] },
      employee: { findMany: async () => [{ id: EMP_1, branchId: null, employeeCode: 'E1-001', ledgerId: null, status: 'EXITED' }] },
      invoice: { findMany: async () => [] },
      invoiceLine: { findMany: async () => [] },
      customerReceipt: { findMany: async () => [] },
      customerReceiptLine: { findMany: async () => [] },
      receiptAllocation: { findMany: async () => [] },
      payrollPeriod: { findMany: async () => [] },
      payslip: { findMany: async () => [] },
      expenseClaim: { findMany: async () => [] },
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
            currency: 'USD',
            employeePayableLedgerId: null,
            recoverableLedgerId: LEDGER_RECOVERABLE,
            grossEarnings: new Prisma.Decimal('0.0000'),
            totalDeductions: new Prisma.Decimal('500.0000'),
            advanceRecoveryTotal: new Prisma.Decimal('0.0000'),
            priorLedgerBalanceSnapshot: new Prisma.Decimal('0.0000'),
            newEarningsTotal: new Prisma.Decimal('0.0000'),
            newDeductionsTotal: new Prisma.Decimal('500.0000'),
            netSettlementAmount: new Prisma.Decimal('-500.0000'),
            netPayableAmount: new Prisma.Decimal('0.0000'),
            settledPaidAmount: new Prisma.Decimal('0.0000'),
            recoverableInitialAmount: new Prisma.Decimal('500.0000'),
            recoverableCollectedAmount: new Prisma.Decimal('0.0000'),
            recoverableWrittenOffAmount: new Prisma.Decimal('0.0000'),
            recoverableRemainingAmount: new Prisma.Decimal('500.0000'),
            journalEntryId: JE_1,
            reversalJournalEntryId: null,
            createdByUserId: USER_1,
            accountsApprovedByUserId: USER_2,
            postedByUserId: USER_3,
            reversedByUserId: null,
          },
        ],
      },
      finalSettlementLine: { findMany: async () => [] },
      finalSettlementAdvanceRecovery: { findMany: async () => [] },
      finalSettlementWriteOff: { findMany: async () => [] },
      employeeAdvanceAllocation: { findMany: async () => [] },
      employeeRecoveryReceipt: {
        findMany: async () => [
          {
            id: RCP_1,
            branchId: BRANCH_1,
            receiptNumber: 'ERR-2026-00001',
            employeeId: EMP_1,
            finalSettlementId: FS_1,
            currency: 'USD',
            amount: new Prisma.Decimal('500.0000'),
            bankAccountId: BANK_ACC_1,
            receivingLedgerId: LEDGER_BANK,
            recoverableLedgerId: LEDGER_RECOVERABLE,
            journalEntryId: JE_2,
            reversalJournalEntryId: null,
            status: 'POSTED',
            createdByUserId: USER_1,
            voidedByUserId: null,
            ...(overrides.rcpOverride ?? {}),
          },
        ],
      },
    });

    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeVerifierTx({ bankLedgerId: null }) as unknown as Prisma.TransactionClient,
        COMPANY_A
      )
    ).rejects.toThrow(/missing a mapped ledgerId/);

    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeVerifierTx({ bankLedgerId: '   ' }) as unknown as Prisma.TransactionClient,
        COMPANY_A
      )
    ).rejects.toThrow(/missing a mapped ledgerId/);

    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeVerifierTx({
          rcpOverride: {
            status: 'VOID',
            reversalJournalEntryId: JE_3,
            createdByUserId: null,
            voidedByUserId: USER_2,
          },
        }) as unknown as Prisma.TransactionClient,
        COMPANY_A
      )
    ).rejects.toThrow(/EmployeeRecoveryReceipt_void_actor_chk/);

    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeVerifierTx({
          rcpOverride: {
            status: 'VOID',
            receiptDate: new Date(dateIso),
            paymentMethod: 'BANK_TRANSFER',
            reversalJournalEntryId: JE_3,
            createdByUserId: USER_1,
            voidedByUserId: USER_2,
            voidedAt: new Date(nowIso),
          },
        }) as unknown as Prisma.TransactionClient,
        COMPANY_A
      )
    ).resolves.toMatchObject({ verified: true });
  });

  it('Phase 5E-C2-C4 (M-01, M-02, M-03, L-01, L-02): enforces full recoverable SUM reconciliation, D4 date ordering, journal parity, cross-branch isolation, currency normalization, and void/reverse timestamps in both restore validators', async () => {
    const earlierDateIso = '2026-12-30T00:00:00.000Z';
    const makeFullArchive = (opts?: {
      fsOverride?: Record<string, unknown>;
      woOverride?: Record<string, unknown> | null;
      rcpOverride?: Record<string, unknown> | null;
      je2Override?: Record<string, unknown>;
      je3Override?: Record<string, unknown>;
      jlOverrides?: Record<string, unknown>[];
      ledgerBranchOverrides?: Record<string, string | null>;
    }) => {
      const rows = baseRows();
      rows.set('Branch', [
        {
          id: BRANCH_1,
          companyId: COMPANY_A,
          code: 'HQ',
          name: 'Headquarters',
          isHeadquarters: true,
          isActive: true,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        {
          id: BRANCH_2,
          companyId: COMPANY_A,
          code: 'BR2',
          name: 'Branch Two',
          isHeadquarters: false,
          isActive: true,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ]);
      if (opts?.ledgerBranchOverrides) {
        rows.set(
          'AccountLedger',
          (rows.get('AccountLedger') ?? []).map((l) =>
            Object.prototype.hasOwnProperty.call(opts.ledgerBranchOverrides!, String(l.id))
              ? { ...l, branchId: opts.ledgerBranchOverrides![String(l.id)] }
              : l
          )
        );
      }
      const jes = (rows.get('JournalEntry') ?? []).map((je) => {
        if (je.id === JE_2 && opts?.je2Override) return { ...je, ...opts.je2Override };
        if (je.id === JE_3 && opts?.je3Override) return { ...je, ...opts.je3Override };
        return je;
      });
      rows.set('JournalEntry', jes);
      rows.set(
        'JournalLine',
        opts?.jlOverrides ?? [
          {
            id: '67676767-6767-4676-a676-676767676801',
            companyId: COMPANY_A,
            journalId: JE_2,
            lineNumber: 1,
            ledgerId: LEDGER_BANK,
            debit: '500.0000',
            credit: '0.0000',
            createdAt: nowIso,
          },
          {
            id: '67676767-6767-4676-a676-676767676802',
            companyId: COMPANY_A,
            journalId: JE_2,
            lineNumber: 2,
            ledgerId: LEDGER_RECOVERABLE,
            debit: '0.0000',
            credit: '500.0000',
            createdAt: nowIso,
          },
          {
            id: '67676767-6767-4676-a676-676767676803',
            companyId: COMPANY_A,
            journalId: JE_3,
            lineNumber: 1,
            ledgerId: LEDGER_RECOVERABLE,
            debit: '500.0000',
            credit: '0.0000',
            createdAt: nowIso,
          },
          {
            id: '67676767-6767-4676-a676-676767676804',
            companyId: COMPANY_A,
            journalId: JE_3,
            lineNumber: 2,
            ledgerId: LEDGER_BANK,
            debit: '0.0000',
            credit: '500.0000',
            createdAt: nowIso,
          },
        ]
      );
      rows.set('FinalSettlement', [
        makeRecoverableSettlement({
          branchId: BRANCH_1,
          status: 'SETTLED',
          recoverableCollectedAmount: '500.0000',
          recoverableWrittenOffAmount: '0.0000',
          recoverableRemainingAmount: '0.0000',
          ...(opts?.fsOverride ?? {}),
        }),
      ]);
      if (opts?.rcpOverride !== null) {
        rows.set('EmployeeRecoveryReceipt', [
          {
            id: RCP_1,
            companyId: COMPANY_A,
            branchId: BRANCH_1,
            receiptNumber: 'ERR-2026-00001',
            receiptDate: dateIso,
            employeeId: EMP_1,
            finalSettlementId: FS_1,
            currency: 'USD',
            amount: '500.0000',
            paymentMethod: 'BANK_TRANSFER',
            bankAccountId: BANK_ACC_1,
            receivingLedgerId: LEDGER_BANK,
            recoverableLedgerId: LEDGER_RECOVERABLE,
            journalEntryId: JE_2,
            status: 'POSTED',
            createdByUserId: USER_1,
            createdAt: nowIso,
            updatedAt: nowIso,
            ...(opts?.rcpOverride ?? {}),
          },
        ]);
      }
      if (opts?.woOverride) {
        rows.set('FinalSettlementWriteOff', [
          {
            id: WO_1,
            companyId: COMPANY_A,
            finalSettlementId: FS_1,
            writeOffNumber: 'WO-2026-00001',
            currency: 'USD',
            amount: '500.0000',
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
            ...opts.woOverride,
          },
        ]);
      }
      return rows;
    };

    // L-01: lowercase/padded currency code normalized cleanly
    const normOk = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(
        tempDir,
        makeFullArchive({ fsOverride: { currency: ' usd ' }, rcpOverride: { currency: 'usd' } })
      ),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    normOk.dispose();

    // L-01: invalid ISO currency code rejected
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, makeFullArchive({ rcpOverride: { currency: 'US$' } })),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/3-letter uppercase ISO currency code/);

    // M-01: recoverableCollectedAmount drift vs SUM(POSTED EmployeeRecoveryReceipt.amount)
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeFullArchive({
            fsOverride: {
              status: 'POSTED',
              recoverableCollectedAmount: '250.0000',
              recoverableRemainingAmount: '250.0000',
            },
          })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/recoverableCollectedAmount.*does not match SUM/);

    // M-01: recoverableWrittenOffAmount drift vs SUM(APPROVED FinalSettlementWriteOff.amount)
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeFullArchive({
            fsOverride: {
              status: 'POSTED',
              recoverableCollectedAmount: '0.0000',
              recoverableWrittenOffAmount: '100.0000',
              recoverableRemainingAmount: '400.0000',
            },
            rcpOverride: null,
            woOverride: { amount: '500.0000' },
            jlOverrides: [
              {
                id: '67676767-6767-4676-a676-676767676811',
                companyId: COMPANY_A,
                journalId: JE_2,
                lineNumber: 1,
                ledgerId: LEDGER_BAD_DEBT,
                debit: '500.0000',
                credit: '0.0000',
                createdAt: nowIso,
              },
              {
                id: '67676767-6767-4676-a676-676767676812',
                companyId: COMPANY_A,
                journalId: JE_2,
                lineNumber: 2,
                ledgerId: LEDGER_RECOVERABLE,
                debit: '0.0000',
                credit: '500.0000',
                createdAt: nowIso,
              },
            ],
          })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/recoverableWrittenOffAmount.*does not match SUM/);

    // M-01: recovery receipt attached to PAYABLE settlement rejected
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeFullArchive({
            fsOverride: makePayableSettlement({
              branchId: BRANCH_1,
              recoverableLedgerId: LEDGER_RECOVERABLE,
            }),
          })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/to have outcome RECOVERABLE/);

    // M-02: D4 date ordering violation (receiptDate < parent postingDate)
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeFullArchive({ rcpOverride: { receiptDate: earlierDateIso } })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/Decision D4/);

    // M-02: recoverableLedgerId mismatch vs parent FinalSettlement
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeFullArchive({ rcpOverride: { recoverableLedgerId: LEDGER_OTHER_BANK } })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/must match parent FinalSettlement/);

    // M-02: journal debit/credit ledger parity mismatch
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeFullArchive({
            jlOverrides: [
              {
                id: '67676767-6767-4676-a676-676767676821',
                companyId: COMPANY_A,
                journalId: JE_2,
                lineNumber: 1,
                ledgerId: LEDGER_OTHER_BANK,
                debit: '500.0000',
                credit: '0.0000',
                createdAt: nowIso,
              },
              {
                id: '67676767-6767-4676-a676-676767676822',
                companyId: COMPANY_A,
                journalId: JE_2,
                lineNumber: 2,
                ledgerId: LEDGER_RECOVERABLE,
                debit: '0.0000',
                credit: '500.0000',
                createdAt: nowIso,
              },
            ],
          })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/lines do not match expected DR/);

    // M-02: VOID receipt with broken reversalOfId rejected
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeFullArchive({
            fsOverride: {
              status: 'POSTED',
              recoverableCollectedAmount: '0.0000',
              recoverableRemainingAmount: '500.0000',
            },
            rcpOverride: {
              status: 'VOID',
              reversalJournalEntryId: JE_3,
              voidedByUserId: USER_2,
              voidedAt: nowIso,
            },
            je3Override: { reversalOfId: null },
          })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/reversalOfId/);

    // M-03: Cross-branch mismatch between FinalSettlement and EmployeeRecoveryReceipt
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeFullArchive({ fsOverride: { branchId: BRANCH_2 } })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/Cross-branch accounting mismatch/);

    // M-03: Cross-branch mismatch between FinalSettlementWriteOff parent FinalSettlement and expenseLedger
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeFullArchive({
            fsOverride: {
              branchId: BRANCH_1,
              status: 'SETTLED',
              recoverableCollectedAmount: '0.0000',
              recoverableWrittenOffAmount: '500.0000',
              recoverableRemainingAmount: '0.0000',
            },
            rcpOverride: null,
            woOverride: { status: 'APPROVED' },
            ledgerBranchOverrides: { [LEDGER_BAD_DEBT]: BRANCH_2 },
            jlOverrides: [
              {
                id: '67676767-6767-4676-a676-676767676831',
                companyId: COMPANY_A,
                journalId: JE_2,
                lineNumber: 1,
                ledgerId: LEDGER_BAD_DEBT,
                debit: '500.0000',
                credit: '0.0000',
                createdAt: nowIso,
              },
              {
                id: '67676767-6767-4676-a676-676767676832',
                companyId: COMPANY_A,
                journalId: JE_2,
                lineNumber: 2,
                ledgerId: LEDGER_RECOVERABLE,
                debit: '0.0000',
                credit: '500.0000',
                createdAt: nowIso,
              },
            ],
          })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/Cross-branch accounting mismatch.*FinalSettlementWriteOff/);

    // L-02: CASH EmployeeRecoveryReceipt with non-null bankAccountId rejected
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeFullArchive({
            rcpOverride: { paymentMethod: 'CASH', bankAccountId: BANK_ACC_1 },
          })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/paymentMethod CASH must not reference a CompanyBankAccount/);

    // L-02: VOID EmployeeRecoveryReceipt without voidedAt rejected
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeFullArchive({
            fsOverride: {
              status: 'POSTED',
              recoverableCollectedAmount: '0.0000',
              recoverableRemainingAmount: '500.0000',
            },
            rcpOverride: {
              status: 'VOID',
              reversalJournalEntryId: JE_3,
              voidedByUserId: USER_2,
              voidedAt: null,
            },
          })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/requires a valid voidedAt timestamp/);

    // L-02: REVERSED FinalSettlementWriteOff without reversedAt rejected
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(
          tempDir,
          makeFullArchive({
            fsOverride: {
              status: 'POSTED',
              recoverableCollectedAmount: '0.0000',
              recoverableWrittenOffAmount: '0.0000',
              recoverableRemainingAmount: '500.0000',
            },
            rcpOverride: null,
            woOverride: {
              status: 'REVERSED',
              reversalJournalEntryId: JE_3,
              reversedByUserId: USER_3,
              reversedAt: null,
            },
          })
        ),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/requires a valid reversedAt timestamp/);

    // RestoreAccountingVerifier parity checks for M-01, M-02, M-03, L-02
    const makeC4VerifierTx = (overrides?: {
      fs?: Record<string, unknown>;
      rcp?: Record<string, unknown>;
      wo?: Record<string, unknown>[];
      je3?: Record<string, unknown>;
    }) => ({
      branch: { findMany: async () => [{ id: BRANCH_1 }, { id: BRANCH_2 }] },
      accountGroup: {
        findMany: async () => [
          { id: GROUP_ASSET, parentGroupId: null },
          { id: GROUP_EXP, parentGroupId: null },
        ],
      },
      accountLedger: {
        findMany: async () => [
          { id: LEDGER_BANK, branchId: BRANCH_1, groupId: GROUP_ASSET, name: 'Bank', currency: 'USD', openingBalance: new Prisma.Decimal('0'), openingBalanceType: 'DEBIT', employeeId: null },
          { id: LEDGER_RECOVERABLE, branchId: BRANCH_1, groupId: GROUP_ASSET, name: 'Rec', currency: 'USD', openingBalance: new Prisma.Decimal('0'), openingBalanceType: 'DEBIT', employeeId: null },
          { id: LEDGER_BAD_DEBT, branchId: BRANCH_2, groupId: GROUP_EXP, name: 'Bad Debt B2', currency: 'USD', openingBalance: new Prisma.Decimal('0'), openingBalanceType: 'DEBIT', employeeId: null },
        ],
      },
      companyBankAccount: {
        findMany: async () => [{ id: BANK_ACC_1, branchId: BRANCH_1, ledgerId: LEDGER_BANK }],
      },
      journalEntry: {
        findMany: async () => [
          { id: JE_1, branchId: BRANCH_1, voucherNumber: 'JV-1', status: 'POSTED', totalDebit: new Prisma.Decimal('500'), totalCredit: new Prisma.Decimal('500'), reversalOfId: null },
          { id: JE_2, branchId: BRANCH_1, voucherNumber: 'JV-2', status: 'POSTED', totalDebit: new Prisma.Decimal('500'), totalCredit: new Prisma.Decimal('500'), reversalOfId: null },
          {
            id: JE_3,
            branchId: BRANCH_1,
            voucherNumber: 'JV-3',
            status: 'POSTED',
            totalDebit: new Prisma.Decimal('500'),
            totalCredit: new Prisma.Decimal('500'),
            reversalOfId: JE_2,
            ...(overrides?.je3 ?? {}),
          },
        ],
      },
      journalLine: {
        findMany: async () => [
          { id: 'jl-1', branchId: BRANCH_1, journalId: JE_1, ledgerId: LEDGER_RECOVERABLE, debit: new Prisma.Decimal('500'), credit: new Prisma.Decimal('0') },
          { id: 'jl-2', branchId: BRANCH_1, journalId: JE_1, ledgerId: LEDGER_BANK, debit: new Prisma.Decimal('0'), credit: new Prisma.Decimal('500') },
          { id: 'jl-3', branchId: BRANCH_1, journalId: JE_2, ledgerId: LEDGER_BANK, debit: new Prisma.Decimal('500'), credit: new Prisma.Decimal('0') },
          { id: 'jl-4', branchId: BRANCH_1, journalId: JE_2, ledgerId: LEDGER_RECOVERABLE, debit: new Prisma.Decimal('0'), credit: new Prisma.Decimal('500') },
          { id: 'jl-5', branchId: BRANCH_1, journalId: JE_3, ledgerId: LEDGER_RECOVERABLE, debit: new Prisma.Decimal('500'), credit: new Prisma.Decimal('0') },
          { id: 'jl-6', branchId: BRANCH_1, journalId: JE_3, ledgerId: LEDGER_BANK, debit: new Prisma.Decimal('0'), credit: new Prisma.Decimal('500') },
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
      employee: { findMany: async () => [{ id: EMP_1, employeeCode: 'E1', ledgerId: null }] },
      payslip: { findMany: async () => [] },
      expenseClaim: { findMany: async () => [] },
      paymentVoucher: { findMany: async () => [] },
      paymentVoucherLine: { findMany: async () => [] },
      documentNumberSequence: { findMany: async () => [] },
      finalSettlement: {
        findMany: async () => [
          {
            id: FS_1,
            branchId: BRANCH_1,
            settlementNumber: 'FNF-2026-00001',
            employeeId: EMP_1,
            status: 'SETTLED',
            outcome: 'RECOVERABLE',
            currency: 'USD',
            postingDate: new Date(dateIso),
            employeePayableLedgerId: null,
            recoverableLedgerId: LEDGER_RECOVERABLE,
            grossEarnings: new Prisma.Decimal('0'),
            totalDeductions: new Prisma.Decimal('500'),
            advanceRecoveryTotal: new Prisma.Decimal('0'),
            priorLedgerBalanceSnapshot: new Prisma.Decimal('0'),
            newEarningsTotal: new Prisma.Decimal('0'),
            newDeductionsTotal: new Prisma.Decimal('500'),
            netSettlementAmount: new Prisma.Decimal('-500'),
            netPayableAmount: new Prisma.Decimal('0'),
            settledPaidAmount: new Prisma.Decimal('0'),
            recoverableInitialAmount: new Prisma.Decimal('500'),
            recoverableCollectedAmount: new Prisma.Decimal('500'),
            recoverableWrittenOffAmount: new Prisma.Decimal('0'),
            recoverableRemainingAmount: new Prisma.Decimal('0'),
            journalEntryId: JE_1,
            reversalJournalEntryId: null,
            createdByUserId: USER_1,
            accountsApprovedByUserId: USER_2,
            postedByUserId: USER_3,
            reversedByUserId: null,
            ...(overrides?.fs ?? {}),
          },
        ],
      },
      finalSettlementLine: { findMany: async () => [] },
      finalSettlementAdvanceRecovery: { findMany: async () => [] },
      finalSettlementWriteOff: { findMany: async () => overrides?.wo ?? [] },
      employeeRecoveryReceipt: {
        findMany: async () => [
          {
            id: RCP_1,
            branchId: BRANCH_1,
            receiptNumber: 'ERR-2026-00001',
            receiptDate: new Date(dateIso),
            employeeId: EMP_1,
            finalSettlementId: FS_1,
            currency: 'USD',
            amount: new Prisma.Decimal('500'),
            paymentMethod: 'BANK_TRANSFER',
            bankAccountId: BANK_ACC_1,
            receivingLedgerId: LEDGER_BANK,
            recoverableLedgerId: LEDGER_RECOVERABLE,
            journalEntryId: JE_2,
            reversalJournalEntryId: null,
            status: 'POSTED',
            createdByUserId: USER_1,
            voidedByUserId: null,
            voidedAt: null,
            ...(overrides?.rcp ?? {}),
          },
        ],
      },
    });

    // Valid baseline passes
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeC4VerifierTx() as unknown as Prisma.TransactionClient,
        COMPANY_A
      )
    ).resolves.toMatchObject({ verified: true });

    // M-01 verifier: collected SUM mismatch rejected
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeC4VerifierTx({
          fs: {
            status: 'POSTED',
            recoverableCollectedAmount: new Prisma.Decimal('200'),
            recoverableRemainingAmount: new Prisma.Decimal('300'),
          },
        }) as unknown as Prisma.TransactionClient,
        COMPANY_A
      )
    ).rejects.toThrow(/recoverableCollectedAmount.*!= sum\(POSTED EmployeeRecoveryReceipt\.amount\)/);

    // M-02 verifier: D4 receiptDate < postingDate rejected
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeC4VerifierTx({
          rcp: { receiptDate: new Date(earlierDateIso) },
        }) as unknown as Prisma.TransactionClient,
        COMPANY_A
      )
    ).rejects.toThrow(/Decision D4/);

    // M-02 verifier: VOID receipt missing reversalOfId rejected
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeC4VerifierTx({
          fs: {
            status: 'POSTED',
            recoverableCollectedAmount: new Prisma.Decimal('0'),
            recoverableRemainingAmount: new Prisma.Decimal('500'),
          },
          rcp: {
            status: 'VOID',
            reversalJournalEntryId: JE_3,
            voidedByUserId: USER_2,
            voidedAt: new Date(nowIso),
          },
          je3: { reversalOfId: null },
        }) as unknown as Prisma.TransactionClient,
        COMPANY_A
      )
    ).rejects.toThrow(/reversalOfId/);

    // L-02 verifier: CASH receipt with non-null bankAccountId rejected
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeC4VerifierTx({
          rcp: { paymentMethod: 'CASH', bankAccountId: BANK_ACC_1 },
        }) as unknown as Prisma.TransactionClient,
        COMPANY_A
      )
    ).rejects.toThrow(/paymentMethod CASH must not reference a CompanyBankAccount/);
  });

  it('Phase 5E-C2-C4 (M-04): verifyDatabaseConstraintParity rejects missing Phase 5E indexes, CHECK constraints, or composite FKs', async () => {
    const { pgIndexRows, pgConstraintRows } = buildValidDatabaseParityCatalogMocks();
    expect(REQUIRED_PHASE5E_PARTIAL_UNIQUE_INDEXES.length).toBeGreaterThanOrEqual(11);
    expect(REQUIRED_PHASE5E_CHECK_CONSTRAINTS.length).toBe(43);
    expect(REQUIRED_PHASE5E_COMPOSITE_FKS.length).toBe(47);

    const makeParityTx = (
      indexRows: Array<{ indexname: string; indexdef: string }>,
      constraintRows: Array<{ conname: string; contype: string; convalidated: boolean }>
    ) =>
      ({
        $queryRaw: async (query: unknown) => {
          const sqlText =
            typeof query === 'object' && query !== null && 'strings' in query
              ? (query as { strings: string[] }).strings.join(' ')
              : String(query);
          if (sqlText.includes('pg_indexes')) return indexRows;
          if (sqlText.includes('pg_constraint')) return constraintRows;
          return [];
        },
      }) as unknown as Prisma.TransactionClient;

    // 1. Complete catalog passes
    await expect(
      verifyDatabaseConstraintParity(makeParityTx(pgIndexRows, pgConstraintRows), 'restore-ok')
    ).resolves.toBeUndefined();

    // 2. Missing Phase 5E partial unique index aborts with 409 RESTORE_CONSTRAINT_PARITY_FAILED
    const missingIdx = pgIndexRows.filter(
      (r) => r.indexname !== 'FinalSettlement_companyId_employeeId_active_key'
    );
    await expect(
      verifyDatabaseConstraintParity(makeParityTx(missingIdx, pgConstraintRows), 'restore-idx')
    ).rejects.toMatchObject({ code: 'RESTORE_CONSTRAINT_PARITY_FAILED', statusCode: 409 });

    // 3. Missing Phase 5E CHECK constraint aborts
    const missingCheck = pgConstraintRows.filter(
      (r) => r.conname !== 'FinalSettlement_three_person_sod_chk'
    );
    await expect(
      verifyDatabaseConstraintParity(makeParityTx(pgIndexRows, missingCheck), 'restore-chk')
    ).rejects.toMatchObject({ code: 'RESTORE_CONSTRAINT_PARITY_FAILED', statusCode: 409 });

    // 4. NOT VALID Phase 5E CHECK constraint aborts
    const unvalidatedCheck = pgConstraintRows.map((r) =>
      r.conname === 'EmployeeRecoveryReceipt_void_actor_chk' ? { ...r, convalidated: false } : r
    );
    await expect(
      verifyDatabaseConstraintParity(
        makeParityTx(pgIndexRows, unvalidatedCheck),
        'restore-not-valid'
      )
    ).rejects.toMatchObject({ code: 'RESTORE_CONSTRAINT_PARITY_FAILED', statusCode: 409 });

    // 5. Missing Phase 5E composite tenant FK aborts
    const missingFk = pgConstraintRows.filter(
      (r) => r.conname !== 'EmployeeRecoveryReceipt_bankAccountId_companyId_fkey'
    );
    await expect(
      verifyDatabaseConstraintParity(makeParityTx(pgIndexRows, missingFk), 'restore-fk')
    ).rejects.toMatchObject({ code: 'RESTORE_CONSTRAINT_PARITY_FAILED', statusCode: 409 });
  });
});
