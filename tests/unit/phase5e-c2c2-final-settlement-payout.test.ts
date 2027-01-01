import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { AccountingMath, Decimal } from '../../src/server/accounting/decimal-math.js';
import { prisma } from '../../src/server/db/client.js';
import { PaymentVoucherService } from '../../src/server/services/payment-voucher.service.js';
import { FinalSettlementService } from '../../src/server/services/final-settlement.service.js';
import { PaymentVoucherController } from '../../src/server/controllers/payment-voucher.controller.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { CompanyBankAccountService } from '../../src/server/services/company-bank-account.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { CoaService } from '../../src/server/services/coa.service.js';
import { RestoreAccountingVerifier } from '../../src/server/services/restore-accounting-verifier.service.js';
import { RestoreValidatorService } from '../../src/server/services/restore-validator.service.js';
import {
  BACKUP_COMPANY_MODELS,
  CURRENT_BACKUP_MIGRATION_COUNT,
  CURRENT_BACKUP_SCHEMA_VERSION,
} from '../../src/server/services/backup-schema-registry.js';
import { BackupCryptoService } from '../../src/server/security/backup-crypto.service.js';
import { EncryptionService } from '../../src/server/security/encryption.service.js';
import type { AuthUser, Role } from '../../src/shared/types.js';
import crypto from 'node:crypto';

const COMPANY_A = '11111111-1111-4111-a111-111111111101';
const COMPANY_B = '11111111-1111-4111-a111-111111111102';
const BRANCH_HQ = '22222222-2222-4222-a222-222222222201';
const USER_1 = '33333333-3333-4333-a333-333333333301';
const USER_2 = '33333333-3333-4333-a333-333333333302';
const USER_3 = '33333333-3333-4333-a333-333333333303';
const USER_4 = '33333333-3333-4333-a333-333333333304';
const EMP_1 = '44444444-4444-4444-a444-444444444401';
const EMP_2 = '44444444-4444-4444-a444-444444444402';
const LEDGER_EMP_1 = '55555555-5555-4555-a555-555555555501';
const LEDGER_EMP_2 = '55555555-5555-4555-a555-555555555502';
const LEDGER_BANK = '55555555-5555-4555-a555-555555555503';
const LEDGER_ADV = '55555555-5555-4555-a555-555555555504';
const BANK_ACC_USD = '66666666-6666-4666-a666-666666666601';
const BANK_ACC_EUR = '66666666-6666-4666-a666-666666666602';
const PERIOD_OPEN = '77777777-7777-4777-a777-777777777701';
const FS_1 = '88888888-8888-4888-a888-888888888801';
const FS_2 = '88888888-8888-4888-a888-888888888802';
const PV_1 = '99999999-9999-4999-a999-999999999901';
const PV_2 = '99999999-9999-4999-a999-999999999902';
const PV_3 = '99999999-9999-4999-a999-999999999903';
const JE_FS = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaa01';
const JE_PV_1 = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaa02';
const JE_PV_2 = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaa03';
const JE_REV_1 = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaa04';
const GROUP_LIAB = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbb01';
const GROUP_ASSET = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbb02';
const GROUP_EXP = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbb03';
const PASSPHRASE = 'StrongC2C2Passphrase#2026!';

function makeActor(id: string, role: Role, companyId = COMPANY_A, allowedBranchIds: string[] = []): AuthUser {
  return {
    id,
    userId: id,
    companyId,
    email: `${role.toLowerCase()}@coreerp.local`,
    fullName: `${role} User`,
    role,
    isActive: true,
    tokenVersion: 1,
    effectivePermissions: {} as any,
    allowedBranchIds,
    defaultBranchId: allowedBranchIds[0] ?? null,
    isCompanyWide: role === 'SUPER_ADMIN' || role === 'ADMIN' || role === 'VICE_ADMIN',
  };
}

interface HarnessState {
  settlements: Map<string, any>;
  vouchers: Map<string, any>;
  ledgers: Map<string, any>;
  bankAccounts: Map<string, any>;
  journalEntries: Map<string, any>;
  journalLines: any[];
  audits: any[];
  seqCounter: number;
}

function createHarness() {
  const state: HarnessState = {
    settlements: new Map(),
    vouchers: new Map(),
    ledgers: new Map(),
    bankAccounts: new Map(),
    journalEntries: new Map(),
    journalLines: [],
    audits: [],
    seqCounter: 0,
  };

  state.ledgers.set(LEDGER_EMP_1, {
    id: LEDGER_EMP_1,
    companyId: COMPANY_A,
    code: '2111',
    name: 'Alice Payable',
    currency: 'USD',
    isActive: true,
    paymentClassification: 'EMPLOYEE_PAYABLE',
    openingBalance: new Decimal('0.0000'),
    openingBalanceType: 'CREDIT',
    employeeId: EMP_1,
    group: { name: 'Employee Payables', rootType: 'LIABILITY' },
    employee: { id: EMP_1, companyId: COMPANY_A, ledgerId: LEDGER_EMP_1 },
  });
  state.ledgers.set(LEDGER_EMP_2, {
    id: LEDGER_EMP_2,
    companyId: COMPANY_A,
    code: '2112',
    name: 'Bob Payable',
    currency: 'USD',
    isActive: true,
    paymentClassification: 'EMPLOYEE_PAYABLE',
    openingBalance: new Decimal('0.0000'),
    openingBalanceType: 'CREDIT',
    employeeId: EMP_2,
    group: { name: 'Employee Payables', rootType: 'LIABILITY' },
    employee: { id: EMP_2, companyId: COMPANY_A, ledgerId: LEDGER_EMP_2 },
  });
  state.ledgers.set(LEDGER_BANK, {
    id: LEDGER_BANK,
    companyId: COMPANY_A,
    code: '1010',
    name: 'Operating Bank',
    currency: 'USD',
    isActive: true,
    paymentClassification: null,
    openingBalance: new Decimal('50000.0000'),
    openingBalanceType: 'DEBIT',
    employeeId: null,
    group: { name: 'Current Assets', rootType: 'ASSET' },
    employee: null,
  });
  state.ledgers.set(LEDGER_ADV, {
    id: LEDGER_ADV,
    companyId: COMPANY_A,
    code: '1240',
    name: 'Employee Advances',
    currency: 'USD',
    isActive: true,
    paymentClassification: 'EMPLOYEE_ADVANCE',
    openingBalance: new Decimal('0.0000'),
    openingBalanceType: 'DEBIT',
    employeeId: null,
    group: { name: 'Current Assets', rootType: 'ASSET' },
    employee: null,
  });

  state.bankAccounts.set(BANK_ACC_USD, {
    id: BANK_ACC_USD,
    companyId: COMPANY_A,
    bankName: 'Core Operating Bank USD',
    accountHolderName: 'CoreERP Corp',
    accountNumber: EncryptionService.encrypt('1234567890'),
    currency: 'USD',
    isActive: true,
    isDefault: true,
    ledgerId: LEDGER_BANK,
  });
  state.bankAccounts.set(BANK_ACC_EUR, {
    id: BANK_ACC_EUR,
    companyId: COMPANY_A,
    bankName: 'Core Operating Bank EUR',
    accountHolderName: 'CoreERP Corp',
    accountNumber: EncryptionService.encrypt('9876543210'),
    currency: 'EUR',
    isActive: true,
    isDefault: false,
    ledgerId: LEDGER_BANK,
  });

  state.settlements.set(FS_1, {
    id: FS_1,
    companyId: COMPANY_A,
    branchId: BRANCH_HQ,
    settlementNumber: 'FS-2026-00001',
    employeeId: EMP_1,
    status: 'POSTED',
    outcome: 'PAYABLE',
    currency: 'USD',
    postingDate: new Date('2026-03-20T00:00:00.000Z'),
    employeePayableLedgerId: LEDGER_EMP_1,
    recoverableLedgerId: null,
    priorLedgerBalanceSnapshot: new Decimal('0.0000'),
    newEarningsTotal: new Decimal('1000.0000'),
    newDeductionsTotal: new Decimal('0.0000'),
    grossEarnings: new Decimal('1000.0000'),
    totalDeductions: new Decimal('0.0000'),
    advanceRecoveryTotal: new Decimal('0.0000'),
    netSettlementAmount: new Decimal('1000.0000'),
    netPayableAmount: new Decimal('1000.0000'),
    settledPaidAmount: new Decimal('0.0000'),
    recoverableInitialAmount: new Decimal('0.0000'),
    recoverableCollectedAmount: new Decimal('0.0000'),
    recoverableWrittenOffAmount: new Decimal('0.0000'),
    recoverableRemainingAmount: new Decimal('0.0000'),
    journalEntryId: JE_FS,
    reversalJournalEntryId: null,
    settledAt: null,
    createdByUserId: USER_1,
    accountsApprovedByUserId: USER_2,
    postedByUserId: USER_3,
    employee: { id: EMP_1, fullName: 'Alice Employee', branchId: BRANCH_HQ },
  });

  const hydrateVoucher = (v: any) => {
    if (!v) return null;
    const fsRec = v.finalSettlementId ? state.settlements.get(v.finalSettlementId) : null;
    return {
      ...v,
      paidToLedger: v.paidToLedgerId ? state.ledgers.get(v.paidToLedgerId) ?? null : null,
      advanceLedger: v.advanceLedgerId ? state.ledgers.get(v.advanceLedgerId) ?? null : null,
      bankAccount: v.bankAccountId ? state.bankAccounts.get(v.bankAccountId) ?? null : null,
      paymentFromLedger: v.paymentFromLedgerId ? state.ledgers.get(v.paymentFromLedgerId) ?? null : null,
      journalEntry: v.journalEntryId ? state.journalEntries.get(v.journalEntryId) ?? null : null,
      reversalJournalEntry: v.reversalJournalEntryId
        ? state.journalEntries.get(v.reversalJournalEntryId) ?? null
        : null,
      finalSettlement: fsRec
        ? {
            id: fsRec.id,
            settlementNumber: fsRec.settlementNumber,
            status: fsRec.status,
            outcome: fsRec.outcome,
            branchId: fsRec.branchId ?? null,
            employeeId: fsRec.employeeId,
            currency: fsRec.currency,
            postingDate: fsRec.postingDate,
            employeePayableLedgerId: fsRec.employeePayableLedgerId,
            employee: fsRec.employee ? { branchId: fsRec.employee.branchId ?? null } : null,
          }
        : null,
      lines: v.lines ?? [],
      createdByUser: { fullName: 'Creator' },
      approvedByUser: v.approvedByUserId ? { fullName: 'Approver' } : null,
      postedByUser: v.postedByUserId ? { fullName: 'Poster' } : null,
      reversedByUser: v.reversedByUserId ? { fullName: 'Reverser' } : null,
    };
  };

  const matchVoucherWhere = (v: any, where: any = {}): boolean => {
    if (where.companyId && v.companyId !== where.companyId) return false;
    if (where.id) {
      if (typeof where.id === 'string' && v.id !== where.id) return false;
      if (where.id.not && v.id === where.id.not) return false;
    }
    if (where.finalSettlementId !== undefined && (v.finalSettlementId ?? null) !== where.finalSettlementId)
      return false;
    if (where.branchId !== undefined) {
      if (typeof where.branchId === 'string' && (v.branchId ?? null) !== where.branchId) return false;
      if (where.branchId && typeof where.branchId === 'object' && Array.isArray(where.branchId.in)) {
        if (!where.branchId.in.includes(v.branchId)) return false;
      }
    }
    if (where.idempotencyKey !== undefined && (v.idempotencyKey ?? null) !== where.idempotencyKey)
      return false;
    if (where.status) {
      if (typeof where.status === 'string' && v.status !== where.status) return false;
      if (Array.isArray(where.status.in) && !where.status.in.includes(v.status)) return false;
    }
    if (Array.isArray(where.AND)) {
      for (const clause of where.AND) {
        if (!matchVoucherWhere(v, clause)) return false;
      }
    }
    return true;
  };

  const matchFsWhere = (fsRec: any, where: any = {}) => {
    if (where.id && fsRec.id !== where.id) return false;
    if (where.companyId && fsRec.companyId !== where.companyId) return false;
    if (where.outcome && fsRec.outcome !== where.outcome) return false;
    if (where.status) {
      if (typeof where.status === 'string' && fsRec.status !== where.status) return false;
      if (Array.isArray(where.status.in) && !where.status.in.includes(fsRec.status)) return false;
    }
    if (where.settledPaidAmount !== undefined) {
      if (!AccountingMath.from(fsRec.settledPaidAmount).equals(AccountingMath.from(where.settledPaidAmount)))
        return false;
    }
    return true;
  };

  const mockTx: any = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    $queryRaw: vi.fn().mockResolvedValue([{ id: 'locked' }]),
    accountLedger: {
      findFirst: vi.fn(async ({ where }: any) => {
        const l = state.ledgers.get(where.id);
        return l && (!where.companyId || l.companyId === where.companyId) ? l : null;
      }),
      findMany: vi.fn(async ({ where }: any) =>
        Array.from(state.ledgers.values()).filter((l) => !where?.companyId || l.companyId === where.companyId)
      ),
    },
    companyBankAccount: {
      findFirst: vi.fn(async ({ where }: any) => {
        const b = state.bankAccounts.get(where.id);
        return b && (!where.companyId || b.companyId === where.companyId) ? b : null;
      }),
    },
    journalLine: {
      findMany: vi.fn(async ({ where }: any) =>
        state.journalLines.filter(
          (jl) =>
            (!where?.companyId || jl.companyId === where.companyId) &&
            (!where?.ledgerId || jl.ledgerId === where.ledgerId)
        )
      ),
    },
    expenseClaim: {
      findMany: vi.fn().mockResolvedValue([]),
      aggregate: vi.fn().mockResolvedValue({ _sum: { totalAmount: null }, _count: { id: 0 } }),
    },
    finalSettlement: {
      findFirst: vi.fn(async ({ where }: any) => {
        for (const fsRec of state.settlements.values()) {
          if (matchFsWhere(fsRec, where)) return { ...fsRec };
        }
        return null;
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const [id, fsRec] of state.settlements.entries()) {
          if (matchFsWhere(fsRec, where)) {
            state.settlements.set(id, {
              ...fsRec,
              ...data,
              settledPaidAmount:
                data.settledPaidAmount !== undefined
                  ? new Decimal(data.settledPaidAmount)
                  : fsRec.settledPaidAmount,
            });
            count++;
          }
        }
        return { count };
      }),
    },
    finalSettlementAdvanceRecovery: {
      findFirst: vi.fn().mockResolvedValue(null),
    },
    employeeAdvanceAllocation: {
      findFirst: vi.fn().mockResolvedValue(null),
    },
    paymentVoucher: {
      findFirst: vi.fn(async ({ where }: any) => {
        for (const v of state.vouchers.values()) {
          if (matchVoucherWhere(v, where)) return hydrateVoucher(v);
        }
        return null;
      }),
      findUnique: vi.fn(async ({ where }: any) => hydrateVoucher(state.vouchers.get(where.id))),
      findMany: vi.fn(async ({ where }: any) =>
        Array.from(state.vouchers.values())
          .filter((v) => matchVoucherWhere(v, where))
          .map(hydrateVoucher)
      ),
      create: vi.fn(async ({ data }: any) => {
        const id = data.id || (state.vouchers.size === 0 ? PV_1 : state.vouchers.size === 1 ? PV_2 : PV_3);
        const now = new Date('2026-03-25T10:00:00.000Z');
        const rec = {
          id,
          ...data,
          lines: [],
          createdAt: now,
          updatedAt: now,
        };
        state.vouchers.set(id, rec);
        return hydrateVoucher(rec);
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const [id, v] of state.vouchers.entries()) {
          if (matchVoucherWhere(v, where)) {
            state.vouchers.set(id, { ...v, ...data, updatedAt: new Date() });
            count++;
          }
        }
        return { count };
      }),
    },
    paymentVoucherLine: {
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
      update: vi.fn().mockResolvedValue({}),
    },
  };

  return { state, mockTx };
}

function writeMinimalArchiveRows(overrides?: {
  fs?: Record<string, unknown>[];
  pv?: Record<string, unknown>[];
  pvLines?: Record<string, unknown>[];
}): Map<string, Record<string, unknown>[]> {
  const nowIso = '2026-03-25T00:00:00.000Z';
  const dateIso = '2026-03-20T00:00:00.000Z';
  const m = new Map<string, Record<string, unknown>[]>();
  m.set('Company', [
    { id: COMPANY_A, code: 'C2C2', name: 'C2C2 Corp', currency: 'USD', timezone: 'UTC', fiscalYearStartMonth: 1, createdAt: nowIso, updatedAt: nowIso },
  ]);
  m.set('Branch', [
    { id: BRANCH_HQ, companyId: COMPANY_A, code: 'HQ', name: 'HQ', isHeadquarters: true, isActive: true, createdAt: nowIso, updatedAt: nowIso },
  ]);
  m.set('User', [
    { id: USER_1, companyId: COMPANY_A, email: 'u1@test.local', fullName: 'U1', passwordHash: 'h', role: 'ADMIN', isActive: true, tokenVersion: 1, createdAt: nowIso, updatedAt: nowIso },
    { id: USER_2, companyId: COMPANY_A, email: 'u2@test.local', fullName: 'U2', passwordHash: 'h', role: 'ADMIN', isActive: true, tokenVersion: 1, createdAt: nowIso, updatedAt: nowIso },
    { id: USER_3, companyId: COMPANY_A, email: 'u3@test.local', fullName: 'U3', passwordHash: 'h', role: 'SUPER_ADMIN', isActive: true, tokenVersion: 1, createdAt: nowIso, updatedAt: nowIso },
  ]);
  m.set('AccountGroup', [
    { id: GROUP_LIAB, companyId: COMPANY_A, code: '2000', name: 'Liabilities', rootType: 'LIABILITY', isSystem: true, createdAt: nowIso, updatedAt: nowIso },
    { id: GROUP_ASSET, companyId: COMPANY_A, code: '1000', name: 'Assets', rootType: 'ASSET', isSystem: true, createdAt: nowIso, updatedAt: nowIso },
    { id: GROUP_EXP, companyId: COMPANY_A, code: '5000', name: 'Expenses', rootType: 'EXPENSE', isSystem: true, createdAt: nowIso, updatedAt: nowIso },
  ]);
  m.set('AccountLedger', [
    { id: LEDGER_EMP_1, companyId: COMPANY_A, groupId: GROUP_LIAB, code: '2111', name: 'Emp Payable 1', currency: 'USD', isActive: true, openingBalance: '0.0000', openingBalanceType: 'CREDIT', paymentClassification: 'EMPLOYEE_PAYABLE', employeeId: EMP_1, createdAt: nowIso, updatedAt: nowIso },
    { id: LEDGER_EMP_2, companyId: COMPANY_A, groupId: GROUP_LIAB, code: '2112', name: 'Emp Payable 2', currency: 'USD', isActive: true, openingBalance: '0.0000', openingBalanceType: 'CREDIT', paymentClassification: 'EMPLOYEE_PAYABLE', createdAt: nowIso, updatedAt: nowIso },
    { id: LEDGER_BANK, companyId: COMPANY_A, groupId: GROUP_ASSET, code: '1010', name: 'Bank', currency: 'USD', isActive: true, openingBalance: '10000.0000', openingBalanceType: 'DEBIT', paymentClassification: null, createdAt: nowIso, updatedAt: nowIso },
  ]);
  m.set('CompanyBankAccount', [
    { id: BANK_ACC_USD, companyId: COMPANY_A, ledgerId: LEDGER_BANK, bankName: 'Bank USD', accountHolderName: 'Corp', accountNumber: 'enc', currency: 'USD', isActive: true, isDefault: true, createdAt: nowIso, updatedAt: nowIso },
  ]);
  m.set('Employee', [
    { id: EMP_1, companyId: COMPANY_A, branchId: BRANCH_HQ, employeeCode: 'E1', fullName: 'Alice', status: 'EXITED', ledgerId: LEDGER_EMP_1, dateOfJoining: dateIso, resignationDate: dateIso, lastWorkingDate: dateIso, createdAt: nowIso, updatedAt: nowIso },
  ]);
  m.set('FiscalPeriod', [
    { id: PERIOD_OPEN, companyId: COMPANY_A, periodName: 'FY26', fiscalYear: 2026, periodNumber: 1, startDate: '2026-01-01T00:00:00.000Z', endDate: '2026-12-31T00:00:00.000Z', status: 'OPEN', isLocked: false, createdAt: nowIso, updatedAt: nowIso },
  ]);
  m.set('JournalEntry', [
    { id: JE_FS, companyId: COMPANY_A, voucherNumber: 'JV-1', entryDate: dateIso, fiscalPeriodId: PERIOD_OPEN, narration: 'FS accrual', status: 'POSTED', createdByUserId: USER_1, postedByUserId: USER_3, postedAt: nowIso, createdAt: nowIso, updatedAt: nowIso },
    { id: JE_PV_1, companyId: COMPANY_A, voucherNumber: 'JV-2', entryDate: dateIso, fiscalPeriodId: PERIOD_OPEN, narration: 'PV payout', status: 'POSTED', createdByUserId: USER_1, postedByUserId: USER_3, postedAt: nowIso, createdAt: nowIso, updatedAt: nowIso },
  ]);
  m.set('FinalSettlement', overrides?.fs ?? [
    {
      id: FS_1,
      companyId: COMPANY_A,
      branchId: BRANCH_HQ,
      settlementNumber: 'FS-2026-00001',
      employeeId: EMP_1,
      status: 'SETTLED',
      outcome: 'PAYABLE',
      currency: 'USD',
      periodStartDate: '2026-03-01T00:00:00.000Z',
      lastWorkingDate: '2026-03-15T00:00:00.000Z',
      settlementDate: dateIso,
      postingDate: dateIso,
      employeePayableLedgerId: LEDGER_EMP_1,
      priorLedgerBalanceSnapshot: '0.0000',
      newEarningsTotal: '500.0000',
      newDeductionsTotal: '0.0000',
      grossEarnings: '500.0000',
      totalDeductions: '0.0000',
      advanceRecoveryTotal: '0.0000',
      netSettlementAmount: '500.0000',
      netPayableAmount: '500.0000',
      settledPaidAmount: '500.0000',
      recoverableInitialAmount: '0.0000',
      recoverableCollectedAmount: '0.0000',
      recoverableWrittenOffAmount: '0.0000',
      recoverableRemainingAmount: '0.0000',
      leaveEncashmentEnabled: false,
      noticePayEnabled: false,
      noticeRecoveryEnabled: false,
      gratuityEnabled: false,
      journalEntryId: JE_FS,
      reversalJournalEntryId: null,
      createdByUserId: USER_1,
      accountsApprovedByUserId: USER_2,
      postedByUserId: USER_3,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ]);
  m.set('PaymentVoucher', overrides?.pv ?? [
    {
      id: PV_1,
      companyId: COMPANY_A,
      voucherNumber: 'PV-2026-00001',
      voucherDate: dateIso,
      category: 'SALARY_EMPLOYEE',
      paidToLedgerId: LEDGER_EMP_1,
      bankAccountId: BANK_ACC_USD,
      paymentFromLedgerId: LEDGER_BANK,
      finalSettlementId: FS_1,
      currency: 'USD',
      amount: '500.0000',
      settlementAmount: '500.0000',
      excessAdvanceAmount: '0.0000',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'F&F payout',
      status: 'POSTED',
      journalEntryId: JE_PV_1,
      createdByUserId: USER_1,
      approvedByUserId: USER_2,
      postedByUserId: USER_3,
      approvedAt: nowIso,
      postedAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ]);
  if (overrides?.pvLines) {
    m.set('PaymentVoucherLine', overrides.pvLines);
  }
  return m;
}

async function buildArchiveFile(tempDir: string, rowsByModel: Map<string, Record<string, unknown>[]>): Promise<string> {
  const archivePath = path.join(tempDir, `c2c2-${crypto.randomUUID()}.coreerp-backup`);
  await BackupCryptoService.writeEncryptedArchive({
    outputPath: archivePath,
    passphrase: PASSPHRASE,
    metadata: {
      backupId: crypto.randomUUID(),
      companyId: COMPANY_A,
      companyCode: 'C2C2',
      companyName: 'C2C2 Corp',
      createdAt: '2026-03-25T00:00:00.000Z',
      schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
      migrationCount: CURRENT_BACKUP_MIGRATION_COUNT,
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

describe('Phase 5E-C2-C2 — Final Settlement Payout Workflow (Unit)', () => {
  const creator = makeActor(USER_1, 'ADMIN');
  const approver = makeActor(USER_2, 'ADMIN');
  const poster = makeActor(USER_3, 'SUPER_ADMIN');
  const reverser = makeActor(USER_4, 'SUPER_ADMIN');
  const branchAdmin = makeActor(USER_2, 'BRANCH_ADMIN', COMPANY_A, [BRANCH_HQ]);

  const originalBankKey = process.env.BANK_ENCRYPTION_KEY;
  let harness: ReturnType<typeof createHarness>;
  let tempDir: string;

  beforeEach(() => {
    process.env.BANK_ENCRYPTION_KEY = 'a'.repeat(64);
    EncryptionService.resetKeyRingForTesting();
    harness = createHarness();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coreerp-c2c2-'));

    vi.spyOn(prisma, '$transaction').mockImplementation(async (fn: any) => fn(harness.mockTx));
    vi.spyOn(prisma.finalSettlement, 'findFirst').mockImplementation((args: any) =>
      harness.mockTx.finalSettlement.findFirst(args)
    );
    vi.spyOn(prisma.paymentVoucher, 'findMany').mockImplementation((args: any) =>
      harness.mockTx.paymentVoucher.findMany(args)
    );
    vi.spyOn(prisma.paymentVoucher, 'findFirst').mockImplementation((args: any) =>
      harness.mockTx.paymentVoucher.findFirst(args)
    );
    vi.spyOn(prisma.paymentVoucher, 'findUnique').mockImplementation((args: any) =>
      harness.mockTx.paymentVoucher.findUnique(args)
    );

    vi.spyOn(AuditService, 'log').mockImplementation(async (entry: any) => {
      harness.state.audits.push(entry);
      return {} as any;
    });
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    vi.spyOn(JournalService, 'validateFiscalPeriodForDate').mockResolvedValue(PERIOD_OPEN);
    vi.spyOn(JournalService, 'createJournal').mockImplementation(async (_actor: any, input: any) => {
      const id = harness.state.journalEntries.size === 0 ? JE_PV_1 : JE_PV_2;
      const entry = {
        id,
        companyId: COMPANY_A,
        voucherNumber: `JV-${harness.state.journalEntries.size + 1}`,
        status: 'POSTED',
        idempotencyKey: input.idempotencyKey,
        lines: input.lines,
      };
      harness.state.journalEntries.set(id, entry);
      return entry as any;
    });
    vi.spyOn(JournalService, 'reverseJournal').mockImplementation(async () => {
      const reversal = { id: JE_REV_1, voucherNumber: 'JV-REV-1', status: 'POSTED' };
      harness.state.journalEntries.set(JE_REV_1, reversal);
      return { reversal } as any;
    });
    vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockImplementation(async () => {
      harness.state.seqCounter += 1;
      return { formattedNumber: `PV-2026-0000${harness.state.seqCounter}` } as any;
    });
    vi.spyOn(CompanyService, 'getBaseCurrency').mockResolvedValue('USD');
    vi.spyOn(CoaService, 'getDefaultCashLedgerId').mockResolvedValue(null);
    vi.spyOn(CompanyBankAccountService, 'getBankAccountById').mockImplementation(async (_actor: AuthUser, id: string) => {
      const b = harness.state.bankAccounts.get(id);
      return b ? { ...b } : null;
    });
    vi.spyOn(PaymentVoucherService as any, 'loadEligibilityContext').mockResolvedValue({
      companyId: COMPANY_A,
      payrollPayableLedgerId: null,
      payrollExpenseLedgerId: null,
      postedPayrollExpenseLedgerIds: new Set<string>(),
      bankMappedLedgerIds: new Set<string>([LEDGER_BANK]),
      customerReceivableLedgerIds: new Set<string>(),
    });
    vi.spyOn(PaymentVoucherService as any, 'resolveValidatedPaymentSource').mockImplementation(async (params: any) => {
      const bank = params.bankAccountId ? harness.state.bankAccounts.get(params.bankAccountId) : null;
      return {
        bankAccount: bank ?? null,
        cashLedger: null,
        paymentFromLedgerId: bank ? bank.ledgerId : LEDGER_BANK,
        sourceCurrency: bank ? bank.currency : 'USD',
      };
    });
    vi.spyOn(PaymentVoucherService as any, 'getLedgerSignedPayableBalance').mockResolvedValue(new Decimal('1000.0000'));
    vi.spyOn(PaymentVoucherService as any, 'getOpenExpenseClaimReservedAmount').mockResolvedValue({
      reservedAmount: new Decimal('0.0000'),
      openClaimCount: 0,
    });
    vi.spyOn(PaymentVoucherService as any, 'acquireCanonicalReferenceShareLocks').mockResolvedValue({
      lockedLedgerIds: [LEDGER_EMP_1, LEDGER_EMP_2, LEDGER_BANK, LEDGER_ADV],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalBankKey === undefined) delete process.env.BANK_ENCRYPTION_KEY;
    else process.env.BANK_ENCRYPTION_KEY = originalBankKey;
    EncryptionService.resetKeyRingForTesting();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('supports partial payout (POSTED) followed by final payout (SETTLED) with DR Employee Payable / CR Bank journal via PV_POST context', async () => {
    const pv1 = await FinalSettlementService.createPayout(creator, FS_1, {
      voucherDate: '2026-03-25',
      bankAccountId: BANK_ACC_USD,
      amount: '400.00',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Partial F&F payout #1',
    });
    expect(pv1.finalSettlementId).toBe(FS_1);
    expect(pv1.category).toBe('SALARY_EMPLOYEE');

    await PaymentVoucherService.approvePaymentVoucher(approver, pv1.id);
    await PaymentVoucherService.postPaymentVoucher(poster, pv1.id);

    expect(harness.state.settlements.get(FS_1).status).toBe('POSTED');
    expect(harness.state.settlements.get(FS_1).settledPaidAmount.toFixed(4)).toBe('400.0000');
    expect(harness.state.settlements.get(FS_1).settledAt).toBeNull();

    // Verify journal bypass protection: trusted context & idempotency key PV_POST:<id>
    const journalCall = (JournalService.createJournal as any).mock.calls[0];
    expect(journalCall[1].idempotencyKey).toBe(`PV_POST:${pv1.id}`);
    expect(journalCall[1].lines).toEqual([
      expect.objectContaining({ ledgerId: LEDGER_EMP_1, debit: '400.0000', credit: '0.0000' }),
      expect.objectContaining({ ledgerId: LEDGER_BANK, debit: '0.0000', credit: '400.0000' }),
    ]);
    expect(journalCall[4]).toBeDefined();

    // Second slice settles the full remaining 600.00 -> SETTLED
    const pv2 = await FinalSettlementService.createPayout(creator, FS_1, {
      voucherDate: '2026-03-26',
      bankAccountId: BANK_ACC_USD,
      amount: '600.00',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Final F&F payout #2',
    });
    await PaymentVoucherService.approvePaymentVoucher(approver, pv2.id);
    await PaymentVoucherService.postPaymentVoucher(poster, pv2.id);

    expect(harness.state.settlements.get(FS_1).status).toBe('SETTLED');
    expect(harness.state.settlements.get(FS_1).settledPaidAmount.toFixed(4)).toBe('1000.0000');
    expect(harness.state.settlements.get(FS_1).settledAt).toBeInstanceOf(Date);
    expect(
      harness.state.audits.some((a) => a.action === 'FINAL_SETTLEMENT_PAYOUT_POSTED')
    ).toBe(true);
  });

  it('allows payout on valid prior-balance-only PAYABLE settlement (journalEntryId = null) without duplicate accrual', async () => {
    harness.state.settlements.set(FS_1, {
      ...harness.state.settlements.get(FS_1),
      journalEntryId: null,
      priorLedgerBalanceSnapshot: new Decimal('1000.0000'),
      newEarningsTotal: new Decimal('0.0000'),
      newDeductionsTotal: new Decimal('0.0000'),
      advanceRecoveryTotal: new Decimal('0.0000'),
      grossEarnings: new Decimal('1000.0000'),
      totalDeductions: new Decimal('0.0000'),
      netSettlementAmount: new Decimal('1000.0000'),
      netPayableAmount: new Decimal('1000.0000'),
    });

    const pv = await FinalSettlementService.createPayout(creator, FS_1, {
      voucherDate: '2026-03-21',
      bankAccountId: BANK_ACC_USD,
      amount: '1000.00',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Prior-balance-only payout',
    });
    await PaymentVoucherService.approvePaymentVoucher(approver, pv.id);
    await PaymentVoucherService.postPaymentVoucher(poster, pv.id);

    expect(JournalService.createJournal).toHaveBeenCalledTimes(1);
    expect(harness.state.settlements.get(FS_1).status).toBe('SETTLED');
  });

  it('enforces active DRAFT/APPROVED reservations, blocks overpayment, and releases reservation on cancel', async () => {
    const pv1 = await FinalSettlementService.createPayout(creator, FS_1, {
      voucherDate: '2026-03-25',
      bankAccountId: BANK_ACC_USD,
      amount: '700.00',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Reserved draft payout',
    });

    await expect(
      FinalSettlementService.createPayout(creator, FS_1, {
        voucherDate: '2026-03-25',
        bankAccountId: BANK_ACC_USD,
        amount: '300.01',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Exceeds unreserved remaining',
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'FINAL_SETTLEMENT_PAYOUT_EXCEEDS_REMAINING' });

    // Cancel releases 700 reservation
    await PaymentVoucherService.cancelPaymentVoucher(creator, pv1.id, 'Duplicate draft');

    const pv2 = await FinalSettlementService.createPayout(creator, FS_1, {
      voucherDate: '2026-03-25',
      bankAccountId: BANK_ACC_USD,
      amount: '1000.00',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Full payout after cancel release',
    });
    expect(pv2.amount).toBe('1000.0000');
  });

  it('rejects voucherDate < postingDate (D4), currency/ledger/employee/company mismatch, non-SALARY_EMPLOYEE, multi-line, and advanceLedgerId', async () => {
    // Date before postingDate
    await expect(
      FinalSettlementService.createPayout(creator, FS_1, {
        voucherDate: '2026-03-19',
        bankAccountId: BANK_ACC_USD,
        amount: '100.00',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Too early',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'PAYOUT_DATE_BEFORE_SETTLEMENT_POSTING_DATE' });

    // Currency mismatch (EUR bank account vs USD settlement)
    await expect(
      FinalSettlementService.createPayout(creator, FS_1, {
        voucherDate: '2026-03-25',
        bankAccountId: BANK_ACC_EUR,
        amount: '100.00',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Wrong currency',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'FINAL_SETTLEMENT_CURRENCY_MISMATCH' });

    // Employee mismatch on wrapper
    await expect(
      FinalSettlementService.createPayout(creator, FS_1, {
        voucherDate: '2026-03-25',
        employeeId: EMP_2,
        bankAccountId: BANK_ACC_USD,
        amount: '100.00',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Wrong employee',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'FINAL_SETTLEMENT_EMPLOYEE_MISMATCH' });

    // Ledger mismatch
    await expect(
      PaymentVoucherService.createPaymentVoucher(creator, {
        voucherDate: '2026-03-25',
        category: 'SALARY_EMPLOYEE',
        paidToLedgerId: LEDGER_EMP_2,
        bankAccountId: BANK_ACC_USD,
        amount: '100.00',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Wrong ledger',
        finalSettlementId: FS_1,
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'FINAL_SETTLEMENT_LEDGER_MISMATCH' });

    // Cross-company isolation
    await expect(
      FinalSettlementService.createPayout(makeActor(USER_1, 'ADMIN', COMPANY_B), FS_1, {
        voucherDate: '2026-03-25',
        bankAccountId: BANK_ACC_USD,
        amount: '100.00',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Cross company',
      })
    ).rejects.toMatchObject({ statusCode: 404, code: 'FINAL_SETTLEMENT_NOT_FOUND' });

    // Wrong category
    await expect(
      PaymentVoucherService.createPaymentVoucher(creator, {
        voucherDate: '2026-03-25',
        category: 'EXPENSE_PAYMENT',
        paidToLedgerId: LEDGER_EMP_1,
        bankAccountId: BANK_ACC_USD,
        amount: '100.00',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Wrong category',
        finalSettlementId: FS_1,
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'FINAL_SETTLEMENT_PAYOUT_CATEGORY_INVALID' });

    // Multi-line rejected
    await expect(
      PaymentVoucherService.createPaymentVoucher(creator, {
        voucherDate: '2026-03-25',
        category: 'SALARY_EMPLOYEE',
        bankAccountId: BANK_ACC_USD,
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Multi-line forbidden',
        finalSettlementId: FS_1,
        lines: [
          { ledgerId: LEDGER_EMP_1, amount: '50.00' },
          { ledgerId: LEDGER_EMP_2, amount: '50.00' },
        ],
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'FINAL_SETTLEMENT_SINGLE_LINE_REQUIRED' });

    // advanceLedgerId rejected
    await expect(
      PaymentVoucherService.createPaymentVoucher(creator, {
        voucherDate: '2026-03-25',
        category: 'SALARY_EMPLOYEE',
        paidToLedgerId: LEDGER_EMP_1,
        advanceLedgerId: LEDGER_ADV,
        bankAccountId: BANK_ACC_USD,
        amount: '100.00',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Advance split forbidden',
        finalSettlementId: FS_1,
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'ADVANCE_LEDGER_NOT_APPLICABLE' });
  });

  it('rejects non-PAYABLE / non-POSTED settlements, enforces finalSettlementId immutability, reversal SoD, and idempotency conflicts', async () => {
    const pv = await FinalSettlementService.createPayout(creator, FS_1, {
      voucherDate: '2026-03-25',
      bankAccountId: BANK_ACC_USD,
      amount: '1000.00',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Full payout',
      idempotencyKey: 'idem-c2c2-1',
    });

    // Idempotent replay succeeds
    const replay = await FinalSettlementService.createPayout(creator, FS_1, {
      voucherDate: '2026-03-25',
      bankAccountId: BANK_ACC_USD,
      amount: '1000.00',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Full payout',
      idempotencyKey: 'idem-c2c2-1',
    });
    expect(replay.id).toBe(pv.id);

    // Idempotency conflict with different finalSettlementId
    await expect(
      PaymentVoucherService.createPaymentVoucher(creator, {
        voucherDate: '2026-03-25',
        category: 'SALARY_EMPLOYEE',
        paidToLedgerId: LEDGER_EMP_1,
        bankAccountId: BANK_ACC_USD,
        amount: '1000.00',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Full payout',
        idempotencyKey: 'idem-c2c2-1',
        finalSettlementId: FS_2,
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });

    // finalSettlementId immutability on update
    await expect(
      PaymentVoucherService.updatePaymentVoucher(creator, pv.id, {
        finalSettlementId: null,
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'FINAL_SETTLEMENT_ID_IMMUTABLE' });

    await PaymentVoucherService.approvePaymentVoucher(approver, pv.id);
    await PaymentVoucherService.postPaymentVoucher(poster, pv.id);
    expect(harness.state.settlements.get(FS_1).status).toBe('SETTLED');

    // Reversal SoD (D2): poster cannot reverse their own F&F payout
    await expect(
      PaymentVoucherService.reversePaymentVoucher(poster, pv.id, 'Self reversal attempt')
    ).rejects.toMatchObject({ statusCode: 403, code: 'FOUR_EYES_VIOLATION' });

    // Independent reverser transitions SETTLED -> POSTED & clears settledAt
    await PaymentVoucherService.reversePaymentVoucher(reverser, pv.id, 'Bank transfer returned');
    expect(harness.state.settlements.get(FS_1).status).toBe('POSTED');
    expect(harness.state.settlements.get(FS_1).settledPaidAmount.toFixed(4)).toBe('0.0000');
    expect(harness.state.settlements.get(FS_1).settledAt).toBeNull();
    expect(
      harness.state.audits.some((a) => a.action === 'FINAL_SETTLEMENT_PAYOUT_REVERSED')
    ).toBe(true);

    // Non-PAYABLE rejected
    harness.state.settlements.set(FS_1, {
      ...harness.state.settlements.get(FS_1),
      outcome: 'RECOVERABLE',
    });
    await expect(
      FinalSettlementService.createPayout(creator, FS_1, {
        voucherDate: '2026-03-25',
        bankAccountId: BANK_ACC_USD,
        amount: '100.00',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Recoverable settlement',
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'FINAL_SETTLEMENT_NOT_PAYABLE' });
  });

  it('redacts listPayouts financials for BRANCH_ADMIN and blocks BRANCH_ADMIN mutations', async () => {
    const redacted = await FinalSettlementService.listPayouts(branchAdmin, FS_1);
    expect(redacted.financialRedacted).toBe(true);
    expect(redacted.netPayableAmount).toBeNull();
    expect(redacted.payouts).toEqual([]);

    await expect(
      FinalSettlementService.createPayout(branchAdmin, FS_1, {
        voucherDate: '2026-03-25',
        bankAccountId: BANK_ACC_USD,
        amount: '100.00',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Branch admin blocked',
      })
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('enforces C2-C2 settledPaidAmount reconciliation and linked PV invariants in RestoreAccountingVerifier', async () => {
    const makeVerifierTx = (overrides: {
      fs?: Record<string, unknown>;
      pv?: Record<string, unknown>[];
      pvLines?: Record<string, unknown>[];
    }) => {
      const baseFs = {
        id: FS_1,
        branchId: BRANCH_HQ,
        settlementNumber: 'FS-2026-00001',
        employeeId: EMP_1,
        status: 'POSTED',
        outcome: 'PAYABLE',
        currency: 'USD',
        employeePayableLedgerId: LEDGER_EMP_1,
        recoverableLedgerId: null,
        grossEarnings: new Prisma.Decimal('500.0000'),
        totalDeductions: new Prisma.Decimal('0.0000'),
        advanceRecoveryTotal: new Prisma.Decimal('0.0000'),
        priorLedgerBalanceSnapshot: new Prisma.Decimal('0.0000'),
        newEarningsTotal: new Prisma.Decimal('500.0000'),
        newDeductionsTotal: new Prisma.Decimal('0.0000'),
        netSettlementAmount: new Prisma.Decimal('500.0000'),
        netPayableAmount: new Prisma.Decimal('500.0000'),
        settledPaidAmount: new Prisma.Decimal('500.0000'),
        recoverableInitialAmount: new Prisma.Decimal('0.0000'),
        recoverableCollectedAmount: new Prisma.Decimal('0.0000'),
        recoverableWrittenOffAmount: new Prisma.Decimal('0.0000'),
        recoverableRemainingAmount: new Prisma.Decimal('0.0000'),
        journalEntryId: JE_FS,
        reversalJournalEntryId: null,
        createdByUserId: USER_1,
        accountsApprovedByUserId: USER_2,
        postedByUserId: USER_3,
        reversedByUserId: null,
        ...(overrides.fs ?? {}),
      };
      return {
        company: { findUnique: vi.fn().mockResolvedValue({ id: COMPANY_A, currency: 'USD' }) },
        branch: { findMany: vi.fn().mockResolvedValue([{ id: BRANCH_HQ, companyId: COMPANY_A }]) },
        accountGroup: {
          findMany: vi.fn().mockResolvedValue([
            { id: GROUP_LIAB, rootType: 'LIABILITY' },
            { id: GROUP_ASSET, rootType: 'ASSET' },
          ]),
        },
        accountLedger: {
          findMany: vi.fn().mockResolvedValue([
            { id: LEDGER_EMP_1, branchId: BRANCH_HQ, groupId: GROUP_LIAB, code: '2111', name: 'Emp1', currency: 'USD', isActive: true, openingBalance: new Prisma.Decimal(0), openingBalanceType: 'CREDIT', paymentClassification: 'EMPLOYEE_PAYABLE', employeeId: EMP_1 },
            { id: LEDGER_EMP_2, branchId: BRANCH_HQ, groupId: GROUP_LIAB, code: '2112', name: 'Emp2', currency: 'USD', isActive: true, openingBalance: new Prisma.Decimal(0), openingBalanceType: 'CREDIT', paymentClassification: 'EMPLOYEE_PAYABLE', employeeId: null },
            { id: LEDGER_BANK, branchId: BRANCH_HQ, groupId: GROUP_ASSET, code: '1010', name: 'Bank', currency: 'USD', isActive: true, openingBalance: new Prisma.Decimal(0), openingBalanceType: 'DEBIT', paymentClassification: null, employeeId: null },
          ]),
        },
        companyBankAccount: {
          findMany: vi.fn().mockResolvedValue([
            { id: BANK_ACC_USD, branchId: BRANCH_HQ, ledgerId: LEDGER_BANK, currency: 'USD', isActive: true },
          ]),
        },
        fiscalPeriod: {
          findMany: vi.fn().mockResolvedValue([
            { id: PERIOD_OPEN, startDate: new Date('2026-01-01'), endDate: new Date('2026-12-31'), status: 'OPEN', isLocked: false },
          ]),
        },
        journalEntry: {
          findMany: vi.fn().mockResolvedValue([
            { id: JE_FS, branchId: BRANCH_HQ, voucherNumber: 'JV-1', status: 'POSTED', totalDebit: new Prisma.Decimal('500.0000'), totalCredit: new Prisma.Decimal('500.0000'), reversalOfId: null },
            { id: JE_PV_1, branchId: BRANCH_HQ, voucherNumber: 'JV-2', status: 'POSTED', totalDebit: new Prisma.Decimal('500.0000'), totalCredit: new Prisma.Decimal('500.0000'), reversalOfId: null },
          ]),
        },
        journalLine: {
          findMany: vi.fn().mockResolvedValue([
            { id: 'jl-1', journalId: JE_FS, ledgerId: LEDGER_EMP_1, debit: new Prisma.Decimal('0'), credit: new Prisma.Decimal('500') },
            { id: 'jl-2', journalId: JE_FS, ledgerId: LEDGER_BANK, debit: new Prisma.Decimal('500'), credit: new Prisma.Decimal('0') },
            { id: 'jl-3', journalId: JE_PV_1, ledgerId: LEDGER_EMP_1, debit: new Prisma.Decimal('500'), credit: new Prisma.Decimal('0') },
            { id: 'jl-4', journalId: JE_PV_1, ledgerId: LEDGER_BANK, debit: new Prisma.Decimal('0'), credit: new Prisma.Decimal('500') },
          ]),
        },
        employee: { findMany: vi.fn().mockResolvedValue([{ id: EMP_1, employeeCode: 'E1-001', branchId: BRANCH_HQ, ledgerId: LEDGER_EMP_1, status: 'EXITED' }]) },
        quotation: { findMany: vi.fn().mockResolvedValue([]) },
        quotationLine: { findMany: vi.fn().mockResolvedValue([]) },
        invoice: { findMany: vi.fn().mockResolvedValue([]) },
        invoiceLine: { findMany: vi.fn().mockResolvedValue([]) },
        customerReceiptLine: { findMany: vi.fn().mockResolvedValue([]) },
        receiptAllocation: { findMany: vi.fn().mockResolvedValue([]) },
        payrollPeriod: { findMany: vi.fn().mockResolvedValue([]) },
        payslip: { findMany: vi.fn().mockResolvedValue([]) },
        expenseClaim: { findMany: vi.fn().mockResolvedValue([]) },
        expenseClaimLine: { findMany: vi.fn().mockResolvedValue([]) },
        paymentVoucher: { findMany: vi.fn().mockResolvedValue(overrides.pv ?? []) },
        paymentVoucherLine: { findMany: vi.fn().mockResolvedValue(overrides.pvLines ?? []) },
        documentNumberSequence: { findMany: vi.fn().mockResolvedValue([]) },
        finalSettlement: { findMany: vi.fn().mockResolvedValue([baseFs]) },
        finalSettlementLine: { findMany: vi.fn().mockResolvedValue([]) },
        finalSettlementAdvanceRecovery: { findMany: vi.fn().mockResolvedValue([]) },
        finalSettlementWriteOff: { findMany: vi.fn().mockResolvedValue([]) },
        employeeRecoveryReceipt: { findMany: vi.fn().mockResolvedValue([]) },
        employeeAdvanceAllocation: { findMany: vi.fn().mockResolvedValue([]) },
        customer: { findMany: vi.fn().mockResolvedValue([]) },
        customerReceipt: { findMany: vi.fn().mockResolvedValue([]) },
      };
    };

    // Tampered settledPaidAmount with no POSTED linked PV -> rejected
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeVerifierTx({ fs: { settledPaidAmount: new Prisma.Decimal('500.0000') }, pv: [] }) as any,
        COMPANY_A
      )
    ).rejects.toThrow(/settledPaidAmount.*!= sum\(POSTED/);

    // Matching POSTED linked PV with mismatched category, currency & ledger -> rejected
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeVerifierTx({
          pv: [
            {
              id: PV_1,
              branchId: BRANCH_HQ,
              voucherNumber: 'PV-1',
              status: 'POSTED',
              category: 'EXPENSE_PAYMENT',
              currency: 'EUR',
              amount: new Prisma.Decimal('500.0000'),
              settlementAmount: new Prisma.Decimal('500.0000'),
              excessAdvanceAmount: new Prisma.Decimal('0.0000'),
              paidToLedgerId: LEDGER_EMP_2,
              advanceLedgerId: null,
              bankAccountId: BANK_ACC_USD,
              paymentFromLedgerId: LEDGER_BANK,
              finalSettlementId: FS_1,
              journalEntryId: JE_PV_1,
              reversalJournalEntryId: null,
            },
          ],
        }) as any,
        COMPANY_A
      )
    ).rejects.toSatisfy((err: any) => {
      const msg = String(err?.message ?? '');
      return (
        msg.includes('SALARY_EMPLOYEE') &&
        msg.includes('currency') &&
        msg.includes('employeePayableLedgerId')
      );
    });

    // Valid matching POSTED linked PV -> resolves cleanly
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeVerifierTx({
          fs: { status: 'SETTLED', settledPaidAmount: new Prisma.Decimal('500.0000') },
          pv: [
            {
              id: PV_1,
              branchId: BRANCH_HQ,
              voucherNumber: 'PV-1',
              status: 'POSTED',
              category: 'SALARY_EMPLOYEE',
              currency: 'USD',
              amount: new Prisma.Decimal('500.0000'),
              settlementAmount: new Prisma.Decimal('500.0000'),
              excessAdvanceAmount: new Prisma.Decimal('0.0000'),
              paidToLedgerId: LEDGER_EMP_1,
              advanceLedgerId: null,
              bankAccountId: BANK_ACC_USD,
              paymentFromLedgerId: LEDGER_BANK,
              finalSettlementId: FS_1,
              journalEntryId: JE_PV_1,
              reversalJournalEntryId: null,
              createdByUserId: USER_1,
              approvedByUserId: USER_2,
              postedByUserId: USER_3,
              reversedByUserId: null,
            },
          ],
        }) as any,
        COMPANY_A
      )
    ).resolves.toBeDefined();
  });

  it('enforces C2-C2 invariants and settledPaidAmount reconciliation in RestoreValidatorService', async () => {
    // Valid archive passes
    const validRows = writeMinimalArchiveRows();
    const ok = await RestoreValidatorService.validateAndParseArchive({
      archivePath: await buildArchiveFile(tempDir, validRows),
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    expect(ok.hydratedRowsByModel.get('PaymentVoucher')).toHaveLength(1);
    ok.dispose();

    // Tampered settledPaidAmount mismatch rejected
    const badSum = writeMinimalArchiveRows({
      pv: [],
    });
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchiveFile(tempDir, badSum),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/settledPaidAmount.*does not match SUM\(POSTED linked PaymentVoucher\.amount\)/);

    // Mismatched currency rejected
    const basePv = writeMinimalArchiveRows().get('PaymentVoucher')![0];
    const badCurr = writeMinimalArchiveRows({ pv: [{ ...basePv, currency: 'EUR' }] });
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchiveFile(tempDir, badCurr),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/currency/);

    // Mismatched ledger rejected
    const badLedger = writeMinimalArchiveRows({ pv: [{ ...basePv, paidToLedgerId: LEDGER_EMP_2 }] });
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchiveFile(tempDir, badLedger),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/employeePayableLedgerId/);

    // Active PV linked to CANCELLED settlement rejected
    const baseFs = writeMinimalArchiveRows().get('FinalSettlement')![0];
    const badCancelled = writeMinimalArchiveRows({
      fs: [{ ...baseFs, status: 'CANCELLED', settledPaidAmount: '0.0000' }],
      pv: [{ ...basePv, status: 'DRAFT', journalEntryId: null }],
    });
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchiveFile(tempDir, badCancelled),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/cannot be linked to CANCELLED FinalSettlement/);
  });

  it('rejects explicit non-zero excessAdvanceAmount on F&F payout line without advanceLedgerId', async () => {
    await expect(
      PaymentVoucherService.createPaymentVoucher(creator, {
        voucherDate: '2026-03-25',
        category: 'SALARY_EMPLOYEE',
        bankAccountId: BANK_ACC_USD,
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Explicit excess forbidden',
        finalSettlementId: FS_1,
        lines: [
          {
            ledgerId: LEDGER_EMP_1,
            amount: '100.00',
            settlementAmount: '80.00',
            excessAdvanceAmount: '20.00',
          },
        ],
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      code: 'FINAL_SETTLEMENT_EXCESS_ADVANCE_FORBIDDEN',
    });
  });

  it('blocks direct POST /payment-vouchers RBAC bypass when finalSettlementId is provided', async () => {
    const makeRes = () => {
      const res: any = {
        statusCode: 200,
        body: undefined,
        status(code: number) {
          this.statusCode = code;
          return this;
        },
        json(payload: unknown) {
          this.body = payload;
          return this;
        },
      };
      return res;
    };

    // Denied FINAL_SETTLEMENT:EDIT -> 403
    vi.spyOn(PermissionService, 'hasPermission').mockImplementation(
      async (_companyId, _role, module, action) =>
        !(module === 'FINAL_SETTLEMENT' && action === 'EDIT')
    );
    const deniedRes = makeRes();
    const deniedNext = vi.fn();
    await PaymentVoucherController.create(
      {
        user: creator,
        headers: {},
        correlationId: 'corr-rbac-1',
        body: {
          voucherDate: '2026-03-25',
          category: 'SALARY_EMPLOYEE',
          paidToLedgerId: LEDGER_EMP_1,
          bankAccountId: BANK_ACC_USD,
          amount: '100.00',
          paymentMethod: 'BANK_TRANSFER',
          narration: 'Direct bypass attempt',
          finalSettlementId: FS_1,
        },
      } as any,
      deniedRes,
      deniedNext
    );
    expect(deniedRes.statusCode).toBe(403);
    expect(deniedRes.body?.error?.code).toBe('FORBIDDEN_PERMISSION_DENIED');
    expect(deniedNext).not.toHaveBeenCalled();

    // Branch-scoped user -> forwarded ForbiddenError from BranchScopePolicy
    const branchRes = makeRes();
    const branchNext = vi.fn();
    await PaymentVoucherController.create(
      {
        user: branchAdmin,
        headers: {},
        correlationId: 'corr-rbac-2',
        body: {
          voucherDate: '2026-03-25',
          category: 'SALARY_EMPLOYEE',
          paidToLedgerId: LEDGER_EMP_1,
          bankAccountId: BANK_ACC_USD,
          amount: '100.00',
          paymentMethod: 'BANK_TRANSFER',
          narration: 'Branch bypass attempt',
          finalSettlementId: FS_1,
        },
      } as any,
      branchRes,
      branchNext
    );
    expect(branchNext).toHaveBeenCalledTimes(1);
    expect(branchNext.mock.calls[0][0]).toMatchObject({ statusCode: 403 });

    // Granted FINAL_SETTLEMENT:EDIT -> creates draft voucher (201)
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    const okRes = makeRes();
    const okNext = vi.fn();
    await PaymentVoucherController.create(
      {
        user: creator,
        headers: {},
        correlationId: 'corr-rbac-3',
        body: {
          voucherDate: '2026-03-25',
          category: 'SALARY_EMPLOYEE',
          paidToLedgerId: LEDGER_EMP_1,
          bankAccountId: BANK_ACC_USD,
          amount: '100.00',
          paymentMethod: 'BANK_TRANSFER',
          narration: 'Authorized direct payout',
          finalSettlementId: FS_1,
        },
      } as any,
      okRes,
      okNext
    );
    expect(okNext).not.toHaveBeenCalled();
    expect(okRes.statusCode).toBe(201);
    expect(okRes.body?.finalSettlementId).toBe(FS_1);
  });

  it('prevents duplicate posting, posted cancel/edit immutability, concurrent settlement conflict, and preserves unlinked SALARY_EMPLOYEE regression', async () => {
    const pv = await FinalSettlementService.createPayout(creator, FS_1, {
      voucherDate: '2026-03-25',
      bankAccountId: BANK_ACC_USD,
      amount: '500.00',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Slice 1',
    });
    await PaymentVoucherService.approvePaymentVoucher(approver, pv.id);
    await PaymentVoucherService.postPaymentVoucher(poster, pv.id);

    // Duplicate post blocked
    await expect(
      PaymentVoucherService.postPaymentVoucher(poster, pv.id)
    ).rejects.toMatchObject({ statusCode: 409, code: 'PAYMENT_VOUCHER_ALREADY_POSTED' });

    // Posted voucher cannot be cancelled or edited
    await expect(
      PaymentVoucherService.cancelPaymentVoucher(creator, pv.id, 'Cannot cancel posted')
    ).rejects.toMatchObject({ statusCode: 400, code: 'PAYMENT_VOUCHER_IMMUTABLE' });
    await expect(
      PaymentVoucherService.updatePaymentVoucher(creator, pv.id, { narration: 'Mutated' })
    ).rejects.toMatchObject({ statusCode: 400, code: 'PAYMENT_VOUCHER_IMMUTABLE' });

    // Simulated concurrent modification of FinalSettlement during postPaymentVoucher
    const pv2 = await FinalSettlementService.createPayout(creator, FS_1, {
      voucherDate: '2026-03-26',
      bankAccountId: BANK_ACC_USD,
      amount: '500.00',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Slice 2',
    });
    await PaymentVoucherService.approvePaymentVoucher(approver, pv2.id);
    const origUpdateMany = harness.mockTx.finalSettlement.updateMany;
    harness.mockTx.finalSettlement.updateMany = vi.fn().mockResolvedValueOnce({ count: 0 });
    await expect(
      PaymentVoucherService.postPaymentVoucher(poster, pv2.id)
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'CONCURRENT_FINAL_SETTLEMENT_MODIFICATION',
    });
    harness.mockTx.finalSettlement.updateMany = origUpdateMany;

    // Unlinked SALARY_EMPLOYEE voucher does not mutate FinalSettlement
    const regularPv = await PaymentVoucherService.createPaymentVoucher(creator, {
      voucherDate: '2026-03-26',
      category: 'SALARY_EMPLOYEE',
      paidToLedgerId: LEDGER_EMP_1,
      bankAccountId: BANK_ACC_USD,
      amount: '250.00',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Regular unlinked salary voucher',
    });
    await PaymentVoucherService.approvePaymentVoucher(approver, regularPv.id);
    await PaymentVoucherService.postPaymentVoucher(poster, regularPv.id);
    expect(regularPv.finalSettlementId).toBeNull();
    expect(harness.state.settlements.get(FS_1).settledPaidAmount.toFixed(4)).toBe('500.0000');
  });

  it('MED-04: rejects linked F&F PaymentVoucherLine with non-zero excessAdvanceAmount in both RestoreValidatorService and RestoreAccountingVerifier', async () => {
    const lineId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaa1';
    const nowIso = '2026-03-25T00:00:00.000Z';

    // RestoreValidatorService: header excessAdvanceAmount = 0, child line = 50 -> REJECT
    const badLineArchive = writeMinimalArchiveRows({
      pvLines: [
        {
          id: lineId,
          companyId: COMPANY_A,
          paymentVoucherId: PV_1,
          lineNumber: 1,
          ledgerId: LEDGER_EMP_1,
          advanceLedgerId: null,
          amount: '500.0000',
          settlementAmount: '450.0000',
          excessAdvanceAmount: '50.0000',
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
    });
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchiveFile(tempDir, badLineArchive),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toThrow(/must have null or zero excessAdvanceAmount/);

    // RestoreValidatorService: child line = 0.0000 and null -> PASS
    for (const allowedExcess of ['0.0000', null]) {
      const okLineArchive = writeMinimalArchiveRows({
        pvLines: [
          {
            id: lineId,
            companyId: COMPANY_A,
            paymentVoucherId: PV_1,
            lineNumber: 1,
            ledgerId: LEDGER_EMP_1,
            advanceLedgerId: null,
            amount: '500.0000',
            settlementAmount: allowedExcess === null ? null : '500.0000',
            excessAdvanceAmount: allowedExcess,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ],
      });
      const parsed = await RestoreValidatorService.validateAndParseArchive({
        archivePath: await buildArchiveFile(tempDir, okLineArchive),
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      });
      expect(parsed.hydratedRowsByModel.get('PaymentVoucherLine')).toHaveLength(1);
      parsed.dispose();
    }

    // RestoreAccountingVerifier: header excessAdvanceAmount = 0, child line = 50 -> REJECT
    const makeTxWithLine = (excess: Prisma.Decimal | null) =>
      ({
        company: { findUnique: vi.fn().mockResolvedValue({ id: COMPANY_A, currency: 'USD' }) },
        branch: { findMany: vi.fn().mockResolvedValue([{ id: BRANCH_HQ, companyId: COMPANY_A }]) },
        accountGroup: {
          findMany: vi.fn().mockResolvedValue([
            { id: GROUP_LIAB, rootType: 'LIABILITY' },
            { id: GROUP_ASSET, rootType: 'ASSET' },
          ]),
        },
        accountLedger: {
          findMany: vi.fn().mockResolvedValue([
            { id: LEDGER_EMP_1, branchId: BRANCH_HQ, groupId: GROUP_LIAB, code: '2111', name: 'Emp1', currency: 'USD', isActive: true, openingBalance: new Prisma.Decimal(0), openingBalanceType: 'CREDIT', paymentClassification: 'EMPLOYEE_PAYABLE', employeeId: EMP_1 },
            { id: LEDGER_BANK, branchId: BRANCH_HQ, groupId: GROUP_ASSET, code: '1010', name: 'Bank', currency: 'USD', isActive: true, openingBalance: new Prisma.Decimal(0), openingBalanceType: 'DEBIT', paymentClassification: null, employeeId: null },
          ]),
        },
        companyBankAccount: {
          findMany: vi.fn().mockResolvedValue([
            { id: BANK_ACC_USD, branchId: BRANCH_HQ, ledgerId: LEDGER_BANK, currency: 'USD', isActive: true },
          ]),
        },
        fiscalPeriod: {
          findMany: vi.fn().mockResolvedValue([
            { id: PERIOD_OPEN, startDate: new Date('2026-01-01'), endDate: new Date('2026-12-31'), status: 'OPEN', isLocked: false },
          ]),
        },
        journalEntry: {
          findMany: vi.fn().mockResolvedValue([
            { id: JE_FS, branchId: BRANCH_HQ, voucherNumber: 'JV-1', status: 'POSTED', totalDebit: new Prisma.Decimal('500.0000'), totalCredit: new Prisma.Decimal('500.0000'), reversalOfId: null },
            { id: JE_PV_1, branchId: BRANCH_HQ, voucherNumber: 'JV-2', status: 'POSTED', totalDebit: new Prisma.Decimal('500.0000'), totalCredit: new Prisma.Decimal('500.0000'), reversalOfId: null },
          ]),
        },
        journalLine: {
          findMany: vi.fn().mockResolvedValue([
            { id: 'jl-1', journalId: JE_FS, ledgerId: LEDGER_EMP_1, debit: new Prisma.Decimal('0'), credit: new Prisma.Decimal('500') },
            { id: 'jl-2', journalId: JE_FS, ledgerId: LEDGER_BANK, debit: new Prisma.Decimal('500'), credit: new Prisma.Decimal('0') },
            { id: 'jl-3', journalId: JE_PV_1, ledgerId: LEDGER_EMP_1, debit: new Prisma.Decimal('500'), credit: new Prisma.Decimal('0') },
            { id: 'jl-4', journalId: JE_PV_1, ledgerId: LEDGER_BANK, debit: new Prisma.Decimal('0'), credit: new Prisma.Decimal('500') },
          ]),
        },
        employee: { findMany: vi.fn().mockResolvedValue([{ id: EMP_1, employeeCode: 'E1-001', branchId: BRANCH_HQ, ledgerId: LEDGER_EMP_1, status: 'EXITED' }]) },
        quotation: { findMany: vi.fn().mockResolvedValue([]) },
        quotationLine: { findMany: vi.fn().mockResolvedValue([]) },
        invoice: { findMany: vi.fn().mockResolvedValue([]) },
        invoiceLine: { findMany: vi.fn().mockResolvedValue([]) },
        customerReceiptLine: { findMany: vi.fn().mockResolvedValue([]) },
        receiptAllocation: { findMany: vi.fn().mockResolvedValue([]) },
        payrollPeriod: { findMany: vi.fn().mockResolvedValue([]) },
        payslip: { findMany: vi.fn().mockResolvedValue([]) },
        expenseClaim: { findMany: vi.fn().mockResolvedValue([]) },
        expenseClaimLine: { findMany: vi.fn().mockResolvedValue([]) },
        paymentVoucher: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: PV_1,
              branchId: BRANCH_HQ,
              voucherNumber: 'PV-1',
              status: 'POSTED',
              category: 'SALARY_EMPLOYEE',
              currency: 'USD',
              amount: new Prisma.Decimal('500.0000'),
              settlementAmount: new Prisma.Decimal('500.0000'),
              excessAdvanceAmount: new Prisma.Decimal('0.0000'),
              paidToLedgerId: LEDGER_EMP_1,
              advanceLedgerId: null,
              bankAccountId: BANK_ACC_USD,
              paymentFromLedgerId: LEDGER_BANK,
              finalSettlementId: FS_1,
              journalEntryId: JE_PV_1,
              reversalJournalEntryId: null,
              createdByUserId: USER_1,
              approvedByUserId: USER_2,
              postedByUserId: USER_3,
              reversedByUserId: null,
            },
          ]),
        },
        paymentVoucherLine: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: lineId,
              paymentVoucherId: PV_1,
              ledgerId: LEDGER_EMP_1,
              advanceLedgerId: null,
              amount: new Prisma.Decimal('500.0000'),
              settlementAmount: excess === null ? null : new Prisma.Decimal('500.0000').minus(excess),
              excessAdvanceAmount: excess,
            },
          ]),
        },
        documentNumberSequence: { findMany: vi.fn().mockResolvedValue([]) },
        finalSettlement: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: FS_1,
              branchId: BRANCH_HQ,
              settlementNumber: 'FS-2026-00001',
              employeeId: EMP_1,
              status: 'SETTLED',
              outcome: 'PAYABLE',
              currency: 'USD',
              employeePayableLedgerId: LEDGER_EMP_1,
              recoverableLedgerId: null,
              grossEarnings: new Prisma.Decimal('500.0000'),
              totalDeductions: new Prisma.Decimal('0.0000'),
              advanceRecoveryTotal: new Prisma.Decimal('0.0000'),
              priorLedgerBalanceSnapshot: new Prisma.Decimal('0.0000'),
              newEarningsTotal: new Prisma.Decimal('500.0000'),
              newDeductionsTotal: new Prisma.Decimal('0.0000'),
              netSettlementAmount: new Prisma.Decimal('500.0000'),
              netPayableAmount: new Prisma.Decimal('500.0000'),
              settledPaidAmount: new Prisma.Decimal('500.0000'),
              recoverableInitialAmount: new Prisma.Decimal('0.0000'),
              recoverableCollectedAmount: new Prisma.Decimal('0.0000'),
              recoverableWrittenOffAmount: new Prisma.Decimal('0.0000'),
              recoverableRemainingAmount: new Prisma.Decimal('0.0000'),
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
      }) as any;

    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeTxWithLine(new Prisma.Decimal('50.0000')),
        COMPANY_A
      )
    ).rejects.toThrow(/must have null or zero excessAdvanceAmount/);

    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeTxWithLine(new Prisma.Decimal('0.0000')),
        COMPANY_A
      )
    ).resolves.toBeDefined();

    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        makeTxWithLine(null),
        COMPANY_A
      )
    ).resolves.toBeDefined();
  });

  it('Phase 5E-C2-C4 (H-01): enforces FINAL_SETTLEMENT permission parity on direct PaymentVoucher mutations and reads', async () => {
    // 1. Direct createPaymentVoucher with finalSettlementId denied when FINAL_SETTLEMENT:EDIT is revoked
    vi.spyOn(PermissionService, 'hasPermission').mockImplementation(
      async (_companyId, _role, module, action) => {
        if (module === 'FINAL_SETTLEMENT' && action === 'EDIT') return false;
        return true;
      }
    );

    await expect(
      PaymentVoucherService.createPaymentVoucher(creator, {
        voucherDate: '2026-03-25',
        category: 'SALARY_EMPLOYEE',
        paidToLedgerId: LEDGER_EMP_1,
        bankAccountId: BANK_ACC_USD,
        finalSettlementId: FS_1,
        amount: '250.00',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Unauthorized direct F&F payout create',
      })
    ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN_PERMISSION_DENIED' });

    // Create a valid F&F draft voucher while permitted
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    const pv = await FinalSettlementService.createPayout(creator, FS_1, {
      voucherDate: '2026-03-25',
      bankAccountId: BANK_ACC_USD,
      amount: '400.00',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Authorized F&F draft',
    });

    // 2. Direct updatePaymentVoucher on F&F voucher denied without FINAL_SETTLEMENT:EDIT
    vi.spyOn(PermissionService, 'hasPermission').mockImplementation(
      async (_companyId, _role, module, action) => {
        if (module === 'FINAL_SETTLEMENT' && action === 'EDIT') return false;
        return true;
      }
    );
    await expect(
      PaymentVoucherService.updatePaymentVoucher(creator, pv.id, { narration: 'Tampered draft' })
    ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN_PERMISSION_DENIED' });

    // 3. Direct approve / cancel / returnToDraft / post / reverse denied without FINAL_SETTLEMENT:APPROVE
    vi.spyOn(PermissionService, 'hasPermission').mockImplementation(
      async (_companyId, _role, module, action) => {
        if (module === 'FINAL_SETTLEMENT' && action === 'APPROVE') return false;
        return true;
      }
    );
    await expect(
      PaymentVoucherService.approvePaymentVoucher(approver, pv.id)
    ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN_PERMISSION_DENIED' });
    await expect(
      PaymentVoucherService.cancelPaymentVoucher(approver, pv.id, 'Cancel bypass attempt')
    ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN_PERMISSION_DENIED' });

    // Approve while permitted, then verify returnToDraft and post are blocked without FINAL_SETTLEMENT:APPROVE
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    await PaymentVoucherService.approvePaymentVoucher(approver, pv.id);

    vi.spyOn(PermissionService, 'hasPermission').mockImplementation(
      async (_companyId, _role, module, action) => {
        if (module === 'FINAL_SETTLEMENT' && action === 'APPROVE') return false;
        return true;
      }
    );
    await expect(
      PaymentVoucherService.returnToDraft(poster, pv.id, 'Return bypass attempt')
    ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN_PERMISSION_DENIED' });
    await expect(
      PaymentVoucherService.postPaymentVoucher(poster, pv.id)
    ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN_PERMISSION_DENIED' });

    // Post while permitted, then verify reverse is blocked without FINAL_SETTLEMENT:APPROVE
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    await PaymentVoucherService.postPaymentVoucher(poster, pv.id);

    vi.spyOn(PermissionService, 'hasPermission').mockImplementation(
      async (_companyId, _role, module, action) => {
        if (module === 'FINAL_SETTLEMENT' && action === 'APPROVE') return false;
        return true;
      }
    );
    await expect(
      PaymentVoucherService.reversePaymentVoucher(reverser, pv.id, 'Reverse bypass attempt')
    ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN_PERMISSION_DENIED' });

    // 4. Direct GET list/detail without FINAL_SETTLEMENT:VIEW
    vi.spyOn(PermissionService, 'hasPermission').mockImplementation(
      async (_companyId, _role, module, action) => {
        if (module === 'FINAL_SETTLEMENT' && action === 'VIEW') return false;
        return true;
      }
    );
    await expect(
      PaymentVoucherService.listPaymentVouchers(COMPANY_A, { finalSettlementId: FS_1 }, creator)
    ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN_PERMISSION_DENIED' });

    await expect(
      PaymentVoucherService.getPaymentVoucherById(COMPANY_A, pv.id, undefined, creator)
    ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN_PERMISSION_DENIED' });

    // Unfiltered list omits F&F-linked vouchers when FINAL_SETTLEMENT:VIEW is denied
    const filteredList = await PaymentVoucherService.listPaymentVouchers(COMPANY_A, {}, creator);
    expect(filteredList.some((v) => v.finalSettlementId === FS_1)).toBe(false);
  });

  it('Phase 5E-C2-C4 (H-01): applies branch scoping and financial redaction on direct PaymentVoucher GET list and detail for BRANCH_ADMIN', async () => {
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    const BRANCH_OTHER = '10101010-1010-4101-8101-101010101002';

    // Seed an in-branch F&F voucher (BRANCH_HQ) and an out-of-branch voucher (BRANCH_OTHER)
    const pvHq = await FinalSettlementService.createPayout(creator, FS_1, {
      voucherDate: '2026-03-25',
      bankAccountId: BANK_ACC_USD,
      amount: '400.00',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'HQ F&F payout',
    });
    harness.state.vouchers.set(pvHq.id, {
      ...harness.state.vouchers.get(pvHq.id),
      branchId: BRANCH_HQ,
    });
    harness.state.vouchers.set(PV_2, {
      id: PV_2,
      companyId: COMPANY_A,
      branchId: BRANCH_OTHER,
      voucherNumber: 'PV-2026-00099',
      voucherDate: new Date('2026-03-25'),
      category: 'SALARY_EMPLOYEE',
      paidToLedgerId: LEDGER_EMP_1,
      bankAccountId: BANK_ACC_USD,
      paymentFromLedgerId: LEDGER_BANK,
      finalSettlementId: null,
      currency: 'USD',
      amount: new Decimal('900.0000'),
      settlementAmount: null,
      excessAdvanceAmount: null,
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Other branch payout',
      status: 'DRAFT',
      createdByUserId: USER_1,
      lines: [],
      createdAt: new Date('2026-03-25T10:00:00.000Z'),
      updatedAt: new Date('2026-03-25T10:00:00.000Z'),
    });

    // List for BRANCH_ADMIN (allowed: [BRANCH_HQ]) returns only BRANCH_HQ and redacts financial fields
    const listForBranchAdmin = await PaymentVoucherService.listPaymentVouchers(
      COMPANY_A,
      {},
      branchAdmin
    );
    expect(listForBranchAdmin).toHaveLength(1);
    expect(listForBranchAdmin[0].id).toBe(pvHq.id);
    expect(listForBranchAdmin[0].financialRedacted).toBe(true);
    expect(listForBranchAdmin[0].amount).toBeNull();
    expect(listForBranchAdmin[0].paidToLedgerId).toBeNull();
    expect(listForBranchAdmin[0].paidToLedgerName).toBe('');
    expect(listForBranchAdmin[0].bankAccountId).toBeNull();
    expect(listForBranchAdmin[0].bankAccountName).toBe('');
    expect(listForBranchAdmin[0].paymentFromLedgerId).toBeNull();
    expect(listForBranchAdmin[0].paymentFromLedgerName).toBe('');
    expect(listForBranchAdmin[0].lines).toEqual([]);

    // Detail for BRANCH_ADMIN on in-branch voucher returns redacted financial fields
    const detailHq = await PaymentVoucherService.getPaymentVoucherById(
      COMPANY_A,
      pvHq.id,
      undefined,
      branchAdmin
    );
    expect(detailHq?.financialRedacted).toBe(true);
    expect(detailHq?.amount).toBeNull();
    expect(detailHq?.paymentFromLedgerId).toBeNull();
    expect(detailHq?.bankAccountId).toBeNull();

    // Detail for BRANCH_ADMIN on out-of-branch voucher is forbidden
    await expect(
      PaymentVoucherService.getPaymentVoucherById(COMPANY_A, PV_2, undefined, branchAdmin)
    ).rejects.toMatchObject({ statusCode: 403 });

    // Explicit branchId query for out-of-branch is forbidden
    await expect(
      PaymentVoucherService.listPaymentVouchers(COMPANY_A, { branchId: BRANCH_OTHER }, branchAdmin)
    ).rejects.toMatchObject({ statusCode: 403 });

    // ADMIN sees unredacted financials
    const detailAdmin = await PaymentVoucherService.getPaymentVoucherById(
      COMPANY_A,
      pvHq.id,
      undefined,
      creator
    );
    expect(detailAdmin?.financialRedacted).toBeUndefined();
    expect(detailAdmin?.amount).toBe('400.0000');
  });
});
