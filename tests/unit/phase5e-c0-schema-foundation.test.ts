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
import { DEFAULT_DOCUMENT_PREFIXES } from '../../src/server/services/document-sequence.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import type { AppModule } from '../../src/shared/types.js';

const COMPANY_A = '11111111-1111-4111-a111-111111111111';
const USER_1 = '22222222-2222-4222-a222-222222222201';
const USER_2 = '22222222-2222-4222-a222-222222222202';
const USER_3 = '22222222-2222-4222-a222-222222222203';
const EMP_1 = '33333333-3333-4333-a333-333333333301';
const GROUP_ASSET = '44444444-4444-4444-a444-444444444401';
const GROUP_EXP = '44444444-4444-4444-a444-444444444402';
const LEDGER_BANK = '55555555-5555-4555-a555-555555555501';
const LEDGER_ADV = '55555555-5555-4555-a555-555555555502';
const LEDGER_RECOVERABLE = '55555555-5555-4555-a555-555555555503';
const LEDGER_BAD_DEBT = '55555555-5555-4555-a555-555555555504';
const JE_1 = '66666666-6666-4666-a666-666666666601';
const JE_2 = '66666666-6666-4666-a666-666666666602';
const JE_3 = '66666666-6666-4666-a666-666666666603';
const PV_1 = '88888888-8888-4888-a888-888888888801';
const FS_1 = '77777777-7777-4777-a777-777777777701';
const ALLOC_1 = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaa01';
const ALLOC_2 = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaa02';
const REC_1 = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbb01';
const REC_2 = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbb02';
const WO_1 = 'cccccccc-cccc-4ccc-cccc-cccccccccc01';
const RCP_1 = 'dddddddd-dddd-4ddd-dddd-dddddddddd01';

const PASSPHRASE = 'Phase5eC0-Test-Passphrase-2026!';
const FAST_KDF = { N: 1024, r: 8, p: 1 };
const nowIso = '2026-12-30T10:00:00.000Z';
const dateIso = '2026-12-30T00:00:00.000Z';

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
      id: LEDGER_ADV,
      companyId: COMPANY_A,
      groupId: GROUP_ASSET,
      name: 'Pooled Advance',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'DEBIT',
      paymentClassification: 'EMPLOYEE_ADVANCE',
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
  ]);
  m.set('JournalEntry', [
    {
      id: JE_1,
      companyId: COMPANY_A,
      voucherNumber: 'JV-2026-00001',
      entryDate: dateIso,
      narration: 'Advance PV',
      status: 'POSTED',
      totalDebit: '1000.0000',
      totalCredit: '1000.0000',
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
      id: JE_3,
      companyId: COMPANY_A,
      voucherNumber: 'JV-2026-00003',
      entryDate: dateIso,
      narration: 'Write-off / Receipt Posting',
      status: 'POSTED',
      totalDebit: '100.0000',
      totalCredit: '100.0000',
      createdByUserId: USER_1,
      postedByUserId: USER_2,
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
      narration: 'Salary advances pool',
      status: 'POSTED',
      journalEntryId: JE_1,
      createdByUserId: USER_1,
      approvedByUserId: USER_1,
      postedByUserId: USER_2,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ]);
  return m;
}

function makeSettlement(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: FS_1,
    companyId: COMPANY_A,
    settlementNumber: 'FNF-2026-00001',
    employeeId: EMP_1,
    status: 'POSTED',
    outcome: 'ZERO',
    currency: 'USD',
    periodStartDate: '2026-12-01T00:00:00.000Z',
    lastWorkingDate: '2026-12-15T00:00:00.000Z',
    settlementDate: dateIso,
    postingDate: dateIso,
    grossEarnings: '0.0000',
    totalDeductions: '0.0000',
    advanceRecoveryTotal: '0.0000',
    priorLedgerBalanceSnapshot: '0.0000',
    newEarningsTotal: '0.0000',
    newDeductionsTotal: '0.0000',
    netSettlementAmount: '0.0000',
    netPayableAmount: '0.0000',
    settledPaidAmount: '0.0000',
    recoverableInitialAmount: '0.0000',
    recoverableCollectedAmount: '0.0000',
    recoverableWrittenOffAmount: '0.0000',
    recoverableRemainingAmount: '0.0000',
    leaveEncashmentEnabled: false,
    noticePayEnabled: false,
    noticeRecoveryEnabled: false,
    gratuityEnabled: false,
    journalEntryId: null,
    reversalJournalEntryId: null,
    createdByUserId: USER_1,
    accountsApprovedByUserId: USER_2,
    postedByUserId: USER_3,
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides,
  };
}

async function buildArchive(tempDir: string, rowsByModel: Map<string, Record<string, unknown>[]>) {
  const archivePath = path.join(tempDir, `phase5ec0-${crypto.randomUUID()}.coreerp-backup`);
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

describe('Phase 5E-C0 — Additive Schema & Migration Foundation', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coreerp-phase5ec0-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('registers current schema version, migration count, DocumentNumberType prefixes, and AppModule FINAL_SETTLEMENT', () => {
    expect(CURRENT_BACKUP_SCHEMA_VERSION).toBe('20261231020000_phase5e_c2c1_schema_registry_hardening');
    expect(CURRENT_BACKUP_MIGRATION_COUNT).toBe(43);
    expect(DEFAULT_DOCUMENT_PREFIXES.FINAL_SETTLEMENT).toBe('FNF');
    expect(DEFAULT_DOCUMENT_PREFIXES.FINAL_SETTLEMENT_WRITE_OFF).toBe('WO');
    expect(DEFAULT_DOCUMENT_PREFIXES.EMPLOYEE_RECOVERY_RECEIPT).toBe('ERR');

    const mod: AppModule = 'FINAL_SETTLEMENT';
    expect(mod).toBe('FINAL_SETTLEMENT');
    expect(typeof PermissionService.hasPermission).toBe('function');
  });

  it('allows two distinct allocation-level recoveries from the same PaymentVoucher on one FinalSettlement', async () => {
    const rows = baseRows();
    rows.set('FinalSettlement', [
      makeSettlement({
        outcome: 'PAYABLE',
        grossEarnings: '1000.0000',
        advanceRecoveryTotal: '500.0000',
        newEarningsTotal: '1000.0000',
        netSettlementAmount: '500.0000',
        netPayableAmount: '500.0000',
        journalEntryId: JE_2,
      }),
    ]);
    const PVL_1 = '88888888-8888-4888-a888-888888888901';
    const PVL_2 = '88888888-8888-4888-a888-888888888902';
    rows.set('PaymentVoucherLine', [
      {
        id: PVL_1,
        companyId: COMPANY_A,
        paymentVoucherId: PV_1,
        lineNumber: 1,
        description: 'Advance tranche 1',
        ledgerId: LEDGER_ADV,
        amount: '600.0000',
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        id: PVL_2,
        companyId: COMPANY_A,
        paymentVoucherId: PV_1,
        lineNumber: 2,
        description: 'Advance tranche 2',
        ledgerId: LEDGER_ADV,
        amount: '400.0000',
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ]);
    rows.set('EmployeeAdvanceAllocation', [
      {
        id: ALLOC_1,
        companyId: COMPANY_A,
        employeeId: EMP_1,
        paymentVoucherId: PV_1,
        paymentVoucherLineId: PVL_1,
        advanceLedgerId: LEDGER_ADV,
        currency: 'USD',
        allocatedAmount: '300.0000',
        recoveredAmount: '300.0000',
        remainingAmount: '0.0000',
        status: 'RECOVERED',
        createdByUserId: USER_1,
        approvedByUserId: USER_2,
        approvedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        id: ALLOC_2,
        companyId: COMPANY_A,
        employeeId: EMP_1,
        paymentVoucherId: PV_1,
        paymentVoucherLineId: PVL_2,
        advanceLedgerId: LEDGER_ADV,
        currency: 'USD',
        allocatedAmount: '200.0000',
        recoveredAmount: '200.0000',
        remainingAmount: '0.0000',
        status: 'RECOVERED',
        createdByUserId: USER_1,
        approvedByUserId: USER_2,
        approvedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ]);
    rows.set('FinalSettlementAdvanceRecovery', [
      {
        id: REC_1,
        companyId: COMPANY_A,
        finalSettlementId: FS_1,
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        advanceAllocationId: ALLOC_1,
        voucherAmountSnapshot: '1000.0000',
        recoveryAmount: '300.0000',
        createdAt: nowIso,
      },
      {
        id: REC_2,
        companyId: COMPANY_A,
        finalSettlementId: FS_1,
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        advanceAllocationId: ALLOC_2,
        voucherAmountSnapshot: '1000.0000',
        recoveryAmount: '200.0000',
        createdAt: nowIso,
      },
    ]);

    const validated = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(tempDir, rows),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    expect(validated.hydratedRowsByModel.get('FinalSettlementAdvanceRecovery')).toHaveLength(2);
    validated.dispose();
  });

  it('rejects duplicate header-level and duplicate allocation-level FinalSettlementAdvanceRecovery rows', async () => {
    const dupHeader = baseRows();
    dupHeader.set('FinalSettlement', [
      makeSettlement({
        outcome: 'PAYABLE',
        grossEarnings: '1000.0000',
        advanceRecoveryTotal: '200.0000',
        newEarningsTotal: '1000.0000',
        netSettlementAmount: '800.0000',
        netPayableAmount: '800.0000',
        journalEntryId: JE_2,
      }),
    ]);
    dupHeader.set('FinalSettlementAdvanceRecovery', [
      {
        id: REC_1,
        companyId: COMPANY_A,
        finalSettlementId: FS_1,
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        advanceAllocationId: null,
        voucherAmountSnapshot: '1000.0000',
        recoveryAmount: '100.0000',
        createdAt: nowIso,
      },
      {
        id: REC_2,
        companyId: COMPANY_A,
        finalSettlementId: FS_1,
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        advanceAllocationId: null,
        voucherAmountSnapshot: '1000.0000',
        recoveryAmount: '100.0000',
        createdAt: nowIso,
      },
    ]);
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, dupHeader),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/FinalSettlementAdvanceRecovery_header_unique_key/);

    const dupAlloc = baseRows();
    dupAlloc.set('FinalSettlement', [
      makeSettlement({
        outcome: 'PAYABLE',
        grossEarnings: '1000.0000',
        advanceRecoveryTotal: '200.0000',
        newEarningsTotal: '1000.0000',
        netSettlementAmount: '800.0000',
        netPayableAmount: '800.0000',
        journalEntryId: JE_2,
      }),
    ]);
    dupAlloc.set('EmployeeAdvanceAllocation', [
      {
        id: ALLOC_1,
        companyId: COMPANY_A,
        employeeId: EMP_1,
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        currency: 'USD',
        allocatedAmount: '200.0000',
        recoveredAmount: '200.0000',
        remainingAmount: '0.0000',
        status: 'RECOVERED',
        createdByUserId: USER_1,
        approvedByUserId: USER_2,
        approvedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ]);
    dupAlloc.set('FinalSettlementAdvanceRecovery', [
      {
        id: REC_1,
        companyId: COMPANY_A,
        finalSettlementId: FS_1,
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        advanceAllocationId: ALLOC_1,
        voucherAmountSnapshot: '1000.0000',
        recoveryAmount: '100.0000',
        createdAt: nowIso,
      },
      {
        id: REC_2,
        companyId: COMPANY_A,
        finalSettlementId: FS_1,
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        advanceAllocationId: ALLOC_1,
        voucherAmountSnapshot: '1000.0000',
        recoveryAmount: '100.0000',
        createdAt: nowIso,
      },
    ]);
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, dupAlloc),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/FinalSettlementAdvanceRecovery_allocation_unique_key/);
  });

  it('allows pure zero-activity ZERO settlement in POSTED/SETTLED without journalEntryId, but rejects net-zero with activity', async () => {
    const pureZeroPosted = baseRows();
    pureZeroPosted.set('FinalSettlement', [makeSettlement({ status: 'POSTED', journalEntryId: null })]);
    const validPosted = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(tempDir, pureZeroPosted),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    expect(validPosted.hydratedRowsByModel.get('FinalSettlement')).toHaveLength(1);
    validPosted.dispose();

    const pureZeroSettled = baseRows();
    pureZeroSettled.set('FinalSettlement', [makeSettlement({ status: 'SETTLED', journalEntryId: null })]);
    const validSettled = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(tempDir, pureZeroSettled),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    expect(validSettled.hydratedRowsByModel.get('FinalSettlement')).toHaveLength(1);
    validSettled.dispose();

    // Net-zero WITH earnings/deductions activity must STILL require journalEntryId
    const netZeroWithActivity = baseRows();
    netZeroWithActivity.set('FinalSettlement', [
      makeSettlement({
        status: 'POSTED',
        outcome: 'ZERO',
        grossEarnings: '500.0000',
        totalDeductions: '500.0000',
        newEarningsTotal: '500.0000',
        newDeductionsTotal: '500.0000',
        netSettlementAmount: '0.0000',
        journalEntryId: null,
      }),
    ]);
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, netZeroWithActivity),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/FinalSettlement_posted_journal_chk/);

    // Negative newEarningsTotal rejected
    const negAccrual = baseRows();
    negAccrual.set('FinalSettlement', [makeSettlement({ newEarningsTotal: '-1.0000' })]);
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, negAccrual),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/FinalSettlement_new_accruals_nonneg_chk/);
  });

  it('enforces three-person SoD in RestoreValidatorService', async () => {
    // creator === approver
    const sameCreatorApprover = baseRows();
    sameCreatorApprover.set('FinalSettlement', [
      makeSettlement({ createdByUserId: USER_1, accountsApprovedByUserId: USER_1, postedByUserId: USER_3 }),
    ]);
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, sameCreatorApprover),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/FinalSettlement_three_person_sod_chk/);

    // creator === poster
    const sameCreatorPoster = baseRows();
    sameCreatorPoster.set('FinalSettlement', [
      makeSettlement({ createdByUserId: USER_1, accountsApprovedByUserId: USER_2, postedByUserId: USER_1 }),
    ]);
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, sameCreatorPoster),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/FinalSettlement_three_person_sod_chk/);

    // ACCOUNTS_APPROVED missing approver
    const missingApprover = baseRows();
    missingApprover.set('FinalSettlement', [
      makeSettlement({
        status: 'ACCOUNTS_APPROVED',
        createdByUserId: USER_1,
        accountsApprovedByUserId: null,
        postedByUserId: null,
      }),
    ]);
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, missingApprover),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/FinalSettlement_three_person_sod_chk/);

    // DRAFT with null approver & poster allowed
    const draftOk = baseRows();
    draftOk.set('FinalSettlement', [
      makeSettlement({
        status: 'DRAFT',
        createdByUserId: USER_1,
        accountsApprovedByUserId: null,
        postedByUserId: null,
      }),
    ]);
    const validatedDraft = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(tempDir, draftOk),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    expect(validatedDraft.hydratedRowsByModel.get('FinalSettlement')).toHaveLength(1);
    validatedDraft.dispose();
  });

  it('rejects currency mismatches between parent FinalSettlement and child WriteOff or RecoveryReceipt', async () => {
    const woMismatch = baseRows();
    woMismatch.set('FinalSettlement', [
      makeSettlement({
        outcome: 'RECOVERABLE',
        totalDeductions: '100.0000',
        newDeductionsTotal: '100.0000',
        netSettlementAmount: '-100.0000',
        recoverableInitialAmount: '100.0000',
        recoverableWrittenOffAmount: '100.0000',
        recoverableRemainingAmount: '0.0000',
        journalEntryId: JE_2,
        currency: 'USD',
      }),
    ]);
    woMismatch.set('FinalSettlementWriteOff', [
      {
        id: WO_1,
        companyId: COMPANY_A,
        finalSettlementId: FS_1,
        writeOffNumber: 'WO-2026-00001',
        currency: 'EUR',
        amount: '100.0000',
        writeOffDate: dateIso,
        reason: 'Currency mismatch test',
        expenseLedgerId: LEDGER_BAD_DEBT,
        recoverableLedgerId: LEDGER_RECOVERABLE,
        status: 'APPROVED',
        journalEntryId: JE_3,
        requestedByUserId: USER_1,
        requestedAt: nowIso,
        approvedByUserId: USER_2,
        approvedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ]);
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, woMismatch),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/currency/i);

    const rcpMismatch = baseRows();
    rcpMismatch.set('FinalSettlement', [
      makeSettlement({
        outcome: 'RECOVERABLE',
        totalDeductions: '100.0000',
        newDeductionsTotal: '100.0000',
        netSettlementAmount: '-100.0000',
        recoverableInitialAmount: '100.0000',
        recoverableCollectedAmount: '100.0000',
        recoverableRemainingAmount: '0.0000',
        journalEntryId: JE_2,
        currency: 'USD',
      }),
    ]);
    rcpMismatch.set('EmployeeRecoveryReceipt', [
      {
        id: RCP_1,
        companyId: COMPANY_A,
        receiptNumber: 'ERR-2026-00001',
        receiptDate: dateIso,
        employeeId: EMP_1,
        finalSettlementId: FS_1,
        currency: 'GBP',
        amount: '100.0000',
        paymentMethod: 'BANK_TRANSFER',
        receivingLedgerId: LEDGER_BANK,
        recoverableLedgerId: LEDGER_RECOVERABLE,
        journalEntryId: JE_3,
        status: 'POSTED',
        createdByUserId: USER_1,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ]);
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, rcpMismatch),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/currency/i);
  });

  it('verifies pure ZERO, 3-person SoD, and currency parity inside RestoreAccountingVerifier', async () => {
    const makeTx = (overrides: {
      fs?: Record<string, unknown>;
      wo?: Record<string, unknown>[];
      rcp?: Record<string, unknown>[];
    }) => ({
      branch: { findMany: async () => [] },
      accountGroup: { findMany: async () => [{ id: GROUP_ASSET, parentGroupId: null }] },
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
      companyBankAccount: { findMany: async () => [] },
      journalEntry: { findMany: async () => [] },
      journalLine: { findMany: async () => [] },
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
            outcome: 'ZERO',
            currency: 'USD',
            employeePayableLedgerId: null,
            recoverableLedgerId: null,
            grossEarnings: new Prisma.Decimal('0.0000'),
            totalDeductions: new Prisma.Decimal('0.0000'),
            advanceRecoveryTotal: new Prisma.Decimal('0.0000'),
            newEarningsTotal: new Prisma.Decimal('0.0000'),
            newDeductionsTotal: new Prisma.Decimal('0.0000'),
            netSettlementAmount: new Prisma.Decimal('0.0000'),
            netPayableAmount: new Prisma.Decimal('0.0000'),
            settledPaidAmount: new Prisma.Decimal('0.0000'),
            recoverableInitialAmount: new Prisma.Decimal('0.0000'),
            recoverableCollectedAmount: new Prisma.Decimal('0.0000'),
            recoverableWrittenOffAmount: new Prisma.Decimal('0.0000'),
            recoverableRemainingAmount: new Prisma.Decimal('0.0000'),
            journalEntryId: null,
            reversalJournalEntryId: null,
            createdByUserId: USER_1,
            accountsApprovedByUserId: USER_2,
            postedByUserId: USER_3,
            ...(overrides.fs ?? {}),
          },
        ],
      },
      finalSettlementLine: { findMany: async () => [] },
      finalSettlementAdvanceRecovery: { findMany: async () => [] },
      finalSettlementWriteOff: { findMany: async () => overrides.wo ?? [] },
      employeeRecoveryReceipt: { findMany: async () => overrides.rcp ?? [] },
    });

    // Pure ZERO passes without journalEntryId
    const ok = await RestoreAccountingVerifier.verifyCompanyInTransaction(
      makeTx({}) as unknown as Prisma.TransactionClient,
      COMPANY_A
    );
    expect(ok.verified).toBe(true);

    // Non-pure-ZERO fails without journalEntryId
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeTx({
          fs: {
            grossEarnings: new Prisma.Decimal('100.0000'),
            totalDeductions: new Prisma.Decimal('100.0000'),
            newEarningsTotal: new Prisma.Decimal('100.0000'),
            newDeductionsTotal: new Prisma.Decimal('100.0000'),
          },
        }) as unknown as Prisma.TransactionClient,
        COMPANY_A
      )
    ).rejects.toBeInstanceOf(RestoreAccountingVerificationError);

    // Three-person SoD violation fails
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeTx({ fs: { accountsApprovedByUserId: USER_1 } }) as unknown as Prisma.TransactionClient,
        COMPANY_A
      )
    ).rejects.toBeInstanceOf(RestoreAccountingVerificationError);

    // Child receipt currency mismatch fails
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
              currency: 'EUR',
              amount: new Prisma.Decimal('10.0000'),
              receivingLedgerId: LEDGER_BANK,
              recoverableLedgerId: LEDGER_RECOVERABLE,
              journalEntryId: null,
              reversalJournalEntryId: null,
              status: 'VOID',
            },
          ],
        }) as unknown as Prisma.TransactionClient,
        COMPANY_A
      )
    ).rejects.toBeInstanceOf(RestoreAccountingVerificationError);
  });

  it('F-C2B-01: RestoreValidatorService rejects no-journal ZERO settlement with non-zero priorLedgerBalanceSnapshot', async () => {
    const invalidPureZero = baseRows();
    invalidPureZero.set('FinalSettlement', [
      makeSettlement({
        status: 'SETTLED',
        outcome: 'ZERO',
        priorLedgerBalanceSnapshot: '50.0000',
        grossEarnings: '0.0000',
        totalDeductions: '0.0000',
        advanceRecoveryTotal: '0.0000',
        newEarningsTotal: '0.0000',
        newDeductionsTotal: '0.0000',
        netSettlementAmount: '0.0000',
        netPayableAmount: '0.0000',
        recoverableInitialAmount: '0.0000',
        journalEntryId: null,
        reversalJournalEntryId: null,
      }),
    ]);

    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, invalidPureZero),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/FinalSettlement_posted_journal_chk/);

    // Genuine pure-ZERO with priorLedgerBalanceSnapshot = 0 remains accepted
    const validPureZero = baseRows();
    validPureZero.set('FinalSettlement', [
      makeSettlement({
        status: 'SETTLED',
        outcome: 'ZERO',
        priorLedgerBalanceSnapshot: '0.0000',
        grossEarnings: '0.0000',
        totalDeductions: '0.0000',
        advanceRecoveryTotal: '0.0000',
        newEarningsTotal: '0.0000',
        newDeductionsTotal: '0.0000',
        netSettlementAmount: '0.0000',
        netPayableAmount: '0.0000',
        recoverableInitialAmount: '0.0000',
        journalEntryId: null,
        reversalJournalEntryId: null,
      }),
    ]);

    const parsed = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(tempDir, validPureZero),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    expect(parsed.hydratedRowsByModel.get('FinalSettlement')).toHaveLength(1);
    parsed.dispose();
  });

  it('F-C2B-02: RestoreValidatorService enforces FinalSettlement_reversed_actor_sod_chk on REVERSED rows', async () => {
    // 1. REVERSED with reversedByUserId = null must fail
    const missingReverser = baseRows();
    missingReverser.set('FinalSettlement', [
      makeSettlement({
        status: 'REVERSED',
        outcome: 'PAYABLE',
        priorLedgerBalanceSnapshot: '600.0000',
        newEarningsTotal: '0.0000',
        newDeductionsTotal: '0.0000',
        grossEarnings: '600.0000',
        totalDeductions: '0.0000',
        advanceRecoveryTotal: '0.0000',
        netSettlementAmount: '600.0000',
        netPayableAmount: '600.0000',
        journalEntryId: null,
        reversalJournalEntryId: null,
        createdByUserId: USER_1,
        accountsApprovedByUserId: USER_2,
        postedByUserId: USER_3,
        reversedByUserId: null,
      }),
    ]);

    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, missingReverser),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/FinalSettlement_reversed_actor_sod_chk/);

    // 2. REVERSED with reversedByUserId === postedByUserId must fail
    const selfReversal = baseRows();
    selfReversal.set('FinalSettlement', [
      makeSettlement({
        status: 'REVERSED',
        outcome: 'PAYABLE',
        priorLedgerBalanceSnapshot: '600.0000',
        newEarningsTotal: '0.0000',
        newDeductionsTotal: '0.0000',
        grossEarnings: '600.0000',
        totalDeductions: '0.0000',
        advanceRecoveryTotal: '0.0000',
        netSettlementAmount: '600.0000',
        netPayableAmount: '600.0000',
        journalEntryId: null,
        reversalJournalEntryId: null,
        createdByUserId: USER_1,
        accountsApprovedByUserId: USER_2,
        postedByUserId: USER_3,
        reversedByUserId: USER_3,
      }),
    ]);

    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, selfReversal),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/FinalSettlement_reversed_actor_sod_chk/);

    // 3. REVERSED with distinct reversedByUserId passes while preserving three-person posting SoD
    const validReversed = baseRows();
    validReversed.set('FinalSettlement', [
      makeSettlement({
        status: 'REVERSED',
        outcome: 'PAYABLE',
        priorLedgerBalanceSnapshot: '600.0000',
        newEarningsTotal: '0.0000',
        newDeductionsTotal: '0.0000',
        grossEarnings: '600.0000',
        totalDeductions: '0.0000',
        advanceRecoveryTotal: '0.0000',
        netSettlementAmount: '600.0000',
        netPayableAmount: '600.0000',
        journalEntryId: null,
        reversalJournalEntryId: null,
        createdByUserId: USER_1,
        accountsApprovedByUserId: USER_2,
        postedByUserId: USER_3,
        reversedByUserId: USER_2,
      }),
    ]);

    const parsed = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(tempDir, validReversed),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    expect(parsed.hydratedRowsByModel.get('FinalSettlement')).toHaveLength(1);
    parsed.dispose();
  });

  it('R-01: RestoreAccountingVerifier enforces exact FinalSettlement C2-B parity (pure-ZERO prior balance, prior-balance-only PAYABLE POSTED/REVERSED, REVERSED actor SoD, reversal journal, and 3-person SoD)', async () => {
    const makeVerifierTx = (overrides: {
      fs?: Record<string, unknown>;
      journals?: Record<string, unknown>[];
      journalLines?: Record<string, unknown>[];
    }) => ({
      branch: { findMany: async () => [] },
      accountGroup: { findMany: async () => [{ id: GROUP_ASSET, parentGroupId: null }] },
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
      companyBankAccount: { findMany: async () => [] },
      journalEntry: { findMany: async () => overrides.journals ?? [] },
      journalLine: { findMany: async () => overrides.journalLines ?? [] },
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
            status: 'SETTLED',
            outcome: 'ZERO',
            currency: 'USD',
            employeePayableLedgerId: null,
            recoverableLedgerId: null,
            grossEarnings: new Prisma.Decimal('0.0000'),
            totalDeductions: new Prisma.Decimal('0.0000'),
            advanceRecoveryTotal: new Prisma.Decimal('0.0000'),
            priorLedgerBalanceSnapshot: new Prisma.Decimal('0.0000'),
            newEarningsTotal: new Prisma.Decimal('0.0000'),
            newDeductionsTotal: new Prisma.Decimal('0.0000'),
            netSettlementAmount: new Prisma.Decimal('0.0000'),
            netPayableAmount: new Prisma.Decimal('0.0000'),
            settledPaidAmount: new Prisma.Decimal('0.0000'),
            recoverableInitialAmount: new Prisma.Decimal('0.0000'),
            recoverableCollectedAmount: new Prisma.Decimal('0.0000'),
            recoverableWrittenOffAmount: new Prisma.Decimal('0.0000'),
            recoverableRemainingAmount: new Prisma.Decimal('0.0000'),
            journalEntryId: null,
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
      finalSettlementWriteOff: { findMany: async () => [] },
      employeeRecoveryReceipt: { findMany: async () => [] },
    });

    // 1. Pure-ZERO with non-zero priorLedgerBalanceSnapshot must FAIL (positive or negative)
    for (const badPrior of ['50.0000', '-50.0000']) {
      await expect(
        RestoreAccountingVerifier.verifyCompanyInTransaction(
          makeVerifierTx({
            fs: { priorLedgerBalanceSnapshot: new Prisma.Decimal(badPrior) },
          }) as unknown as Prisma.TransactionClient,
          COMPANY_A
        )
      ).rejects.toBeInstanceOf(RestoreAccountingVerificationError);
    }

    // 2. Prior-balance-only PAYABLE no-journal POSTED is ACCEPTED
    const priorOnlyPosted = await RestoreAccountingVerifier.verifyCompanyInTransaction(
      makeVerifierTx({
        fs: {
          status: 'POSTED',
          outcome: 'PAYABLE',
          priorLedgerBalanceSnapshot: new Prisma.Decimal('600.0000'),
          grossEarnings: new Prisma.Decimal('600.0000'),
          totalDeductions: new Prisma.Decimal('0.0000'),
          advanceRecoveryTotal: new Prisma.Decimal('0.0000'),
          newEarningsTotal: new Prisma.Decimal('0.0000'),
          newDeductionsTotal: new Prisma.Decimal('0.0000'),
          netSettlementAmount: new Prisma.Decimal('600.0000'),
          netPayableAmount: new Prisma.Decimal('600.0000'),
          journalEntryId: null,
          reversalJournalEntryId: null,
        },
      }) as unknown as Prisma.TransactionClient,
      COMPANY_A
    );
    expect(priorOnlyPosted.verified).toBe(true);

    // 3. Prior-balance-only PAYABLE no-journal REVERSED with distinct reversedByUserId is ACCEPTED
    const priorOnlyReversed = await RestoreAccountingVerifier.verifyCompanyInTransaction(
      makeVerifierTx({
        fs: {
          status: 'REVERSED',
          outcome: 'PAYABLE',
          priorLedgerBalanceSnapshot: new Prisma.Decimal('600.0000'),
          grossEarnings: new Prisma.Decimal('600.0000'),
          totalDeductions: new Prisma.Decimal('0.0000'),
          advanceRecoveryTotal: new Prisma.Decimal('0.0000'),
          newEarningsTotal: new Prisma.Decimal('0.0000'),
          newDeductionsTotal: new Prisma.Decimal('0.0000'),
          netSettlementAmount: new Prisma.Decimal('600.0000'),
          netPayableAmount: new Prisma.Decimal('600.0000'),
          journalEntryId: null,
          reversalJournalEntryId: null,
          reversedByUserId: USER_2,
        },
      }) as unknown as Prisma.TransactionClient,
      COMPANY_A
    );
    expect(priorOnlyReversed.verified).toBe(true);

    // 4. REVERSED with null reversedByUserId or reversedByUserId === postedByUserId MUST FAIL
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeVerifierTx({
          fs: {
            status: 'REVERSED',
            outcome: 'PAYABLE',
            priorLedgerBalanceSnapshot: new Prisma.Decimal('600.0000'),
            grossEarnings: new Prisma.Decimal('600.0000'),
            netSettlementAmount: new Prisma.Decimal('600.0000'),
            netPayableAmount: new Prisma.Decimal('600.0000'),
            reversedByUserId: null,
          },
        }) as unknown as Prisma.TransactionClient,
        COMPANY_A
      )
    ).rejects.toBeInstanceOf(RestoreAccountingVerificationError);

    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeVerifierTx({
          fs: {
            status: 'REVERSED',
            outcome: 'PAYABLE',
            priorLedgerBalanceSnapshot: new Prisma.Decimal('600.0000'),
            grossEarnings: new Prisma.Decimal('600.0000'),
            netSettlementAmount: new Prisma.Decimal('600.0000'),
            netPayableAmount: new Prisma.Decimal('600.0000'),
            reversedByUserId: USER_3, // same as postedByUserId
          },
        }) as unknown as Prisma.TransactionClient,
        COMPANY_A
      )
    ).rejects.toBeInstanceOf(RestoreAccountingVerificationError);

    // 5. Pure-ZERO REVERSED (no journal) MUST FAIL
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeVerifierTx({
          fs: {
            status: 'REVERSED',
            outcome: 'ZERO',
            reversedByUserId: USER_2,
          },
        }) as unknown as Prisma.TransactionClient,
        COMPANY_A
      )
    ).rejects.toBeInstanceOf(RestoreAccountingVerificationError);

    // 6. Journal-backed REVERSED requires BOTH journalEntryId and reversalJournalEntryId (plus distinct reversedByUserId)
    const journalPair = [
      {
        id: JE_1,
        branchId: null,
        voucherNumber: 'JV-2026-00001',
        status: 'REVERSED',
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
        reversalOfId: JE_1,
      },
    ];

    const journalPairLines = [
      {
        id: '99999999-9999-4999-a999-999999999901',
        journalId: JE_1,
        ledgerId: LEDGER_BANK,
        debit: new Prisma.Decimal('500.0000'),
        credit: new Prisma.Decimal('0.0000'),
      },
      {
        id: '99999999-9999-4999-a999-999999999902',
        journalId: JE_1,
        ledgerId: LEDGER_RECOVERABLE,
        debit: new Prisma.Decimal('0.0000'),
        credit: new Prisma.Decimal('500.0000'),
      },
      {
        id: '99999999-9999-4999-a999-999999999903',
        journalId: JE_2,
        ledgerId: LEDGER_RECOVERABLE,
        debit: new Prisma.Decimal('500.0000'),
        credit: new Prisma.Decimal('0.0000'),
      },
      {
        id: '99999999-9999-4999-a999-999999999904',
        journalId: JE_2,
        ledgerId: LEDGER_BANK,
        debit: new Prisma.Decimal('0.0000'),
        credit: new Prisma.Decimal('500.0000'),
      },
    ];

    const journalReversedOk = await RestoreAccountingVerifier.verifyCompanyInTransaction(
      makeVerifierTx({
        journals: journalPair,
        journalLines: journalPairLines,
        fs: {
          status: 'REVERSED',
          outcome: 'PAYABLE',
          priorLedgerBalanceSnapshot: new Prisma.Decimal('0.0000'),
          newEarningsTotal: new Prisma.Decimal('500.0000'),
          grossEarnings: new Prisma.Decimal('500.0000'),
          netSettlementAmount: new Prisma.Decimal('500.0000'),
          netPayableAmount: new Prisma.Decimal('500.0000'),
          journalEntryId: JE_1,
          reversalJournalEntryId: JE_2,
          reversedByUserId: USER_2,
        },
      }) as unknown as Prisma.TransactionClient,
      COMPANY_A
    );
    expect(journalReversedOk.verified).toBe(true);

    // Journal-backed REVERSED missing reversalJournalEntryId MUST FAIL
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeVerifierTx({
          journals: [journalPair[0]],
          journalLines: journalPairLines.slice(0, 2),
          fs: {
            status: 'REVERSED',
            outcome: 'PAYABLE',
            priorLedgerBalanceSnapshot: new Prisma.Decimal('0.0000'),
            newEarningsTotal: new Prisma.Decimal('500.0000'),
            grossEarnings: new Prisma.Decimal('500.0000'),
            netSettlementAmount: new Prisma.Decimal('500.0000'),
            netPayableAmount: new Prisma.Decimal('500.0000'),
            journalEntryId: JE_1,
            reversalJournalEntryId: null,
            reversedByUserId: USER_2,
          },
        }) as unknown as Prisma.TransactionClient,
        COMPANY_A
      )
    ).rejects.toBeInstanceOf(RestoreAccountingVerificationError);

    // Journal-backed REVERSED violating 3-person SoD (creator === approver) MUST FAIL
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeVerifierTx({
          journals: journalPair,
          journalLines: journalPairLines,
          fs: {
            status: 'REVERSED',
            outcome: 'PAYABLE',
            priorLedgerBalanceSnapshot: new Prisma.Decimal('0.0000'),
            newEarningsTotal: new Prisma.Decimal('500.0000'),
            grossEarnings: new Prisma.Decimal('500.0000'),
            netSettlementAmount: new Prisma.Decimal('500.0000'),
            netPayableAmount: new Prisma.Decimal('500.0000'),
            journalEntryId: JE_1,
            reversalJournalEntryId: JE_2,
            accountsApprovedByUserId: USER_1,
            reversedByUserId: USER_2,
          },
        }) as unknown as Prisma.TransactionClient,
        COMPANY_A
      )
    ).rejects.toBeInstanceOf(RestoreAccountingVerificationError);
  });

  it('R-02: RestoreValidatorService fails closed on legacy 40-migration Phase 5E-C0 backup manifests', async () => {
    const rows = baseRows();
    const legacyArchivePath = path.join(tempDir, 'legacy-c0.coreerp-backup');
    await BackupCryptoService.writeEncryptedArchive({
      outputPath: legacyArchivePath,
      passphrase: PASSPHRASE,
      metadata: {
        backupId: crypto.randomUUID(),
        companyId: COMPANY_A,
        companyCode: 'ACME',
        companyName: 'Acme Corp',
        createdAt: nowIso,
        schemaVersion: '20261230170000_phase5e_c0_schema_foundation',
        migrationCount: 40,
        encryptionMode: 'PASSPHRASE',
        exportedModels: BACKUP_COMPANY_MODELS.map((m) => m.modelName),
        excludedGlobalModels: ['SystemSetting'],
        bankSecretCount: 0,
        kdfParamsOverride: FAST_KDF,
      },
      writeEntries: async (writer) => {
        for (const desc of BACKUP_COMPANY_MODELS) {
          const modelRows = rows.get(desc.modelName) ?? [];
          const ndjson =
            modelRows.map((r) => JSON.stringify(r)).join('\n') + (modelRows.length > 0 ? '\n' : '');
          await writer.writeBufferEntry({
            path: `db/${desc.modelName}.ndjson`,
            kind: 'database',
            content: Buffer.from(ndjson, 'utf8'),
            rowCount: modelRows.length,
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

    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: legacyArchivePath,
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toMatchObject({
      code: 'INCOMPATIBLE_SCHEMA',
    });
  });
});
