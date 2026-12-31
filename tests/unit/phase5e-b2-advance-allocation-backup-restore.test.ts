import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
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

const COMPANY_A = '11111111-1111-4111-a111-111111111111';
const USER_1 = '22222222-2222-4222-a222-222222222201';
const USER_2 = '22222222-2222-4222-a222-222222222202';
const USER_3 = '22222222-2222-4222-a222-222222222203';
const EMP_1 = '33333333-3333-4333-a333-333333333301';
const EMP_2 = '33333333-3333-4333-a333-333333333302';
const GROUP_ASSET = '44444444-4444-4444-a444-444444444401';
const LEDGER_BANK = '55555555-5555-4555-a555-555555555501';
const LEDGER_ADV = '55555555-5555-4555-a555-555555555502';
const LEDGER_ADV_2 = '55555555-5555-4555-a555-555555555503';
const LEDGER_RECOVERABLE = '55555555-5555-4555-a555-555555555504';
const JE_1 = '66666666-6666-4666-a666-666666666601';
const JE_2 = '66666666-6666-4666-a666-666666666602';
const JE_3 = '66666666-6666-4666-a666-666666666603';
const JE_4 = '66666666-6666-4666-a666-666666666604';
const PV_1 = '88888888-8888-4888-a888-888888888801';
const PV_2 = '88888888-8888-4888-a888-888888888802';
const PVL_1 = '88888888-8888-4888-a888-488888888901';
const PVL_2 = '88888888-8888-4888-a888-888888888902';
const FS_1 = '77777777-7777-4777-a777-777777777701';
const FS_2 = '77777777-7777-4777-a777-777777777702';
const FS_3 = '77777777-7777-4777-a777-777777777703';
const ALLOC_1 = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaa01';
const ALLOC_2 = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaa02';
const ALLOC_3 = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaa03';
const REC_1 = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbb01';
const REC_2 = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbb02';

const PASSPHRASE = 'Phase5eB2-Test-Passphrase-2026!';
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
      name: 'Pooled Employee Advance',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'DEBIT',
      paymentClassification: 'EMPLOYEE_ADVANCE',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: LEDGER_ADV_2,
      companyId: COMPANY_A,
      groupId: GROUP_ASSET,
      name: 'Secondary Employee Advance Pool',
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
      name: 'Employee Recoverable Control',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'DEBIT',
      paymentClassification: 'EMPLOYEE_RECOVERABLE',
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
      narration: 'Pooled Advance PV 1',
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
      narration: 'Pooled Advance PV 2',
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
      narration: 'F&F Settlement',
      status: 'POSTED',
      totalDebit: '500.0000',
      totalCredit: '500.0000',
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
      fullName: 'Alice First',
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
      fullName: 'Bob Second',
      dateOfJoining: '2024-02-01T00:00:00.000Z',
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
      narration: 'Pooled salary advance',
      status: 'POSTED',
      journalEntryId: JE_1,
      createdByUserId: USER_1,
      approvedByUserId: USER_1,
      postedByUserId: USER_2,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: PV_2,
      companyId: COMPANY_A,
      voucherNumber: 'PV-2026-00002',
      voucherDate: dateIso,
      category: 'EMPLOYEE_ADVANCE',
      paidToLedgerId: LEDGER_ADV_2,
      paymentFromLedgerId: LEDGER_BANK,
      currency: 'USD',
      amount: '500.0000',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Second pooled advance',
      status: 'POSTED',
      journalEntryId: JE_2,
      createdByUserId: USER_1,
      approvedByUserId: USER_1,
      postedByUserId: USER_2,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ]);
  m.set('PaymentVoucherLine', [
    {
      id: PVL_1,
      companyId: COMPANY_A,
      paymentVoucherId: PV_1,
      lineNumber: 1,
      ledgerId: LEDGER_ADV,
      amount: '600.0000',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: PVL_2,
      companyId: COMPANY_A,
      paymentVoucherId: PV_2,
      lineNumber: 1,
      ledgerId: LEDGER_ADV_2,
      amount: '500.0000',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ]);
  m.set('FinalSettlement', [
    {
      id: FS_1,
      companyId: COMPANY_A,
      settlementNumber: 'FNF-2026-00001',
      employeeId: EMP_1,
      status: 'POSTED',
      outcome: 'PAYABLE',
      currency: 'USD',
      periodStartDate: '2026-12-01T00:00:00.000Z',
      lastWorkingDate: '2026-12-15T00:00:00.000Z',
      settlementDate: dateIso,
      postingDate: dateIso,
      grossEarnings: '1000.0000',
      totalDeductions: '0.0000',
      advanceRecoveryTotal: '500.0000',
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
      journalEntryId: JE_3,
      createdByUserId: USER_1,
      accountsApprovedByUserId: USER_2,
      postedByUserId: USER_3,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: FS_2,
      companyId: COMPANY_A,
      settlementNumber: 'FNF-2026-00002',
      employeeId: EMP_2,
      status: 'DRAFT',
      outcome: 'PAYABLE',
      currency: 'USD',
      periodStartDate: '2026-12-01T00:00:00.000Z',
      lastWorkingDate: '2026-12-15T00:00:00.000Z',
      settlementDate: dateIso,
      grossEarnings: '1000.0000',
      totalDeductions: '0.0000',
      advanceRecoveryTotal: '0.0000',
      netSettlementAmount: '1000.0000',
      netPayableAmount: '1000.0000',
      settledPaidAmount: '0.0000',
      recoverableInitialAmount: '0.0000',
      recoverableCollectedAmount: '0.0000',
      recoverableWrittenOffAmount: '0.0000',
      recoverableRemainingAmount: '0.0000',
      leaveEncashmentEnabled: false,
      noticePayEnabled: false,
      noticeRecoveryEnabled: false,
      gratuityEnabled: false,
      createdByUserId: USER_1,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ]);
  return m;
}

function makeAllocation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ALLOC_1,
    companyId: COMPANY_A,
    employeeId: EMP_1,
    paymentVoucherId: PV_1,
    paymentVoucherLineId: null,
    advanceLedgerId: LEDGER_ADV,
    currency: 'USD',
    allocatedAmount: '600.0000',
    recoveredAmount: '0.0000',
    remainingAmount: '600.0000',
    status: 'APPROVED',
    notes: 'Approved allocation for Alice',
    createdByUserId: USER_1,
    approvedByUserId: USER_2,
    approvedAt: nowIso,
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides,
  };
}

async function buildArchive(tempDir: string, rowsByModel: Map<string, Record<string, unknown>[]>) {
  const archivePath = path.join(tempDir, `phase5eb2-${crypto.randomUUID()}.coreerp-backup`);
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

describe('CoreERP Phase 5E-B2 — EmployeeAdvanceAllocation Backup & Restore Validation', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coreerp-phase5eb2-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function expectRejected(rows: Map<string, Record<string, unknown>[]>, messageMatch: RegExp) {
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, rows),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(messageMatch);
  }

  it('accepts multi-employee pooled voucher allocations, linked recovery, and legacy null advanceAllocationId', async () => {
    const rows = baseRows();
    rows.set('EmployeeAdvanceAllocation', [
      makeAllocation({
        id: ALLOC_1,
        employeeId: EMP_1,
        allocatedAmount: '600.0000',
        recoveredAmount: '500.0000',
        remainingAmount: '100.0000',
        status: 'PARTIALLY_RECOVERED',
      }),
      makeAllocation({
        id: ALLOC_2,
        employeeId: EMP_2,
        allocatedAmount: '400.0000',
        recoveredAmount: '400.0000',
        remainingAmount: '0.0000',
        status: 'RECOVERED',
      }),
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
        recoveryAmount: '500.0000',
        createdAt: nowIso,
      },
    ]);

    const parsed = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(tempDir, rows),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    parsed.dispose();

    // Legacy compatibility: advanceAllocationId = null remains valid
    const legacyRows = baseRows();
    legacyRows.set('FinalSettlementAdvanceRecovery', [
      {
        id: REC_1,
        companyId: COMPANY_A,
        finalSettlementId: FS_1,
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        advanceAllocationId: null,
        voucherAmountSnapshot: '1000.0000',
        recoveryAmount: '500.0000',
        createdAt: nowIso,
      },
    ]);
    const legacyParsed = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(tempDir, legacyRows),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    legacyParsed.dispose();
  });

  it('enforces both partial unique indexes and allows replacement after RELEASED/VOIDED', async () => {
    // Active header duplicate rejected
    const dupHeader = baseRows();
    dupHeader.set('EmployeeAdvanceAllocation', [
      makeAllocation({ id: ALLOC_1, paymentVoucherLineId: null, allocatedAmount: '300.0000', remainingAmount: '300.0000' }),
      makeAllocation({ id: ALLOC_2, paymentVoucherLineId: null, allocatedAmount: '200.0000', remainingAmount: '200.0000' }),
    ]);
    await expectRejected(dupHeader, /EmployeeAdvanceAllocation_active_header_key/);

    // Active line duplicate rejected
    const dupLine = baseRows();
    dupLine.set('EmployeeAdvanceAllocation', [
      makeAllocation({ id: ALLOC_1, paymentVoucherLineId: PVL_1, allocatedAmount: '200.0000', remainingAmount: '200.0000' }),
      makeAllocation({ id: ALLOC_2, paymentVoucherLineId: PVL_1, allocatedAmount: '200.0000', remainingAmount: '200.0000' }),
    ]);
    await expectRejected(dupLine, /EmployeeAdvanceAllocation_active_line_key/);

    // Released + Voided + Active replacement on same (company, employee, voucher, line) accepted
    const replaced = baseRows();
    replaced.set('EmployeeAdvanceAllocation', [
      makeAllocation({
        id: ALLOC_1,
        paymentVoucherLineId: PVL_1,
        status: 'RELEASED',
        allocatedAmount: '600.0000',
        recoveredAmount: '0.0000',
        remainingAmount: '600.0000',
        releasedByUserId: USER_2,
        releasedAt: nowIso,
        releaseReason: 'Entered in wrong amount',
      }),
      makeAllocation({
        id: ALLOC_2,
        paymentVoucherLineId: PVL_1,
        status: 'VOIDED',
        allocatedAmount: '500.0000',
        recoveredAmount: '0.0000',
        remainingAmount: '500.0000',
        voidedByUserId: null,
        voidedAt: nowIso,
        voidReason: 'Duplicate draft discarded',
      }),
      makeAllocation({
        id: ALLOC_3,
        paymentVoucherLineId: PVL_1,
        status: 'APPROVED',
        allocatedAmount: '400.0000',
        recoveredAmount: '0.0000',
        remainingAmount: '400.0000',
      }),
    ]);
    const parsed = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(tempDir, replaced),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    parsed.dispose();
  });

  it('enforces all 7 SQL CHECK constraints', async () => {
    // 1. amounts_chk
    const badAmounts = baseRows();
    badAmounts.set('EmployeeAdvanceAllocation', [
      makeAllocation({ allocatedAmount: '0.0000', recoveredAmount: '0.0000', remainingAmount: '0.0000' }),
    ]);
    await expectRejected(badAmounts, /EmployeeAdvanceAllocation_amounts_chk/);

    // 2. remaining_math_chk
    const badRemaining = baseRows();
    badRemaining.set('EmployeeAdvanceAllocation', [
      makeAllocation({ allocatedAmount: '500.0000', recoveredAmount: '100.0000', remainingAmount: '300.0000', status: 'PARTIALLY_RECOVERED' }),
    ]);
    await expectRejected(badRemaining, /EmployeeAdvanceAllocation_remaining_math_chk/);

    // 3. four_eyes_chk
    const badFourEyes = baseRows();
    badFourEyes.set('EmployeeAdvanceAllocation', [
      makeAllocation({ createdByUserId: USER_1, approvedByUserId: USER_1 }),
    ]);
    await expectRejected(badFourEyes, /EmployeeAdvanceAllocation_four_eyes_chk/);

    // 4. approved_actor_chk
    const badApprovedActor = baseRows();
    badApprovedActor.set('EmployeeAdvanceAllocation', [
      makeAllocation({ status: 'APPROVED', approvedByUserId: null, approvedAt: null }),
    ]);
    await expectRejected(badApprovedActor, /EmployeeAdvanceAllocation_approved_actor_chk/);

    // 5. recovered_state_chk (APPROVED with recoveredAmount > 0)
    const badRecoveredState = baseRows();
    badRecoveredState.set('EmployeeAdvanceAllocation', [
      makeAllocation({ status: 'APPROVED', allocatedAmount: '500.0000', recoveredAmount: '100.0000', remainingAmount: '400.0000' }),
    ]);
    await expectRejected(badRecoveredState, /EmployeeAdvanceAllocation_recovered_state_chk/);

    // 5b. recovered_state_chk (RECOVERED with remaining > 0)
    const badRecoveredFull = baseRows();
    badRecoveredFull.set('EmployeeAdvanceAllocation', [
      makeAllocation({ status: 'RECOVERED', allocatedAmount: '500.0000', recoveredAmount: '400.0000', remainingAmount: '100.0000' }),
    ]);
    await expectRejected(badRecoveredFull, /EmployeeAdvanceAllocation_recovered_state_chk/);

    // 6. released_actor_chk
    const badReleased = baseRows();
    badReleased.set('EmployeeAdvanceAllocation', [
      makeAllocation({ status: 'RELEASED', releasedByUserId: USER_2, releasedAt: nowIso, releaseReason: '   ' }),
    ]);
    await expectRejected(badReleased, /EmployeeAdvanceAllocation_released_actor_chk/);

    // 7. voided_actor_chk
    const badVoided = baseRows();
    badVoided.set('EmployeeAdvanceAllocation', [
      makeAllocation({ status: 'VOIDED', voidedAt: null, voidReason: 'Cancelled' }),
    ]);
    await expectRejected(badVoided, /EmployeeAdvanceAllocation_voided_actor_chk/);
  });

  it('rejects capacity overflow, cross-voucher line mismatch, ledger mismatch, currency mismatch, and recovery mismatch', async () => {
    // Voucher total capacity overflow (600 + 500 > 1000)
    const voucherOverflow = baseRows();
    voucherOverflow.set('EmployeeAdvanceAllocation', [
      makeAllocation({ id: ALLOC_1, employeeId: EMP_1, allocatedAmount: '600.0000', remainingAmount: '600.0000' }),
      makeAllocation({ id: ALLOC_2, employeeId: EMP_2, allocatedAmount: '500.0000', remainingAmount: '500.0000' }),
    ]);
    await expectRejected(voucherOverflow, /exceeds PaymentVoucher/);

    // Line capacity overflow (400 + 300 > 600)
    const lineOverflow = baseRows();
    lineOverflow.set('EmployeeAdvanceAllocation', [
      makeAllocation({ id: ALLOC_1, employeeId: EMP_1, paymentVoucherLineId: PVL_1, allocatedAmount: '400.0000', remainingAmount: '400.0000' }),
      makeAllocation({ id: ALLOC_2, employeeId: EMP_2, paymentVoucherLineId: PVL_1, allocatedAmount: '300.0000', remainingAmount: '300.0000' }),
    ]);
    await expectRejected(lineOverflow, /exceeds PaymentVoucherLine/);

    // Cross-voucher paymentVoucherLineId mismatch (PVL_2 belongs to PV_2, not PV_1)
    const crossVoucherLine = baseRows();
    crossVoucherLine.set('EmployeeAdvanceAllocation', [
      makeAllocation({ paymentVoucherId: PV_1, paymentVoucherLineId: PVL_2, advanceLedgerId: LEDGER_ADV_2 }),
    ]);
    await expectRejected(crossVoucherLine, /belongs to PaymentVoucher/);

    // Ledger mismatch against voucher header
    const ledgerMismatch = baseRows();
    ledgerMismatch.set('EmployeeAdvanceAllocation', [
      makeAllocation({ paymentVoucherId: PV_1, advanceLedgerId: LEDGER_ADV_2 }),
    ]);
    await expectRejected(ledgerMismatch, /does not match PaymentVoucher/);

    // Currency mismatch against voucher header
    const currencyMismatch = baseRows();
    currencyMismatch.set('EmployeeAdvanceAllocation', [
      makeAllocation({ currency: 'EUR' }),
    ]);
    await expectRejected(currencyMismatch, /currency/);

    // FinalSettlementAdvanceRecovery linked to allocation for wrong employee (FS_1 is EMP_1, ALLOC_1 is EMP_2)
    const recoveryWrongEmp = baseRows();
    recoveryWrongEmp.set('EmployeeAdvanceAllocation', [
      makeAllocation({ id: ALLOC_1, employeeId: EMP_2, allocatedAmount: '500.0000', remainingAmount: '500.0000' }),
    ]);
    recoveryWrongEmp.set('FinalSettlementAdvanceRecovery', [
      {
        id: REC_1,
        companyId: COMPANY_A,
        finalSettlementId: FS_1,
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        advanceAllocationId: ALLOC_1,
        voucherAmountSnapshot: '1000.0000',
        recoveryAmount: '500.0000',
        createdAt: nowIso,
      },
    ]);
    await expectRejected(recoveryWrongEmp, /does not match FinalSettlement/);

    // FinalSettlementAdvanceRecovery linked to allocation for wrong voucher
    const recoveryWrongPv = baseRows();
    recoveryWrongPv.set('EmployeeAdvanceAllocation', [
      makeAllocation({ id: ALLOC_1, employeeId: EMP_1, paymentVoucherId: PV_2, advanceLedgerId: LEDGER_ADV_2, allocatedAmount: '500.0000', remainingAmount: '500.0000' }),
    ]);
    recoveryWrongPv.set('FinalSettlementAdvanceRecovery', [
      {
        id: REC_1,
        companyId: COMPANY_A,
        finalSettlementId: FS_1,
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        advanceAllocationId: ALLOC_1,
        voucherAmountSnapshot: '1000.0000',
        recoveryAmount: '500.0000',
        createdAt: nowIso,
      },
    ]);
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, recoveryWrongPv),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toBeInstanceOf(RestoreValidationError);
  });

  it('remediates M-1: requires explicit header ledger for header-level allocations while allowing valid header matches', async () => {
    // Both advanceLedgerId and paidToLedgerId null -> rejected
    const nullHeaders = baseRows();
    const vouchers = nullHeaders.get('PaymentVoucher')!;
    vouchers[0] = { ...vouchers[0], paidToLedgerId: null, advanceLedgerId: null };
    nullHeaders.set('EmployeeAdvanceAllocation', [
      makeAllocation({ paymentVoucherId: PV_1, paymentVoucherLineId: null, advanceLedgerId: LEDGER_BANK }),
    ]);
    await expectRejected(nullHeaders, /no explicit header advanceLedgerId or paidToLedgerId/);

    // Explicit advanceLedgerId matching -> accepted
    const explicitAdvHeader = baseRows();
    const vouchersAdv = explicitAdvHeader.get('PaymentVoucher')!;
    vouchersAdv[0] = { ...vouchersAdv[0], paidToLedgerId: null, advanceLedgerId: LEDGER_ADV };
    explicitAdvHeader.set('EmployeeAdvanceAllocation', [
      makeAllocation({ paymentVoucherId: PV_1, paymentVoucherLineId: null, advanceLedgerId: LEDGER_ADV }),
    ]);
    const parsedAdv = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(tempDir, explicitAdvHeader),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    parsedAdv.dispose();

    // Valid line-level allocation on multi-line voucher with null header ledgers remains allowed
    const multiLineNullHeader = baseRows();
    const vouchersMl = multiLineNullHeader.get('PaymentVoucher')!;
    vouchersMl[0] = { ...vouchersMl[0], paidToLedgerId: null, advanceLedgerId: null };
    multiLineNullHeader.set('EmployeeAdvanceAllocation', [
      makeAllocation({
        paymentVoucherId: PV_1,
        paymentVoucherLineId: PVL_1,
        advanceLedgerId: LEDGER_ADV,
        allocatedAmount: '600.0000',
        remainingAmount: '600.0000',
      }),
    ]);
    const parsedMl = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(tempDir, multiLineNullHeader),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    parsedMl.dispose();
  });

  it('remediates M-2: enforces allocation status, per-recovery bound, and active settlement lifecycle rules', async () => {
    // 1. Recovery greater than allocatedAmount (600 > 500 on a 1000 voucher) -> rejected
    const overAlloc = baseRows();
    overAlloc.set('EmployeeAdvanceAllocation', [
      makeAllocation({
        id: ALLOC_1,
        employeeId: EMP_1,
        allocatedAmount: '500.0000',
        recoveredAmount: '500.0000',
        remainingAmount: '0.0000',
        status: 'RECOVERED',
      }),
    ]);
    overAlloc.set('FinalSettlementAdvanceRecovery', [
      {
        id: REC_1,
        companyId: COMPANY_A,
        finalSettlementId: FS_1,
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        advanceAllocationId: ALLOC_1,
        voucherAmountSnapshot: '1000.0000',
        recoveryAmount: '600.0000',
        createdAt: nowIso,
      },
    ]);
    await expectRejected(overAlloc, /exceeds EmployeeAdvanceAllocation/);

    // 2. Reject DRAFT, RELEASED, VOIDED allocations referenced by an active recovery
    const draftAlloc = baseRows();
    draftAlloc.set('EmployeeAdvanceAllocation', [
      makeAllocation({
        id: ALLOC_1,
        employeeId: EMP_1,
        status: 'DRAFT',
        approvedByUserId: null,
        approvedAt: null,
        allocatedAmount: '500.0000',
        recoveredAmount: '0.0000',
        remainingAmount: '500.0000',
      }),
    ]);
    draftAlloc.set('FinalSettlementAdvanceRecovery', [
      {
        id: REC_1,
        companyId: COMPANY_A,
        finalSettlementId: FS_1,
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        advanceAllocationId: ALLOC_1,
        voucherAmountSnapshot: '1000.0000',
        recoveryAmount: '500.0000',
        createdAt: nowIso,
      },
    ]);
    await expectRejected(draftAlloc, /status DRAFT/);

    const releasedAlloc = baseRows();
    releasedAlloc.set('EmployeeAdvanceAllocation', [
      makeAllocation({
        id: ALLOC_1,
        employeeId: EMP_1,
        status: 'RELEASED',
        releasedByUserId: USER_2,
        releasedAt: nowIso,
        releaseReason: 'Released before settlement',
        allocatedAmount: '500.0000',
        recoveredAmount: '0.0000',
        remainingAmount: '500.0000',
      }),
    ]);
    releasedAlloc.set('FinalSettlementAdvanceRecovery', [
      {
        id: REC_1,
        companyId: COMPANY_A,
        finalSettlementId: FS_1,
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        advanceAllocationId: ALLOC_1,
        voucherAmountSnapshot: '1000.0000',
        recoveryAmount: '500.0000',
        createdAt: nowIso,
      },
    ]);
    await expectRejected(releasedAlloc, /status RELEASED/);

    const voidedAlloc = baseRows();
    voidedAlloc.set('EmployeeAdvanceAllocation', [
      makeAllocation({
        id: ALLOC_1,
        employeeId: EMP_1,
        status: 'VOIDED',
        voidedByUserId: USER_2,
        voidedAt: nowIso,
        voidReason: 'Voided allocation',
        allocatedAmount: '500.0000',
        recoveredAmount: '0.0000',
        remainingAmount: '500.0000',
      }),
    ]);
    voidedAlloc.set('FinalSettlementAdvanceRecovery', [
      {
        id: REC_1,
        companyId: COMPANY_A,
        finalSettlementId: FS_1,
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        advanceAllocationId: ALLOC_1,
        voucherAmountSnapshot: '1000.0000',
        recoveryAmount: '500.0000',
        createdAt: nowIso,
      },
    ]);
    await expectRejected(voidedAlloc, /status VOIDED/);

    // 3. Valid APPROVED, PARTIALLY_RECOVERED, and RECOVERED active recoveries
    const approvedValid = baseRows();
    approvedValid.set('EmployeeAdvanceAllocation', [
      makeAllocation({
        id: ALLOC_1,
        employeeId: EMP_1,
        status: 'APPROVED',
        allocatedAmount: '500.0000',
        recoveredAmount: '0.0000',
        remainingAmount: '500.0000',
      }),
    ]);
    approvedValid.set('FinalSettlementAdvanceRecovery', [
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
    ]);
    const parsedApproved = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(tempDir, approvedValid),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    parsedApproved.dispose();

    const partialValid = baseRows();
    partialValid.set('EmployeeAdvanceAllocation', [
      makeAllocation({
        id: ALLOC_1,
        employeeId: EMP_1,
        status: 'PARTIALLY_RECOVERED',
        allocatedAmount: '500.0000',
        recoveredAmount: '300.0000',
        remainingAmount: '200.0000',
      }),
    ]);
    partialValid.set('FinalSettlementAdvanceRecovery', [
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
    ]);
    const parsedPartial = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(tempDir, partialValid),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    parsedPartial.dispose();

    const recoveredValid = baseRows();
    recoveredValid.set('EmployeeAdvanceAllocation', [
      makeAllocation({
        id: ALLOC_1,
        employeeId: EMP_1,
        status: 'RECOVERED',
        allocatedAmount: '500.0000',
        recoveredAmount: '500.0000',
        remainingAmount: '0.0000',
      }),
    ]);
    recoveredValid.set('FinalSettlementAdvanceRecovery', [
      {
        id: REC_1,
        companyId: COMPANY_A,
        finalSettlementId: FS_1,
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        advanceAllocationId: ALLOC_1,
        voucherAmountSnapshot: '1000.0000',
        recoveryAmount: '500.0000',
        createdAt: nowIso,
      },
    ]);
    const parsedRecovered = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(tempDir, recoveredValid),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    parsedRecovered.dispose();

    // 4. CANCELLED & REVERSED settlements are excluded from active cumulative total
    const cancelledAndActive = baseRows();
    cancelledAndActive.get('JournalEntry')!.push({
      id: JE_4,
      companyId: COMPANY_A,
      voucherNumber: 'JV-2026-00004',
      entryDate: dateIso,
      narration: 'Reversal F&F',
      status: 'POSTED',
      totalDebit: '500.0000',
      totalCredit: '500.0000',
      createdByUserId: USER_1,
      postedByUserId: USER_2,
      postedAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    cancelledAndActive.get('FinalSettlement')!.push({
      id: FS_3,
      companyId: COMPANY_A,
      settlementNumber: 'FNF-2026-00003',
      employeeId: EMP_1,
      status: 'REVERSED',
      outcome: 'PAYABLE',
      currency: 'USD',
      periodStartDate: '2026-12-01T00:00:00.000Z',
      lastWorkingDate: '2026-12-15T00:00:00.000Z',
      settlementDate: dateIso,
      postingDate: dateIso,
      grossEarnings: '1000.0000',
      totalDeductions: '0.0000',
      advanceRecoveryTotal: '500.0000',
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
      journalEntryId: JE_4,
      reversalJournalEntryId: JE_4,
      createdByUserId: USER_1,
      accountsApprovedByUserId: USER_2,
      postedByUserId: USER_3,
      reversedByUserId: USER_2,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    cancelledAndActive.set('EmployeeAdvanceAllocation', [
      makeAllocation({
        id: ALLOC_1,
        employeeId: EMP_1,
        status: 'RECOVERED',
        allocatedAmount: '500.0000',
        recoveredAmount: '500.0000',
        remainingAmount: '0.0000',
      }),
    ]);
    cancelledAndActive.set('FinalSettlementAdvanceRecovery', [
      {
        id: REC_1,
        companyId: COMPANY_A,
        finalSettlementId: FS_3, // REVERSED — excluded
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        advanceAllocationId: ALLOC_1,
        voucherAmountSnapshot: '1000.0000',
        recoveryAmount: '500.0000',
        createdAt: nowIso,
      },
      {
        id: REC_2,
        companyId: COMPANY_A,
        finalSettlementId: FS_1, // POSTED — active
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        advanceAllocationId: ALLOC_1,
        voucherAmountSnapshot: '1000.0000',
        recoveryAmount: '500.0000',
        createdAt: nowIso,
      },
    ]);
    const parsedRev = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(tempDir, cancelledAndActive),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    parsedRev.dispose();

    // 5. Multiple active settlements targeting the same allocation (cumulative 300 + 300 > 500) -> rejected
    const multiActive = baseRows();
    multiActive.get('FinalSettlement')!.push({
      ...multiActive.get('FinalSettlement')![0],
      id: FS_3,
      settlementNumber: 'FNF-2026-00003',
      status: 'DRAFT',
      journalEntryId: null,
      accountsApprovedByUserId: null,
      postedByUserId: null,
      postingDate: null,
    });
    multiActive.set('EmployeeAdvanceAllocation', [
      makeAllocation({
        id: ALLOC_1,
        employeeId: EMP_1,
        status: 'APPROVED',
        allocatedAmount: '500.0000',
        recoveredAmount: '0.0000',
        remainingAmount: '500.0000',
      }),
    ]);
    multiActive.set('FinalSettlementAdvanceRecovery', [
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
        finalSettlementId: FS_3,
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        advanceAllocationId: ALLOC_1,
        voucherAmountSnapshot: '1000.0000',
        recoveryAmount: '300.0000',
        createdAt: nowIso,
      },
    ]);
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, multiActive),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toBeInstanceOf(RestoreValidationError);
  });

  it('remediates L-1: resolves omitted currency to Prisma default USD before comparing with PaymentVoucher', async () => {
    // Omitted currency on non-USD (EUR) voucher -> rejected
    const omittedOnEur = baseRows();
    const eurVouchers = omittedOnEur.get('PaymentVoucher')!;
    eurVouchers[0] = { ...eurVouchers[0], currency: 'EUR' };
    const allocWithoutCurrency = makeAllocation();
    delete allocWithoutCurrency.currency;
    omittedOnEur.set('EmployeeAdvanceAllocation', [allocWithoutCurrency]);
    await expectRejected(omittedOnEur, /currency\("USD"\)/);

    // Omitted currency on USD voucher -> accepted
    const omittedOnUsd = baseRows();
    const allocUsdDefault = makeAllocation();
    delete allocUsdDefault.currency;
    omittedOnUsd.set('EmployeeAdvanceAllocation', [allocUsdDefault]);
    const parsedUsd = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(tempDir, omittedOnUsd),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    parsedUsd.dispose();

    // Blank/whitespace currency -> rejected
    const blankCurrency = baseRows();
    blankCurrency.set('EmployeeAdvanceAllocation', [makeAllocation({ currency: '   ' })]);
    await expectRejected(blankCurrency, /valid non-empty currency code/);
  });

  it('remediates M-2A: requires exact cumulative active recovery for RECOVERED allocations and excludes CANCELLED settlements', async () => {
    // 1. RECOVERED allocation with exact cumulative recovery (500 === 500) -> accepted
    const exactRecovered = baseRows();
    exactRecovered.set('EmployeeAdvanceAllocation', [
      makeAllocation({
        id: ALLOC_1,
        employeeId: EMP_1,
        status: 'RECOVERED',
        allocatedAmount: '500.0000',
        recoveredAmount: '500.0000',
        remainingAmount: '0.0000',
      }),
    ]);
    exactRecovered.set('FinalSettlementAdvanceRecovery', [
      {
        id: REC_1,
        companyId: COMPANY_A,
        finalSettlementId: FS_1,
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        advanceAllocationId: ALLOC_1,
        voucherAmountSnapshot: '1000.0000',
        recoveryAmount: '500.0000',
        createdAt: nowIso,
      },
    ]);
    const parsedExact = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(tempDir, exactRecovered),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    parsedExact.dispose();

    // 2. RECOVERED allocation with cumulative recovery below allocatedAmount (200 < 500) -> rejected with INVALID_FIELD_VALUE
    const underRecovered = baseRows();
    underRecovered.set('EmployeeAdvanceAllocation', [
      makeAllocation({
        id: ALLOC_1,
        employeeId: EMP_1,
        status: 'RECOVERED',
        allocatedAmount: '500.0000',
        recoveredAmount: '500.0000',
        remainingAmount: '0.0000',
      }),
    ]);
    underRecovered.set('FinalSettlementAdvanceRecovery', [
      {
        id: REC_1,
        companyId: COMPANY_A,
        finalSettlementId: FS_1,
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        advanceAllocationId: ALLOC_1,
        voucherAmountSnapshot: '1000.0000',
        recoveryAmount: '200.0000',
        createdAt: nowIso,
      },
    ]);
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, underRecovered),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof RestoreValidationError &&
        err.code === 'INVALID_FIELD_VALUE' &&
        /for RECOVERED EmployeeAdvanceAllocation.*must equal allocatedAmount/.test(err.message)
    );

    // 3. RECOVERED allocation with recovery above allocatedAmount (600 > 500) -> rejected with INVALID_FIELD_VALUE
    const overRecovered = baseRows();
    overRecovered.set('EmployeeAdvanceAllocation', [
      makeAllocation({
        id: ALLOC_1,
        employeeId: EMP_1,
        status: 'RECOVERED',
        allocatedAmount: '500.0000',
        recoveredAmount: '500.0000',
        remainingAmount: '0.0000',
      }),
    ]);
    overRecovered.set('FinalSettlementAdvanceRecovery', [
      {
        id: REC_1,
        companyId: COMPANY_A,
        finalSettlementId: FS_1,
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        advanceAllocationId: ALLOC_1,
        voucherAmountSnapshot: '1000.0000',
        recoveryAmount: '600.0000',
        createdAt: nowIso,
      },
    ]);
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, overRecovered),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof RestoreValidationError &&
        err.code === 'INVALID_FIELD_VALUE' &&
        /exceeds EmployeeAdvanceAllocation/.test(err.message)
    );

    // 4. CANCELLED settlement recovery is excluded so active total remains exactly 500 === 500
    const cancelledExcluded = baseRows();
    cancelledExcluded.get('FinalSettlement')!.push({
      id: FS_3,
      companyId: COMPANY_A,
      settlementNumber: 'FNF-2026-00003',
      employeeId: EMP_1,
      status: 'CANCELLED',
      outcome: 'PAYABLE',
      currency: 'USD',
      periodStartDate: '2026-12-01T00:00:00.000Z',
      lastWorkingDate: '2026-12-15T00:00:00.000Z',
      settlementDate: dateIso,
      grossEarnings: '1000.0000',
      totalDeductions: '0.0000',
      advanceRecoveryTotal: '500.0000',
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
      createdByUserId: USER_1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    cancelledExcluded.set('EmployeeAdvanceAllocation', [
      makeAllocation({
        id: ALLOC_1,
        employeeId: EMP_1,
        status: 'RECOVERED',
        allocatedAmount: '500.0000',
        recoveredAmount: '500.0000',
        remainingAmount: '0.0000',
      }),
    ]);
    cancelledExcluded.set('FinalSettlementAdvanceRecovery', [
      {
        id: REC_1,
        companyId: COMPANY_A,
        finalSettlementId: FS_3, // CANCELLED — excluded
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
        finalSettlementId: FS_1, // POSTED — active
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        advanceAllocationId: ALLOC_1,
        voucherAmountSnapshot: '1000.0000',
        recoveryAmount: '500.0000',
        createdAt: nowIso,
      },
    ]);
    const parsedCancelled = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchive(tempDir, cancelledExcluded),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    parsedCancelled.dispose();

    // 5. CANCELLED settlement recovery excluded leaves active total 200 < 500 on RECOVERED -> rejected
    const cancelledUnderRecovered = baseRows();
    cancelledUnderRecovered.get('FinalSettlement')!.push({
      id: FS_3,
      companyId: COMPANY_A,
      settlementNumber: 'FNF-2026-00003',
      employeeId: EMP_1,
      status: 'CANCELLED',
      outcome: 'PAYABLE',
      currency: 'USD',
      periodStartDate: '2026-12-01T00:00:00.000Z',
      lastWorkingDate: '2026-12-15T00:00:00.000Z',
      settlementDate: dateIso,
      grossEarnings: '1000.0000',
      totalDeductions: '0.0000',
      advanceRecoveryTotal: '300.0000',
      netSettlementAmount: '700.0000',
      netPayableAmount: '700.0000',
      settledPaidAmount: '0.0000',
      recoverableInitialAmount: '0.0000',
      recoverableCollectedAmount: '0.0000',
      recoverableWrittenOffAmount: '0.0000',
      recoverableRemainingAmount: '0.0000',
      leaveEncashmentEnabled: false,
      noticePayEnabled: false,
      noticeRecoveryEnabled: false,
      gratuityEnabled: false,
      createdByUserId: USER_1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    cancelledUnderRecovered.set('EmployeeAdvanceAllocation', [
      makeAllocation({
        id: ALLOC_1,
        employeeId: EMP_1,
        status: 'RECOVERED',
        allocatedAmount: '500.0000',
        recoveredAmount: '500.0000',
        remainingAmount: '0.0000',
      }),
    ]);
    cancelledUnderRecovered.set('FinalSettlementAdvanceRecovery', [
      {
        id: REC_1,
        companyId: COMPANY_A,
        finalSettlementId: FS_3, // CANCELLED — excluded (must NOT count toward 500)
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
        finalSettlementId: FS_1, // POSTED — active only 200
        paymentVoucherId: PV_1,
        advanceLedgerId: LEDGER_ADV,
        advanceAllocationId: ALLOC_1,
        voucherAmountSnapshot: '1000.0000',
        recoveryAmount: '200.0000',
        createdAt: nowIso,
      },
    ]);
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchive(tempDir, cancelledUnderRecovered),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof RestoreValidationError &&
        err.code === 'INVALID_FIELD_VALUE' &&
        /for RECOVERED EmployeeAdvanceAllocation.*must equal allocatedAmount/.test(err.message)
    );
  });
});
