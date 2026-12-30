import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BACKUP_ARCHIVE_FORMAT,
  BACKUP_ARCHIVE_VERSION,
  BackupArchiveManifest,
  BackupCryptoService,
  BackupScryptParams,
} from '../../src/server/security/backup-crypto.service.js';
import {
  BACKUP_COMPANY_MODELS,
  CURRENT_BACKUP_MIGRATION_COUNT,
  CURRENT_BACKUP_SCHEMA_VERSION,
} from '../../src/server/services/backup-schema-registry.js';
import { BackupService } from '../../src/server/services/backup.service.js';
import {
  RestoreAccountingVerificationError,
  RestoreAccountingVerifier,
} from '../../src/server/services/restore-accounting-verifier.service.js';
import {
  RestoreService,
  RestoreServiceError,
} from '../../src/server/services/restore.service.js';

const FAST_KDF: BackupScryptParams = { N: 16384, r: 8, p: 1, keyLen: 32 };
const PASSPHRASE = 'Restore-Service-Unit-Pass-2026!';
const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_COMPANY_ID = '22222222-2222-4222-8222-222222222222';
const SUPER_ADMIN_ID = '33333333-3333-4333-8333-333333333333';
const NOW_ISO = '2026-12-22T00:00:00.000Z';

function buildAccountingTxMock(overrides?: Partial<Record<string, unknown[]>>): Prisma.TransactionClient {
  const defaults: Record<string, unknown[]> = {
    accountGroup: [{ id: 'g1', code: '1000', parentGroupId: null }],
    accountLedger: [
      { id: 'l1', name: 'Cash', groupId: 'g1', employeeId: null },
      { id: 'l2', name: 'Sales', groupId: 'g1', employeeId: null },
    ],
    companyBankAccount: [{ id: 'b1', ledgerId: 'l1' }],
    journalEntry: [
      {
        id: 'j1',
        voucherNumber: 'JV-001',
        status: 'POSTED',
        totalDebit: new Prisma.Decimal('100.0000'),
        totalCredit: new Prisma.Decimal('100.0000'),
        reversalOfId: null,
      },
    ],
    journalLine: [
      { id: 'jl1', journalId: 'j1', ledgerId: 'l1', debit: new Prisma.Decimal('100.0000'), credit: new Prisma.Decimal('0') },
      { id: 'jl2', journalId: 'j1', ledgerId: 'l2', debit: new Prisma.Decimal('0'), credit: new Prisma.Decimal('100.0000') },
    ],
    customer: [{ id: 'c1', code: 'CUST-1', receivableLedgerId: 'l1' }],
    invoice: [
      {
        id: 'inv1',
        invoiceNumber: 'INV-001',
        status: 'PARTIALLY_PAID',
        customerId: 'c1',
        total: new Prisma.Decimal('500.0000'),
        amountPaid: new Prisma.Decimal('200.0000'),
        balanceDue: new Prisma.Decimal('300.0000'),
        journalEntryId: 'j1',
      },
    ],
    customerReceipt: [
      {
        id: 'rec1',
        receiptNumber: 'REC-001',
        status: 'POSTED',
        customerId: 'c1',
        amount: new Prisma.Decimal('250.0000'),
        allocatedTotal: new Prisma.Decimal('200.0000'),
        unallocatedAmount: new Prisma.Decimal('50.0000'),
        receivableAmount: null,
        receivingLedgerId: 'l1',
        receivableLedgerId: 'l1',
        journalEntryId: 'j1',
      },
    ],
    receiptAllocation: [
      { id: 'ra1', receiptId: 'rec1', invoiceId: 'inv1', allocatedAmount: new Prisma.Decimal('200.0000') },
    ],
    employee: [{ id: 'e1', employeeCode: 'EMP-1', ledgerId: null }],
    payslip: [],
    expenseClaim: [],
    paymentVoucher: [
      {
        id: 'pv1',
        voucherNumber: 'PV-001',
        status: 'POSTED',
        amount: new Prisma.Decimal('150.0000'),
        settlementAmount: new Prisma.Decimal('100.0000'),
        excessAdvanceAmount: new Prisma.Decimal('50.0000'),
        paidToLedgerId: 'l2',
        advanceLedgerId: 'l2',
        bankAccountId: null,
        paymentFromLedgerId: 'l1',
        journalEntryId: 'j1',
        reversalJournalEntryId: null,
      },
    ],
    paymentVoucherLine: [],
    documentNumberSequence: [
      { id: 'seq1', documentType: 'INVOICE', prefix: 'INV', fiscalYear: '2026', currentNumber: 12, paddingZeros: 5 },
    ],
    ...overrides,
  };

  const tx: Record<string, unknown> = {};
  for (const [delegate, rows] of Object.entries(defaults)) {
    tx[delegate] = { findMany: vi.fn().mockResolvedValue(rows) };
  }
  return tx as unknown as Prisma.TransactionClient;
}

async function createMinimalValidArchive(tempDir: string, companyId = COMPANY_ID): Promise<string> {
  const archivePath = path.join(tempDir, `valid-${crypto.randomUUID()}.coreerp-backup`);
  await BackupCryptoService.writeEncryptedArchive({
    outputPath: archivePath,
    passphrase: PASSPHRASE,
    metadata: {
      backupId: crypto.randomUUID(),
      companyId,
      companyCode: 'ACME',
      companyName: 'Acme Corp',
      createdAt: NOW_ISO,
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
        let rows: Record<string, unknown>[] = [];
        if (desc.modelName === 'Company') {
          rows = [
            {
              id: companyId,
              code: 'ACME',
              name: 'Acme Corp',
              currency: 'USD',
              timezone: 'UTC',
              isConfigured: true,
              country: 'US',
              fiscalYearStartMonth: 1,
              defaultDocumentLanguage: 'EN',
              createdAt: NOW_ISO,
              updatedAt: NOW_ISO,
            },
          ];
        } else if (desc.modelName === 'User') {
          rows = [
            {
              id: SUPER_ADMIN_ID,
              companyId,
              email: 'super@acme.test',
              fullName: 'Super Admin',
              passwordHash: '$2b$10$dummyhashfortestingonly1234567890123456789012345678901',
              role: 'SUPER_ADMIN',
              isActive: true,
              tokenVersion: 1,
              failedLoginAttempts: 0,
              createdAt: NOW_ISO,
              updatedAt: NOW_ISO,
            },
          ];
        }
        await writer.writeBufferEntry({
          path: `db/${desc.modelName}.ndjson`,
          kind: 'database',
          content: Buffer.from(
            rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''),
            'utf8'
          ),
          rowCount: rows.length,
        });
      }

      await writer.writeBufferEntry({
        path: 'secrets/bank-secrets.json',
        kind: 'secrets',
        content: Buffer.from(JSON.stringify({ version: 1, companyId, secrets: {} }), 'utf8'),
      });
    },
  });
  return archivePath;
}

describe('Phase 11C Sub-phase F — RestoreAccountingVerifier', () => {
  it('verifies a balanced restored company accurately with exact Decimal math', async () => {
    const tx = buildAccountingTxMock();
    const report = await RestoreAccountingVerifier.verifyCompanyInTransaction(tx, COMPANY_ID);

    expect(report.verified).toBe(true);
    expect(report.trialBalanceTotalDebit).toBe('100');
    expect(report.trialBalanceTotalCredit).toBe('100');
    expect(report.postedOrReversedJournalCount).toBe(1);
    expect(report.documentSequenceCount).toBe(1);
  });

  it('rejects unbalanced POSTED JournalEntry', async () => {
    const tx = buildAccountingTxMock({
      journalLine: [
        { id: 'jl1', journalId: 'j1', ledgerId: 'l1', debit: new Prisma.Decimal('100.0000'), credit: new Prisma.Decimal('0') },
        { id: 'jl2', journalId: 'j1', ledgerId: 'l2', debit: new Prisma.Decimal('0'), credit: new Prisma.Decimal('99.9900') },
      ],
    });

    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(tx, COMPANY_ID)
    ).rejects.toBeInstanceOf(RestoreAccountingVerificationError);
  });

  it('rejects Invoice balance mismatch, CustomerReceipt allocation mismatch, and PaymentVoucher math mismatch', async () => {
    const badInvoiceTx = buildAccountingTxMock({
      invoice: [
        {
          id: 'inv1',
          invoiceNumber: 'INV-BAD',
          status: 'PARTIALLY_PAID',
          customerId: 'c1',
          total: new Prisma.Decimal('500'),
          amountPaid: new Prisma.Decimal('200'),
          balanceDue: new Prisma.Decimal('250'), // should be 300!
          journalEntryId: 'j1',
        },
      ],
    });
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(badInvoiceTx, COMPANY_ID)
    ).rejects.toMatchObject({ code: 'ACCOUNTING_INTEGRITY_VIOLATION' });

    const badReceiptTx = buildAccountingTxMock({
      customerReceipt: [
        {
          id: 'rec1',
          receiptNumber: 'REC-BAD',
          status: 'POSTED',
          customerId: 'c1',
          amount: new Prisma.Decimal('250'),
          allocatedTotal: new Prisma.Decimal('200'),
          unallocatedAmount: new Prisma.Decimal('10'), // 200 + 10 != 250!
          receivableAmount: null,
          receivingLedgerId: 'l1',
          receivableLedgerId: 'l1',
          journalEntryId: 'j1',
        },
      ],
    });
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(badReceiptTx, COMPANY_ID)
    ).rejects.toMatchObject({ code: 'ACCOUNTING_INTEGRITY_VIOLATION' });

    const badVoucherTx = buildAccountingTxMock({
      paymentVoucher: [
        {
          id: 'pv1',
          voucherNumber: 'PV-BAD',
          status: 'POSTED',
          amount: new Prisma.Decimal('150'),
          settlementAmount: new Prisma.Decimal('100'),
          excessAdvanceAmount: new Prisma.Decimal('40'), // 100 + 40 != 150!
          paidToLedgerId: 'l2',
          advanceLedgerId: 'l2',
          bankAccountId: null,
          paymentFromLedgerId: 'l1',
          journalEntryId: 'j1',
          reversalJournalEntryId: null,
        },
      ],
    });
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(badVoucherTx, COMPANY_ID)
    ).rejects.toMatchObject({ code: 'ACCOUNTING_INTEGRITY_VIOLATION' });
  });

  it('enforces CustomerReceiptLine, PaymentVoucherLine totals, per-invoice ReceiptAllocation parity, mandatory journalEntryId, bidirectional Employee-Ledger, line totals, and Payslip math (MEDIUM-1)', async () => {
    // 1. CustomerReceiptLine total mismatch
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        buildAccountingTxMock({
          customerReceiptLine: [
            { id: 'rl1', receiptId: 'rec1', lineType: 'CUSTOMER_RECEIVABLE', ledgerId: 'l1', amount: new Prisma.Decimal('100') },
          ],
        }),
        COMPANY_ID
      )
    ).rejects.toMatchObject({ code: 'ACCOUNTING_INTEGRITY_VIOLATION' });

    // 2. PaymentVoucherLine sum != PaymentVoucher.amount
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        buildAccountingTxMock({
          paymentVoucherLine: [
            { id: 'pvl1', paymentVoucherId: 'pv1', ledgerId: 'l2', advanceLedgerId: null, amount: new Prisma.Decimal('120'), settlementAmount: null, excessAdvanceAmount: null },
          ],
        }),
        COMPANY_ID
      )
    ).rejects.toMatchObject({ code: 'ACCOUNTING_INTEGRITY_VIOLATION' });

    // 3. Per-invoice amountPaid != sum(POSTED ReceiptAllocation)
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        buildAccountingTxMock({
          receiptAllocation: [
            { id: 'ra1', receiptId: 'rec1', invoiceId: 'inv1', allocatedAmount: new Prisma.Decimal('150') },
          ],
          customerReceipt: [
            {
              id: 'rec1',
              receiptNumber: 'REC-001',
              status: 'POSTED',
              customerId: 'c1',
              amount: new Prisma.Decimal('250'),
              allocatedTotal: new Prisma.Decimal('150'),
              unallocatedAmount: new Prisma.Decimal('100'),
              receivableAmount: null,
              receivingLedgerId: 'l1',
              receivableLedgerId: 'l1',
              journalEntryId: 'j1',
            },
          ],
        }),
        COMPANY_ID
      )
    ).rejects.toMatchObject({ code: 'ACCOUNTING_INTEGRITY_VIOLATION' });

    // 4. Mandatory journalEntryId missing on POSTED CustomerReceipt / POSTED PaymentVoucher / ISSUED Invoice
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        buildAccountingTxMock({
          customerReceipt: [
            {
              id: 'rec1',
              receiptNumber: 'REC-NO-JE',
              status: 'POSTED',
              customerId: 'c1',
              amount: new Prisma.Decimal('250'),
              allocatedTotal: new Prisma.Decimal('200'),
              unallocatedAmount: new Prisma.Decimal('50'),
              receivableAmount: null,
              receivingLedgerId: 'l1',
              receivableLedgerId: 'l1',
              journalEntryId: null,
            },
          ],
        }),
        COMPANY_ID
      )
    ).rejects.toMatchObject({ code: 'ACCOUNTING_INTEGRITY_VIOLATION' });

    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        buildAccountingTxMock({
          paymentVoucher: [
            {
              id: 'pv1',
              voucherNumber: 'PV-NO-JE',
              status: 'POSTED',
              amount: new Prisma.Decimal('150'),
              settlementAmount: null,
              excessAdvanceAmount: null,
              paidToLedgerId: 'l2',
              advanceLedgerId: null,
              bankAccountId: null,
              paymentFromLedgerId: 'l1',
              journalEntryId: null,
              reversalJournalEntryId: null,
            },
          ],
        }),
        COMPANY_ID
      )
    ).rejects.toMatchObject({ code: 'ACCOUNTING_INTEGRITY_VIOLATION' });

    // 5. Asymmetric Employee <-> AccountLedger.employeeId link
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        buildAccountingTxMock({
          accountLedger: [
            { id: 'l1', name: 'Cash', groupId: 'g1', employeeId: null },
            { id: 'l2', name: 'Emp Main', groupId: 'g1', employeeId: 'e1' },
          ],
          employee: [{ id: 'e1', employeeCode: 'EMP-1', ledgerId: null }], // missing reverse link!
        }),
        COMPANY_ID
      )
    ).rejects.toMatchObject({ code: 'ACCOUNTING_INTEGRITY_VIOLATION' });

    // 6. InvoiceLine sum != Invoice.total & ExpenseClaimLine sum != ExpenseClaim.totalAmount
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        buildAccountingTxMock({
          invoiceLine: [{ id: 'il1', invoiceId: 'inv1', lineTotal: new Prisma.Decimal('499.0000') }],
        }),
        COMPANY_ID
      )
    ).rejects.toMatchObject({ code: 'ACCOUNTING_INTEGRITY_VIOLATION' });

    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        buildAccountingTxMock({
          expenseClaim: [
            {
              id: 'ec1',
              claimNumber: 'EXP-1',
              status: 'DRAFT',
              totalAmount: new Prisma.Decimal('200'),
              employeeId: 'e1',
              payableLedgerId: null,
              journalEntryId: null,
              paymentJournalEntryId: null,
              bankAccountId: null,
              bankLedgerId: null,
            },
          ],
          expenseClaimLine: [{ id: 'ecl1', claimId: 'ec1', amount: new Prisma.Decimal('180') }],
        }),
        COMPANY_ID
      )
    ).rejects.toMatchObject({ code: 'ACCOUNTING_INTEGRITY_VIOLATION' });

    // 7. Payslip gross/net salary math violation
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        buildAccountingTxMock({
          payslip: [
            {
              id: 'ps1',
              status: 'APPROVED',
              employeeId: 'e1',
              ledgerId: null,
              journalEntryId: null,
              basicSalary: new Prisma.Decimal('3000'),
              allowances: new Prisma.Decimal('500'),
              overtimePay: new Prisma.Decimal('0'),
              grossSalary: new Prisma.Decimal('3500'),
              deductions: new Prisma.Decimal('200'),
              lossOfPayDeduction: new Prisma.Decimal('100'),
              netSalary: new Prisma.Decimal('3400'), // should be 3300!
            },
          ],
        }),
        COMPANY_ID
      )
    ).rejects.toMatchObject({ code: 'ACCOUNTING_INTEGRITY_VIOLATION' });
  });
});

describe('Phase 11C Sub-phases B/D/E — RestoreService Authorization, Gates, Journals & Safety Backup', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'coreerp-restore-svc-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  });

  it('blocks fresh-installation recovery when confirmation is missing or instance is already initialized', async () => {
    const archivePath = await createMinimalValidArchive(tempDir);
    const mockDb = {
      company: { count: vi.fn().mockResolvedValue(1) },
      user: { count: vi.fn().mockResolvedValue(1) },
    } as unknown as PrismaClient;

    await expect(
      RestoreService.restoreFreshInstallation({
        archivePath,
        passphrase: PASSPHRASE,
        confirmFreshInstallRecovery: false,
        storageConfig: { storageRoot: tempDir },
        prismaClient: mockDb,
      })
    ).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED', statusCode: 400 });

    await expect(
      RestoreService.restoreFreshInstallation({
        archivePath,
        passphrase: PASSPHRASE,
        confirmFreshInstallRecovery: true,
        storageConfig: { storageRoot: tempDir },
        prismaClient: mockDb,
      })
    ).rejects.toMatchObject({ code: 'FRESH_INSTALL_NOT_ELIGIBLE', statusCode: 409 });
  });

  it('blocks existing-company restore for non-SUPER_ADMIN, cross-company SUPER_ADMIN, deactivated/missing live DB user, and wrong confirmation code (HIGH-2)', async () => {
    const archivePath = await createMinimalValidArchive(tempDir);
    const activeSuperAdmin = {
      id: SUPER_ADMIN_ID,
      companyId: COMPANY_ID,
      role: 'SUPER_ADMIN',
      isActive: true,
    };
    const mockDb = {
      company: {
        findUnique: vi.fn().mockResolvedValue({ id: COMPANY_ID, code: 'ACME', name: 'Acme Corp' }),
      },
      user: {
        findUnique: vi.fn().mockResolvedValue(activeSuperAdmin),
      },
    } as unknown as PrismaClient;

    // Non-SuperAdmin claim
    await expect(
      RestoreService.restoreExistingCompany({
        targetCompanyId: COMPANY_ID,
        archivePath,
        passphrase: PASSPHRASE,
        confirmReplaceExisting: true,
        confirmCompanyCode: 'ACME',
        actor: { companyId: COMPANY_ID, userId: SUPER_ADMIN_ID, role: 'ADMIN' },
        storageConfig: { storageRoot: tempDir },
        prismaClient: mockDb,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED_RESTORE', statusCode: 403 });

    // Cross-company SuperAdmin claim
    await expect(
      RestoreService.restoreExistingCompany({
        targetCompanyId: COMPANY_ID,
        archivePath,
        passphrase: PASSPHRASE,
        confirmReplaceExisting: true,
        confirmCompanyCode: 'ACME',
        actor: { companyId: OTHER_COMPANY_ID, userId: SUPER_ADMIN_ID, role: 'SUPER_ADMIN' },
        storageConfig: { storageRoot: tempDir },
        prismaClient: mockDb,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED_RESTORE', statusCode: 403 });

    // Deactivated SuperAdmin in live PostgreSQL (forged/stale claim!)
    (mockDb.user.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ...activeSuperAdmin,
      isActive: false,
    });
    await expect(
      RestoreService.restoreExistingCompany({
        targetCompanyId: COMPANY_ID,
        archivePath,
        passphrase: PASSPHRASE,
        confirmReplaceExisting: true,
        confirmCompanyCode: 'ACME',
        actor: { companyId: COMPANY_ID, userId: SUPER_ADMIN_ID, role: 'SUPER_ADMIN' },
        storageConfig: { storageRoot: tempDir },
        prismaClient: mockDb,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED_RESTORE', statusCode: 403 });

    // Non-existent user in live PostgreSQL
    (mockDb.user.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
    await expect(
      RestoreService.restoreExistingCompany({
        targetCompanyId: COMPANY_ID,
        archivePath,
        passphrase: PASSPHRASE,
        confirmReplaceExisting: true,
        confirmCompanyCode: 'ACME',
        actor: { companyId: COMPANY_ID, userId: SUPER_ADMIN_ID, role: 'SUPER_ADMIN' },
        storageConfig: { storageRoot: tempDir },
        prismaClient: mockDb,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED_RESTORE', statusCode: 403 });

    // Wrong confirmation code
    await expect(
      RestoreService.restoreExistingCompany({
        targetCompanyId: COMPANY_ID,
        archivePath,
        passphrase: PASSPHRASE,
        confirmReplaceExisting: true,
        confirmCompanyCode: 'WRONG-CODE',
        actor: { companyId: COMPANY_ID, userId: SUPER_ADMIN_ID, role: 'SUPER_ADMIN' },
        storageConfig: { storageRoot: tempDir },
        prismaClient: mockDb,
      })
    ).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED', statusCode: 400 });
  });

  it('rejects privileged RestoreService testHooks whenever NODE_ENV !== "test" (HIGH-4)', async () => {
    const archivePath = await createMinimalValidArchive(tempDir);
    const mockDb = {} as unknown as PrismaClient;
    const origEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';

    try {
      await expect(
        RestoreService.restoreFreshInstallation({
          archivePath,
          passphrase: PASSPHRASE,
          confirmFreshInstallRecovery: true,
          storageConfig: { storageRoot: tempDir },
          prismaClient: mockDb,
          testHooks: {
            onBeforeAccountingVerify: () => undefined,
          },
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED_RESTORE', statusCode: 403 });

      await expect(
        RestoreService.restoreExistingCompany({
          targetCompanyId: COMPANY_ID,
          archivePath,
          passphrase: PASSPHRASE,
          confirmReplaceExisting: true,
          confirmCompanyCode: 'ACME',
          actor: { companyId: COMPANY_ID, userId: SUPER_ADMIN_ID, role: 'SUPER_ADMIN' },
          storageConfig: { storageRoot: tempDir },
          prismaClient: mockDb,
          testHooks: {
            onAfterDbCommitBeforeFilePromote: () => undefined,
          },
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED_RESTORE', statusCode: 403 });
    } finally {
      process.env.NODE_ENV = origEnv;
    }
  });

  it('aborts existing-company restore with zero DB mutations when mandatory pre-restore safety backup fails', async () => {
    const archivePath = await createMinimalValidArchive(tempDir);
    const txSpy = vi.fn();
    const mockDb = {
      company: {
        findUnique: vi.fn().mockResolvedValue({ id: COMPANY_ID, code: 'ACME', name: 'Acme Corp' }),
      },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: SUPER_ADMIN_ID,
          companyId: COMPANY_ID,
          role: 'SUPER_ADMIN',
          isActive: true,
        }),
      },
      auditLog: {
        create: vi.fn().mockResolvedValue({ id: 'a1' }),
      },
      $transaction: txSpy,
    } as unknown as PrismaClient;

    vi.spyOn(BackupService, 'createBackup').mockRejectedValue(new Error('Disk full on backup target'));

    await expect(
      RestoreService.restoreExistingCompany({
        targetCompanyId: COMPANY_ID,
        archivePath,
        passphrase: PASSPHRASE,
        confirmReplaceExisting: true,
        confirmCompanyCode: 'ACME',
        actor: { companyId: COMPANY_ID, userId: SUPER_ADMIN_ID, role: 'SUPER_ADMIN' },
        storageConfig: { storageRoot: tempDir },
        prismaClient: mockDb,
      })
    ).rejects.toMatchObject({ code: 'SAFETY_BACKUP_FAILED', statusCode: 500 });

    // Crucial: database restore transaction MUST NOT have been called!
    expect(txSpy).not.toHaveBeenCalled();
  });

  it('rejects concurrent restore under continuous BackupService exclusive lock and surfaces safetyBackupId + recoveryProcedure on post-safety failure (HIGH-3)', async () => {
    const archivePath = await createMinimalValidArchive(tempDir);
    const fakeSafetyId = crypto.randomUUID();
    const fakeSafetyPath = path.join(tempDir, 'safety.coreerp-backup');

    const createBackupSpy = vi.spyOn(BackupService, 'createBackup').mockResolvedValue({
      backup: {
        version: 1,
        backupId: fakeSafetyId,
        companyId: COMPANY_ID,
        companyCode: 'ACME',
        companyName: 'Acme Corp',
        fileName: 'safety.coreerp-backup',
        archiveSizeBytes: 123,
        archiveSha256: 'a'.repeat(64),
        createdAt: NOW_ISO,
        createdByUserId: SUPER_ADMIN_ID,
        triggerType: 'PRE_RESTORE_SAFETY',
        status: 'COMPLETED',
        encryptionMode: 'PASSPHRASE',
        schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
        migrationCount: CURRENT_BACKUP_MIGRATION_COUNT,
        tableCounts: { Company: 1, User: 1 },
        totalRows: 2,
        fileCount: 0,
        totalFileBytes: 0,
        bankSecretCount: 0,
        pinned: true,
      },
      archivePath: fakeSafetyPath,
      companyWatermark: {
        version: 1,
        companyId: COMPANY_ID,
        companyCode: 'ACME',
        companyUpdatedAt: NOW_ISO,
        totalRows: 2,
        modelDigest: 'b'.repeat(64),
        filesDigest: 'c'.repeat(64),
        capturedAt: NOW_ISO,
      },
    });
    vi.spyOn(BackupService, 'verifyBackup').mockResolvedValue({
      valid: true,
      backupId: fakeSafetyId,
      archiveSha256: 'a'.repeat(64),
      entryCount: 46,
      verifiedAt: NOW_ISO,
    } as never);

    const mockDb = {
      company: {
        findUnique: vi.fn().mockResolvedValue({ id: COMPANY_ID, code: 'ACME', name: 'Acme Corp' }),
      },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: SUPER_ADMIN_ID,
          companyId: COMPANY_ID,
          role: 'SUPER_ADMIN',
          isActive: true,
        }),
      },
      auditLog: {
        create: vi.fn().mockResolvedValue({ id: 'audit-fail' }),
      },
      $transaction: vi.fn().mockRejectedValue(new Error('Simulated DB failure')),
    } as unknown as PrismaClient;

    // 1. Hold in-process lock -> must reject IMMEDIATELY with RESTORE_IN_PROGRESS (409) before safety backup even runs
    let caughtLockErr: unknown;
    await BackupService.withExclusiveCompanyLock(COMPANY_ID, async () => {
      try {
        await RestoreService.restoreExistingCompany({
          targetCompanyId: COMPANY_ID,
          archivePath,
          passphrase: PASSPHRASE,
          confirmReplaceExisting: true,
          confirmCompanyCode: 'ACME',
          actor: { companyId: COMPANY_ID, userId: SUPER_ADMIN_ID, role: 'SUPER_ADMIN' },
          storageConfig: { storageRoot: tempDir },
          prismaClient: mockDb,
        });
      } catch (e) {
        caughtLockErr = e;
      }
    });

    expect(caughtLockErr).toBeInstanceOf(RestoreServiceError);
    expect((caughtLockErr as RestoreServiceError).code).toBe('RESTORE_IN_PROGRESS');
    expect((caughtLockErr as RestoreServiceError).statusCode).toBe(409);
    expect(createBackupSpy).not.toHaveBeenCalled();

    // 2. When lock is free and DB tx fails AFTER safety backup succeeds -> error carries safetyBackupId & recoveryProcedure
    let caughtTxErr: unknown;
    try {
      await RestoreService.restoreExistingCompany({
        targetCompanyId: COMPANY_ID,
        archivePath,
        passphrase: PASSPHRASE,
        confirmReplaceExisting: true,
        confirmCompanyCode: 'ACME',
        actor: { companyId: COMPANY_ID, userId: SUPER_ADMIN_ID, role: 'SUPER_ADMIN' },
        storageConfig: { storageRoot: tempDir },
        prismaClient: mockDb,
      });
    } catch (e) {
      caughtTxErr = e;
    }

    expect(caughtTxErr).toBeInstanceOf(RestoreServiceError);
    const txErr = caughtTxErr as RestoreServiceError;
    expect(txErr.code).toBe('RESTORE_TRANSACTION_FAILED');
    expect(txErr.safetyBackupId).toBe(fakeSafetyId);
    expect(txErr.recoveryProcedure.length).toBeGreaterThanOrEqual(2);
    // Verify exclusiveLockToken was passed continuously to BackupService.createBackup
    expect(createBackupSpy).toHaveBeenCalledTimes(1);
    expect(typeof createBackupSpy.mock.calls[0][0].exclusiveLockToken).toBe('symbol');
  });

  it('blocks backup and restore with UNRESOLVED_RESTORE_JOURNAL (409) when a corrupt or pending journal exists', async () => {
    const archivePath = await createMinimalValidArchive(tempDir);
    const journalDir = path.join(tempDir, '.restore-journal');
    await fs.promises.mkdir(journalDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(journalDir, `${crypto.randomUUID()}.json`),
      '{not-valid-json',
      { mode: 0o600 }
    );

    const mockDb = {
      company: {
        findUnique: vi.fn().mockResolvedValue({ id: COMPANY_ID, code: 'ACME', name: 'Acme Corp' }),
      },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: SUPER_ADMIN_ID,
          companyId: COMPANY_ID,
          role: 'SUPER_ADMIN',
          isActive: true,
        }),
      },
    } as unknown as PrismaClient;

    await expect(
      RestoreService.restoreExistingCompany({
        targetCompanyId: COMPANY_ID,
        archivePath,
        passphrase: PASSPHRASE,
        confirmReplaceExisting: true,
        confirmCompanyCode: 'ACME',
        actor: { companyId: COMPANY_ID, userId: SUPER_ADMIN_ID, role: 'SUPER_ADMIN' },
        storageConfig: { storageRoot: tempDir },
        prismaClient: mockDb,
      })
    ).rejects.toMatchObject({ code: 'UNRESOLVED_RESTORE_JOURNAL', statusCode: 409 });

    await expect(
      BackupService.createBackup({
        companyId: COMPANY_ID,
        passphrase: PASSPHRASE,
        actor: { companyId: COMPANY_ID, userId: SUPER_ADMIN_ID, role: 'SUPER_ADMIN' },
        storageConfig: { storageRoot: tempDir },
        prismaClient: mockDb,
      })
    ).rejects.toMatchObject({ code: 'UNRESOLVED_RESTORE_JOURNAL', statusCode: 409 });
  });

  it('purges only target company PushSubscription rows before reverse company deletion and never restores PushSubscription rows', async () => {
    const archivePath = await createMinimalValidArchive(tempDir);
    const fakeSafetyId = crypto.randomUUID();
    const fakeSafetyPath = path.join(tempDir, 'safety-push.coreerp-backup');

    vi.spyOn(BackupService, 'createBackup').mockResolvedValue({
      backup: {
        version: 1,
        backupId: fakeSafetyId,
        companyId: COMPANY_ID,
        companyCode: 'ACME',
        companyName: 'Acme Corp',
        fileName: 'safety-push.coreerp-backup',
        archiveSizeBytes: 123,
        archiveSha256: 'a'.repeat(64),
        createdAt: NOW_ISO,
        createdByUserId: SUPER_ADMIN_ID,
        triggerType: 'PRE_RESTORE_SAFETY',
        status: 'COMPLETED',
        encryptionMode: 'PASSPHRASE',
        schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
        migrationCount: CURRENT_BACKUP_MIGRATION_COUNT,
        tableCounts: { Company: 1, User: 1 },
        totalRows: 2,
        fileCount: 0,
        totalFileBytes: 0,
        bankSecretCount: 0,
        pinned: true,
      },
      archivePath: fakeSafetyPath,
      companyWatermark: undefined as never,
    });
    vi.spyOn(BackupService, 'verifyBackup').mockResolvedValue({
      valid: true,
      backupId: fakeSafetyId,
      archiveSha256: 'a'.repeat(64),
      entryCount: 46,
      verifiedAt: NOW_ISO,
    } as never);
    vi.spyOn(RestoreAccountingVerifier, 'verifyCompanyInTransaction').mockResolvedValue({
      verified: true,
      companyId: COMPANY_ID,
      trialBalanceTotalDebit: '0',
      trialBalanceTotalCredit: '0',
      postedOrReversedJournalCount: 0,
      documentSequenceCount: 0,
    } as never);

    const deleteOrder: Array<{ model: string; where: Record<string, unknown> }> = [];
    const pushCreateSpy = vi.fn();
    const pushCreateManySpy = vi.fn();

    const txMock: Record<string, unknown> = {
      $queryRaw: vi.fn(async (query: unknown) => {
        const sqlText =
          typeof query === 'object' && query !== null && 'strings' in query
            ? (query as { strings: string[] }).strings.join(' ')
            : String(query);
        if (sqlText.includes('pg_indexes')) {
          return [
            {
              indexname: 'UserBranchAccess_companyId_userId_single_primary_key',
              indexdef:
                'CREATE UNIQUE INDEX "UserBranchAccess_companyId_userId_single_primary_key" ON public."UserBranchAccess" USING btree ("companyId", "userId") WHERE (("isPrimary" = true) AND ("isActive" = true))',
            },
            {
              indexname: 'UserBranchAccess_companyId_userId_branchId_active_key',
              indexdef:
                'CREATE UNIQUE INDEX "UserBranchAccess_companyId_userId_branchId_active_key" ON public."UserBranchAccess" USING btree ("companyId", "userId", "branchId") WHERE ("isActive" = true)',
            },
            {
              indexname: 'Employee_companyId_previousEmployeeId_not_null_key',
              indexdef:
                'CREATE UNIQUE INDEX "Employee_companyId_previousEmployeeId_not_null_key" ON public."Employee" USING btree ("companyId", "previousEmployeeId") WHERE ("previousEmployeeId" IS NOT NULL)',
            },
          ];
        }
        return [{ acquired: true, id: COMPANY_ID, code: 'ACME', name: 'Acme Corp' }];
      }),
      pushSubscription: {
        deleteMany: vi.fn(async (args: { where: Record<string, unknown> }) => {
          deleteOrder.push({ model: 'PushSubscription', where: args.where });
          return { count: 2 };
        }),
        create: pushCreateSpy,
        createMany: pushCreateManySpy,
      },
    };

    for (const desc of BACKUP_COMPANY_MODELS) {
      txMock[desc.delegateName] = {
        deleteMany: vi.fn(async (args: { where: Record<string, unknown> }) => {
          deleteOrder.push({ model: desc.modelName, where: args.where });
          return { count: 0 };
        }),
        create: vi.fn().mockResolvedValue({}),
        createMany: vi.fn().mockResolvedValue({ count: 0 }),
        findFirst: vi.fn().mockResolvedValue(null),
        findUnique: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      };
    }
    (txMock.company as Record<string, unknown>).findUnique = vi.fn().mockResolvedValue({
      id: COMPANY_ID,
      code: 'ACME',
      name: 'Acme Corp',
    });
    (txMock.user as Record<string, unknown>).findUnique = vi.fn().mockResolvedValue({
      id: SUPER_ADMIN_ID,
      companyId: COMPANY_ID,
      role: 'SUPER_ADMIN',
      isActive: true,
    });

    const mockDb = {
      company: {
        findUnique: vi.fn().mockResolvedValue({ id: COMPANY_ID, code: 'ACME', name: 'Acme Corp' }),
      },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: SUPER_ADMIN_ID,
          companyId: COMPANY_ID,
          role: 'SUPER_ADMIN',
          isActive: true,
        }),
      },
      auditLog: {
        create: vi.fn().mockResolvedValue({ id: 'audit-ok' }),
      },
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(txMock)),
    } as unknown as PrismaClient;

    await RestoreService.restoreExistingCompany({
      targetCompanyId: COMPANY_ID,
      archivePath,
      passphrase: PASSPHRASE,
      confirmReplaceExisting: true,
      confirmCompanyCode: 'ACME',
      actor: { companyId: COMPANY_ID, userId: SUPER_ADMIN_ID, role: 'SUPER_ADMIN' },
      storageConfig: { storageRoot: tempDir },
      prismaClient: mockDb,
    });

    // PushSubscription must be purged strictly first and strictly scoped to target companyId
    expect(deleteOrder[0]).toEqual({
      model: 'PushSubscription',
      where: { companyId: COMPANY_ID },
    });

    const pushIdx = deleteOrder.findIndex((d) => d.model === 'PushSubscription');
    const userIdx = deleteOrder.findIndex((d) => d.model === 'User');
    const companyIdx = deleteOrder.findIndex((d) => d.model === 'Company');
    expect(pushIdx).toBe(0);
    expect(pushIdx).toBeLessThan(userIdx);
    expect(userIdx).toBeLessThan(companyIdx);

    // PushSubscription rows must NEVER be inserted/restored
    expect(pushCreateSpy).not.toHaveBeenCalled();
    expect(pushCreateManySpy).not.toHaveBeenCalled();
  });
});

