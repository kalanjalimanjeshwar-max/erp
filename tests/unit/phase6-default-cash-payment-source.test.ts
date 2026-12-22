import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CoaService } from '../../src/server/services/coa.service.js';
import { ContraService } from '../../src/server/services/contra.service.js';
import { ReceiptService } from '../../src/server/services/receipt.service.js';
import { PaymentVoucherService } from '../../src/server/services/payment-voucher.service.js';
import {
  JournalService,
  createTrustedInternalJournalContext,
} from '../../src/server/services/journal.service.js';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { DocumentExportService } from '../../src/server/services/document-export.service.js';
import { prisma } from '../../src/server/db/client.js';
import { executeInPgSavepoint } from '../../src/server/db/tx-safety.js';
import { previewStore, PREVIEW_DEFAULT_CASH_LEDGER_ID } from '../../src/client/services/previewStore.js';
import { generateVoucherDocxBuffer } from '../../src/shared/export/docx-builder.js';
import {
  buildPaymentVoucherSpreadsheetRows,
  generatePaymentVoucherXlsxBytes,
} from '../../src/shared/export/xlsx-builder.js';
import type {
  AuthUser,
  PaymentVoucherCategory,
  PaymentVoucherItem,
} from '../../src/shared/types.js';

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const CREATOR_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const APPROVER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const BANK_ACC_MAPPED_ID = '33333333-3333-4333-8333-333333333331';
const BANK_GL_ID = '44444444-4444-4444-8444-444444444401';
const DEFAULT_CASH_ID = '44444444-4444-4444-8444-444444444405';
const CASH_IN_HAND_ID = '44444444-4444-4444-8444-444444444406';
const INACTIVE_CASH_ID = '44444444-4444-4444-8444-444444444407';
const COMPANY_B_CASH_ID = '44444444-4444-4444-8444-444444444408';

const EMP_PAYABLE_ID = '44444444-4444-4444-8444-444444444410';
const EMP_ADVANCE_ID = '44444444-4444-4444-8444-444444444412';
const SUPPLIER_PAYABLE_ID = '44444444-4444-4444-8444-444444444413';
const VENDOR_ADVANCE_ID = '44444444-4444-4444-8444-444444444414';
const PURCHASE_DIRECT_ID = '44444444-4444-4444-8444-444444444416';
const OPERATING_EXPENSE_ID = '44444444-4444-4444-8444-444444444417';
const OTHER_PAYABLE_ID = '44444444-4444-4444-8444-444444444418';
const CUSTOMER_AR_ID = '44444444-4444-4444-8444-444444444422';

const FISCAL_PERIOD_ID = '66666666-6666-4666-8666-666666666601';
const JOURNAL_ID = '77777777-7777-4777-8777-777777777701';
const REV_JOURNAL_ID = '77777777-7777-4777-8777-777777777702';

const creatorUser: AuthUser = {
  id: CREATOR_ID,
  userId: CREATOR_ID,
  companyId: COMPANY_A,
  email: 'maker@company.test',
  fullName: 'Maker Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
};

const approverUser: AuthUser = {
  id: APPROVER_ID,
  userId: APPROVER_ID,
  companyId: COMPANY_A,
  email: 'checker@company.test',
  fullName: 'Checker Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
};

describe('Phase 6 — Default Cash Ledger & Cash/Bank Payment Source Implementation', () => {
  // =========================================================================
  // 1. Default Cash Ledger provisioning (idempotency, multi-company, guardrails)
  // =========================================================================
  describe('1. CoaService.ensureDefaultCashLedger & COA guardrails', () => {
    let groups: any[];
    let ledgers: any[];
    let settings: Map<string, string>;
    let seqCounter: number;

    const settingKey = (companyId: string, key: string) => `${companyId}::${key}`;

    function buildTxMock() {
      const tx: any = {
        $queryRaw: vi.fn(async () => [{ id: 'locked' }]),
        $executeRawUnsafe: vi.fn(async () => 0),
        company: {
          findUnique: vi.fn(async ({ where }: any) => ({
            id: where.id,
            currency: where.id === COMPANY_B ? 'EUR' : 'USD',
          })),
        },
        companySetting: {
          findUnique: vi.fn(async ({ where }: any) => {
            const k = settingKey(where.companyId_key.companyId, where.companyId_key.key);
            const val = settings.get(k);
            return val !== undefined ? { companyId: where.companyId_key.companyId, key: where.companyId_key.key, value: val } : null;
          }),
          upsert: vi.fn(async ({ where, create, update }: any) => {
            const k = settingKey(where.companyId_key.companyId, where.companyId_key.key);
            const val = settings.has(k) ? update.value : create.value;
            settings.set(k, val);
            return { companyId: where.companyId_key.companyId, key: where.companyId_key.key, value: val };
          }),
        },
        accountGroup: {
          findFirst: vi.fn(async ({ where }: any) =>
            groups.find(
              (g) =>
                g.companyId === where.companyId &&
                g.rootType === where.rootType &&
                (!where.name || g.name.toLowerCase() === where.name.equals?.toLowerCase())
            ) || null
          ),
          findMany: vi.fn(async ({ where }: any) =>
            groups.filter((g) => g.companyId === where.companyId && (!where.rootType || g.rootType === where.rootType))
          ),
          create: vi.fn(async ({ data }: any) => {
            const created = { id: `grp-${++seqCounter}`, ...data };
            groups.push(created);
            return created;
          }),
        },
        accountLedger: {
          findFirst: vi.fn(async ({ where }: any) => {
            return (
              ledgers.find((l) => {
                if (where.companyId && l.companyId !== where.companyId) return false;
                if (where.id && l.id !== where.id) return false;
                if (where.name?.equals && l.name.toLowerCase() !== where.name.equals.toLowerCase()) return false;
                if (where.group?.rootType && l.group?.rootType !== where.group.rootType) return false;
                return true;
              }) || null
            );
          }),
          findMany: vi.fn(async ({ where }: any) =>
            ledgers.filter((l) => l.companyId === where.companyId)
          ),
          create: vi.fn(async ({ data }: any) => {
            if (
              ledgers.some(
                (l) =>
                  l.companyId === data.companyId &&
                  (l.name.toLowerCase() === data.name.toLowerCase() || l.code === data.code)
              )
            ) {
              const err: any = new Error('Unique constraint failed');
              err.code = 'P2002';
              throw err;
            }
            const group = groups.find((g) => g.id === data.groupId) || { id: data.groupId, name: 'Current Assets', rootType: 'ASSET' };
            const created = {
              id: `44444444-4444-4444-8444-0000000000${String(++seqCounter).padStart(2, '0')}`,
              ...data,
              isActive: data.isActive ?? true,
              paymentClassification: data.paymentClassification ?? null,
              group,
            };
            ledgers.push(created);
            return created;
          }),
        },
      };
      return tx;
    }

    beforeEach(() => {
      vi.restoreAllMocks();
      seqCounter = 10;
      settings = new Map();
      groups = [
        { id: 'grp-a-assets', companyId: COMPANY_A, code: '1000', name: 'Current Assets', rootType: 'ASSET' },
        { id: 'grp-b-assets', companyId: COMPANY_B, code: '1000', name: 'Current Assets', rootType: 'ASSET' },
      ];
      ledgers = [
        // Existing historical ledger [1001] Cash in Hand must remain untouched
        {
          id: CASH_IN_HAND_ID,
          companyId: COMPANY_A,
          groupId: 'grp-a-assets',
          code: '1001',
          name: 'Cash in Hand',
          currency: 'USD',
          isActive: true,
          openingBalance: '1500.0000',
          openingBalanceType: 'DEBIT',
          paymentClassification: null,
          group: groups[0],
        },
      ];
    });

    it('creates an active ASSET ledger named "Cash", stores DEFAULT_CASH_LEDGER_ID in CompanySetting, preserves Cash in Hand, and is strictly idempotent', async () => {
      const tx = buildTxMock();

      const first = await CoaService.ensureDefaultCashLedger(COMPANY_A, tx);
      expect(first).not.toBeNull();
      expect(first!.name).toBe('Cash');
      expect(first!.created).toBe(true);
      expect(first!.code).not.toBe('1001'); // Must not collide with existing Cash in Hand
      const createdRecord = ledgers.find((l) => l.id === first!.id);
      expect(createdRecord?.group?.rootType).toBe('ASSET');
      expect(createdRecord?.isActive).toBe(true);
      expect(createdRecord?.paymentClassification).toBeNull();
      expect(settings.get(settingKey(COMPANY_A, CoaService.DEFAULT_CASH_LEDGER_SETTING_KEY))).toBe(first!.id);

      // Existing Cash in Hand ledger is completely preserved
      const cashInHand = ledgers.find((l) => l.id === CASH_IN_HAND_ID);
      expect(cashInHand?.name).toBe('Cash in Hand');
      expect(cashInHand?.openingBalance).toBe('1500.0000');

      // Calling repeatedly returns the exact same ledger without creating duplicates
      const second = await CoaService.ensureDefaultCashLedger(COMPANY_A, tx);
      expect(second!.id).toBe(first!.id);
      expect(second!.created).toBe(false);
      const cashCountA = ledgers.filter((l) => l.companyId === COMPANY_A && l.name === 'Cash').length;
      expect(cashCountA).toBe(1);
    });

    it('enforces multi-company isolation by provisioning distinct Default Cash Ledgers per company', async () => {
      const tx = buildTxMock();

      const cashA = await CoaService.ensureDefaultCashLedger(COMPANY_A, tx);
      const cashB = await CoaService.ensureDefaultCashLedger(COMPANY_B, tx);

      const recA = ledgers.find((l) => l.id === cashA!.id);
      const recB = ledgers.find((l) => l.id === cashB!.id);
      expect(recA?.companyId).toBe(COMPANY_A);
      expect(recB?.companyId).toBe(COMPANY_B);
      expect(cashA!.id).not.toBe(cashB!.id);
      expect(cashB!.currency).toBe('EUR');
      expect(settings.get(settingKey(COMPANY_A, CoaService.DEFAULT_CASH_LEDGER_SETTING_KEY))).toBe(cashA!.id);
      expect(settings.get(settingKey(COMPANY_B, CoaService.DEFAULT_CASH_LEDGER_SETTING_KEY))).toBe(cashB!.id);
    });

    it('blocks assigning paymentClassification to the company Default Cash Ledger via COA guardrails', async () => {
      const txGuard: any = {
        accountLedger: {
          findUnique: vi.fn(async () => ({
            id: DEFAULT_CASH_ID,
            companyId: COMPANY_A,
            code: '1005',
            name: 'Cash',
            isActive: true,
            paymentClassification: null,
            group: { name: 'Current Assets', rootType: 'ASSET' },
          })),
        },
        companySetting: {
          findUnique: vi.fn(async ({ where }: any) => {
            if (where.companyId_key.key === CoaService.DEFAULT_CASH_LEDGER_SETTING_KEY) {
              return { value: DEFAULT_CASH_ID };
            }
            return null;
          }),
        },
        companyBankAccount: { findFirst: vi.fn(async () => null) },
        customer: { findFirst: vi.fn(async () => null) },
        employee: { findFirst: vi.fn(async () => null) },
        payslip: { findMany: vi.fn(async () => []) },
        journalLine: { findMany: vi.fn(async () => []) },
      };
      (prisma as any).$transaction = vi.fn(async (cb: any) => cb(txGuard));
      (prisma as any).accountLedger = txGuard.accountLedger;
      (prisma as any).companySetting = txGuard.companySetting;
      (prisma as any).companyBankAccount = txGuard.companyBankAccount;
      (prisma as any).customer = txGuard.customer;
      (prisma as any).employee = txGuard.employee;
      (prisma as any).payslip = txGuard.payslip;
      (prisma as any).journalLine = txGuard.journalLine;

      await expect(
        CoaService.updateLedger(creatorUser, DEFAULT_CASH_ID, {
          paymentClassification: 'OTHER_PAYMENT_ELIGIBLE',
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'DEFAULT_CASH_LEDGER_CLASSIFICATION_FORBIDDEN',
      });
    });

    it('runs non-tx ensureDefaultCashLedger inside prisma.$transaction with pg_advisory_xact_lock (never issuing SAVEPOINT outside PG transaction blocks / 25P01) and surfaces Cash in COA & Payment Voucher', async () => {
      const savepointCallsInTx: string[] = [];
      const advisoryLockCalls: unknown[] = [];

      const createStrictPgTx = () => {
        const tx = buildTxMock();
        tx.$executeRaw = vi.fn(async (...args: unknown[]) => {
          advisoryLockCalls.push(args);
          return 1;
        });
        tx.$executeRawUnsafe = vi.fn(async (sql: string) => {
          savepointCallsInTx.push(sql);
          return 0;
        });
        tx.accountGroup.count = vi.fn(async ({ where }: any) =>
          groups.filter((g) => g.companyId === where.companyId).length
        );
        tx.companyBankAccount = {
          findFirst: vi.fn(async () => null),
          findMany: vi.fn(async () => []),
        };
        tx.customer = {
          findFirst: vi.fn(async () => null),
          findMany: vi.fn(async () => []),
        };
        return tx;
      };

      // Simulate real PostgreSQL 16: issuing SAVEPOINT on top-level prisma (outside $transaction)
      // ALWAYS fails with SQLSTATE 25P01 ("SAVEPOINT can only be used in transaction blocks").
      const topLevelMock = buildTxMock();
      const pg25p01Error = () => {
        const err: any = new Error('SAVEPOINT can only be used in transaction blocks');
        err.code = 'P2010';
        err.meta = { code: '25P01', message: 'SAVEPOINT can only be used in transaction blocks' };
        return err;
      };

      const originalProps = {
        $transaction: (prisma as any).$transaction,
        $connect: (prisma as any).$connect,
        $executeRawUnsafe: (prisma as any).$executeRawUnsafe,
        $executeRaw: (prisma as any).$executeRaw,
        company: (prisma as any).company,
        companySetting: (prisma as any).companySetting,
        accountGroup: (prisma as any).accountGroup,
        accountLedger: (prisma as any).accountLedger,
        companyBankAccount: (prisma as any).companyBankAccount,
        customer: (prisma as any).customer,
        fiscalPeriod: (prisma as any).fiscalPeriod,
        journalLine: (prisma as any).journalLine,
      };

      let transactionCount = 0;
      try {
        (prisma as any).$transaction = vi.fn(async (cb: any) => {
          transactionCount += 1;
          return cb(createStrictPgTx());
        });
        (prisma as any).$connect = vi.fn(async () => undefined);
        (prisma as any).$executeRawUnsafe = vi.fn(async (sql: string) => {
          if (/^\s*(SAVEPOINT|ROLLBACK\s+TO\s+SAVEPOINT|RELEASE\s+SAVEPOINT)/i.test(sql)) {
            throw pg25p01Error();
          }
          return 0;
        });
        (prisma as any).company = topLevelMock.company;
        (prisma as any).companySetting = topLevelMock.companySetting;
        (prisma as any).accountGroup = {
          ...topLevelMock.accountGroup,
          count: vi.fn(async ({ where }: any) =>
            groups.filter((g) => g.companyId === where.companyId).length
          ),
        };
        (prisma as any).accountLedger = {
          ...topLevelMock.accountLedger,
          findMany: vi.fn(async ({ where }: any) =>
            ledgers
              .filter((l) => {
                if (where?.companyId && l.companyId !== where.companyId) return false;
                if (where?.isActive !== undefined && l.isActive !== where.isActive) return false;
                if (where?.group?.rootType && l.group?.rootType !== where.group.rootType) return false;
                return true;
              })
              .map((l) => ({
                ...l,
                createdAt: l.createdAt instanceof Date ? l.createdAt : new Date('2026-12-22T00:00:00Z'),
              }))
          ),
        };
        (prisma as any).companyBankAccount = {
          findFirst: vi.fn(async () => null),
          findMany: vi.fn(async () => []),
        };
        (prisma as any).customer = {
          findFirst: vi.fn(async () => null),
          findMany: vi.fn(async () => []),
        };
        (prisma as any).fiscalPeriod = { count: vi.fn(async () => 0) };
        (prisma as any).journalLine = { groupBy: vi.fn(async () => []) };

        // 1. Chart of Accounts listLedgers (calls ensureDefaultCashLedger WITHOUT txClient)
        const coaLedgers = await CoaService.listLedgers(COMPANY_A);
        const createdCash = coaLedgers.find((l) => l.name === 'Cash');
        expect(createdCash).toBeDefined();
        expect(createdCash!.rootType).toBe('ASSET');
        expect(createdCash!.isActive).toBe(true);
        expect(createdCash!.openingBalance).toBe('0.0000');
        expect(createdCash!.paymentClassification).toBeNull();
        expect(settings.get(settingKey(COMPANY_A, CoaService.DEFAULT_CASH_LEDGER_SETTING_KEY))).toBe(
          createdCash!.id
        );
        expect(transactionCount).toBeGreaterThanOrEqual(1);
        expect(advisoryLockCalls.length).toBeGreaterThanOrEqual(1);
        expect(savepointCallsInTx.some((sql) => sql.startsWith('SAVEPOINT sp_coa_default_cash_'))).toBe(
          true
        );

        // 2. ContraService / Payment Voucher Cash dropdown includes Default Cash first
        const contraEligible = await ContraService.getEligibleLedgers(COMPANY_A);
        expect(contraEligible.defaultCashLedgerId).toBe(createdCash!.id);
        expect(contraEligible.cashLedgers.length).toBe(2); // Cash + preserved Cash in Hand
        expect(contraEligible.cashLedgers[0].id).toBe(createdCash!.id);
        expect(contraEligible.cashLedgers[0].isDefaultCash).toBe(true);
        expect(contraEligible.cashLedgers.some((c) => c.id === CASH_IN_HAND_ID)).toBe(true);
      } finally {
        Object.assign(prisma as any, originalProps);
      }
    });

    it('is concurrency-safe across parallel non-tx ensureDefaultCashLedger calls and never creates duplicate Cash ledgers', async () => {
      const topLevelMock = buildTxMock();
      const originalProps = {
        $transaction: (prisma as any).$transaction,
        company: (prisma as any).company,
        companySetting: (prisma as any).companySetting,
        accountGroup: (prisma as any).accountGroup,
        accountLedger: (prisma as any).accountLedger,
        companyBankAccount: (prisma as any).companyBankAccount,
        customer: (prisma as any).customer,
      };

      try {
        (prisma as any).$transaction = vi.fn(async (cb: any) => {
          const tx = buildTxMock();
          tx.accountGroup.count = vi.fn(async ({ where }: any) =>
            groups.filter((g) => g.companyId === where.companyId).length
          );
          return cb(tx);
        });
        (prisma as any).company = topLevelMock.company;
        (prisma as any).companySetting = topLevelMock.companySetting;
        (prisma as any).accountGroup = {
          ...topLevelMock.accountGroup,
          count: vi.fn(async ({ where }: any) =>
            groups.filter((g) => g.companyId === where.companyId).length
          ),
        };
        (prisma as any).accountLedger = topLevelMock.accountLedger;
        (prisma as any).companyBankAccount = { findFirst: vi.fn(async () => null) };
        (prisma as any).customer = { findFirst: vi.fn(async () => null) };

        const results = await Promise.all([
          CoaService.ensureDefaultCashLedger(COMPANY_A),
          CoaService.ensureDefaultCashLedger(COMPANY_A),
          CoaService.ensureDefaultCashLedger(COMPANY_A),
          CoaService.ensureDefaultCashLedger(COMPANY_A),
          CoaService.ensureDefaultCashLedger(COMPANY_A),
        ]);

        const ids = new Set(results.map((r) => r?.id));
        expect(ids.size).toBe(1);
        const createdCount = results.filter((r) => r?.created === true).length;
        expect(createdCount).toBe(1);
        expect(ledgers.filter((l) => l.companyId === COMPANY_A && l.name === 'Cash')).toHaveLength(1);
      } finally {
        Object.assign(prisma as any, originalProps);
      }
    });

    it('skips restricted ASSET group names like "Cash & Deposits" so provisioned Cash ledger is never filtered out as OTHER_ASSET', async () => {
      groups = [
        { id: 'grp-cash-deposits', companyId: COMPANY_A, code: '1010', name: 'Cash & Deposits', rootType: 'ASSET' },
        { id: 'grp-root-assets', companyId: COMPANY_A, code: '1000', name: 'Assets', rootType: 'ASSET' },
      ];
      const tx = buildTxMock();

      const created = await CoaService.ensureDefaultCashLedger(COMPANY_A, tx);
      expect(created).not.toBeNull();
      expect(created!.groupId).toBe('grp-root-assets');
      expect(created!.groupName).toBe('Assets');
      expect(
        ContraService.classifyAccountType(created!.name, created!.groupName, {
          isMappedActiveBank: false,
          paymentClassification: null,
          isCustomerReceivable: false,
        })
      ).toBe('CASH');
    });

    it('recovers cleanly from PostgreSQL 25P01 in executeInPgSavepoint while still executing SAVEPOINT on Proxy(prisma) transaction doubles', async () => {
      const executeRawUnsafe25p01 = vi.fn(async () => {
        const err: any = new Error('SAVEPOINT can only be used in transaction blocks');
        err.code = 'P2010';
        err.meta = { code: '25P01' };
        throw err;
      });
      const fakeAutocommitClient = {
        $transaction: vi.fn(),
        $executeRawUnsafe: executeRawUnsafe25p01,
      };

      const fallbackOutcome = await executeInPgSavepoint(
        fakeAutocommitClient,
        'sp_top_level_guard',
        async () => 'ok'
      );
      expect(fallbackOutcome.ok).toBe(true);
      expect(fallbackOutcome.value).toBe('ok');
      expect(executeRawUnsafe25p01).toHaveBeenCalledTimes(1);

      const proxySql: string[] = [];
      const proxyTxDouble = {
        $transaction: vi.fn(),
        $executeRawUnsafe: vi.fn(async (sql: string) => {
          proxySql.push(sql);
          return 0;
        }),
      };
      const proxyOutcome = await executeInPgSavepoint(
        proxyTxDouble,
        'sp_proxy_tx_guard',
        async () => 'proxy-ok'
      );
      expect(proxyOutcome.ok).toBe(true);
      expect(proxyOutcome.value).toBe('proxy-ok');
      expect(proxySql).toEqual([
        'SAVEPOINT sp_proxy_tx_guard',
        'RELEASE SAVEPOINT sp_proxy_tx_guard',
      ]);
    });
  });

  // =========================================================================
  // 2. ContraService / ReceiptService / PaymentVoucherService eligible ledgers
  // =========================================================================
  describe('2. Cash/Bank ledger eligibility & ordering across Contra, Receipt, and Payment Voucher', () => {
    beforeEach(() => {
      vi.restoreAllMocks();
    });

    it('tags Default Cash Ledger first in ContraService.getEligibleLedgers and propagates to ReceiptService.getEligibleReceivingLedgers without duplicates', async () => {
      vi.spyOn(CoaService, 'ensureDefaultCashLedger').mockResolvedValue({
        id: DEFAULT_CASH_ID,
        companyId: COMPANY_A,
        groupId: 'grp-asset',
        code: '1005',
        name: 'Cash',
        currency: 'USD',
        isActive: true,
        openingBalance: '0.0000',
        openingBalanceType: 'DEBIT',
        paymentClassification: null,
        group: { name: 'Current Assets', rootType: 'ASSET' },
      } as any);

      (prisma as any).accountLedger = {
        findMany: vi.fn(async () => [
          {
            id: CASH_IN_HAND_ID,
            companyId: COMPANY_A,
            groupId: 'grp-asset',
            code: '1001',
            name: 'Cash in Hand',
            currency: 'USD',
            isActive: true,
            paymentClassification: null,
            group: { id: 'grp-asset', name: 'Current Assets', rootType: 'ASSET' },
          },
          {
            id: DEFAULT_CASH_ID,
            companyId: COMPANY_A,
            groupId: 'grp-asset',
            code: '1005',
            name: 'Cash',
            currency: 'USD',
            isActive: true,
            paymentClassification: null,
            group: { id: 'grp-asset', name: 'Current Assets', rootType: 'ASSET' },
          },
          {
            id: BANK_GL_ID,
            companyId: COMPANY_A,
            groupId: 'grp-bank',
            code: '1010',
            name: 'HDFC Main Bank',
            currency: 'USD',
            isActive: true,
            paymentClassification: null,
            group: { id: 'grp-bank', name: 'Bank Accounts', rootType: 'ASSET' },
          },
        ]),
      };
      (prisma as any).companyBankAccount = {
        findMany: vi.fn(async () => [
          {
            id: BANK_ACC_MAPPED_ID,
            ledgerId: BANK_GL_ID,
            bankName: 'HDFC Operating',
            accountHolderName: 'CoreERP Inc',
            accountType: 'CURRENT',
          },
        ]),
      };
      (prisma as any).customer = { findMany: vi.fn(async () => []) };
      (prisma as any).employee = { findMany: vi.fn(async () => []) };
      (prisma as any).payslip = { findMany: vi.fn(async () => []) };
      (prisma as any).journalLine = { findMany: vi.fn(async () => []) };
      (prisma as any).companySetting = {
        findMany: vi.fn(async () => []),
        findUnique: vi.fn(async () => null),
      };

      const contraRes = await ContraService.getEligibleLedgers(COMPANY_A);
      expect(contraRes.defaultCashLedgerId).toBe(DEFAULT_CASH_ID);
      expect(contraRes.cashLedgers.map((l) => l.id)).toEqual([DEFAULT_CASH_ID, CASH_IN_HAND_ID]);
      expect(contraRes.cashLedgers[0].isDefaultCash).toBe(true);
      expect(Boolean(contraRes.cashLedgers[1].isDefaultCash)).toBe(false);
      expect(contraRes.bankLedgers.map((l) => l.id)).toEqual([BANK_GL_ID]);
      // No duplicate IDs across combined list
      expect(new Set(contraRes.ledgers.map((l) => l.id)).size).toBe(contraRes.ledgers.length);

      // ReceiptService delegates to ContraService so Deposited To dropdown automatically gets Default Cash Ledger first
      const receiptRes = await ReceiptService.getEligibleReceivingLedgers(COMPANY_A);
      expect(receiptRes.defaultCashLedgerId).toBe(DEFAULT_CASH_ID);
      expect(receiptRes.cashLedgers[0].id).toBe(DEFAULT_CASH_ID);
      expect(receiptRes.cashLedgers[0].name).toBe('Cash');
    });
  });

  // =========================================================================
  // 3. Payment Voucher Cash & Bank Payment Source Lifecycle & Guardrails
  // =========================================================================
  describe('3. PaymentVoucherService — Cash & Bank Payment Sources across all 6 categories', () => {
    let catalog: any[];
    let ledgerById: Map<string, any>;
    let bankAccountsById: Map<string, any>;
    let payableCreditsByLedgerId: Map<string, { debit: string; credit: string }>;
    let voucherStore: Map<string, any>;
    let rawLockQueries: string[];
    let txMock: any;
    let nextVoucherNum: number;

    beforeEach(() => {
      vi.restoreAllMocks();
      rawLockQueries = [];
      nextVoucherNum = 1;
      voucherStore = new Map();

      catalog = [
        {
          id: DEFAULT_CASH_ID,
          companyId: COMPANY_A,
          groupId: 'grp-asset',
          code: '1005',
          name: 'Cash',
          currency: 'USD',
          isActive: true,
          openingBalance: '50000.0000',
          openingBalanceType: 'DEBIT',
          employeeId: null,
          paymentClassification: null,
          group: { name: 'Current Assets', rootType: 'ASSET' },
          companyBankAccounts: [],
        },
        {
          id: CASH_IN_HAND_ID,
          companyId: COMPANY_A,
          groupId: 'grp-asset',
          code: '1001',
          name: 'Cash in Hand',
          currency: 'USD',
          isActive: true,
          openingBalance: '10000.0000',
          openingBalanceType: 'DEBIT',
          employeeId: null,
          paymentClassification: null,
          group: { name: 'Current Assets', rootType: 'ASSET' },
          companyBankAccounts: [],
        },
        {
          id: INACTIVE_CASH_ID,
          companyId: COMPANY_A,
          groupId: 'grp-asset',
          code: '1009',
          name: 'Closed Petty Cash',
          currency: 'USD',
          isActive: false,
          openingBalance: '0.0000',
          openingBalanceType: 'DEBIT',
          employeeId: null,
          paymentClassification: null,
          group: { name: 'Current Assets', rootType: 'ASSET' },
          companyBankAccounts: [],
        },
        {
          id: COMPANY_B_CASH_ID,
          companyId: COMPANY_B,
          groupId: 'grp-b-asset',
          code: '1005',
          name: 'Cash',
          currency: 'USD',
          isActive: true,
          openingBalance: '0.0000',
          openingBalanceType: 'DEBIT',
          employeeId: null,
          paymentClassification: null,
          group: { name: 'Current Assets', rootType: 'ASSET' },
          companyBankAccounts: [],
        },
        {
          id: BANK_GL_ID,
          companyId: COMPANY_A,
          groupId: 'grp-asset',
          code: '1010',
          name: 'HDFC Main GL',
          currency: 'USD',
          isActive: true,
          openingBalance: '100000.0000',
          openingBalanceType: 'DEBIT',
          employeeId: null,
          paymentClassification: null,
          group: { name: 'Bank Accounts', rootType: 'ASSET' },
          companyBankAccounts: [{ id: BANK_ACC_MAPPED_ID, bankName: 'HDFC Operating', isActive: true }],
        },
        {
          id: EMP_PAYABLE_ID,
          companyId: COMPANY_A,
          groupId: 'grp-liab',
          code: '2101',
          name: 'Alice Employee Main Ledger',
          currency: 'USD',
          isActive: true,
          openingBalance: '0.0000',
          openingBalanceType: 'CREDIT',
          employeeId: 'emp-1',
          employee: { id: 'emp-1', companyId: COMPANY_A, ledgerId: EMP_PAYABLE_ID },
          paymentClassification: 'EMPLOYEE_PAYABLE',
          group: { name: 'Employee Payables', rootType: 'LIABILITY' },
        },
        {
          id: EMP_ADVANCE_ID,
          companyId: COMPANY_A,
          groupId: 'grp-asset',
          code: '1201',
          name: 'Staff Advance Asset',
          currency: 'USD',
          isActive: true,
          openingBalance: '0.0000',
          openingBalanceType: 'DEBIT',
          employeeId: null,
          paymentClassification: 'EMPLOYEE_ADVANCE',
          group: { name: 'Current Assets', rootType: 'ASSET' },
        },
        {
          id: SUPPLIER_PAYABLE_ID,
          companyId: COMPANY_A,
          groupId: 'grp-liab',
          code: '2201',
          name: 'Acme Supplies Creditor',
          currency: 'USD',
          isActive: true,
          openingBalance: '0.0000',
          openingBalanceType: 'CREDIT',
          employeeId: null,
          paymentClassification: 'SUPPLIER_PAYABLE',
          group: { name: 'Accounts Payable', rootType: 'LIABILITY' },
        },
        {
          id: VENDOR_ADVANCE_ID,
          companyId: COMPANY_A,
          groupId: 'grp-asset',
          code: '1205',
          name: 'Vendor Prepayments',
          currency: 'USD',
          isActive: true,
          openingBalance: '0.0000',
          openingBalanceType: 'DEBIT',
          employeeId: null,
          paymentClassification: 'VENDOR_ADVANCE',
          group: { name: 'Advances & Prepayments', rootType: 'ASSET' },
        },
        {
          id: PURCHASE_DIRECT_ID,
          companyId: COMPANY_A,
          groupId: 'grp-exp',
          code: '5105',
          name: 'Direct Consumables Purchase',
          currency: 'USD',
          isActive: true,
          openingBalance: '0.0000',
          openingBalanceType: 'DEBIT',
          employeeId: null,
          paymentClassification: 'PURCHASE_DIRECT',
          group: { name: 'Direct Costs', rootType: 'EXPENSE' },
        },
        {
          id: OPERATING_EXPENSE_ID,
          companyId: COMPANY_A,
          groupId: 'grp-exp',
          code: '5201',
          name: 'Office Utilities Expense',
          currency: 'USD',
          isActive: true,
          openingBalance: '0.0000',
          openingBalanceType: 'DEBIT',
          employeeId: null,
          paymentClassification: 'OPERATING_EXPENSE',
          group: { name: 'Operating Expenses', rootType: 'EXPENSE' },
        },
        {
          id: OTHER_PAYABLE_ID,
          companyId: COMPANY_A,
          groupId: 'grp-liab',
          code: '2301',
          name: 'Statutory Tax Payable',
          currency: 'USD',
          isActive: true,
          openingBalance: '0.0000',
          openingBalanceType: 'CREDIT',
          employeeId: null,
          paymentClassification: 'OTHER_PAYABLE',
          group: { name: 'Statutory Liabilities', rootType: 'LIABILITY' },
        },
        {
          id: CUSTOMER_AR_ID,
          companyId: COMPANY_A,
          groupId: 'grp-asset',
          code: '1101',
          name: 'Customer AR Control',
          currency: 'USD',
          isActive: true,
          openingBalance: '0.0000',
          openingBalanceType: 'DEBIT',
          employeeId: null,
          paymentClassification: null,
          group: { name: 'Accounts Receivable', rootType: 'ASSET' },
        },
      ];
      ledgerById = new Map(catalog.map((l) => [l.id, l]));

      bankAccountsById = new Map([
        [
          BANK_ACC_MAPPED_ID,
          {
            id: BANK_ACC_MAPPED_ID,
            companyId: COMPANY_A,
            bankName: 'HDFC Operating',
            accountHolderName: 'CoreERP Inc',
            accountNumber: '****7890',
            accountType: 'CURRENT',
            currency: 'USD',
            isDefault: true,
            isActive: true,
            ledgerId: BANK_GL_ID,
            ledger: ledgerById.get(BANK_GL_ID),
          },
        ],
      ]);

      payableCreditsByLedgerId = new Map([
        [EMP_PAYABLE_ID, { debit: '0.0000', credit: '5000.0000' }],
        [SUPPLIER_PAYABLE_ID, { debit: '0.0000', credit: '3000.0000' }],
        [OTHER_PAYABLE_ID, { debit: '0.0000', credit: '1500.0000' }],
      ]);

      vi.spyOn(CoaService, 'ensureDefaultCashLedger').mockResolvedValue(ledgerById.get(DEFAULT_CASH_ID));
      vi.spyOn(CoaService, 'getDefaultCashLedgerId').mockResolvedValue(DEFAULT_CASH_ID);
      vi.spyOn(JournalService, 'validateFiscalPeriodForDate').mockResolvedValue({
        id: FISCAL_PERIOD_ID,
        name: 'FY 2026',
        status: 'OPEN',
      } as any);
      vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockImplementation(async () => {
        const seq = nextVoucherNum++;
        return {
          formattedNumber: `PV-2026-${String(seq).padStart(5, '0')}`,
          sequenceNumber: seq,
          prefix: 'PV',
          year: 2026,
          paddingZeros: 5,
        } as any;
      });
      vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);

      txMock = {
        $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
          rawLockQueries.push(strings.join('?'));
          return [{ id: 'locked' }];
        }),
        companySetting: {
          findMany: vi.fn(async () => [
            { key: CoaService.DEFAULT_CASH_LEDGER_SETTING_KEY, value: DEFAULT_CASH_ID },
          ]),
          findUnique: vi.fn(async ({ where }: any) => {
            if (where.companyId_key?.key === CoaService.DEFAULT_CASH_LEDGER_SETTING_KEY) {
              return { value: DEFAULT_CASH_ID };
            }
            return null;
          }),
        },
        companyBankAccount: {
          findMany: vi.fn(async ({ where }: any) => {
            const list = Array.from(bankAccountsById.values()).filter(
              (a) =>
                a.companyId === where.companyId &&
                (where.isActive === undefined || a.isActive === where.isActive) &&
                (!where.ledgerId?.not || a.ledgerId !== null)
            );
            return list;
          }),
          findFirst: vi.fn(async ({ where }: any) => {
            if (where.id) {
              const acc = bankAccountsById.get(where.id);
              return acc && acc.companyId === where.companyId ? acc : null;
            }
            if (where.ledgerId) {
              for (const acc of bankAccountsById.values()) {
                if (acc.companyId === where.companyId && acc.ledgerId === where.ledgerId) return acc;
              }
            }
            return null;
          }),
        },
        customer: {
          findMany: vi.fn(async () => [{ receivableLedgerId: CUSTOMER_AR_ID }]),
        },
        employee: {
          findFirst: vi.fn(async () => null),
          findMany: vi.fn(async () => [{ ledgerId: EMP_PAYABLE_ID }]),
        },
        accountLedger: {
          findMany: vi.fn(async ({ where }: any) =>
            catalog.filter(
              (l) =>
                l.companyId === where.companyId &&
                (where.isActive === undefined || l.isActive === where.isActive)
            )
          ),
          findFirst: vi.fn(async ({ where }: any) => {
            const l = ledgerById.get(where.id);
            return l && l.companyId === where.companyId ? l : null;
          }),
        },
        journalLine: {
          aggregate: vi.fn(async ({ where }: any) => ({
            _sum: payableCreditsByLedgerId.get(where.ledgerId) || { debit: '0.0000', credit: '0.0000' },
          })),
          groupBy: vi.fn(async ({ where }: any) =>
            (where.ledgerId?.in || []).map((id: string) => ({
              ledgerId: id,
              _sum: payableCreditsByLedgerId.get(id) || { debit: '0.0000', credit: '0.0000' },
            }))
          ),
        },
        expenseClaim: {
          aggregate: vi.fn(async () => ({ _sum: { totalAmount: null }, _count: { _all: 0 } })),
          groupBy: vi.fn(async () => []),
          findMany: vi.fn(async () => []),
        },
        payslip: {
          findMany: vi.fn(async () => []),
        },
        paymentVoucherLine: {
          deleteMany: vi.fn(async () => ({ count: 0 })),
          createMany: vi.fn(async () => ({ count: 0 })),
        },
        paymentVoucher: {
          findMany: vi.fn(async () => Array.from(voucherStore.values())),
          findFirst: vi.fn(async ({ where }: any) => {
            for (const v of voucherStore.values()) {
              if (v.companyId === where.companyId && where.idempotencyKey && v.idempotencyKey === where.idempotencyKey) {
                return v;
              }
            }
            return null;
          }),
          findUnique: vi.fn(async ({ where }: any) => voucherStore.get(where.id) || null),
          create: vi.fn(async ({ data }: any) => {
            const id = `55555555-5555-4555-8555-0000000000${String(voucherStore.size + 1).padStart(2, '0')}`;
            const rawLines = data.lines?.create || [];
            const mappedLines = rawLines.map((ln: any, idx: number) => ({
              id: `line-${id}-${idx}`,
              ...ln,
              ledger: ledgerById.get(ln.ledgerId),
              advanceLedger: ln.advanceLedgerId ? ledgerById.get(ln.advanceLedgerId) : null,
            }));
            const record = {
              id,
              ...data,
              lines: mappedLines,
              paidToLedger: data.paidToLedgerId ? ledgerById.get(data.paidToLedgerId) : null,
              advanceLedger: data.advanceLedgerId ? ledgerById.get(data.advanceLedgerId) : null,
              bankAccount: data.bankAccountId ? bankAccountsById.get(data.bankAccountId) : null,
              paymentFromLedger: ledgerById.get(data.paymentFromLedgerId),
              journalEntry: null,
              reversalJournalEntry: null,
              createdByUser: { fullName: 'Maker Admin' },
              approvedByUser: null,
              postedByUser: null,
              reversedByUser: null,
              createdAt: new Date('2026-12-22T00:00:00Z'),
              updatedAt: new Date('2026-12-22T00:00:00Z'),
            };
            voucherStore.set(id, record);
            return record;
          }),
          updateMany: vi.fn(async ({ where, data }: any) => {
            const current = voucherStore.get(where.id);
            if (!current || current.companyId !== where.companyId) return { count: 0 };
            if (where.status && typeof where.status === 'string' && current.status !== where.status) {
              return { count: 0 };
            }
            const nextBankId = data.bankAccountId !== undefined ? data.bankAccountId : current.bankAccountId;
            const nextFromLedgerId = data.paymentFromLedgerId ?? current.paymentFromLedgerId;
            const updated = {
              ...current,
              ...data,
              bankAccountId: nextBankId,
              bankAccount: nextBankId ? bankAccountsById.get(nextBankId) : null,
              paymentFromLedgerId: nextFromLedgerId,
              paymentFromLedger: ledgerById.get(nextFromLedgerId),
              updatedAt: new Date('2026-12-22T01:00:00Z'),
            };
            voucherStore.set(where.id, updated);
            return { count: 1 };
          }),
        },
      };

      (prisma as any).$transaction = vi.fn(async (cb: any) => cb(txMock));
      (prisma as any).accountLedger = txMock.accountLedger;
      (prisma as any).companyBankAccount = txMock.companyBankAccount;
      (prisma as any).companySetting = txMock.companySetting;
      (prisma as any).customer = txMock.customer;
      (prisma as any).employee = txMock.employee;
      (prisma as any).journalLine = txMock.journalLine;
      (prisma as any).expenseClaim = txMock.expenseClaim;
      (prisma as any).payslip = txMock.payslip;
      (prisma as any).paymentVoucher = txMock.paymentVoucher;
    });

    it('returns Cash ledgers (with Default Cash first), Bank accounts, and combined paymentSources in getEligibleLedgers even when 0 bank accounts are linked', async () => {
      // Simulate zero Bank Accounts configured
      bankAccountsById.clear();

      const res = await PaymentVoucherService.getEligibleLedgers(COMPANY_A, 'SALARY_EMPLOYEE');
      expect(res.defaultCashLedgerId).toBe(DEFAULT_CASH_ID);
      expect(res.bankAccounts).toEqual([]);
      expect(res.cashLedgers?.map((c) => c.id)).toEqual([DEFAULT_CASH_ID, CASH_IN_HAND_ID]);
      expect(res.cashLedgers?.[0].isDefaultCash).toBe(true);
      expect(res.paymentSources?.length).toBe(2);
      expect(res.paymentSources?.every((s) => s.sourceType === 'CASH' && s.bankAccountId === null)).toBe(true);

      // Cash ledgers must NEVER appear as Paid To destinations
      expect(res.ledgers.map((l) => l.id)).not.toContain(DEFAULT_CASH_ID);
      expect(res.ledgers.map((l) => l.id)).not.toContain(CASH_IN_HAND_ID);
      expect(res.ledgers.map((l) => l.id)).toContain(EMP_PAYABLE_ID);
    });

    it('creates, approves (four-eyes), posts (Dr Paid To / Cr Cash), and reverses a CASH Payment Voucher across ALL 6 categories without any Bank Account linked', async () => {
      bankAccountsById.clear(); // Zero bank accounts linked!

      const createJournalSpy = vi.spyOn(JournalService, 'createJournal').mockResolvedValue({
        id: JOURNAL_ID,
        companyId: COMPANY_A,
        voucherNumber: 'JV-2026-00099',
        entryDate: '2026-12-22',
        fiscalPeriodId: FISCAL_PERIOD_ID,
        narration: 'Posted',
        status: 'POSTED',
        totalDebit: '1000.0000',
        totalCredit: '1000.0000',
        createdAt: '2026-12-22T00:00:00Z',
        lines: [],
      });

      const cases: Array<{
        category: PaymentVoucherCategory;
        paidToLedgerId: string;
        amount: string;
        advanceLedgerId?: string;
        expectedDebits: Array<{ ledgerId: string; debit: string }>;
      }> = [
        {
          category: 'SALARY_EMPLOYEE',
          paidToLedgerId: EMP_PAYABLE_ID,
          amount: '1500',
          expectedDebits: [{ ledgerId: EMP_PAYABLE_ID, debit: '1500.0000' }],
        },
        {
          category: 'SUPPLIER_VENDOR',
          paidToLedgerId: SUPPLIER_PAYABLE_ID,
          advanceLedgerId: VENDOR_ADVANCE_ID,
          amount: '3500', // 3000 settlement + 500 excess advance
          expectedDebits: [
            { ledgerId: SUPPLIER_PAYABLE_ID, debit: '3000.0000' },
            { ledgerId: VENDOR_ADVANCE_ID, debit: '500.0000' },
          ],
        },
        {
          category: 'PURCHASE_ITEM',
          paidToLedgerId: PURCHASE_DIRECT_ID,
          amount: '450',
          expectedDebits: [{ ledgerId: PURCHASE_DIRECT_ID, debit: '450.0000' }],
        },
        {
          category: 'EXPENSE_PAYMENT',
          paidToLedgerId: OPERATING_EXPENSE_ID,
          amount: '220',
          expectedDebits: [{ ledgerId: OPERATING_EXPENSE_ID, debit: '220.0000' }],
        },
        {
          category: 'EMPLOYEE_ADVANCE',
          paidToLedgerId: EMP_ADVANCE_ID,
          amount: '600',
          expectedDebits: [{ ledgerId: EMP_ADVANCE_ID, debit: '600.0000' }],
        },
        {
          category: 'OTHER_LEDGER',
          paidToLedgerId: OTHER_PAYABLE_ID,
          amount: '750',
          expectedDebits: [{ ledgerId: OTHER_PAYABLE_ID, debit: '750.0000' }],
        },
      ];

      for (const tc of cases) {
        createJournalSpy.mockClear();
        rawLockQueries = [];

        // Omit paymentFromLedgerId on first case to verify automatic fallback to Default Cash Ledger
        const draft = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
          voucherDate: '2026-12-22',
          category: tc.category,
          paidToLedgerId: tc.paidToLedgerId,
          advanceLedgerId: tc.advanceLedgerId,
          bankAccountId: null,
          paymentFromLedgerId: tc.category === 'SALARY_EMPLOYEE' ? undefined : DEFAULT_CASH_ID,
          amount: tc.amount,
          paymentMethod: 'CASH',
          narration: `Cash payment for ${tc.category}`,
        });

        expect(draft.bankAccountId).toBeNull();
        expect(draft.bankAccountName).toBe('');
        expect(draft.paymentFromLedgerId).toBe(DEFAULT_CASH_ID);
        expect(draft.paymentFromLedgerName).toBe('Cash');

        // Four-eyes check: creator cannot approve own Cash voucher
        await expect(
          PaymentVoucherService.approvePaymentVoucher(creatorUser, draft.id)
        ).rejects.toMatchObject({ statusCode: 403, code: 'FOUR_EYES_VIOLATION' });

        await PaymentVoucherService.approvePaymentVoucher(approverUser, draft.id);
        const posted = await PaymentVoucherService.postPaymentVoucher(approverUser, draft.id);
        expect(posted.status).toBe('POSTED');
        expect(posted.bankAccountId).toBeNull();

        // Must NOT lock CompanyBankAccount when bankAccountId is null
        expect(rawLockQueries.some((q) => q.includes('"CompanyBankAccount"'))).toBe(false);
        expect(rawLockQueries.some((q) => q.includes('"AccountLedger"'))).toBe(true);

        const [, journalInput] = createJournalSpy.mock.calls[0];
        const expectedLines = [
          ...tc.expectedDebits.map((d) => expect.objectContaining({ ledgerId: d.ledgerId, debit: d.debit, credit: '0.0000' })),
          expect.objectContaining({
            ledgerId: DEFAULT_CASH_ID,
            debit: '0.0000',
            credit: `${Number(tc.amount).toFixed(4)}`,
          }),
        ];
        expect(journalInput.lines).toEqual(expectedLines);
      }

      // Verify reversal of a posted Cash voucher works cleanly
      const reverseSpy = vi.spyOn(JournalService, 'reverseJournal').mockResolvedValue({
        original: { id: JOURNAL_ID, status: 'REVERSED' } as any,
        reversal: { id: REV_JOURNAL_ID, voucherNumber: 'JV-2026-00100', status: 'POSTED' } as any,
      });
      const lastVoucherId = Array.from(voucherStore.keys()).pop()!;
      const reversed = await PaymentVoucherService.reversePaymentVoucher(
        approverUser,
        lastVoucherId,
        'Duplicate cash disbursement'
      );
      expect(reversed.status).toBe('REVERSED');
      expect(reverseSpy).toHaveBeenCalledWith(
        approverUser,
        JOURNAL_ID,
        expect.stringContaining('Duplicate cash disbursement'),
        undefined,
        txMock,
        createTrustedInternalJournalContext('PAYMENT_VOUCHER')
      );
    });

    it('supports Phase 5B multi-line Payment Vouchers funded from Cash ledger without a Bank Account', async () => {
      bankAccountsById.clear();
      const createJournalSpy = vi.spyOn(JournalService, 'createJournal').mockResolvedValue({
        id: JOURNAL_ID,
        companyId: COMPANY_A,
        voucherNumber: 'JV-2026-00150',
        entryDate: '2026-12-22',
        fiscalPeriodId: FISCAL_PERIOD_ID,
        narration: 'Posted',
        status: 'POSTED',
        totalDebit: '1250.0000',
        totalCredit: '1250.0000',
        createdAt: '2026-12-22T00:00:00Z',
        lines: [],
      });

      const SECOND_EXPENSE_ID = '44444444-4444-4444-8444-444444444427';
      const secondExpense = {
        id: SECOND_EXPENSE_ID,
        companyId: COMPANY_A,
        groupId: 'grp-exp',
        code: '5202',
        name: 'Office Stationery Expense',
        currency: 'USD',
        isActive: true,
        openingBalance: '0.0000',
        openingBalanceType: 'DEBIT',
        employeeId: null,
        paymentClassification: 'OPERATING_EXPENSE',
        group: { name: 'Operating Expenses', rootType: 'EXPENSE' },
      };
      catalog.push(secondExpense);
      ledgerById.set(SECOND_EXPENSE_ID, secondExpense);

      const draft = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
        voucherDate: '2026-12-22',
        category: 'EXPENSE_PAYMENT',
        bankAccountId: null,
        paymentFromLedgerId: DEFAULT_CASH_ID,
        paymentMethod: 'CASH',
        narration: 'Multi-line cash petty expenses',
        lines: [
          { ledgerId: OPERATING_EXPENSE_ID, amount: '800', description: 'Office utilities' },
          { ledgerId: SECOND_EXPENSE_ID, amount: '450', description: 'Office stationery' },
        ],
      });

      expect(draft.bankAccountId).toBeNull();
      expect(draft.paymentFromLedgerId).toBe(DEFAULT_CASH_ID);
      expect(draft.amount).toBe('1250.0000');

      await PaymentVoucherService.approvePaymentVoucher(approverUser, draft.id);
      await PaymentVoucherService.postPaymentVoucher(approverUser, draft.id);

      const [, journalInput] = createJournalSpy.mock.calls[0];
      expect(journalInput.lines).toEqual([
        expect.objectContaining({ ledgerId: OPERATING_EXPENSE_ID, debit: '800.0000', credit: '0.0000' }),
        expect.objectContaining({ ledgerId: SECOND_EXPENSE_ID, debit: '450.0000', credit: '0.0000' }),
        expect.objectContaining({ ledgerId: DEFAULT_CASH_ID, debit: '0.0000', credit: '1250.0000' }),
      ]);
    });

    it('strictly enforces paymentMethod source rules: rejects Bank on CASH, rejects Cash on BANK_TRANSFER/CHEQUE/CREDIT_CARD, allows both on OTHER', async () => {
      // 1. CASH + bankAccountId -> 400 CASH_PAYMENT_BANK_SOURCE_FORBIDDEN
      await expect(
        PaymentVoucherService.createPaymentVoucher(creatorUser, {
          voucherDate: '2026-12-22',
          category: 'EXPENSE_PAYMENT',
          paidToLedgerId: OPERATING_EXPENSE_ID,
          bankAccountId: BANK_ACC_MAPPED_ID,
          amount: '100',
          paymentMethod: 'CASH',
          narration: 'Invalid bank on cash',
        })
      ).rejects.toMatchObject({ statusCode: 400, code: 'CASH_PAYMENT_BANK_SOURCE_FORBIDDEN' });

      // 2. CASH + Bank GL ledgerId -> 400 CASH_PAYMENT_BANK_SOURCE_FORBIDDEN
      await expect(
        PaymentVoucherService.createPaymentVoucher(creatorUser, {
          voucherDate: '2026-12-22',
          category: 'EXPENSE_PAYMENT',
          paidToLedgerId: OPERATING_EXPENSE_ID,
          bankAccountId: null,
          paymentFromLedgerId: BANK_GL_ID,
          amount: '100',
          paymentMethod: 'CASH',
          narration: 'Invalid bank GL on cash',
        })
      ).rejects.toMatchObject({ statusCode: 400, code: 'CASH_PAYMENT_BANK_SOURCE_FORBIDDEN' });

      // 3. BANK_TRANSFER / CHEQUE / CREDIT_CARD with Cash-only ledger -> 400 BANK_ACCOUNT_REQUIRED_FOR_PAYMENT_METHOD
      for (const bankMode of ['BANK_TRANSFER', 'CHEQUE', 'CREDIT_CARD'] as const) {
        await expect(
          PaymentVoucherService.createPaymentVoucher(creatorUser, {
            voucherDate: '2026-12-22',
            category: 'EXPENSE_PAYMENT',
            paidToLedgerId: OPERATING_EXPENSE_ID,
            bankAccountId: null,
            paymentFromLedgerId: DEFAULT_CASH_ID,
            amount: '100',
            paymentMethod: bankMode,
            narration: `Invalid cash on ${bankMode}`,
          })
        ).rejects.toMatchObject({ statusCode: 400, code: 'BANK_ACCOUNT_REQUIRED_FOR_PAYMENT_METHOD' });
      }

      // 4. OTHER permits both Cash ledger and active mapped Bank Account
      const otherCash = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
        voucherDate: '2026-12-22',
        category: 'EXPENSE_PAYMENT',
        paidToLedgerId: OPERATING_EXPENSE_ID,
        bankAccountId: null,
        paymentFromLedgerId: CASH_IN_HAND_ID,
        amount: '100',
        paymentMethod: 'OTHER',
        narration: 'Other mode via Cash in Hand',
      });
      expect(otherCash.bankAccountId).toBeNull();
      expect(otherCash.paymentFromLedgerId).toBe(CASH_IN_HAND_ID);

      const otherBank = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
        voucherDate: '2026-12-22',
        category: 'EXPENSE_PAYMENT',
        paidToLedgerId: OPERATING_EXPENSE_ID,
        bankAccountId: BANK_ACC_MAPPED_ID,
        amount: '100',
        paymentMethod: 'OTHER',
        narration: 'Other mode via HDFC Bank',
      });
      expect(otherBank.bankAccountId).toBe(BANK_ACC_MAPPED_ID);
      expect(otherBank.paymentFromLedgerId).toBe(BANK_GL_ID);
    });

    it('rejects inactive Cash ledgers (on create and on post), non-Cash ledgers, cross-tenant Cash ledgers, and Cash ledgers as Paid To destinations', async () => {
      // 1. Inactive Cash ledger on create
      await expect(
        PaymentVoucherService.createPaymentVoucher(creatorUser, {
          voucherDate: '2026-12-22',
          category: 'EXPENSE_PAYMENT',
          paidToLedgerId: OPERATING_EXPENSE_ID,
          bankAccountId: null,
          paymentFromLedgerId: INACTIVE_CASH_ID,
          amount: '100',
          paymentMethod: 'CASH',
          narration: 'Inactive cash source',
        })
      ).rejects.toMatchObject({ statusCode: 400, code: 'CASH_LEDGER_INACTIVE' });

      // 2. Non-Cash ledger (e.g., Customer AR) as Cash source
      await expect(
        PaymentVoucherService.createPaymentVoucher(creatorUser, {
          voucherDate: '2026-12-22',
          category: 'EXPENSE_PAYMENT',
          paidToLedgerId: OPERATING_EXPENSE_ID,
          bankAccountId: null,
          paymentFromLedgerId: CUSTOMER_AR_ID,
          amount: '100',
          paymentMethod: 'CASH',
          narration: 'Customer AR as cash source',
        })
      ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_CASH_LEDGER' });

      // 3. Cross-tenant Cash ledger -> 404 CASH_LEDGER_NOT_FOUND
      await expect(
        PaymentVoucherService.createPaymentVoucher(creatorUser, {
          voucherDate: '2026-12-22',
          category: 'EXPENSE_PAYMENT',
          paidToLedgerId: OPERATING_EXPENSE_ID,
          bankAccountId: null,
          paymentFromLedgerId: COMPANY_B_CASH_ID,
          amount: '100',
          paymentMethod: 'CASH',
          narration: 'Cross-tenant cash ledger',
        })
      ).rejects.toMatchObject({ statusCode: 404, code: 'CASH_LEDGER_NOT_FOUND' });

      // 4. Cash ledger used as Paid To destination -> blocked (internal transfer belongs to Contra)
      await expect(
        PaymentVoucherService.createPaymentVoucher(creatorUser, {
          voucherDate: '2026-12-22',
          category: 'OTHER_LEDGER',
          paidToLedgerId: DEFAULT_CASH_ID,
          bankAccountId: BANK_ACC_MAPPED_ID,
          amount: '500',
          paymentMethod: 'BANK_TRANSFER',
          narration: 'Attempt bank-to-cash transfer in payment voucher',
        })
      ).rejects.toMatchObject({ statusCode: 400, code: 'INELIGIBLE_LEDGER' });

      // 5. Cash ledger deactivated AFTER approval but BEFORE posting -> blocked at post time
      const draft = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
        voucherDate: '2026-12-22',
        category: 'EXPENSE_PAYMENT',
        paidToLedgerId: OPERATING_EXPENSE_ID,
        bankAccountId: null,
        paymentFromLedgerId: CASH_IN_HAND_ID,
        amount: '100',
        paymentMethod: 'CASH',
        narration: 'Deactivated mid-flight',
      });
      await PaymentVoucherService.approvePaymentVoucher(approverUser, draft.id);
      ledgerById.get(CASH_IN_HAND_ID).isActive = false;

      await expect(
        PaymentVoucherService.postPaymentVoucher(approverUser, draft.id)
      ).rejects.toMatchObject({ statusCode: 400, code: 'CASH_LEDGER_INACTIVE' });
    });

    it('allows switching a DRAFT voucher between CASH (Cash ledger) and BANK_TRANSFER (Bank Account) via updatePaymentVoucher', async () => {
      const draft = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
        voucherDate: '2026-12-22',
        category: 'EXPENSE_PAYMENT',
        paidToLedgerId: OPERATING_EXPENSE_ID,
        bankAccountId: null,
        paymentFromLedgerId: DEFAULT_CASH_ID,
        amount: '250',
        paymentMethod: 'CASH',
        narration: 'Initially cash',
      });
      expect(draft.bankAccountId).toBeNull();
      expect(draft.paymentFromLedgerId).toBe(DEFAULT_CASH_ID);

      const switchedToBank = await PaymentVoucherService.updatePaymentVoucher(creatorUser, draft.id, {
        paymentMethod: 'BANK_TRANSFER',
        bankAccountId: BANK_ACC_MAPPED_ID,
      });
      expect(switchedToBank.bankAccountId).toBe(BANK_ACC_MAPPED_ID);
      expect(switchedToBank.paymentFromLedgerId).toBe(BANK_GL_ID);

      const switchedBackToCash = await PaymentVoucherService.updatePaymentVoucher(creatorUser, draft.id, {
        paymentMethod: 'CASH',
        bankAccountId: null,
        paymentFromLedgerId: CASH_IN_HAND_ID,
      });
      expect(switchedBackToCash.bankAccountId).toBeNull();
      expect(switchedBackToCash.paymentFromLedgerId).toBe(CASH_IN_HAND_ID);
    });
  });

  // =========================================================================
  // 4. Preview Store Parity
  // =========================================================================
  describe('4. Preview Store Default Cash Ledger & Cash/Bank Payment Source Parity', () => {
    afterEach(() => {
      previewStore.reset();
    });

    it('exposes seeded Default Cash Ledger ("Cash") across eligible Cash/Bank ledgers and supports full Cash Payment Voucher create/approve/post lifecycle', () => {
      previewStore.reset();

      expect(previewStore.getDefaultCashLedgerId()).toBe(PREVIEW_DEFAULT_CASH_LEDGER_ID);

      const cashBank = previewStore.getEligibleCashBankLedgers();
      expect(cashBank.defaultCashLedgerId).toBe(PREVIEW_DEFAULT_CASH_LEDGER_ID);
      expect(cashBank.cashLedgers[0].id).toBe(PREVIEW_DEFAULT_CASH_LEDGER_ID);
      expect(cashBank.cashLedgers[0].name).toBe('Cash');
      expect(cashBank.cashLedgers[0].isDefaultCash).toBe(true);

      const pvEligible = previewStore.getPaymentVoucherEligibleLedgers('EXPENSE_PAYMENT');
      expect(pvEligible.defaultCashLedgerId).toBe(PREVIEW_DEFAULT_CASH_LEDGER_ID);
      expect(pvEligible.cashLedgers?.some((c) => c.id === PREVIEW_DEFAULT_CASH_LEDGER_ID)).toBe(true);
      expect(pvEligible.ledgers.some((l) => l.id === PREVIEW_DEFAULT_CASH_LEDGER_ID)).toBe(false);

      const expLedgerId = pvEligible.ledgers[0].id;
      const draft = previewStore.createPaymentVoucher(
        {
          voucherDate: '2026-12-22',
          category: 'EXPENSE_PAYMENT',
          paidToLedgerId: expLedgerId,
          bankAccountId: null,
          paymentFromLedgerId: PREVIEW_DEFAULT_CASH_LEDGER_ID,
          amount: '325.00',
          paymentMethod: 'CASH',
          narration: 'Preview petty cash voucher',
        },
        creatorUser
      );

      expect(draft.bankAccountId).toBeNull();
      expect(draft.bankAccountName).toBe('');
      expect(draft.paymentFromLedgerId).toBe(PREVIEW_DEFAULT_CASH_LEDGER_ID);
      expect(draft.paymentFromLedgerName).toBe('Cash');

      const approved = previewStore.approvePaymentVoucher(draft.id, approverUser);
      const posted = previewStore.postPaymentVoucher(approved.id, approverUser);
      expect(posted.status).toBe('POSTED');
      expect(posted.journalEntryId).toBeTruthy();

      // Rejects Bank source on CASH in Preview Store
      const bankAccId = pvEligible.bankAccounts?.[0]?.id;
      if (bankAccId) {
        expect(() =>
          previewStore.createPaymentVoucher(
            {
              voucherDate: '2026-12-22',
              category: 'EXPENSE_PAYMENT',
              paidToLedgerId: expLedgerId,
              bankAccountId: bankAccId,
              amount: '100',
              paymentMethod: 'CASH',
              narration: 'Should reject bank on cash',
            },
            creatorUser
          )
        ).toThrow(/Bank accounts cannot be used for Cash/i);
      }

      // Rejects Cash-only source on BANK_TRANSFER in Preview Store
      expect(() =>
        previewStore.createPaymentVoucher(
          {
            voucherDate: '2026-12-22',
            category: 'EXPENSE_PAYMENT',
            paidToLedgerId: expLedgerId,
            bankAccountId: null,
            paymentFromLedgerId: PREVIEW_DEFAULT_CASH_LEDGER_ID,
            amount: '100',
            paymentMethod: 'BANK_TRANSFER',
            narration: 'Should reject cash on bank transfer',
          },
          creatorUser
        )
      ).toThrow(/active Company Bank Account is required/i);
    });
  });

  // =========================================================================
  // 5. Reporting & Export Null-Safety (DOCX, XLSX, PDF)
  // =========================================================================
  describe('5. Print / PDF / DOCX / XLSX Null-Safety for Cash Payment Vouchers (bankAccountId = null)', () => {
    const sampleCashVoucher: PaymentVoucherItem = {
      id: '55555555-5555-4555-8555-555555555599',
      companyId: COMPANY_A,
      voucherNumber: 'PV-2026-00099',
      voucherDate: '2026-12-22',
      category: 'SALARY_EMPLOYEE',
      paidToLedgerId: EMP_PAYABLE_ID,
      paidToLedgerCode: '2101',
      paidToLedgerName: 'Alice Employee Main Ledger',
      bankAccountId: null,
      bankAccountName: '',
      paymentFromLedgerId: DEFAULT_CASH_ID,
      paymentFromLedgerCode: '1005',
      paymentFromLedgerName: 'Cash',
      currency: 'USD',
      amount: '1500.0000',
      supportsOutstandingBalance: true,
      outstandingBalanceSnapshot: '5000.0000',
      settlementAmount: '1500.0000',
      excessAdvanceAmount: '0.0000',
      paymentMethod: 'CASH',
      referenceNumber: null,
      narration: 'Cash salary disbursement',
      status: 'POSTED',
      journalEntryId: JOURNAL_ID,
      journalVoucherNumber: 'JV-2026-00099',
      createdByUserId: CREATOR_ID,
      createdByUserName: 'Maker Admin',
      approvedByUserId: APPROVER_ID,
      approvedByUserName: 'Checker Admin',
      postedByUserId: APPROVER_ID,
      postedByUserName: 'Checker Admin',
      createdAt: '2026-12-22T00:00:00Z',
      updatedAt: '2026-12-22T00:00:00Z',
    };

    const sampleCompany = {
      id: COMPANY_A,
      name: 'CoreERP Demo Ltd',
      code: 'CORE',
      currency: 'USD',
      isActive: true,
    } as any;

    it('generates valid DOCX, XLSX, and PDF buffers without null/blank errors for Cash vouchers', async () => {
      // 1. XLSX
      const xlsxModel = buildPaymentVoucherSpreadsheetRows({
        voucher: sampleCashVoucher,
        companyProfile: sampleCompany,
      });
      const flatText = xlsxModel.rows
        .flat()
        .map((c) => (c.kind === 'text' ? c.value : c.kind === 'number' ? String(c.value) : ''))
        .join(' | ');
      expect(flatText).toContain('[1005] Cash');
      expect(flatText).toContain('PV-2026-00099');
      expect(flatText).not.toContain('undefined');
      expect(flatText).not.toContain('null');

      const xlsxBytes = generatePaymentVoucherXlsxBytes({
        voucher: sampleCashVoucher,
        companyProfile: sampleCompany,
      });
      expect(xlsxBytes.byteLength).toBeGreaterThan(500);
      // ZIP magic bytes PK\x03\x04
      expect(xlsxBytes[0]).toBe(0x50);
      expect(xlsxBytes[1]).toBe(0x4b);

      // 2. DOCX
      const docxBuf = await generateVoucherDocxBuffer({
        document: { type: 'PAYMENT_VOUCHER', data: sampleCashVoucher },
        companyProfile: sampleCompany,
      });
      expect(docxBuf.byteLength).toBeGreaterThan(500);
      expect(docxBuf[0]).toBe(0x50);
      expect(docxBuf[1]).toBe(0x4b);

      // 3. PDF (server-side pdfkit generator)
      const { resolveEffectivePrintLayout } = await import('../../src/shared/export/document-branding.js');
      const layout = resolveEffectivePrintLayout('PAYMENT_VOUCHER', sampleCompany);
      const pdfBuf: Buffer = await (DocumentExportService as any).renderVoucherPdfBuffer({
        document: { type: 'PAYMENT_VOUCHER', data: sampleCashVoucher },
        companyProfile: sampleCompany,
        layout,
      });
      expect(pdfBuf.byteLength).toBeGreaterThan(500);
      expect(pdfBuf.subarray(0, 4).toString('utf-8')).toBe('%PDF');
    });
  });
});
