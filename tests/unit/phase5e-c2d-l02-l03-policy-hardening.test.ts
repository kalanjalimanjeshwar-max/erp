import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import { prisma } from '../../src/server/db/client.js';
import { PaymentVoucherService } from '../../src/server/services/payment-voucher.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { RestoreValidatorService } from '../../src/server/services/restore-validator.service.js';
import { RestoreAccountingVerifier } from '../../src/server/services/restore-accounting-verifier.service.js';
import {
  BACKUP_COMPANY_MODELS,
  CURRENT_BACKUP_MIGRATION_COUNT,
  CURRENT_BACKUP_SCHEMA_VERSION,
} from '../../src/server/services/backup-schema-registry.js';
import { REQUIRED_PHASE5E_CHECK_CONSTRAINTS } from '../../src/server/services/restore.service.js';
import { getExpectedPrismaMigrations } from '../../src/server/db/staging-safety.js';
import { BackupCryptoService } from '../../src/server/security/backup-crypto.service.js';
import type { AuthUser, Role } from '../../src/shared/types.js';

const COMPANY_A = '11111111-1111-4111-a111-111111111101';
const BRANCH_1 = '22222222-2222-4222-a222-222222222201';
const USER_1 = '33333333-3333-4333-a333-333333333301';
const USER_2 = '33333333-3333-4333-a333-333333333302';
const USER_3 = '33333333-3333-4333-a333-333333333303';
const USER_4 = '33333333-3333-4333-a333-333333333304';
const EMP_1 = '44444444-4444-4444-a444-444444444401';
const GROUP_ASSET = '55555555-5555-4555-a555-555555555501';
const GROUP_LIAB = '55555555-5555-4555-a555-555555555502';
const GROUP_EXP = '55555555-5555-4555-a555-555555555503';
const LEDGER_BANK = '66666666-6666-4666-a666-666666666601';
const LEDGER_CLEARING = '66666666-6666-4666-a666-666666666602';
const LEDGER_CASH = '66666666-6666-4666-a666-666666666603';
const LEDGER_RECOVERABLE = '66666666-6666-4666-a666-666666666604';
const LEDGER_EMP_PAYABLE = '66666666-6666-4666-a666-666666666605';
const LEDGER_VENDOR = '66666666-6666-4666-a666-666666666606';
const BANK_ACC_1 = '77777777-7777-4777-a777-777777777701';
const PERIOD_1 = '88888888-8888-4888-a888-888888888801';
const FS_1 = '99999999-9999-4999-a999-999999999901';
const PV_1 = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaa01';
const PV_NON_FNF = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaa02';
const RCP_1 = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbb01';
const JE_FS = 'cccccccc-cccc-4ccc-accc-cccccccccc01';
const JE_RCP = 'cccccccc-cccc-4ccc-accc-cccccccccc02';
const JE_PV = 'cccccccc-cccc-4ccc-accc-cccccccccc03';
const JE_PV_REV = 'cccccccc-cccc-4ccc-accc-cccccccccc04';
const PASSPHRASE = 'StrongC2DPolicyPassphrase#2027!';

function makeActor(id: string, role: Role = 'SUPER_ADMIN'): AuthUser {
  return {
    id,
    userId: id,
    companyId: COMPANY_A,
    email: `${id.slice(-4)}@coreerp.local`,
    fullName: `Actor ${id.slice(-4)}`,
    role,
    isActive: true,
    tokenVersion: 1,
    effectivePermissions: {} as any,
    allowedBranchIds: [],
    defaultBranchId: null,
    isCompanyWide: true,
  };
}

async function buildEncryptedArchive(
  tempDir: string,
  rowsByModel: Map<string, Record<string, unknown>[]>,
  overrides?: { schemaVersion?: string; migrationCount?: number }
): Promise<string> {
  const archivePath = path.join(tempDir, `c2d-${crypto.randomUUID()}.coreerp-backup`);
  await BackupCryptoService.writeEncryptedArchive({
    outputPath: archivePath,
    passphrase: PASSPHRASE,
    metadata: {
      backupId: crypto.randomUUID(),
      companyId: COMPANY_A,
      companyCode: 'C2D',
      companyName: 'Test Corp',
      createdAt: '2026-04-01T10:00:00.000Z',
      schemaVersion: overrides?.schemaVersion ?? CURRENT_BACKUP_SCHEMA_VERSION,
      migrationCount: overrides?.migrationCount ?? CURRENT_BACKUP_MIGRATION_COUNT,
      encryptionMode: 'PASSPHRASE',
      exportedModels: BACKUP_COMPANY_MODELS.map((m) => m.modelName),
      excludedGlobalModels: ['SystemSetting'],
      bankSecretCount: 0,
      kdfParamsOverride: { N: 1024, r: 8, p: 1 },
    },
    writeEntries: async (writer) => {
      for (const desc of BACKUP_COMPANY_MODELS) {
        const list = rowsByModel.get(desc.modelName) ?? [];
        const ndjson = list.map((r) => JSON.stringify(r)).join('\n') + (list.length > 0 ? '\n' : '');
        await writer.writeBufferEntry({
          path: `db/${desc.modelName}.ndjson`,
          kind: 'database',
          content: Buffer.from(ndjson, 'utf8'),
          rowCount: list.length,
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

function makeBaseArchiveRows(nowIso = '2026-03-25T10:00:00.000Z'): Map<string, Record<string, unknown>[]> {
  const rows = new Map<string, Record<string, unknown>[]>();
  rows.set('Company', [
    {
      id: COMPANY_A,
      code: 'C2D',
      name: 'Test Corp',
      currency: 'USD',
      timezone: 'UTC',
      fiscalYearStartMonth: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ]);
  rows.set('User', [
    { id: USER_1, companyId: COMPANY_A, email: 'u1@test.local', fullName: 'Maker', passwordHash: 'x', role: 'ADMIN', isActive: true, tokenVersion: 1, createdAt: nowIso, updatedAt: nowIso },
    { id: USER_2, companyId: COMPANY_A, email: 'u2@test.local', fullName: 'Approver', passwordHash: 'x', role: 'ADMIN', isActive: true, tokenVersion: 1, createdAt: nowIso, updatedAt: nowIso },
    { id: USER_3, companyId: COMPANY_A, email: 'u3@test.local', fullName: 'Poster', passwordHash: 'x', role: 'SUPER_ADMIN', isActive: true, tokenVersion: 1, createdAt: nowIso, updatedAt: nowIso },
    { id: USER_4, companyId: COMPANY_A, email: 'u4@test.local', fullName: 'Reverser', passwordHash: 'x', role: 'SUPER_ADMIN', isActive: true, tokenVersion: 1, createdAt: nowIso, updatedAt: nowIso },
  ]);
  rows.set('Branch', [
    { id: BRANCH_1, companyId: COMPANY_A, code: 'HQ', name: 'Headquarters', isHeadquarters: true, isActive: true, createdAt: nowIso, updatedAt: nowIso },
  ]);
  rows.set('FiscalPeriod', [
    { id: PERIOD_1, companyId: COMPANY_A, periodName: 'Mar 2026', fiscalYear: 2026, periodNumber: 3, startDate: '2026-03-01T00:00:00.000Z', endDate: '2026-03-31T00:00:00.000Z', status: 'OPEN', isLocked: false, createdAt: nowIso, updatedAt: nowIso },
  ]);
  rows.set('AccountGroup', [
    { id: GROUP_ASSET, companyId: COMPANY_A, code: '1000', name: 'Assets', rootType: 'ASSET', isSystem: true, createdAt: nowIso, updatedAt: nowIso },
    { id: GROUP_LIAB, companyId: COMPANY_A, code: '2000', name: 'Liabilities', rootType: 'LIABILITY', isSystem: true, createdAt: nowIso, updatedAt: nowIso },
    { id: GROUP_EXP, companyId: COMPANY_A, code: '5000', name: 'Expenses', rootType: 'EXPENSE', isSystem: true, createdAt: nowIso, updatedAt: nowIso },
  ]);
  rows.set('AccountLedger', [
    { id: LEDGER_BANK, companyId: COMPANY_A, branchId: BRANCH_1, groupId: GROUP_ASSET, code: '1010', name: 'Primary Bank', currency: 'USD', openingBalance: '10000.0000', openingBalanceType: 'DEBIT', isActive: true, createdAt: nowIso, updatedAt: nowIso },
    { id: LEDGER_CLEARING, companyId: COMPANY_A, branchId: BRANCH_1, groupId: GROUP_ASSET, code: '1015', name: 'Unidentified Bank Receipts Clearing', currency: 'USD', openingBalance: '0.0000', openingBalanceType: 'DEBIT', isActive: true, createdAt: nowIso, updatedAt: nowIso },
    { id: LEDGER_CASH, companyId: COMPANY_A, branchId: BRANCH_1, groupId: GROUP_ASSET, code: '1005', name: 'Cash on Hand', currency: 'USD', openingBalance: '0.0000', openingBalanceType: 'DEBIT', isActive: true, createdAt: nowIso, updatedAt: nowIso },
    { id: LEDGER_RECOVERABLE, companyId: COMPANY_A, branchId: BRANCH_1, groupId: GROUP_ASSET, code: '1250', name: 'Employee Recoverable', currency: 'USD', openingBalance: '0.0000', openingBalanceType: 'DEBIT', paymentClassification: 'EMPLOYEE_RECOVERABLE', isActive: true, createdAt: nowIso, updatedAt: nowIso },
    { id: LEDGER_EMP_PAYABLE, companyId: COMPANY_A, branchId: BRANCH_1, groupId: GROUP_LIAB, code: '2100', name: 'Employee Payable', currency: 'USD', openingBalance: '0.0000', openingBalanceType: 'CREDIT', paymentClassification: 'EMPLOYEE_PAYABLE', employeeId: EMP_1, isActive: true, createdAt: nowIso, updatedAt: nowIso },
    { id: LEDGER_VENDOR, companyId: COMPANY_A, branchId: BRANCH_1, groupId: GROUP_LIAB, code: '2200', name: 'Vendor Payable', currency: 'USD', openingBalance: '0.0000', openingBalanceType: 'CREDIT', isActive: true, createdAt: nowIso, updatedAt: nowIso },
  ]);
  rows.set('CompanyBankAccount', [
    { id: BANK_ACC_1, companyId: COMPANY_A, branchId: BRANCH_1, ledgerId: LEDGER_BANK, bankName: 'First Bank', accountHolderName: 'Test Corp', accountNumber: 'enc', accountType: 'CURRENT', currency: 'USD', isDefault: true, isActive: true, createdAt: nowIso, updatedAt: nowIso },
  ]);
  rows.set('Employee', [
    { id: EMP_1, companyId: COMPANY_A, branchId: BRANCH_1, employeeCode: 'E001', fullName: 'Alex Mercer', email: 'alex@test.local', ledgerId: LEDGER_EMP_PAYABLE, dateOfJoining: '2024-01-01T00:00:00.000Z', status: 'EXITED', resignationDate: '2026-03-18T00:00:00.000Z', lastWorkingDate: '2026-03-18T00:00:00.000Z', createdAt: nowIso, updatedAt: nowIso },
  ]);
  return rows;
}

describe('Phase 5E-C2-D — Policy Hardening (L-02 Unidentified Bank Account & L-03 Three-Person F&F Payout Reversal SoD)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coreerp-c2d-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('defines migration 44 with safe timeouts, L-02 columns/CHECKs, L-03 CHECKs, and rejects legacy 43-migration archives', async () => {
    const migrationPath = path.join(
      process.cwd(),
      'prisma',
      'migrations',
      '20270101000000_phase5e_c2d_l02_l03_policy_hardening',
      'migration.sql'
    );
    expect(fs.existsSync(migrationPath)).toBe(true);
    const sql = fs.readFileSync(migrationPath, 'utf8');
    expect(sql).toContain("SET lock_timeout = '3s'");
    expect(sql).toContain("SET statement_timeout = '30s'");
    expect(sql).toContain('"bankAccountUnidentified" BOOLEAN NOT NULL DEFAULT false');
    expect(sql).toContain('"counterpartyName" VARCHAR(160)');
    expect(sql).toContain('"unidentifiedBankExplanation" TEXT');
    expect(sql).toContain('"EmployeeRecoveryReceipt_cash_no_bank_chk"');
    expect(sql).toContain('"EmployeeRecoveryReceipt_bank_identification_chk"');
    expect(sql).toContain('"PaymentVoucher_fnf_post_sod_chk"');
    expect(sql).toContain('"PaymentVoucher_fnf_reversal_sod_chk"');

    const discovered = getExpectedPrismaMigrations();
    expect(CURRENT_BACKUP_MIGRATION_COUNT).toBe(44);
    expect(discovered).toHaveLength(44);
    expect(discovered[discovered.length - 1]).toBe(CURRENT_BACKUP_SCHEMA_VERSION);
    expect(REQUIRED_PHASE5E_CHECK_CONSTRAINTS).toHaveLength(43);
    expect(REQUIRED_PHASE5E_CHECK_CONSTRAINTS).toContain('EmployeeRecoveryReceipt_cash_no_bank_chk');
    expect(REQUIRED_PHASE5E_CHECK_CONSTRAINTS).toContain('EmployeeRecoveryReceipt_bank_identification_chk');
    expect(REQUIRED_PHASE5E_CHECK_CONSTRAINTS).toContain('PaymentVoucher_fnf_post_sod_chk');
    expect(REQUIRED_PHASE5E_CHECK_CONSTRAINTS).toContain('PaymentVoucher_fnf_reversal_sod_chk');

    const legacyArchive = await buildEncryptedArchive(tempDir, makeBaseArchiveRows(), {
      schemaVersion: '20261231020000_phase5e_c2c1_schema_registry_hardening',
      migrationCount: 43,
    });
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: legacyArchive,
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toMatchObject({ code: 'INCOMPATIBLE_SCHEMA' });
  });

  describe('L-02 — EmployeeRecoveryReceipt unidentified bank account policy (RestoreValidatorService & RestoreAccountingVerifier)', () => {
    function buildRecoveryRows(
      rcpOverride: Record<string, unknown> = {},
      receivingLedgerId = LEDGER_CLEARING
    ): Map<string, Record<string, unknown>[]> {
      const nowIso = '2026-03-25T10:00:00.000Z';
      const rows = makeBaseArchiveRows(nowIso);
      rows.set('JournalEntry', [
        {
          id: JE_FS,
          companyId: COMPANY_A,
          branchId: BRANCH_1,
          fiscalPeriodId: PERIOD_1,
          voucherNumber: 'JV-FNF-1',
          entryDate: '2026-03-20T00:00:00.000Z',
          narration: 'F&F Recoverable Posting',
          status: 'POSTED',
          createdByUserId: USER_1,
          postedByUserId: USER_3,
          postedAt: nowIso,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        {
          id: JE_RCP,
          companyId: COMPANY_A,
          branchId: BRANCH_1,
          fiscalPeriodId: PERIOD_1,
          voucherNumber: 'JV-ERR-1',
          entryDate: '2026-03-25T00:00:00.000Z',
          narration: 'Employee Recovery Receipt',
          status: 'POSTED',
          createdByUserId: USER_1,
          postedByUserId: USER_2,
          postedAt: nowIso,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ]);
      rows.set('JournalLine', [
        { id: 'dddddddd-dddd-4ddd-addd-dddddddddd01', companyId: COMPANY_A, journalId: JE_FS, ledgerId: LEDGER_RECOVERABLE, lineNumber: 1, debit: '500.0000', credit: '0.0000', createdAt: nowIso },
        { id: 'dddddddd-dddd-4ddd-addd-dddddddddd02', companyId: COMPANY_A, journalId: JE_FS, ledgerId: LEDGER_EMP_PAYABLE, lineNumber: 2, debit: '0.0000', credit: '500.0000', createdAt: nowIso },
        { id: 'dddddddd-dddd-4ddd-addd-dddddddddd03', companyId: COMPANY_A, journalId: JE_RCP, ledgerId: receivingLedgerId, lineNumber: 1, debit: '500.0000', credit: '0.0000', createdAt: nowIso },
        { id: 'dddddddd-dddd-4ddd-addd-dddddddddd04', companyId: COMPANY_A, journalId: JE_RCP, ledgerId: LEDGER_RECOVERABLE, lineNumber: 2, debit: '0.0000', credit: '500.0000', createdAt: nowIso },
      ]);
      rows.set('FinalSettlement', [
        {
          id: FS_1,
          companyId: COMPANY_A,
          branchId: BRANCH_1,
          settlementNumber: 'FNF-2026-00001',
          employeeId: EMP_1,
          periodStartDate: '2026-03-01T00:00:00.000Z',
          lastWorkingDate: '2026-03-18T00:00:00.000Z',
          settlementDate: '2026-03-20T00:00:00.000Z',
          postingDate: '2026-03-20T00:00:00.000Z',
          currency: 'USD',
          priorLedgerBalanceSnapshot: '0.0000',
          newEarningsTotal: '0.0000',
          newDeductionsTotal: '500.0000',
          grossEarnings: '0.0000',
          totalDeductions: '500.0000',
          advanceRecoveryTotal: '0.0000',
          netSettlementAmount: '-500.0000',
          netPayableAmount: '0.0000',
          settledPaidAmount: '0.0000',
          recoverableInitialAmount: '500.0000',
          recoverableCollectedAmount: '500.0000',
          recoverableWrittenOffAmount: '0.0000',
          recoverableRemainingAmount: '0.0000',
          outcome: 'RECOVERABLE',
          status: 'SETTLED',
          settledAt: '2026-03-25T10:00:00.000Z',
          fiscalPeriodId: PERIOD_1,
          employeePayableLedgerId: LEDGER_EMP_PAYABLE,
          recoverableLedgerId: LEDGER_RECOVERABLE,
          journalEntryId: JE_FS,
          createdByUserId: USER_1,
          accountsApprovedByUserId: USER_2,
          postedByUserId: USER_3,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ]);
      rows.set('EmployeeRecoveryReceipt', [
        {
          id: RCP_1,
          companyId: COMPANY_A,
          branchId: BRANCH_1,
          receiptNumber: 'ERR-2026-00001',
          receiptDate: '2026-03-25T00:00:00.000Z',
          employeeId: EMP_1,
          finalSettlementId: FS_1,
          currency: 'USD',
          amount: '500.0000',
          paymentMethod: 'BANK_TRANSFER',
          referenceNumber: 'UTR-2026-88412',
          bankAccountId: null,
          bankAccountUnidentified: true,
          counterpartyName: 'Alex Mercer (HDFC Personal)',
          unidentifiedBankExplanation: 'Receiving company bank account could not be identified on wire advice; parked in clearing ledger.',
          receivingLedgerId,
          recoverableLedgerId: LEDGER_RECOVERABLE,
          journalEntryId: JE_RCP,
          reversalJournalEntryId: null,
          status: 'POSTED',
          createdByUserId: USER_1,
          voidedByUserId: null,
          createdAt: nowIso,
          updatedAt: nowIso,
          ...rcpOverride,
        },
      ]);
      return rows;
    }

    function buildVerifierTx(
      rcpOverride: Record<string, unknown> = {},
      receivingLedgerId = LEDGER_CLEARING
    ) {
      const baseRcp = {
        id: RCP_1,
        branchId: BRANCH_1,
        receiptNumber: 'ERR-2026-00001',
        receiptDate: new Date('2026-03-25T00:00:00.000Z'),
        employeeId: EMP_1,
        finalSettlementId: FS_1,
        currency: 'USD',
        amount: new Prisma.Decimal('500.0000'),
        paymentMethod: 'BANK_TRANSFER',
        referenceNumber: 'UTR-2026-88412',
        bankAccountId: null,
        bankAccountUnidentified: true,
        counterpartyName: 'Alex Mercer (HDFC Personal)',
        unidentifiedBankExplanation: 'Receiving company bank account could not be identified on wire advice.',
        receivingLedgerId,
        recoverableLedgerId: LEDGER_RECOVERABLE,
        journalEntryId: JE_RCP,
        reversalJournalEntryId: null,
        status: 'POSTED',
        createdByUserId: USER_1,
        voidedByUserId: null,
        voidedAt: null,
        ...rcpOverride,
      };
      return {
        company: { findUnique: vi.fn().mockResolvedValue({ id: COMPANY_A, currency: 'USD' }) },
        branch: { findMany: vi.fn().mockResolvedValue([{ id: BRANCH_1 }]) },
        accountGroup: {
          findMany: vi.fn().mockResolvedValue([
            { id: GROUP_ASSET, parentGroupId: null, rootType: 'ASSET' },
            { id: GROUP_LIAB, parentGroupId: null, rootType: 'LIABILITY' },
          ]),
        },
        accountLedger: {
          findMany: vi.fn().mockResolvedValue([
            { id: LEDGER_BANK, branchId: BRANCH_1, groupId: GROUP_ASSET, openingBalance: new Prisma.Decimal(0), openingBalanceType: 'DEBIT', code: '1010', name: 'Bank' },
            { id: LEDGER_CLEARING, branchId: BRANCH_1, groupId: GROUP_ASSET, openingBalance: new Prisma.Decimal(0), openingBalanceType: 'DEBIT', code: '1015', name: 'Clearing' },
            { id: LEDGER_CASH, branchId: BRANCH_1, groupId: GROUP_ASSET, openingBalance: new Prisma.Decimal(0), openingBalanceType: 'DEBIT', code: '1005', name: 'Cash' },
            { id: LEDGER_RECOVERABLE, branchId: BRANCH_1, groupId: GROUP_ASSET, openingBalance: new Prisma.Decimal(0), openingBalanceType: 'DEBIT', code: '1250', name: 'Recoverable' },
            { id: LEDGER_EMP_PAYABLE, branchId: BRANCH_1, groupId: GROUP_LIAB, openingBalance: new Prisma.Decimal(0), openingBalanceType: 'CREDIT', code: '2100', name: 'Payable', employeeId: EMP_1 },
          ]),
        },
        companyBankAccount: {
          findMany: vi.fn().mockResolvedValue([
            { id: BANK_ACC_1, branchId: BRANCH_1, ledgerId: LEDGER_BANK, accountHolderName: 'Operating' },
          ]),
        },
        fiscalPeriod: { findMany: vi.fn().mockResolvedValue([{ id: PERIOD_1 }]) },
        journalEntry: {
          findMany: vi.fn().mockResolvedValue([
            { id: JE_FS, branchId: BRANCH_1, voucherNumber: 'JV-FNF-1', status: 'POSTED', totalDebit: new Prisma.Decimal(500), totalCredit: new Prisma.Decimal(500), fiscalPeriodId: PERIOD_1, reversalOfId: null },
            { id: JE_RCP, branchId: BRANCH_1, voucherNumber: 'JV-ERR-1', status: 'POSTED', totalDebit: new Prisma.Decimal(500), totalCredit: new Prisma.Decimal(500), fiscalPeriodId: PERIOD_1, reversalOfId: null },
          ]),
        },
        journalLine: {
          findMany: vi.fn().mockResolvedValue([
            { id: '1', journalId: JE_FS, ledgerId: LEDGER_RECOVERABLE, debit: new Prisma.Decimal(500), credit: new Prisma.Decimal(0) },
            { id: '2', journalId: JE_FS, ledgerId: LEDGER_EMP_PAYABLE, debit: new Prisma.Decimal(0), credit: new Prisma.Decimal(500) },
            { id: '3', journalId: JE_RCP, ledgerId: receivingLedgerId, debit: new Prisma.Decimal(500), credit: new Prisma.Decimal(0) },
            { id: '4', journalId: JE_RCP, ledgerId: LEDGER_RECOVERABLE, debit: new Prisma.Decimal(0), credit: new Prisma.Decimal(500) },
          ]),
        },
        employee: { findMany: vi.fn().mockResolvedValue([{ id: EMP_1, branchId: BRANCH_1, employeeCode: 'E001', ledgerId: LEDGER_EMP_PAYABLE }]) },
        payslip: { findMany: vi.fn().mockResolvedValue([]) },
        receiptAllocation: { findMany: vi.fn().mockResolvedValue([]) },
        customerReceiptLine: { findMany: vi.fn().mockResolvedValue([]) },
        invoice: { findMany: vi.fn().mockResolvedValue([]) },
        invoiceLine: { findMany: vi.fn().mockResolvedValue([]) },
        quotation: { findMany: vi.fn().mockResolvedValue([]) },
        quotationLine: { findMany: vi.fn().mockResolvedValue([]) },
        expenseClaim: { findMany: vi.fn().mockResolvedValue([]) },
        expenseClaimLine: { findMany: vi.fn().mockResolvedValue([]) },
        paymentVoucher: { findMany: vi.fn().mockResolvedValue([]) },
        paymentVoucherLine: { findMany: vi.fn().mockResolvedValue([]) },
        documentNumberSequence: { findMany: vi.fn().mockResolvedValue([]) },
        finalSettlement: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: FS_1,
              branchId: BRANCH_1,
              settlementNumber: 'FNF-2026-00001',
              employeeId: EMP_1,
              currency: 'USD',
              status: 'SETTLED',
              outcome: 'RECOVERABLE',
              postingDate: new Date('2026-03-20T00:00:00.000Z'),
              settledAt: new Date('2026-03-25T10:00:00.000Z'),
              priorLedgerBalanceSnapshot: new Prisma.Decimal(0),
              newEarningsTotal: new Prisma.Decimal(0),
              newDeductionsTotal: new Prisma.Decimal(500),
              grossEarnings: new Prisma.Decimal(0),
              totalDeductions: new Prisma.Decimal(500),
              advanceRecoveryTotal: new Prisma.Decimal(0),
              netSettlementAmount: new Prisma.Decimal(-500),
              netPayableAmount: new Prisma.Decimal(0),
              settledPaidAmount: new Prisma.Decimal(0),
              recoverableInitialAmount: new Prisma.Decimal(500),
              recoverableCollectedAmount: new Prisma.Decimal(500),
              recoverableWrittenOffAmount: new Prisma.Decimal(0),
              recoverableRemainingAmount: new Prisma.Decimal(0),
              employeePayableLedgerId: LEDGER_EMP_PAYABLE,
              recoverableLedgerId: LEDGER_RECOVERABLE,
              journalEntryId: JE_FS,
              reversalJournalEntryId: null,
              createdByUserId: USER_1,
              accountsApprovedByUserId: USER_2,
              postedByUserId: USER_3,
              reversedByUserId: null,
            },
          ]),
        },
        finalSettlementLine: { findMany: vi.fn().mockResolvedValue([]) },
        finalSettlementAdvanceRecovery: { findMany: vi.fn().mockResolvedValue([]) },
        finalSettlementWriteOff: { findMany: vi.fn().mockResolvedValue([]) },
        employeeRecoveryReceipt: { findMany: vi.fn().mockResolvedValue([baseRcp]) },
        employeeAdvanceAllocation: { findMany: vi.fn().mockResolvedValue([]) },
        customer: { findMany: vi.fn().mockResolvedValue([]) },
        customerReceipt: { findMany: vi.fn().mockResolvedValue([]) },
      };
    }

    it('accepts valid unidentified BANK_TRANSFER (with or without referenceNumber), identified BANK_TRANSFER, CASH, CHEQUE, and OTHER', async () => {
      const validCases: Array<{ label: string; override: Record<string, unknown>; ledgerId: string }> = [
        {
          label: 'unidentified BANK_TRANSFER with UTR',
          override: {},
          ledgerId: LEDGER_CLEARING,
        },
        {
          label: 'unidentified BANK_TRANSFER without UTR (referenceNumber null)',
          override: { referenceNumber: null },
          ledgerId: LEDGER_CLEARING,
        },
        {
          label: 'identified BANK_TRANSFER with CompanyBankAccount',
          override: {
            bankAccountId: BANK_ACC_1,
            bankAccountUnidentified: false,
            counterpartyName: 'Alex Mercer',
            unidentifiedBankExplanation: null,
          },
          ledgerId: LEDGER_BANK,
        },
        {
          label: 'CASH without bankAccountId',
          override: {
            paymentMethod: 'CASH',
            bankAccountId: null,
            bankAccountUnidentified: false,
            counterpartyName: null,
            unidentifiedBankExplanation: null,
          },
          ledgerId: LEDGER_CASH,
        },
        {
          label: 'CHEQUE unchanged with null bankAccountId',
          override: {
            paymentMethod: 'CHEQUE',
            bankAccountId: null,
            bankAccountUnidentified: false,
            counterpartyName: null,
            unidentifiedBankExplanation: null,
          },
          ledgerId: LEDGER_CLEARING,
        },
        {
          label: 'OTHER unchanged with null bankAccountId',
          override: {
            paymentMethod: 'OTHER',
            bankAccountId: null,
            bankAccountUnidentified: false,
            counterpartyName: null,
            unidentifiedBankExplanation: null,
          },
          ledgerId: LEDGER_CLEARING,
        },
      ];

      for (const tc of validCases) {
        const archivePath = await buildEncryptedArchive(
          tempDir,
          buildRecoveryRows(tc.override, tc.ledgerId)
        );
        const validated = await RestoreValidatorService.validateAndParseArchive({
          archivePath,
          passphrase: PASSPHRASE,
          expectedCompanyId: COMPANY_A,
        });
        expect(validated.hydratedRowsByModel.get('EmployeeRecoveryReceipt')).toHaveLength(1);
        validated.dispose();

        await expect(
          RestoreAccountingVerifier.verifyCompanyInTransaction(
            buildVerifierTx(tc.override, tc.ledgerId) as any,
            COMPANY_A
          ),
          `RestoreAccountingVerifier should accept: ${tc.label}`
        ).resolves.toBeDefined();
      }
    });

    it('rejects all L-02 policy violations identically in both RestoreValidatorService and RestoreAccountingVerifier', async () => {
      const invalidCases: Array<{
        label: string;
        override: Record<string, unknown>;
        ledgerId: string;
        pattern: RegExp;
      }> = [
        {
          label: 'BANK_TRANSFER with null bankAccountId and bankAccountUnidentified=false',
          override: {
            bankAccountId: null,
            bankAccountUnidentified: false,
            unidentifiedBankExplanation: null,
          },
          ledgerId: LEDGER_CLEARING,
          pattern: /EmployeeRecoveryReceipt_bank_identification_chk/,
        },
        {
          label: 'BANK_TRANSFER unidentified with blank counterpartyName',
          override: { counterpartyName: '   ' },
          ledgerId: LEDGER_CLEARING,
          pattern: /counterpartyName.*EmployeeRecoveryReceipt_bank_identification_chk/,
        },
        {
          label: 'BANK_TRANSFER unidentified with blank unidentifiedBankExplanation',
          override: { unidentifiedBankExplanation: '  ' },
          ledgerId: LEDGER_CLEARING,
          pattern: /unidentifiedBankExplanation.*EmployeeRecoveryReceipt_bank_identification_chk/,
        },
        {
          label: 'BANK_TRANSFER with both bankAccountId and bankAccountUnidentified=true',
          override: { bankAccountId: BANK_ACC_1, bankAccountUnidentified: true },
          ledgerId: LEDGER_BANK,
          pattern: /bankAccountId=null.*EmployeeRecoveryReceipt_bank_identification_chk/,
        },
        {
          label: 'BANK_TRANSFER identified with stale unidentifiedBankExplanation',
          override: {
            bankAccountId: BANK_ACC_1,
            bankAccountUnidentified: false,
            unidentifiedBankExplanation: 'Stale reason',
          },
          ledgerId: LEDGER_BANK,
          pattern: /unidentifiedBankExplanation=null.*EmployeeRecoveryReceipt_bank_identification_chk/,
        },
        {
          label: 'CASH with non-null bankAccountId',
          override: {
            paymentMethod: 'CASH',
            bankAccountId: BANK_ACC_1,
            bankAccountUnidentified: false,
            unidentifiedBankExplanation: null,
          },
          ledgerId: LEDGER_BANK,
          pattern: /EmployeeRecoveryReceipt_cash_no_bank_chk/,
        },
        {
          label: 'CASH with bankAccountUnidentified=true',
          override: {
            paymentMethod: 'CASH',
            bankAccountId: null,
            bankAccountUnidentified: true,
          },
          ledgerId: LEDGER_CASH,
          pattern: /EmployeeRecoveryReceipt_cash_no_bank_chk/,
        },
        {
          label: 'CHEQUE with bankAccountUnidentified=true (strictly BANK_TRANSFER only)',
          override: {
            paymentMethod: 'CHEQUE',
            bankAccountId: null,
            bankAccountUnidentified: true,
          },
          ledgerId: LEDGER_CLEARING,
          pattern: /only for paymentMethod BANK_TRANSFER.*EmployeeRecoveryReceipt_bank_identification_chk/,
        },
        {
          label: 'OTHER with bankAccountUnidentified=true (strictly BANK_TRANSFER only)',
          override: {
            paymentMethod: 'OTHER',
            bankAccountId: null,
            bankAccountUnidentified: true,
          },
          ledgerId: LEDGER_CLEARING,
          pattern: /only for paymentMethod BANK_TRANSFER.*EmployeeRecoveryReceipt_bank_identification_chk/,
        },
        {
          label: 'Missing receiptDate',
          override: { receiptDate: null },
          ledgerId: LEDGER_CLEARING,
          pattern: /receiptDate/,
        },
      ];

      for (const tc of invalidCases) {
        const archivePath = await buildEncryptedArchive(
          tempDir,
          buildRecoveryRows(tc.override, tc.ledgerId)
        );
        await expect(
          RestoreValidatorService.validateAndParseArchive({
            archivePath,
            passphrase: PASSPHRASE,
            expectedCompanyId: COMPANY_A,
          }),
          `RestoreValidatorService should reject: ${tc.label}`
        ).rejects.toThrow(tc.pattern);

        await expect(
          RestoreAccountingVerifier.verifyCompanyInTransaction(
            buildVerifierTx(tc.override, tc.ledgerId) as any,
            COMPANY_A
          ),
          `RestoreAccountingVerifier should reject: ${tc.label}`
        ).rejects.toThrow(tc.pattern);
      }
    });
  });

  describe('L-03 — Strict three-person SoD for F&F payout reversal (Service + Restore Parity)', () => {
    function setupPaymentVoucherHarness(initialVouchers: Record<string, any>[], initialSettlements: Record<string, any>[]) {
      const vouchers = new Map<string, any>(initialVouchers.map((v) => [v.id, { ...v }]));
      const settlements = new Map<string, any>(initialSettlements.map((s) => [s.id, { ...s }]));
      const audits: any[] = [];
      let revSeq = 0;

      const ledgers = new Map<string, any>([
        [LEDGER_EMP_PAYABLE, { id: LEDGER_EMP_PAYABLE, companyId: COMPANY_A, branchId: BRANCH_1, code: '2100', name: 'Employee Payable', currency: 'USD', paymentClassification: 'EMPLOYEE_PAYABLE', isActive: true, group: { rootType: 'LIABILITY', name: 'Employee Payables', code: '2100' } }],
        [LEDGER_VENDOR, { id: LEDGER_VENDOR, companyId: COMPANY_A, branchId: BRANCH_1, code: '2200', name: 'Vendor Payable', currency: 'USD', paymentClassification: 'SUPPLIER_PAYABLE', isActive: true, group: { rootType: 'LIABILITY', name: 'Accounts Payable', code: '2200' } }],
        [LEDGER_BANK, { id: LEDGER_BANK, companyId: COMPANY_A, branchId: BRANCH_1, code: '1010', name: 'Primary Bank', currency: 'USD', paymentClassification: null, isActive: true, group: { rootType: 'ASSET', name: 'Current Assets', code: '1000' } }],
      ]);

      const hydrateVoucher = (v: any) =>
        v
          ? {
              ...v,
              lines: v.lines ?? [],
              finalSettlement: v.finalSettlementId ? settlements.get(v.finalSettlementId) ?? null : null,
              paidToLedger: v.paidToLedgerId ? ledgers.get(v.paidToLedgerId) ?? null : null,
              paymentFromLedger: v.paymentFromLedgerId ? ledgers.get(v.paymentFromLedgerId) ?? null : null,
            }
          : null;

      const mockTx: any = {
        $queryRaw: vi.fn(async () => [{ id: 'locked' }]),
        paymentVoucher: {
          findUnique: vi.fn(async ({ where }: any) => hydrateVoucher(vouchers.get(where.id))),
          findFirst: vi.fn(async ({ where }: any) => {
            for (const v of vouchers.values()) {
              if (where.id && v.id !== where.id) continue;
              if (where.companyId && v.companyId !== where.companyId) continue;
              return hydrateVoucher(v);
            }
            return null;
          }),
          findMany: vi.fn(async ({ where }: any) =>
            Array.from(vouchers.values())
              .filter((v) => (!where?.finalSettlementId || v.finalSettlementId === where.finalSettlementId) && (!where?.status?.in || where.status.in.includes(v.status)))
              .map(hydrateVoucher)
          ),
          updateMany: vi.fn(async ({ where, data }: any) => {
            const v = vouchers.get(where.id);
            if (!v || v.companyId !== where.companyId || (where.status && v.status !== where.status)) {
              return { count: 0 };
            }
            vouchers.set(v.id, { ...v, ...data });
            return { count: 1 };
          }),
        },
        paymentVoucherLine: {
          update: vi.fn(async () => ({})),
          updateMany: vi.fn(async () => ({ count: 0 })),
        },
        finalSettlement: {
          findFirst: vi.fn(async ({ where }: any) => {
            const fsRec = settlements.get(where.id);
            if (!fsRec || fsRec.companyId !== where.companyId) return null;
            return { ...fsRec };
          }),
          updateMany: vi.fn(async ({ where, data }: any) => {
            const fsRec = settlements.get(where.id);
            if (!fsRec || fsRec.companyId !== where.companyId || (where.status && fsRec.status !== where.status)) {
              return { count: 0 };
            }
            settlements.set(fsRec.id, { ...fsRec, ...data });
            return { count: 1 };
          }),
        },
        accountLedger: {
          findFirst: vi.fn(async ({ where }: any) => ledgers.get(where.id) ?? null),
          findMany: vi.fn(async ({ where }: any) => {
            const ids: string[] = where?.id?.in ?? [];
            return ids.map((id) => ledgers.get(id)).filter(Boolean);
          }),
        },
        companyBankAccount: {
          findFirst: vi.fn(async ({ where }: any) =>
            where.id === BANK_ACC_1
              ? { id: BANK_ACC_1, companyId: COMPANY_A, branchId: BRANCH_1, ledgerId: LEDGER_BANK, currency: 'USD', isActive: true, accountHolderName: 'Operating' }
              : null
          ),
        },
        fiscalPeriod: {
          findFirst: vi.fn(async () => ({
            id: PERIOD_1,
            companyId: COMPANY_A,
            status: 'OPEN',
            isLocked: false,
            startDate: new Date('2026-03-01T00:00:00.000Z'),
            endDate: new Date('2026-03-31T00:00:00.000Z'),
          })),
        },
        employeeAdvanceAllocation: {
          findMany: vi.fn(async () => []),
        },
      };

      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      vi.spyOn(CompanyService, 'getBaseCurrency').mockResolvedValue('USD');
      vi.spyOn(PaymentVoucherService as any, 'loadEligibilityContext').mockResolvedValue({
        companyId: COMPANY_A,
        payrollPayableLedgerId: null,
        payrollExpenseLedgerId: null,
        postedPayrollExpenseLedgerIds: new Set<string>(),
        bankMappedLedgerIds: new Set<string>([LEDGER_BANK]),
        customerReceivableLedgerIds: new Set<string>(),
      });
      vi.spyOn(PaymentVoucherService as any, 'resolveValidatedPaymentSource').mockResolvedValue({
        bankAccount: { id: BANK_ACC_1, companyId: COMPANY_A, branchId: BRANCH_1, ledgerId: LEDGER_BANK, currency: 'USD', isActive: true },
        cashLedger: null,
        paymentFromLedgerId: LEDGER_BANK,
        sourceCurrency: 'USD',
      });
      vi.spyOn(PaymentVoucherService as any, 'getLedgerSignedPayableBalance').mockResolvedValue(new Decimal('1000.0000'));
      vi.spyOn(PaymentVoucherService as any, 'getOpenExpenseClaimReservedAmount').mockResolvedValue({
        reservedAmount: new Decimal('0.0000'),
        openClaimCount: 0,
      });
      vi.spyOn(PaymentVoucherService as any, 'acquireCanonicalReferenceShareLocks').mockResolvedValue({
        lockedLedgerIds: [LEDGER_EMP_PAYABLE, LEDGER_VENDOR, LEDGER_BANK],
      });
      vi.spyOn(JournalService, 'createJournal').mockResolvedValue({
        id: JE_PV,
        voucherNumber: 'JV-PV-1',
        fiscalPeriodId: PERIOD_1,
      } as any);
      vi.spyOn(JournalService, 'postJournal').mockResolvedValue({
        id: JE_PV,
        voucherNumber: 'JV-PV-1',
        fiscalPeriodId: PERIOD_1,
      } as any);
      vi.spyOn(JournalService, 'reverseJournal').mockImplementation(async () => ({
        reversal: { id: `eeeeeeee-eeee-4eee-aeee-eeeeeeeeee0${++revSeq}`, voucherNumber: `JV-REV-${revSeq}` },
      }) as any);
      vi.spyOn(AuditService, 'log').mockImplementation(async (entry: any) => {
        audits.push(entry);
        return {} as any;
      });

      return { vouchers, settlements, audits };
    }

    it('enforces Maker != Poster on F&F payout posting, allows Approver === Poster, and requires Reverser != Maker, Approver, Poster (retaining FOUR_EYES_VIOLATION)', async () => {
      const maker = makeActor(USER_1);
      const approverPoster = makeActor(USER_2);
      const distinctPoster = makeActor(USER_3);
      const reverser = makeActor(USER_4);

      const baseFs = {
        id: FS_1,
        companyId: COMPANY_A,
        branchId: BRANCH_1,
        settlementNumber: 'FNF-2026-00001',
        employeeId: EMP_1,
        currency: 'USD',
        outcome: 'PAYABLE',
        status: 'POSTED',
        postingDate: new Date('2026-03-20T00:00:00.000Z'),
        netPayableAmount: new Decimal('1000.0000'),
        settledPaidAmount: new Decimal('0.0000'),
        settledAt: null,
        employeePayableLedgerId: LEDGER_EMP_PAYABLE,
        journalEntryId: JE_FS,
      };
      const basePv = {
        id: PV_1,
        companyId: COMPANY_A,
        branchId: BRANCH_1,
        voucherNumber: 'PV-2026-00001',
        voucherDate: new Date('2026-03-25T00:00:00.000Z'),
        category: 'SALARY_EMPLOYEE',
        paidToLedgerId: LEDGER_EMP_PAYABLE,
        advanceLedgerId: null,
        bankAccountId: BANK_ACC_1,
        paymentFromLedgerId: LEDGER_BANK,
        currency: 'USD',
        amount: new Decimal('1000.0000'),
        paymentMethod: 'BANK_TRANSFER',
        narration: 'F&F payout',
        status: 'APPROVED',
        finalSettlementId: FS_1,
        journalEntryId: null,
        reversalJournalEntryId: null,
        createdByUserId: USER_1,
        approvedByUserId: USER_2,
        postedByUserId: null,
        reversedByUserId: null,
      };

      // Scenario A: 3-person flow (Maker = USER_1, Approver/Poster = USER_2, Reverser = USER_3)
      const h1 = setupPaymentVoucherHarness([basePv], [baseFs]);

      // Maker cannot post their own F&F payout
      await expect(
        PaymentVoucherService.postPaymentVoucher(maker, PV_1)
      ).rejects.toMatchObject({ statusCode: 403, code: 'FOUR_EYES_VIOLATION' });

      // Approver MAY post the F&F payout (Approver === Poster, both != Maker)
      const posted3 = await PaymentVoucherService.postPaymentVoucher(approverPoster, PV_1);
      expect(posted3.status).toBe('POSTED');
      expect(posted3.postedByUserId).toBe(USER_2);

      // Maker cannot reverse
      await expect(
        PaymentVoucherService.reversePaymentVoucher(maker, PV_1, 'Maker reversal attempt')
      ).rejects.toMatchObject({ statusCode: 403, code: 'FOUR_EYES_VIOLATION' });

      // Approver/Poster cannot reverse
      await expect(
        PaymentVoucherService.reversePaymentVoucher(approverPoster, PV_1, 'Approver/Poster reversal attempt')
      ).rejects.toMatchObject({ statusCode: 403, code: 'FOUR_EYES_VIOLATION' });

      // Distinct 3rd user (USER_3) reverses cleanly
      const reversed3 = await PaymentVoucherService.reversePaymentVoucher(
        distinctPoster,
        PV_1,
        'Returned wire'
      );
      expect(reversed3.status).toBe('REVERSED');
      expect(reversed3.reversedByUserId).toBe(USER_3);
      const fnfAudit = h1.audits.find((a) => a.action === 'FINAL_SETTLEMENT_PAYOUT_REVERSED');
      expect(fnfAudit?.metadata).toMatchObject({
        createdByUserId: USER_1,
        approvedByUserId: USER_2,
        postedByUserId: USER_2,
        reversedByUserId: USER_3,
      });

      // Scenario B: 4-person flow (Maker = USER_1, Approver = USER_2, Poster = USER_3, Reverser = USER_4)
      setupPaymentVoucherHarness([basePv], [baseFs]);
      await PaymentVoucherService.postPaymentVoucher(distinctPoster, PV_1);

      // Maker, Approver, AND Poster are all blocked from reversing
      await expect(
        PaymentVoucherService.reversePaymentVoucher(maker, PV_1, 'Maker attempt')
      ).rejects.toMatchObject({ statusCode: 403, code: 'FOUR_EYES_VIOLATION' });
      await expect(
        PaymentVoucherService.reversePaymentVoucher(approverPoster, PV_1, 'Approver attempt')
      ).rejects.toMatchObject({ statusCode: 403, code: 'FOUR_EYES_VIOLATION' });
      await expect(
        PaymentVoucherService.reversePaymentVoucher(distinctPoster, PV_1, 'Poster attempt')
      ).rejects.toMatchObject({ statusCode: 403, code: 'FOUR_EYES_VIOLATION' });

      // Distinct 4th user (USER_4) reverses cleanly
      const reversed4 = await PaymentVoucherService.reversePaymentVoucher(
        reverser,
        PV_1,
        'Bank rejection'
      );
      expect(reversed4.status).toBe('REVERSED');
      expect(reversed4.reversedByUserId).toBe(USER_4);
    });

    it('leaves non-F&F PaymentVoucher posting and reversal workflows unchanged', async () => {
      const maker = makeActor(USER_1);
      const nonFnfPv = {
        id: PV_NON_FNF,
        companyId: COMPANY_A,
        branchId: BRANCH_1,
        voucherNumber: 'PV-2026-00099',
        voucherDate: new Date('2026-03-25T00:00:00.000Z'),
        category: 'SUPPLIER_VENDOR',
        paidToLedgerId: LEDGER_VENDOR,
        advanceLedgerId: null,
        bankAccountId: BANK_ACC_1,
        paymentFromLedgerId: LEDGER_BANK,
        currency: 'USD',
        amount: new Decimal('250.0000'),
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Regular vendor bill',
        status: 'APPROVED',
        finalSettlementId: null,
        journalEntryId: null,
        reversalJournalEntryId: null,
        createdByUserId: USER_1,
        approvedByUserId: USER_2,
        postedByUserId: null,
        reversedByUserId: null,
      };

      setupPaymentVoucherHarness([nonFnfPv], []);
      const posted = await PaymentVoucherService.postPaymentVoucher(maker, PV_NON_FNF);
      expect(posted.status).toBe('POSTED');
      const reversed = await PaymentVoucherService.reversePaymentVoucher(maker, PV_NON_FNF, 'Duplicate payment');
      expect(reversed.status).toBe('REVERSED');
      expect(reversed.reversedByUserId).toBe(USER_1);
    });

    it('enforces PaymentVoucher_fnf_post_sod_chk and PaymentVoucher_fnf_reversal_sod_chk in RestoreValidatorService and RestoreAccountingVerifier', async () => {
      const nowIso = '2026-03-25T10:00:00.000Z';
      const buildFnfPvArchiveRows = (pvOverride: Record<string, unknown>) => {
        const rows = makeBaseArchiveRows(nowIso);
        rows.set('JournalEntry', [
          {
            id: JE_FS,
            companyId: COMPANY_A,
            branchId: BRANCH_1,
            fiscalPeriodId: PERIOD_1,
            voucherNumber: 'JV-FNF-1',
            entryDate: '2026-03-20T00:00:00.000Z',
            narration: 'F&F Payable Posting',
            status: 'POSTED',
            createdByUserId: USER_1,
            postedByUserId: USER_3,
            postedAt: nowIso,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          {
            id: JE_PV,
            companyId: COMPANY_A,
            branchId: BRANCH_1,
            fiscalPeriodId: PERIOD_1,
            voucherNumber: 'JV-PV-1',
            entryDate: '2026-03-25T00:00:00.000Z',
            narration: 'F&F Payout',
            status: 'POSTED',
            createdByUserId: USER_2,
            postedByUserId: USER_2,
            postedAt: nowIso,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          {
            id: JE_PV_REV,
            companyId: COMPANY_A,
            branchId: BRANCH_1,
            fiscalPeriodId: PERIOD_1,
            voucherNumber: 'JV-PV-1-REV',
            entryDate: '2026-03-25T00:00:00.000Z',
            narration: 'F&F Payout Reversal',
            status: 'POSTED',
            reversalOfId: JE_PV,
            createdByUserId: USER_3,
            postedByUserId: USER_3,
            postedAt: nowIso,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ]);
        rows.set('JournalLine', [
          { id: 'dddddddd-dddd-4ddd-addd-dddddddddd11', companyId: COMPANY_A, journalId: JE_FS, ledgerId: LEDGER_BANK, lineNumber: 1, debit: '500.0000', credit: '0.0000', createdAt: nowIso },
          { id: 'dddddddd-dddd-4ddd-addd-dddddddddd12', companyId: COMPANY_A, journalId: JE_FS, ledgerId: LEDGER_EMP_PAYABLE, lineNumber: 2, debit: '0.0000', credit: '500.0000', createdAt: nowIso },
          { id: 'dddddddd-dddd-4ddd-addd-dddddddddd13', companyId: COMPANY_A, journalId: JE_PV, ledgerId: LEDGER_EMP_PAYABLE, lineNumber: 1, debit: '500.0000', credit: '0.0000', createdAt: nowIso },
          { id: 'dddddddd-dddd-4ddd-addd-dddddddddd14', companyId: COMPANY_A, journalId: JE_PV, ledgerId: LEDGER_BANK, lineNumber: 2, debit: '0.0000', credit: '500.0000', createdAt: nowIso },
          { id: 'dddddddd-dddd-4ddd-addd-dddddddddd15', companyId: COMPANY_A, journalId: JE_PV_REV, ledgerId: LEDGER_BANK, lineNumber: 1, debit: '500.0000', credit: '0.0000', createdAt: nowIso },
          { id: 'dddddddd-dddd-4ddd-addd-dddddddddd16', companyId: COMPANY_A, journalId: JE_PV_REV, ledgerId: LEDGER_EMP_PAYABLE, lineNumber: 2, debit: '0.0000', credit: '500.0000', createdAt: nowIso },
        ]);
        rows.set('FinalSettlement', [
          {
            id: FS_1,
            companyId: COMPANY_A,
            branchId: BRANCH_1,
            settlementNumber: 'FNF-2026-00001',
            employeeId: EMP_1,
            periodStartDate: '2026-03-01T00:00:00.000Z',
            lastWorkingDate: '2026-03-18T00:00:00.000Z',
            settlementDate: '2026-03-20T00:00:00.000Z',
            postingDate: '2026-03-20T00:00:00.000Z',
            currency: 'USD',
            priorLedgerBalanceSnapshot: '0.0000',
            newEarningsTotal: '500.0000',
            newDeductionsTotal: '0.0000',
            grossEarnings: '500.0000',
            totalDeductions: '0.0000',
            advanceRecoveryTotal: '0.0000',
            netSettlementAmount: '500.0000',
            netPayableAmount: '500.0000',
            settledPaidAmount: '0.0000',
            recoverableInitialAmount: '0.0000',
            recoverableCollectedAmount: '0.0000',
            recoverableWrittenOffAmount: '0.0000',
            recoverableRemainingAmount: '0.0000',
            outcome: 'PAYABLE',
            status: 'POSTED',
            fiscalPeriodId: PERIOD_1,
            employeePayableLedgerId: LEDGER_EMP_PAYABLE,
            recoverableLedgerId: LEDGER_RECOVERABLE,
            journalEntryId: JE_FS,
            createdByUserId: USER_1,
            accountsApprovedByUserId: USER_2,
            postedByUserId: USER_3,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ]);
        rows.set('PaymentVoucher', [
          {
            id: PV_1,
            companyId: COMPANY_A,
            branchId: BRANCH_1,
            voucherNumber: 'PV-2026-00001',
            voucherDate: '2026-03-25T00:00:00.000Z',
            category: 'SALARY_EMPLOYEE',
            paidToLedgerId: LEDGER_EMP_PAYABLE,
            bankAccountId: BANK_ACC_1,
            paymentFromLedgerId: LEDGER_BANK,
            currency: 'USD',
            amount: '500.0000',
            settlementAmount: '500.0000',
            excessAdvanceAmount: '0.0000',
            paymentMethod: 'BANK_TRANSFER',
            narration: 'F&F payout',
            status: 'REVERSED',
            fiscalPeriodId: PERIOD_1,
            finalSettlementId: FS_1,
            journalEntryId: JE_PV,
            reversalJournalEntryId: JE_PV_REV,
            createdByUserId: USER_1,
            approvedByUserId: USER_2,
            postedByUserId: USER_2,
            reversedByUserId: USER_3,
            approvedAt: nowIso,
            postedAt: nowIso,
            reversedAt: nowIso,
            reversalReason: 'Returned wire',
            createdAt: nowIso,
            updatedAt: nowIso,
            ...pvOverride,
          },
        ]);
        return rows;
      };

      const buildFnfPvVerifierTx = (pvOverride: Record<string, unknown>) => ({
        company: { findUnique: vi.fn().mockResolvedValue({ id: COMPANY_A, currency: 'USD' }) },
        branch: { findMany: vi.fn().mockResolvedValue([{ id: BRANCH_1 }]) },
        accountGroup: {
          findMany: vi.fn().mockResolvedValue([
            { id: GROUP_ASSET, parentGroupId: null, rootType: 'ASSET' },
            { id: GROUP_LIAB, parentGroupId: null, rootType: 'LIABILITY' },
          ]),
        },
        accountLedger: {
          findMany: vi.fn().mockResolvedValue([
            { id: LEDGER_BANK, branchId: BRANCH_1, groupId: GROUP_ASSET, openingBalance: new Prisma.Decimal(0), openingBalanceType: 'DEBIT', code: '1010', name: 'Bank' },
            { id: LEDGER_EMP_PAYABLE, branchId: BRANCH_1, groupId: GROUP_LIAB, openingBalance: new Prisma.Decimal(0), openingBalanceType: 'CREDIT', code: '2100', name: 'Payable', employeeId: EMP_1 },
            { id: LEDGER_RECOVERABLE, branchId: BRANCH_1, groupId: GROUP_ASSET, openingBalance: new Prisma.Decimal(0), openingBalanceType: 'DEBIT', code: '1250', name: 'Recoverable' },
          ]),
        },
        companyBankAccount: {
          findMany: vi.fn().mockResolvedValue([{ id: BANK_ACC_1, branchId: BRANCH_1, ledgerId: LEDGER_BANK, accountHolderName: 'Operating' }]),
        },
        fiscalPeriod: { findMany: vi.fn().mockResolvedValue([{ id: PERIOD_1 }]) },
        journalEntry: {
          findMany: vi.fn().mockResolvedValue([
            { id: JE_FS, branchId: BRANCH_1, voucherNumber: 'JV-FNF-1', status: 'POSTED', totalDebit: new Prisma.Decimal(500), totalCredit: new Prisma.Decimal(500), fiscalPeriodId: PERIOD_1, reversalOfId: null },
            { id: JE_PV, branchId: BRANCH_1, voucherNumber: 'JV-PV-1', status: 'POSTED', totalDebit: new Prisma.Decimal(500), totalCredit: new Prisma.Decimal(500), fiscalPeriodId: PERIOD_1, reversalOfId: null },
            { id: JE_PV_REV, branchId: BRANCH_1, voucherNumber: 'JV-PV-1-REV', status: 'POSTED', totalDebit: new Prisma.Decimal(500), totalCredit: new Prisma.Decimal(500), fiscalPeriodId: PERIOD_1, reversalOfId: JE_PV },
          ]),
        },
        journalLine: {
          findMany: vi.fn().mockResolvedValue([
            { id: '1', journalId: JE_FS, ledgerId: LEDGER_BANK, debit: new Prisma.Decimal(500), credit: new Prisma.Decimal(0) },
            { id: '2', journalId: JE_FS, ledgerId: LEDGER_EMP_PAYABLE, debit: new Prisma.Decimal(0), credit: new Prisma.Decimal(500) },
            { id: '3', journalId: JE_PV, ledgerId: LEDGER_EMP_PAYABLE, debit: new Prisma.Decimal(500), credit: new Prisma.Decimal(0) },
            { id: '4', journalId: JE_PV, ledgerId: LEDGER_BANK, debit: new Prisma.Decimal(0), credit: new Prisma.Decimal(500) },
            { id: '5', journalId: JE_PV_REV, ledgerId: LEDGER_BANK, debit: new Prisma.Decimal(500), credit: new Prisma.Decimal(0) },
            { id: '6', journalId: JE_PV_REV, ledgerId: LEDGER_EMP_PAYABLE, debit: new Prisma.Decimal(0), credit: new Prisma.Decimal(500) },
          ]),
        },
        employee: { findMany: vi.fn().mockResolvedValue([{ id: EMP_1, branchId: BRANCH_1, employeeCode: 'E001', ledgerId: LEDGER_EMP_PAYABLE }]) },
        payslip: { findMany: vi.fn().mockResolvedValue([]) },
        receiptAllocation: { findMany: vi.fn().mockResolvedValue([]) },
        customerReceiptLine: { findMany: vi.fn().mockResolvedValue([]) },
        invoice: { findMany: vi.fn().mockResolvedValue([]) },
        invoiceLine: { findMany: vi.fn().mockResolvedValue([]) },
        quotation: { findMany: vi.fn().mockResolvedValue([]) },
        quotationLine: { findMany: vi.fn().mockResolvedValue([]) },
        expenseClaim: { findMany: vi.fn().mockResolvedValue([]) },
        expenseClaimLine: { findMany: vi.fn().mockResolvedValue([]) },
        paymentVoucher: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: PV_1,
              branchId: BRANCH_1,
              voucherNumber: 'PV-2026-00001',
              voucherDate: new Date('2026-03-25T00:00:00.000Z'),
              status: 'REVERSED',
              category: 'SALARY_EMPLOYEE',
              currency: 'USD',
              amount: new Prisma.Decimal(500),
              settlementAmount: new Prisma.Decimal(500),
              excessAdvanceAmount: new Prisma.Decimal(0),
              paidToLedgerId: LEDGER_EMP_PAYABLE,
              advanceLedgerId: null,
              bankAccountId: BANK_ACC_1,
              paymentFromLedgerId: LEDGER_BANK,
              finalSettlementId: FS_1,
              journalEntryId: JE_PV,
              reversalJournalEntryId: JE_PV_REV,
              createdByUserId: USER_1,
              approvedByUserId: USER_2,
              postedByUserId: USER_2,
              reversedByUserId: USER_3,
              ...pvOverride,
            },
          ]),
        },
        paymentVoucherLine: { findMany: vi.fn().mockResolvedValue([]) },
        documentNumberSequence: { findMany: vi.fn().mockResolvedValue([]) },
        finalSettlement: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: FS_1,
              branchId: BRANCH_1,
              settlementNumber: 'FNF-2026-00001',
              employeeId: EMP_1,
              currency: 'USD',
              status: 'POSTED',
              outcome: 'PAYABLE',
              postingDate: new Date('2026-03-20T00:00:00.000Z'),
              settledAt: null,
              priorLedgerBalanceSnapshot: new Prisma.Decimal(0),
              newEarningsTotal: new Prisma.Decimal(500),
              newDeductionsTotal: new Prisma.Decimal(0),
              grossEarnings: new Prisma.Decimal(500),
              totalDeductions: new Prisma.Decimal(0),
              advanceRecoveryTotal: new Prisma.Decimal(0),
              netSettlementAmount: new Prisma.Decimal(500),
              netPayableAmount: new Prisma.Decimal(500),
              settledPaidAmount: new Prisma.Decimal(0),
              recoverableInitialAmount: new Prisma.Decimal(0),
              recoverableCollectedAmount: new Prisma.Decimal(0),
              recoverableWrittenOffAmount: new Prisma.Decimal(0),
              recoverableRemainingAmount: new Prisma.Decimal(0),
              employeePayableLedgerId: LEDGER_EMP_PAYABLE,
              recoverableLedgerId: LEDGER_RECOVERABLE,
              journalEntryId: JE_FS,
              reversalJournalEntryId: null,
              createdByUserId: USER_1,
              accountsApprovedByUserId: USER_2,
              postedByUserId: USER_3,
              reversedByUserId: null,
            },
          ]),
        },
        finalSettlementLine: { findMany: vi.fn().mockResolvedValue([]) },
        finalSettlementAdvanceRecovery: { findMany: vi.fn().mockResolvedValue([]) },
        finalSettlementWriteOff: { findMany: vi.fn().mockResolvedValue([]) },
        employeeRecoveryReceipt: { findMany: vi.fn().mockResolvedValue([]) },
        employeeAdvanceAllocation: { findMany: vi.fn().mockResolvedValue([]) },
        customer: { findMany: vi.fn().mockResolvedValue([]) },
        customerReceipt: { findMany: vi.fn().mockResolvedValue([]) },
      });

      // Valid 3-person (Maker=U1, Approver/Poster=U2, Reverser=U3) & 4-person (U1, U2, U3, U4) pass
      for (const validOverride of [
        { createdByUserId: USER_1, approvedByUserId: USER_2, postedByUserId: USER_2, reversedByUserId: USER_3 },
        { createdByUserId: USER_1, approvedByUserId: USER_2, postedByUserId: USER_3, reversedByUserId: USER_4 },
      ]) {
        const validPath = await buildEncryptedArchive(tempDir, buildFnfPvArchiveRows(validOverride));
        const res = await RestoreValidatorService.validateAndParseArchive({
          archivePath: validPath,
          passphrase: PASSPHRASE,
          expectedCompanyId: COMPANY_A,
        });
        res.dispose();
        await expect(
          RestoreAccountingVerifier.verifyCompanyInTransaction(buildFnfPvVerifierTx(validOverride) as any, COMPANY_A)
        ).resolves.toBeDefined();
      }

      // Tampered F&F SoD rows rejected by both restore validators
      const tamperedCases: Array<{ label: string; override: Record<string, unknown>; pattern: RegExp }> = [
        {
          label: 'Maker === Poster',
          override: { createdByUserId: USER_1, approvedByUserId: USER_2, postedByUserId: USER_1, reversedByUserId: USER_3 },
          pattern: /PaymentVoucher_fnf_post_sod_chk/,
        },
        {
          label: 'Reverser === Maker',
          override: { createdByUserId: USER_1, approvedByUserId: USER_2, postedByUserId: USER_3, reversedByUserId: USER_1 },
          pattern: /PaymentVoucher_fnf_reversal_sod_chk/,
        },
        {
          label: 'Reverser === Approver',
          override: { createdByUserId: USER_1, approvedByUserId: USER_2, postedByUserId: USER_3, reversedByUserId: USER_2 },
          pattern: /PaymentVoucher_fnf_reversal_sod_chk/,
        },
        {
          label: 'Reverser === Poster',
          override: { createdByUserId: USER_1, approvedByUserId: USER_2, postedByUserId: USER_3, reversedByUserId: USER_3 },
          pattern: /PaymentVoucher_fnf_reversal_sod_chk/,
        },
      ];

      for (const tc of tamperedCases) {
        const badPath = await buildEncryptedArchive(tempDir, buildFnfPvArchiveRows(tc.override));
        await expect(
          RestoreValidatorService.validateAndParseArchive({
            archivePath: badPath,
            passphrase: PASSPHRASE,
            expectedCompanyId: COMPANY_A,
          }),
          `RestoreValidatorService should reject: ${tc.label}`
        ).rejects.toThrow(tc.pattern);

        await expect(
          RestoreAccountingVerifier.verifyCompanyInTransaction(buildFnfPvVerifierTx(tc.override) as any, COMPANY_A),
          `RestoreAccountingVerifier should reject: ${tc.label}`
        ).rejects.toThrow(tc.pattern);
      }
    });
  });
});
