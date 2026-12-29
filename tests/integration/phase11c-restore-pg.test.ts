/**
 * CoreERP Phase 11C: Atomic Restore Engine & Fresh Installation Recovery
 * PostgreSQL 16 Live Integration & Concurrency Tests
 *
 * Scope & Safety:
 * 1. Dedicated Test Database: Strictly requires COREERP_INTEGRATION_TEST_MODE=true and
 *    TEST_DATABASE_URL targeting isolated localhost:5434/core_erp_integration_test with
 *    DATABASE_URL completely unset.
 * 2. Never connects to production, development, or unit-test databases.
 * 3. Uses configureIntegrationPrismaClient(), verifies PostgreSQL major version 16, and
 *    verifies current_database() === 'core_erp_integration_test' (fail-closed).
 * 4. Marks tests as BLOCKED / NOT RUN when integration mode or port 5434 is absent/unreachable.
 * 5. Tests:
 *    - Complete Fresh Installation Recovery (empty DB -> full 45-model restore, rotated
 *      BANK_ENCRYPTION_KEY across all 4 encrypted bank surfaces, receipts + branding files,
 *      parent-child AccountGroup, JournalEntry.reversalOfId, EmployeeWorkPolicyRevision trigger,
 *      DocumentNumberSequence counters, Notification null Json, SystemSetting exclusion,
 *      BACKUP_HISTORY_V1 exclusion, AuthService session invalidation, accounting verification,
 *      and second fresh-install rejection with FRESH_INSTALL_NOT_ELIGIBLE).
 *    - Existing Company Restore (mandatory verified & pinned PRE_RESTORE_SAFETY backup,
 *      host BACKUP_HISTORY_V1 preservation, strict multi-company isolation vs Company B &
 *      branding/_setup, session invalidation).
 *    - Atomic Rollback on Failure (accounting verification failure, post-file-promotion DB
 *      failure rolling back BOTH DB rows and live receipt/branding files, cross-company
 *      GLOBAL_UNIQUE_CONFLICT rejection, and safetyBackupId/recoveryProcedure reporting).
 *    - Genuine Two-Connection PostgreSQL 16 Advisory Lock Contention during restore.
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { Prisma, PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BRANDING_ASSETS_SETTING_KEY } from '../../src/shared/branding.js';
import {
  configureIntegrationPrismaClient,
  resetPrismaClientForTesting,
} from '../../src/server/db/client.js';
import { EncryptionService } from '../../src/server/security/encryption.service.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import {
  BACKUP_HISTORY_SETTING_KEY,
  BackupService,
  computeCompanyBackupAdvisoryLockKeys,
} from '../../src/server/services/backup.service.js';
import { BACKUP_COMPANY_MODELS } from '../../src/server/services/backup-schema-registry.js';
import { BrandingAssetService } from '../../src/server/services/branding-asset.service.js';
import { RestoreJournalService } from '../../src/server/services/restore-journal.service.js';
import { RestoreReconcilerService } from '../../src/server/services/restore-reconciler.service.js';
import { RestoreValidatorService } from '../../src/server/services/restore-validator.service.js';
import {
  RestoreService,
  RestoreServiceError,
} from '../../src/server/services/restore.service.js';
import {
  computeFreshInstallBootstrapLockKeys,
  SetupService,
} from '../../src/server/services/setup.service.js';
import {
  assertHardCrashTermination,
  checkTcpPortReachable,
  disconnectIntegrationClients,
  generateUniqueFixtureIdentifiers,
  INTEGRATION_TEST_DB_NAME,
  validateIntegrationDatabaseTarget,
  wipeCompanyRecordsAtomically,
} from '../helpers/integration-fixture-manager.js';

const FAST_TEST_KDF = { N: 1024, r: 8, p: 1, keyLen: 32 };
const BACKUP_PASSPHRASE = 'PG16-Phase11C-Restore-Passphrase-2026!';
const KEY_V1 = '1'.repeat(64);
const KEY_V2 = '2'.repeat(64);

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function wipeCompanyRowsInReverseOrder(db: PrismaClient, companyId: string): Promise<void> {
  await wipeCompanyRecordsAtomically(db, companyId, BACKUP_COMPANY_MODELS);
}

/**
 * Creates a self-contained, restore-valid "Phase 11C Alpha Corp" company fixture with its own
 * unique identifiers, active SUPER_ADMIN actor, balanced POSTED JournalEntry, receipt PDF, and
 * branding PNG/meta files inside the caller's isolated `storageRoot`.
 */
async function createIsolatedAlphaFixture(db: PrismaClient, storageRoot: string) {
  const tok = generateUniqueFixtureIdentifiers('P11CA');
  const company = await db.company.create({
    data: {
      code: tok.companyCode,
      name: 'Phase 11C Alpha Corp',
      currency: 'USD',
      timezone: 'UTC',
      isConfigured: true,
    },
  });
  const superAdmin = await db.user.create({
    data: {
      companyId: company.id,
      email: `super_${tok.runToken}@alpha.test`,
      fullName: 'Alpha SuperAdmin',
      passwordHash: '$2b$10$dummyhashfortestingonly1234567890123456789012345678901',
      role: 'SUPER_ADMIN',
      isActive: true,
      tokenVersion: 4,
    },
  });

  const rootAssetGroup = await db.accountGroup.create({
    data: {
      companyId: company.id,
      code: '1000',
      name: 'Assets',
      rootType: 'ASSET',
      isSystem: true,
    },
  });
  const cashBankGroup = await db.accountGroup.create({
    data: {
      companyId: company.id,
      code: '1100',
      name: 'Cash & Bank',
      rootType: 'ASSET',
      parentGroupId: rootAssetGroup.id,
      isSystem: true,
    },
  });
  const incomeGroup = await db.accountGroup.create({
    data: {
      companyId: company.id,
      code: '4000',
      name: 'Income',
      rootType: 'INCOME',
      isSystem: true,
    },
  });
  const liabilityGroup = await db.accountGroup.create({
    data: {
      companyId: company.id,
      code: '2000',
      name: 'Liabilities',
      rootType: 'LIABILITY',
      isSystem: true,
    },
  });

  const cashLedger = await db.accountLedger.create({
    data: {
      companyId: company.id,
      groupId: cashBankGroup.id,
      code: '1101',
      name: 'Cash',
      currency: 'USD',
      openingBalance: new Prisma.Decimal('0.0000'),
      openingBalanceType: 'DEBIT',
    },
  });
  const salesLedger = await db.accountLedger.create({
    data: {
      companyId: company.id,
      groupId: incomeGroup.id,
      code: '4100',
      name: 'Sales Revenue',
      currency: 'USD',
      openingBalanceType: 'CREDIT',
    },
  });
  const empPayableLedger = await db.accountLedger.create({
    data: {
      companyId: company.id,
      groupId: liabilityGroup.id,
      code: '2101',
      name: 'Employee Main Ledger - Jane',
      currency: 'USD',
      openingBalanceType: 'CREDIT',
      paymentClassification: 'EMPLOYEE_PAYABLE',
    },
  });

  const jePosted = await db.journalEntry.create({
    data: {
      companyId: company.id,
      voucherNumber: 'JV-2026-0001',
      entryDate: new Date('2026-06-01T00:00:00.000Z'),
      narration: 'Baseline opening receipt posting',
      status: 'POSTED',
      totalDebit: new Prisma.Decimal('500.0000'),
      totalCredit: new Prisma.Decimal('500.0000'),
      postedAt: new Date('2026-06-01T10:00:00.000Z'),
      postedByUserId: superAdmin.id,
      createdByUserId: superAdmin.id,
    },
  });
  await db.journalLine.createMany({
    data: [
      {
        journalId: jePosted.id,
        companyId: company.id,
        ledgerId: cashLedger.id,
        lineNumber: 1,
        debit: new Prisma.Decimal('500.0000'),
        credit: new Prisma.Decimal('0.0000'),
      },
      {
        journalId: jePosted.id,
        companyId: company.id,
        ledgerId: salesLedger.id,
        lineNumber: 2,
        debit: new Prisma.Decimal('0.0000'),
        credit: new Prisma.Decimal('500.0000'),
      },
    ],
  });

  const employee = await db.employee.create({
    data: {
      companyId: company.id,
      employeeCode: 'EMP-001',
      fullName: 'Jane Doe',
      dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
      ledgerId: empPayableLedger.id,
    },
  });
  await db.accountLedger.update({
    where: { id: empPayableLedger.id },
    data: { employeeId: employee.id },
  });

  const receiptFileName = 'alpha-exp-receipt.pdf';
  const receiptFileBytes = Buffer.from('%PDF-1.4\nAlpha Expense Receipt Content 11C\n%%EOF');
  const receiptFileSha = sha256Hex(receiptFileBytes);
  const receiptsDir = path.join(storageRoot, 'receipts', company.id);
  const receiptPath = path.join(receiptsDir, receiptFileName);
  await fs.promises.mkdir(receiptsDir, { recursive: true });
  await fs.promises.writeFile(receiptPath, receiptFileBytes);

  const claim = await db.expenseClaim.create({
    data: {
      companyId: company.id,
      claimNumber: 'EXP-2026-0001',
      employeeId: employee.id,
      title: 'Client travel',
      originalExpenseDate: new Date('2026-06-12T00:00:00.000Z'),
      totalAmount: new Prisma.Decimal('180.5000'),
      payableLedgerId: empPayableLedger.id,
    },
  });
  await db.expenseClaimAttachment.create({
    data: {
      claimId: claim.id,
      companyId: company.id,
      fileName: receiptFileName,
      storageKey: `${company.id}/${receiptFileName}`,
      mimeType: 'application/pdf',
      fileSizeBytes: receiptFileBytes.length,
      sha256Hash: receiptFileSha,
      uploadedByUserId: superAdmin.id,
    },
  });

  const brandingLogoId = crypto.randomUUID();
  const logoBytes = Buffer.from('FAKE-PNG-HEADER-ALPHA-LOGO-11C');
  const logoSha = sha256Hex(logoBytes);
  const brandingDir = path.join(storageRoot, 'branding', company.id);
  await fs.promises.mkdir(brandingDir, { recursive: true });
  await fs.promises.writeFile(path.join(brandingDir, `${brandingLogoId}.png`), logoBytes);
  await fs.promises.writeFile(
    path.join(brandingDir, `${brandingLogoId}.meta.json`),
    JSON.stringify({ id: brandingLogoId, slot: 'logo', mimeType: 'image/png', sha256Hash: logoSha })
  );
  await db.companySetting.create({
    data: {
      companyId: company.id,
      key: BRANDING_ASSETS_SETTING_KEY,
      value: JSON.stringify({
        logo: {
          id: brandingLogoId,
          status: 'ACTIVE',
          mimeType: 'image/png',
          sha256Hash: logoSha,
        },
      }),
    },
  });

  return {
    tok,
    company,
    superAdmin,
    cashBankGroup,
    receiptPath,
    brandingDir,
  };
}

describe('PostgreSQL 16 Integration Test: Phase 11C Atomic Restore Engine & Fresh Install Recovery', () => {
  let blockedReason: string | null = null;
  let isDbConnected = false;
  let testPrisma: PrismaClient | null = null;
  let secondPrisma: PrismaClient | null = null;
  let tmpStorageRoot = '';

  const ownedCompanyIds: string[] = [];
  let globalSettingKey = '';

  const originalEnv = {
    BANK_ENCRYPTION_KEY: process.env.BANK_ENCRYPTION_KEY,
    BANK_ACTIVE_KEY_ID: process.env.BANK_ACTIVE_KEY_ID,
    BANK_HISTORICAL_KEYS: process.env.BANK_HISTORICAL_KEYS,
    SESSION_SECRET: process.env.SESSION_SECRET,
  };

  beforeAll(async () => {
    const target = validateIntegrationDatabaseTarget({
      integrationMode: process.env.COREERP_INTEGRATION_TEST_MODE,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      databaseUrl: process.env.DATABASE_URL,
      suiteLabel: 'Phase 11C Restore Engine PostgreSQL 16 integration test',
    });

    if (target.status === 'blocked') {
      blockedReason = target.reason;
      console.warn(`\n${blockedReason}\n`);
      return;
    }

    const probe = await checkTcpPortReachable(target.host, target.port);
    if (!probe.reachable) {
      blockedReason =
        `[BLOCKED / NOT RUN] PostgreSQL 16 integration database is unreachable at ${target.host}:${target.port} ` +
        `(${probe.code || 'UNREACHABLE'}).`;
      console.warn(`\n${blockedReason}\n`);
      return;
    }

    testPrisma = configureIntegrationPrismaClient(target.cleanedUrl);
    secondPrisma = new PrismaClient({ datasources: { db: { url: target.cleanedUrl } } });
    await Promise.all([testPrisma.$connect(), secondPrisma.$connect()]);

    expect(process.env.DATABASE_URL).toBeUndefined();
    expect(process.env.COREERP_INTEGRATION_TEST_MODE).toBe('true');

    const versionResult = await testPrisma.$queryRawUnsafe<Array<{ version: string }>>(
      'SELECT version();'
    );
    if (!/PostgreSQL\s+16\b/i.test(versionResult[0]?.version || '')) {
      throw new Error('[SECURITY FATAL] Integration test requires PostgreSQL major version 16.');
    }

    const dbRows = await testPrisma.$queryRawUnsafe<Array<{ db_name: string }>>(
      'SELECT current_database() AS db_name;'
    );
    if (dbRows[0]?.db_name !== INTEGRATION_TEST_DB_NAME) {
      throw new Error(
        `[SECURITY FATAL] Integration client connected to unexpected database "${dbRows[0]?.db_name || 'unknown'}".`
      );
    }

    isDbConnected = true;
    tmpStorageRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'coreerp-p11c-pg16-'));

    process.env.BANK_ENCRYPTION_KEY = KEY_V1;
    process.env.BANK_ACTIVE_KEY_ID = 'p11ck1';
    process.env.BANK_HISTORICAL_KEYS = '{}';
    if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) {
      process.env.SESSION_SECRET = 'phase11c_integration_session_secret_0123456789abcdef';
    }
    EncryptionService.resetKeyRingForTesting();
  });

  afterAll(async () => {
    try {
      if (isDbConnected && testPrisma) {
        for (const cid of ownedCompanyIds) {
          await wipeCompanyRowsInReverseOrder(testPrisma, cid).catch(() => undefined);
        }
        if (globalSettingKey) {
          await testPrisma.systemSetting
            .deleteMany({ where: { key: globalSettingKey } })
            .catch(() => undefined);
        }
      }
    } finally {
      for (const [k, v] of Object.entries(originalEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      EncryptionService.resetKeyRingForTesting();

      if (tmpStorageRoot) {
        await fs.promises.rm(tmpStorageRoot, { recursive: true, force: true }).catch(() => undefined);
      }

      const clientsToDisconnect: Array<{ label: string; client: PrismaClient }> = [];
      if (secondPrisma) clientsToDisconnect.push({ label: 'secondPrisma', client: secondPrisma });
      if (testPrisma) clientsToDisconnect.push({ label: 'testPrisma', client: testPrisma });
      await disconnectIntegrationClients(clientsToDisconnect);
      resetPrismaClientForTesting();
    }
  });

  it('executes complete Fresh Installation Recovery across rotated BANK_ENCRYPTION_KEY, restores files & accounting integrity, invalidates sessions, and blocks re-run', async () => {
    if (!isDbConnected || !testPrisma) {
      console.warn(blockedReason || '[BLOCKED / NOT RUN]');
      return;
    }

    // Ensure clean database state for genuine fresh-install verification
    const existingCompanies = await testPrisma.company.findMany({ select: { id: true } });
    for (const c of existingCompanies) {
      await wipeCompanyRowsInReverseOrder(testPrisma, c.id);
    }

    const tokA = generateUniqueFixtureIdentifiers('P11CA');
    globalSettingKey = `P11C_GLOBAL_${tokA.runToken}`;

    // Platform-global SystemSetting MUST survive wipe and restore completely untouched
    await testPrisma.systemSetting.create({
      data: {
        key: globalSettingKey,
        value: 'GLOBAL_PLATFORM_INVARIANT',
        isSecret: false,
      },
    });

    // Seed rich Company A covering accounting, self-references, 4 encrypted bank surfaces,
    // quotations/invoices/receipts, employees/policy trigger/payroll, expenses + receipt file,
    // branding files, payment voucher, sequences, null-JSON notification, and BACKUP_HISTORY_V1.
    const companyA = await testPrisma.company.create({
      data: {
        code: tokA.companyCode,
        name: 'Phase 11C Alpha Corp',
        currency: 'USD',
        timezone: 'UTC',
        isConfigured: true,
      },
    });
    ownedCompanyIds.push(companyA.id);

    const superAdmin = await testPrisma.user.create({
      data: {
        companyId: companyA.id,
        email: `super_${tokA.runToken}@alpha.test`,
        fullName: 'Alpha SuperAdmin',
        passwordHash: '$2b$10$dummyhashfortestingonly1234567890123456789012345678901',
        role: 'SUPER_ADMIN',
        isActive: true,
        tokenVersion: 4,
      },
    });

    // Mint a valid pre-restore session token BEFORE backup
    const preRestoreToken = AuthService.generateSessionToken({
      userId: superAdmin.id,
      companyId: companyA.id,
      email: superAdmin.email,
      role: 'SUPER_ADMIN',
      tokenVersion: superAdmin.tokenVersion,
    });
    const verifiedPrePayload = AuthService.verifySessionToken(preRestoreToken);
    expect(verifiedPrePayload).not.toBeNull();
    const preSessionUser = await AuthService.validateSessionUser(verifiedPrePayload!);
    expect(preSessionUser?.id).toBe(superAdmin.id);

    // Account Groups (parent -> child self-reference)
    const rootAssetGroup = await testPrisma.accountGroup.create({
      data: {
        companyId: companyA.id,
        code: '1000',
        name: 'Assets',
        rootType: 'ASSET',
        isSystem: true,
      },
    });
    const cashBankGroup = await testPrisma.accountGroup.create({
      data: {
        companyId: companyA.id,
        code: '1100',
        name: 'Cash & Bank',
        rootType: 'ASSET',
        parentGroupId: rootAssetGroup.id,
        isSystem: true,
      },
    });
    const incomeGroup = await testPrisma.accountGroup.create({
      data: {
        companyId: companyA.id,
        code: '4000',
        name: 'Income',
        rootType: 'INCOME',
        isSystem: true,
      },
    });
    const liabilityGroup = await testPrisma.accountGroup.create({
      data: {
        companyId: companyA.id,
        code: '2000',
        name: 'Liabilities',
        rootType: 'LIABILITY',
        isSystem: true,
      },
    });

    const cashLedger = await testPrisma.accountLedger.create({
      data: {
        companyId: companyA.id,
        groupId: cashBankGroup.id,
        code: '1101',
        name: 'Cash',
        currency: 'USD',
        openingBalance: new Prisma.Decimal('0.0000'),
        openingBalanceType: 'DEBIT',
      },
    });
    const bankLedger = await testPrisma.accountLedger.create({
      data: {
        companyId: companyA.id,
        groupId: cashBankGroup.id,
        code: '1102',
        name: 'Operating Bank',
        currency: 'USD',
        openingBalance: new Prisma.Decimal('5000.2500'),
        openingBalanceType: 'DEBIT',
      },
    });
    const arLedger = await testPrisma.accountLedger.create({
      data: {
        companyId: companyA.id,
        groupId: rootAssetGroup.id,
        code: '1200',
        name: 'Accounts Receivable',
        currency: 'USD',
      },
    });
    const salesLedger = await testPrisma.accountLedger.create({
      data: {
        companyId: companyA.id,
        groupId: incomeGroup.id,
        code: '4100',
        name: 'Sales Revenue',
        currency: 'USD',
        openingBalanceType: 'CREDIT',
      },
    });
    const empPayableLedger = await testPrisma.accountLedger.create({
      data: {
        companyId: companyA.id,
        groupId: liabilityGroup.id,
        code: '2101',
        name: 'Employee Main Ledger - Jane',
        currency: 'USD',
        openingBalanceType: 'CREDIT',
        paymentClassification: 'EMPLOYEE_PAYABLE',
      },
    });

    // Surface 1: CompanyBankAccount encrypted fields
    const bankAccount = await testPrisma.companyBankAccount.create({
      data: {
        companyId: companyA.id,
        bankName: 'Alpha Reserve Bank',
        accountHolderName: 'Phase 11C Alpha Corp',
        accountNumber: EncryptionService.encrypt('ALPHA-ACCT-77889900'),
        routingCode: EncryptionService.encrypt('ALPH0001234'),
        iban: EncryptionService.encrypt('DE89370400440532013000'),
        isDefault: true,
        isActive: true,
        ledgerId: bankLedger.id,
      },
    });

    // Surface 2: CompanySetting COMPANY_BANK_ACCOUNT_V1 + BRANDING_ASSETS_V1 + BACKUP_HISTORY_V1
    const brandingLogoId = crypto.randomUUID();
    const logoBytes = Buffer.from('FAKE-PNG-HEADER-ALPHA-LOGO-11C');
    const logoSha = sha256Hex(logoBytes);
    const logoMetaBytes = Buffer.from(
      JSON.stringify({ id: brandingLogoId, slot: 'logo', mimeType: 'image/png', sha256Hash: logoSha })
    );
    const companyBrandingDir = path.join(tmpStorageRoot, 'branding', companyA.id);
    await fs.promises.mkdir(companyBrandingDir, { recursive: true });
    await fs.promises.writeFile(path.join(companyBrandingDir, `${brandingLogoId}.png`), logoBytes);
    await fs.promises.writeFile(
      path.join(companyBrandingDir, `${brandingLogoId}.meta.json`),
      logoMetaBytes
    );

    await testPrisma.companySetting.createMany({
      data: [
        {
          companyId: companyA.id,
          key: 'DEFAULT_CASH_LEDGER_ID',
          value: cashLedger.id,
        },
        {
          companyId: companyA.id,
          key: 'COMPANY_BANK_DETAILS_V1',
          value: JSON.stringify({
            bankName: 'Legacy Bank',
            accountNumberEnc: EncryptionService.encrypt('LEGACY-ACCT-112233'),
            upiIdEnc: EncryptionService.encrypt('alpha@okaxis'),
          }),
        },
        {
          companyId: companyA.id,
          key: `DOC_BRANDING_SNAPSHOT:INV-${tokA.runToken}`,
          value: JSON.stringify({
            bankDetails: {
              accountNumberEnc: EncryptionService.encrypt('SNAP-ACCT-556677'),
              upiIdEnc: EncryptionService.encrypt('snap@okhdfc'),
            },
          }),
        },
        {
          companyId: companyA.id,
          key: BRANDING_ASSETS_SETTING_KEY,
          value: JSON.stringify({
            logo: {
              id: brandingLogoId,
              status: 'ACTIVE',
              mimeType: 'image/png',
              sha256Hash: logoSha,
            },
          }),
        },
        {
          companyId: companyA.id,
          key: BACKUP_HISTORY_SETTING_KEY,
          value: JSON.stringify([{ backupId: 'pre-existing-host-history', status: 'COMPLETED' }]),
        },
      ],
    });

    // Surface 4: CompanySettingsChangeRequest with encrypted bank payload
    const changeReq = await testPrisma.companySettingsChangeRequest.create({
      data: {
        companyId: companyA.id,
        requestedById: superAdmin.id,
        status: 'PENDING',
        payload: {
          type: 'COMPANY_BANK_DETAILS',
          bankDetailsRecord: {
            accountNumberEnc: EncryptionService.encrypt('PENDING-CR-ACCT-445566'),
            upiIdEnc: EncryptionService.encrypt('pending@okicici'),
          },
        },
      },
    });

    // DocumentNumberSequence preservation check
    const seq = await testPrisma.documentNumberSequence.create({
      data: {
        companyId: companyA.id,
        documentType: 'INVOICE',
        prefix: 'INV',
        fiscalYear: '2026',
        currentNumber: 42,
        paddingZeros: 5,
      },
    });

    // Balanced JournalEntry + Reversal JournalEntry (self-reference on reversalOfId)
    const jeOriginal = await testPrisma.journalEntry.create({
      data: {
        companyId: companyA.id,
        voucherNumber: 'JV-2026-0001',
        entryDate: new Date('2026-06-01T00:00:00.000Z'),
        narration: 'Invoice posting',
        status: 'REVERSED',
        totalDebit: new Prisma.Decimal('1250.7500'),
        totalCredit: new Prisma.Decimal('1250.7500'),
        postedAt: new Date('2026-06-01T10:00:00.000Z'),
        postedByUserId: superAdmin.id,
        reversedAt: new Date('2026-06-02T10:00:00.000Z'),
        reversedByUserId: superAdmin.id,
        createdByUserId: superAdmin.id,
      },
    });
    await testPrisma.journalLine.createMany({
      data: [
        {
          journalId: jeOriginal.id,
          companyId: companyA.id,
          ledgerId: arLedger.id,
          lineNumber: 1,
          debit: new Prisma.Decimal('1250.7500'),
          credit: new Prisma.Decimal('0.0000'),
        },
        {
          journalId: jeOriginal.id,
          companyId: companyA.id,
          ledgerId: salesLedger.id,
          lineNumber: 2,
          debit: new Prisma.Decimal('0.0000'),
          credit: new Prisma.Decimal('1250.7500'),
        },
      ],
    });

    const jeReversal = await testPrisma.journalEntry.create({
      data: {
        companyId: companyA.id,
        voucherNumber: 'JV-2026-0002',
        entryDate: new Date('2026-06-02T00:00:00.000Z'),
        narration: 'Reversal of JV-2026-0001',
        status: 'POSTED',
        totalDebit: new Prisma.Decimal('1250.7500'),
        totalCredit: new Prisma.Decimal('1250.7500'),
        reversalOfId: jeOriginal.id,
        postedAt: new Date('2026-06-02T10:00:00.000Z'),
        postedByUserId: superAdmin.id,
        createdByUserId: superAdmin.id,
      },
    });
    await testPrisma.journalLine.createMany({
      data: [
        {
          journalId: jeReversal.id,
          companyId: companyA.id,
          ledgerId: salesLedger.id,
          lineNumber: 1,
          debit: new Prisma.Decimal('1250.7500'),
          credit: new Prisma.Decimal('0.0000'),
        },
        {
          journalId: jeReversal.id,
          companyId: companyA.id,
          ledgerId: arLedger.id,
          lineNumber: 2,
          debit: new Prisma.Decimal('0.0000'),
          credit: new Prisma.Decimal('1250.7500'),
        },
      ],
    });

    // Customer, Quotation + QuotationLine, Invoice + InvoiceLine, CustomerReceipt + ReceiptAllocation
    const customer = await testPrisma.customer.create({
      data: {
        companyId: companyA.id,
        code: 'CUST-001',
        name: 'Beta Client LLC',
        receivableLedgerId: arLedger.id,
      },
    });
    const quotation = await testPrisma.quotation.create({
      data: {
        companyId: companyA.id,
        quotationNumber: 'QT-2026-0001',
        customerId: customer.id,
        customerName: customer.name,
        quotationDate: new Date('2026-06-01T00:00:00.000Z'),
        validUntilDate: new Date('2026-06-30T00:00:00.000Z'),
        status: 'ACCEPTED',
        subtotal: new Prisma.Decimal('1000.0000'),
        total: new Prisma.Decimal('1000.0000'),
        createdByUserId: superAdmin.id,
      },
    });
    await testPrisma.quotationLine.create({
      data: {
        quotationId: quotation.id,
        lineNumber: 1,
        itemDescription: 'Consulting',
        quantity: new Prisma.Decimal('10.0000'),
        unitPrice: new Prisma.Decimal('100.0000'),
        lineTotal: new Prisma.Decimal('1000.0000'),
      },
    });
    const invoice = await testPrisma.invoice.create({
      data: {
        companyId: companyA.id,
        invoiceNumber: 'INV-2026-0001',
        quotationId: quotation.id,
        customerId: customer.id,
        customerName: customer.name,
        invoiceDate: new Date('2026-06-05T00:00:00.000Z'),
        dueDate: new Date('2026-07-05T00:00:00.000Z'),
        status: 'PARTIALLY_PAID',
        subtotal: new Prisma.Decimal('1000.0000'),
        total: new Prisma.Decimal('1000.0000'),
        amountPaid: new Prisma.Decimal('400.0000'),
        balanceDue: new Prisma.Decimal('600.0000'),
        journalEntryId: jeOriginal.id,
        createdByUserId: superAdmin.id,
      },
    });
    await testPrisma.invoiceLine.create({
      data: {
        invoiceId: invoice.id,
        lineNumber: 1,
        itemDescription: 'Consulting',
        quantity: new Prisma.Decimal('10.0000'),
        unitPrice: new Prisma.Decimal('100.0000'),
        lineTotal: new Prisma.Decimal('1000.0000'),
        revenueLedgerId: salesLedger.id,
      },
    });
    const jeReceipt = await testPrisma.journalEntry.create({
      data: {
        companyId: companyA.id,
        voucherNumber: 'JV-2026-0003',
        entryDate: new Date('2026-06-10T00:00:00.000Z'),
        narration: 'Customer receipt REC-2026-0001 posting',
        status: 'POSTED',
        totalDebit: new Prisma.Decimal('500.0000'),
        totalCredit: new Prisma.Decimal('500.0000'),
        postedAt: new Date('2026-06-10T10:00:00.000Z'),
        postedByUserId: superAdmin.id,
        createdByUserId: superAdmin.id,
      },
    });
    await testPrisma.journalLine.createMany({
      data: [
        {
          journalId: jeReceipt.id,
          companyId: companyA.id,
          ledgerId: bankLedger.id,
          lineNumber: 1,
          debit: new Prisma.Decimal('500.0000'),
          credit: new Prisma.Decimal('0.0000'),
        },
        {
          journalId: jeReceipt.id,
          companyId: companyA.id,
          ledgerId: arLedger.id,
          lineNumber: 2,
          debit: new Prisma.Decimal('0.0000'),
          credit: new Prisma.Decimal('500.0000'),
        },
      ],
    });
    const receipt = await testPrisma.customerReceipt.create({
      data: {
        companyId: companyA.id,
        receiptNumber: 'REC-2026-0001',
        receiptDate: new Date('2026-06-10T00:00:00.000Z'),
        customerId: customer.id,
        amount: new Prisma.Decimal('500.0000'),
        allocatedTotal: new Prisma.Decimal('400.0000'),
        unallocatedAmount: new Prisma.Decimal('100.0000'),
        paymentMethod: 'BANK_TRANSFER',
        receivingLedgerId: bankLedger.id,
        receivableLedgerId: arLedger.id,
        journalEntryId: jeReceipt.id,
        status: 'POSTED',
        createdByUserId: superAdmin.id,
      },
    });
    await testPrisma.receiptAllocation.create({
      data: {
        companyId: companyA.id,
        receiptId: receipt.id,
        invoiceId: invoice.id,
        allocatedAmount: new Prisma.Decimal('400.0000'),
      },
    });

    // Employee + symmetric AccountLedger.employeeId + 2 non-overlapping EmployeeWorkPolicyRevisions (trigger check!)
    const employee = await testPrisma.employee.create({
      data: {
        companyId: companyA.id,
        employeeCode: 'EMP-001',
        fullName: 'Jane Doe',
        dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
        ledgerId: empPayableLedger.id,
      },
    });
    await testPrisma.accountLedger.update({
      where: { id: empPayableLedger.id },
      data: { employeeId: employee.id },
    });
    await testPrisma.employeeWorkPolicyRevision.createMany({
      data: [
        {
          companyId: companyA.id,
          employeeId: employee.id,
          dailyWorkingHours: new Prisma.Decimal('8.00'),
          monthlyLeaveAllowance: new Prisma.Decimal('2.00'),
          effectiveFrom: new Date('2025-01-01T00:00:00.000Z'),
          effectiveTo: new Date('2025-12-31T00:00:00.000Z'),
          createdByUserId: superAdmin.id,
        },
        {
          companyId: companyA.id,
          employeeId: employee.id,
          dailyWorkingHours: new Prisma.Decimal('7.50'),
          monthlyLeaveAllowance: new Prisma.Decimal('2.50'),
          effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
          effectiveTo: null,
          createdByUserId: superAdmin.id,
        },
      ],
    });

    // ExpenseClaim + ExpenseClaimAttachment + real receipt file on disk
    const receiptFileBytes = Buffer.from('%PDF-1.4\nAlpha Expense Receipt Content 11C\n%%EOF');
    const receiptFileSha = sha256Hex(receiptFileBytes);
    const receiptFileName = 'alpha-exp-receipt.pdf';
    const companyReceiptsDir = path.join(tmpStorageRoot, 'receipts', companyA.id);
    await fs.promises.mkdir(companyReceiptsDir, { recursive: true });
    await fs.promises.writeFile(path.join(companyReceiptsDir, receiptFileName), receiptFileBytes);

    const claim = await testPrisma.expenseClaim.create({
      data: {
        companyId: companyA.id,
        claimNumber: 'EXP-2026-0001',
        employeeId: employee.id,
        title: 'Client travel',
        originalExpenseDate: new Date('2026-06-12T00:00:00.000Z'),
        totalAmount: new Prisma.Decimal('180.5000'),
        payableLedgerId: empPayableLedger.id,
      },
    });
    await testPrisma.expenseClaimAttachment.create({
      data: {
        claimId: claim.id,
        companyId: companyA.id,
        fileName: receiptFileName,
        storageKey: `${companyA.id}/${receiptFileName}`,
        mimeType: 'application/pdf',
        fileSizeBytes: receiptFileBytes.length,
        sha256Hash: receiptFileSha,
        uploadedByUserId: superAdmin.id,
      },
    });

    // PaymentVoucher (Cash payment source with bankAccountId: null)
    await testPrisma.paymentVoucher.create({
      data: {
        companyId: companyA.id,
        voucherNumber: 'PV-2026-0001',
        voucherDate: new Date('2026-06-15T00:00:00.000Z'),
        category: 'SALARY_EMPLOYEE',
        paidToLedgerId: empPayableLedger.id,
        bankAccountId: null,
        paymentFromLedgerId: cashLedger.id,
        amount: new Prisma.Decimal('250.0000'),
        settlementAmount: new Prisma.Decimal('250.0000'),
        excessAdvanceAmount: new Prisma.Decimal('0.0000'),
        paymentMethod: 'CASH',
        narration: 'Cash salary advance',
        status: 'DRAFT',
        createdByUserId: superAdmin.id,
      },
    });

    // Notification with SQL NULL metadata (tests Prisma.DbNull hydration!)
    const notif = await testPrisma.notification.create({
      data: {
        companyId: companyA.id,
        dedupeKey: `notif-${tokA.runToken}`,
        type: 'ATTENDANCE_ALERT',
        title: 'Null Metadata Check',
        message: 'Testing Prisma.DbNull roundtrip',
        actionUrl: '/attendance',
        metadata: Prisma.DbNull,
      },
    });

    // 1. Create encrypted backup under KEY_V1
    const backupRes = await BackupService.createBackup({
      companyId: companyA.id,
      passphrase: BACKUP_PASSPHRASE,
      actor: { companyId: companyA.id, userId: superAdmin.id, role: 'SUPER_ADMIN' },
      kdfParamsOverride: FAST_TEST_KDF,
      storageConfig: { storageRoot: tmpStorageRoot },
      prismaClient: testPrisma,
    });
    expect(fs.existsSync(backupRes.archivePath)).toBe(true);

    // 2. Simulate full ERP reinstallation: wipe Company A from DB and delete live company files
    await wipeCompanyRowsInReverseOrder(testPrisma, companyA.id);
    await fs.promises.rm(companyReceiptsDir, { recursive: true, force: true });
    await fs.promises.rm(companyBrandingDir, { recursive: true, force: true });

    expect(await testPrisma.company.count()).toBe(0);
    expect(await testPrisma.user.count()).toBe(0);

    // 3. Rotate BANK_ENCRYPTION_KEY to brand-new KEY_V2 (simulating new server key)
    process.env.BANK_ENCRYPTION_KEY = KEY_V2;
    process.env.BANK_ACTIVE_KEY_ID = 'p11ck2';
    process.env.BANK_HISTORICAL_KEYS = '{}';
    EncryptionService.resetKeyRingForTesting();

    // 4. Execute Fresh Installation Recovery
    const restoreRes = await RestoreService.restoreFreshInstallation({
      archivePath: backupRes.archivePath,
      passphrase: BACKUP_PASSPHRASE,
      confirmFreshInstallRecovery: true,
      storageConfig: { storageRoot: tmpStorageRoot },
      prismaClient: testPrisma,
    });

    expect(restoreRes.mode).toBe('FRESH_INSTALL');
    expect(restoreRes.companyId).toBe(companyA.id);
    expect(restoreRes.accountingVerification.verified).toBe(true);
    expect(restoreRes.accountingVerification.trialBalanceTotalDebit).toBe('3001.5');
    expect(restoreRes.accountingVerification.trialBalanceTotalCredit).toBe('3001.5');
    expect(restoreRes.filesRestored.receiptFileCount).toBe(1);
    expect(restoreRes.filesRestored.brandingFileCount).toBe(2);
    expect(restoreRes.invalidatedUserSessions).toBe(1);

    // 5. Verify restored DB fidelity (UUIDs, Decimals, sequences, self-refs, triggers, null Json)
    const restoredSeq = await testPrisma.documentNumberSequence.findUnique({ where: { id: seq.id } });
    expect(restoredSeq?.currentNumber).toBe(42);
    expect(restoredSeq?.paddingZeros).toBe(5);

    const restoredBankLedger = await testPrisma.accountLedger.findUnique({ where: { id: bankLedger.id } });
    expect(restoredBankLedger?.openingBalance.toFixed(4)).toBe('5000.2500');

    const restoredChildGroup = await testPrisma.accountGroup.findUnique({ where: { id: cashBankGroup.id } });
    expect(restoredChildGroup?.parentGroupId).toBe(rootAssetGroup.id);

    const restoredReversal = await testPrisma.journalEntry.findUnique({ where: { id: jeReversal.id } });
    expect(restoredReversal?.reversalOfId).toBe(jeOriginal.id);

    const restoredRevisions = await testPrisma.employeeWorkPolicyRevision.findMany({
      where: { companyId: companyA.id },
      orderBy: { effectiveFrom: 'asc' },
    });
    expect(restoredRevisions).toHaveLength(2);

    const restoredNotif = await testPrisma.notification.findUnique({ where: { id: notif.id } });
    expect(restoredNotif?.metadata).toBeNull();

    // 6. Verify ALL 4 encrypted bank surfaces decrypt cleanly under NEW KEY_V2!
    const restoredBank = await testPrisma.companyBankAccount.findUnique({ where: { id: bankAccount.id } });
    expect(EncryptionService.decrypt(restoredBank!.accountNumber)).toBe('ALPHA-ACCT-77889900');
    expect(EncryptionService.decrypt(restoredBank!.routingCode!)).toBe('ALPH0001234');
    expect(EncryptionService.decrypt(restoredBank!.iban!)).toBe('DE89370400440532013000');

    const legacyBankSetting = await testPrisma.companySetting.findUnique({
      where: { companyId_key: { companyId: companyA.id, key: 'COMPANY_BANK_DETAILS_V1' } },
    });
    const parsedLegacyBank = JSON.parse(legacyBankSetting!.value);
    expect(EncryptionService.decrypt(parsedLegacyBank.accountNumberEnc)).toBe('LEGACY-ACCT-112233');
    expect(EncryptionService.decrypt(parsedLegacyBank.upiIdEnc)).toBe('alpha@okaxis');

    const snapSetting = await testPrisma.companySetting.findUnique({
      where: {
        companyId_key: {
          companyId: companyA.id,
          key: `DOC_BRANDING_SNAPSHOT:INV-${tokA.runToken}`,
        },
      },
    });
    const parsedSnap = JSON.parse(snapSetting!.value);
    expect(EncryptionService.decrypt(parsedSnap.bankDetails.accountNumberEnc)).toBe('SNAP-ACCT-556677');
    expect(EncryptionService.decrypt(parsedSnap.bankDetails.upiIdEnc)).toBe('snap@okhdfc');

    const restoredCr = await testPrisma.companySettingsChangeRequest.findUnique({ where: { id: changeReq.id } });
    const crBank = (restoredCr!.payload as Record<string, Record<string, string>>).bankDetailsRecord;
    expect(EncryptionService.decrypt(crBank.accountNumberEnc)).toBe('PENDING-CR-ACCT-445566');
    expect(EncryptionService.decrypt(crBank.upiIdEnc)).toBe('pending@okicici');

    // 7. Verify host-local BACKUP_HISTORY_V1 was NOT restored from archive, and global SystemSetting untouched
    const restoredHistorySetting = await testPrisma.companySetting.findUnique({
      where: { companyId_key: { companyId: companyA.id, key: BACKUP_HISTORY_SETTING_KEY } },
    });
    expect(restoredHistorySetting).toBeNull();

    const globalSetting = await testPrisma.systemSetting.findUnique({ where: { key: globalSettingKey } });
    expect(globalSetting?.value).toBe('GLOBAL_PLATFORM_INVARIANT');

    // 8. Verify restored receipt and branding files match exact SHA-256 on disk
    const diskReceipt = await fs.promises.readFile(path.join(companyReceiptsDir, receiptFileName));
    expect(sha256Hex(diskReceipt)).toBe(receiptFileSha);
    const diskLogo = await fs.promises.readFile(path.join(companyBrandingDir, `${brandingLogoId}.png`));
    expect(sha256Hex(diskLogo)).toBe(logoSha);

    // 9. Verify pre-restore session is IMMEDIATELY INVALIDATED via AuthService.validateSessionUser()
    const restoredAdmin = await testPrisma.user.findUnique({ where: { id: superAdmin.id } });
    expect(restoredAdmin!.tokenVersion).toBeGreaterThan(superAdmin.tokenVersion);
    const stalePayload = AuthService.verifySessionToken(preRestoreToken);
    expect(stalePayload).not.toBeNull();
    const staleValidation = await AuthService.validateSessionUser(stalePayload!);
    expect(staleValidation).toBeNull();

    // 10. Verify second fresh-install recovery attempt is REJECTED (never bypasses auth on initialized DB!)
    await expect(
      RestoreService.restoreFreshInstallation({
        archivePath: backupRes.archivePath,
        passphrase: BACKUP_PASSPHRASE,
        confirmFreshInstallRecovery: true,
        storageConfig: { storageRoot: tmpStorageRoot },
        prismaClient: testPrisma,
      })
    ).rejects.toMatchObject({ code: 'FRESH_INSTALL_NOT_ELIGIBLE', statusCode: 409 });
  });

  it('executes Existing Company Restore with mandatory safety backup, multi-company isolation, rollback on failure, and PG16 two-connection lock contention', async () => {
    if (!isDbConnected || !testPrisma || !secondPrisma) {
      console.warn(blockedReason || '[BLOCKED / NOT RUN]');
      return;
    }

    const testStorageRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'coreerp-p11c-t2-'));
    const ownedIds: string[] = [];
    let localGlobalSettingKey = '';
    try {
    const fixture = await createIsolatedAlphaFixture(testPrisma, testStorageRoot);
    const companyA = fixture.company;
    const superAdminA = fixture.superAdmin;
    const cashGroupA = fixture.cashBankGroup;
    ownedIds.push(companyA.id);
    ownedCompanyIds.push(companyA.id);

    localGlobalSettingKey = `P11C_T2_GLOBAL_${fixture.tok.runToken}`;
    await testPrisma.systemSetting.create({
      data: {
        key: localGlobalSettingKey,
        value: 'GLOBAL_PLATFORM_INVARIANT',
        isSecret: false,
      },
    });

    // Take a clean baseline backup of Company A under current KEY_V2
    const baselineBackup = await BackupService.createBackup({
      companyId: companyA.id,
      passphrase: BACKUP_PASSPHRASE,
      actor: { companyId: companyA.id, userId: superAdminA.id, role: 'SUPER_ADMIN' },
      kdfParamsOverride: FAST_TEST_KDF,
      storageConfig: { storageRoot: testStorageRoot },
      prismaClient: testPrisma,
    });

    // Seed Company B + Company B files + branding/_setup sentinel to verify strict isolation
    const tokB = generateUniqueFixtureIdentifiers('P11CB');
    const companyB = await testPrisma.company.create({
      data: {
        code: tokB.companyCode,
        name: 'Phase 11C Beta Isolated Corp',
        currency: 'EUR',
        timezone: 'UTC',
      },
    });
    ownedIds.push(companyB.id);
    ownedCompanyIds.push(companyB.id);

    const companyBReceiptDir = path.join(testStorageRoot, 'receipts', companyB.id);
    const setupBrandingDir = path.join(testStorageRoot, 'branding', '_setup');
    await fs.promises.mkdir(companyBReceiptDir, { recursive: true });
    await fs.promises.mkdir(setupBrandingDir, { recursive: true });
    await fs.promises.writeFile(path.join(companyBReceiptDir, 'beta-only.pdf'), 'BETA-SECRET-FILE');
    await fs.promises.writeFile(path.join(setupBrandingDir, 'setup-logo.png'), 'SETUP-SENTINEL');

    // Mutate Company A AFTER baseline backup (new ledger, changed name, mutated receipt file)
    const mutatedName = 'Alpha MUTATED Post-Backup';
    await testPrisma.company.update({ where: { id: companyA.id }, data: { name: mutatedName } });
    const extraLedger = await testPrisma.accountLedger.create({
      data: {
        companyId: companyA.id,
        groupId: cashGroupA.id,
        code: '1199',
        name: 'Post-Backup Extra Ledger',
        currency: 'USD',
      },
    });
    const companyAReceiptPath = fixture.receiptPath;
    const mutatedReceiptBuf = Buffer.from('MUTATED-RECEIPT-CONTENT');
    await fs.promises.writeFile(companyAReceiptPath, mutatedReceiptBuf);
    await testPrisma.expenseClaimAttachment.updateMany({
      where: { companyId: companyA.id, fileName: 'alpha-exp-receipt.pdf' },
      data: {
        sha256Hash: sha256Hex(mutatedReceiptBuf),
        fileSizeBytes: mutatedReceiptBuf.length,
      },
    });

    // --- TEST A: Two-connection PG16 advisory lock contention blocks restore ---
    const [k1, k2] = computeCompanyBackupAdvisoryLockKeys(companyA.id);
    let releaseLock!: () => void;
    const lockHeldPromise = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let lockAcquiredSignal!: () => void;
    const lockAcquiredPromise = new Promise<void>((resolve) => {
      lockAcquiredSignal = resolve;
    });

    const lockHolderTask = secondPrisma.$transaction(
      async (tx) => {
        const res = await tx.$queryRaw<Array<{ acquired: boolean }>>(
          Prisma.sql`SELECT pg_try_advisory_xact_lock(${k1}::int, ${k2}::int)::boolean AS acquired`
        );
        expect(res[0]?.acquired).toBe(true);
        lockAcquiredSignal();
        await lockHeldPromise;
      },
      { timeout: 15_000 }
    );

    await lockAcquiredPromise;
    await expect(
      RestoreService.restoreExistingCompany({
        targetCompanyId: companyA.id,
        archivePath: baselineBackup.archivePath,
        passphrase: BACKUP_PASSPHRASE,
        confirmReplaceExisting: true,
        confirmCompanyCode: companyA.code,
        actor: { companyId: companyA.id, userId: superAdminA.id, role: 'SUPER_ADMIN' },
        kdfParamsOverride: FAST_TEST_KDF,
        storageConfig: { storageRoot: testStorageRoot },
        prismaClient: testPrisma,
      })
    ).rejects.toMatchObject({ code: 'RESTORE_IN_PROGRESS', statusCode: 409 });

    releaseLock();
    await lockHolderTask;

    // --- TEST B1: Pre-commit DB failure rolls back DB cleanly, never touches live files, cleans staging & journal ---
    let failedErr: unknown;
    try {
      await RestoreService.restoreExistingCompany({
        targetCompanyId: companyA.id,
        archivePath: baselineBackup.archivePath,
        passphrase: BACKUP_PASSPHRASE,
        confirmReplaceExisting: true,
        confirmCompanyCode: companyA.code,
        actor: { companyId: companyA.id, userId: superAdminA.id, role: 'SUPER_ADMIN' },
        kdfParamsOverride: FAST_TEST_KDF,
        storageConfig: { storageRoot: testStorageRoot },
        prismaClient: testPrisma,
        testHooks: {
          onAfterJournalPreparedBeforeCommit: () => {
            throw new Error('Simulated PostgreSQL pre-commit failure after durable journal prepare');
          },
        },
      });
    } catch (e) {
      failedErr = e;
    }

    expect(failedErr).toBeInstanceOf(RestoreServiceError);
    const failRestoreErr = failedErr as RestoreServiceError;
    expect(failRestoreErr.code).toBe('RESTORE_TRANSACTION_FAILED');
    expect(failRestoreErr.safetyBackupId).toBeTruthy();
    expect(failRestoreErr.recoveryProcedure.length).toBeGreaterThanOrEqual(2);

    // Verify DB state AND mutated file are BOTH untouched, and no unresolved journal remains
    const stillMutatedCompany = await testPrisma.company.findUnique({ where: { id: companyA.id } });
    expect(stillMutatedCompany?.name).toBe(mutatedName);
    const stillExtraLedger = await testPrisma.accountLedger.findUnique({ where: { id: extraLedger.id } });
    expect(stillExtraLedger).not.toBeNull();
    expect(await fs.promises.readFile(companyAReceiptPath, 'utf8')).toBe('MUTATED-RECEIPT-CONTENT');
    const journalsAfterPreCommitAbort = await RestoreJournalService.listJournals({
      storageRoot: testStorageRoot,
    });
    expect(journalsAfterPreCommitAbort.journals).toHaveLength(0);

    // Verify CRITICAL COMPANY_RESTORE_FAILED audit log was written
    const failAudit = await testPrisma.auditLog.findFirst({
      where: { companyId: companyA.id, action: 'COMPANY_RESTORE_FAILED', severity: 'CRITICAL' },
    });
    expect(failAudit).not.toBeNull();

    // --- TEST C: Accounting integrity violation rolls back entire restore cleanly ---
    await expect(
      RestoreService.restoreExistingCompany({
        targetCompanyId: companyA.id,
        archivePath: baselineBackup.archivePath,
        passphrase: BACKUP_PASSPHRASE,
        confirmReplaceExisting: true,
        confirmCompanyCode: companyA.code,
        actor: { companyId: companyA.id, userId: superAdminA.id, role: 'SUPER_ADMIN' },
        kdfParamsOverride: FAST_TEST_KDF,
        storageConfig: { storageRoot: testStorageRoot },
        prismaClient: testPrisma,
        testHooks: {
          onBeforeAccountingVerify: async (tx) => {
            // Corrupt a POSTED JournalEntry totalDebit to prove verifier aborts transaction
            await tx.journalEntry.updateMany({
              where: { companyId: companyA.id, status: 'POSTED' },
              data: { totalDebit: new Prisma.Decimal('999999.0000') },
            });
          },
        },
      })
    ).rejects.toMatchObject({ code: 'ACCOUNTING_INTEGRITY_VIOLATION', statusCode: 422 });

    // Company A MUST still be in its pre-restore mutated state (no corruption committed!)
    expect((await testPrisma.company.findUnique({ where: { id: companyA.id } }))?.name).toBe(
      mutatedName
    );

    // --- TEST D: Successful Existing Company Restore ---
    const preExistingSessionToken = AuthService.generateSessionToken({
      userId: superAdminA.id,
      companyId: companyA.id,
      email: superAdminA.email,
      role: 'SUPER_ADMIN',
      tokenVersion: superAdminA.tokenVersion,
    });

    const existingRestoreRes = await RestoreService.restoreExistingCompany({
      targetCompanyId: companyA.id,
      archivePath: baselineBackup.archivePath,
      passphrase: BACKUP_PASSPHRASE,
      confirmReplaceExisting: true,
      confirmCompanyCode: companyA.code,
      actor: { companyId: companyA.id, userId: superAdminA.id, role: 'SUPER_ADMIN' },
      kdfParamsOverride: FAST_TEST_KDF,
      storageConfig: { storageRoot: testStorageRoot },
      prismaClient: testPrisma,
    });

    expect(existingRestoreRes.mode).toBe('EXISTING_COMPANY');
    expect(existingRestoreRes.safetyBackupId).toBeTruthy();
    expect(existingRestoreRes.safetyBackupArchivePath).toBeTruthy();
    expect(fs.existsSync(existingRestoreRes.safetyBackupArchivePath!)).toBe(true);
    expect(existingRestoreRes.accountingVerification.verified).toBe(true);

    // Company A restored to exact baseline state!
    const restoredCompanyA = await testPrisma.company.findUnique({ where: { id: companyA.id } });
    expect(restoredCompanyA?.name).toBe('Phase 11C Alpha Corp');
    expect(await testPrisma.accountLedger.findUnique({ where: { id: extraLedger.id } })).toBeNull();
    expect(await fs.promises.readFile(companyAReceiptPath, 'utf8')).toContain(
      'Alpha Expense Receipt Content 11C'
    );

    // Host BACKUP_HISTORY_V1 preserved with pinned PRE_RESTORE_SAFETY backup!
    const historySetting = await testPrisma.companySetting.findUnique({
      where: { companyId_key: { companyId: companyA.id, key: BACKUP_HISTORY_SETTING_KEY } },
    });
    expect(historySetting).not.toBeNull();
    const parsedHistory = JSON.parse(historySetting!.value) as {
      version: number;
      entries: Array<{
        backupId: string;
        triggerType: string;
        pinned: boolean;
      }>;
    };
    const historyEntries = Array.isArray(parsedHistory) ? parsedHistory : parsedHistory.entries;
    const safetyHistoryEntry = historyEntries.find(
      (e) => e.backupId === existingRestoreRes.safetyBackupId
    );
    expect(safetyHistoryEntry?.triggerType).toBe('PRE_RESTORE_SAFETY');
    expect(safetyHistoryEntry?.pinned).toBe(true);

    // Pre-restore Company A session is immediately invalidated!
    const oldSessionPayload = AuthService.verifySessionToken(preExistingSessionToken);
    expect(oldSessionPayload).not.toBeNull();
    expect(await AuthService.validateSessionUser(oldSessionPayload!)).toBeNull();

    // Company B DB rows, Company B files, branding/_setup, and global SystemSetting 100% UNTOUCHED!
    const companyBAfter = await testPrisma.company.findUnique({ where: { id: companyB.id } });
    expect(companyBAfter?.name).toBe('Phase 11C Beta Isolated Corp');
    expect(
      await fs.promises.readFile(path.join(companyBReceiptDir, 'beta-only.pdf'), 'utf8')
    ).toBe('BETA-SECRET-FILE');
    expect(
      await fs.promises.readFile(path.join(setupBrandingDir, 'setup-logo.png'), 'utf8')
    ).toBe('SETUP-SENTINEL');
    expect(
      (await testPrisma.systemSetting.findUnique({ where: { key: localGlobalSettingKey } }))?.value
    ).toBe('GLOBAL_PLATFORM_INVARIANT');

    // --- TEST E: Cross-company GLOBAL_UNIQUE_CONFLICT (Company.code taken by Company B) ---
    // Rename Company A temporarily and assign its archived code to Company B -> restore must reject 409!
    const archivedCodeA = restoredCompanyA!.code;
    const tempCodeA = `${archivedCodeA.slice(0, 20)}_REN`;
    await testPrisma.company.update({ where: { id: companyA.id }, data: { code: tempCodeA } });
    await testPrisma.company.update({ where: { id: companyB.id }, data: { code: archivedCodeA } });

    await expect(
      RestoreService.restoreExistingCompany({
        targetCompanyId: companyA.id,
        archivePath: baselineBackup.archivePath,
        passphrase: BACKUP_PASSPHRASE,
        confirmReplaceExisting: true,
        confirmCompanyCode: tempCodeA,
        actor: { companyId: companyA.id, userId: superAdminA.id, role: 'SUPER_ADMIN' },
        kdfParamsOverride: FAST_TEST_KDF,
        storageConfig: { storageRoot: testStorageRoot },
        prismaClient: testPrisma,
      })
    ).rejects.toMatchObject({ code: 'GLOBAL_UNIQUE_CONFLICT', statusCode: 409 });

    // Confirm both Company A and Company B remain completely intact after rejected conflict
    expect((await testPrisma.company.findUnique({ where: { id: companyA.id } }))?.code).toBe(tempCodeA);
    expect((await testPrisma.company.findUnique({ where: { id: companyB.id } }))?.code).toBe(
      archivedCodeA
    );

    // Restore original codes cleanly
    await testPrisma.company.update({ where: { id: companyB.id }, data: { code: tokB.companyCode } });
    await testPrisma.company.update({ where: { id: companyA.id }, data: { code: archivedCodeA } });
    } finally {
      for (const cid of ownedIds) {
        await wipeCompanyRowsInReverseOrder(testPrisma, cid).catch(() => undefined);
      }
      if (localGlobalSettingKey) {
        await testPrisma.systemSetting
          .deleteMany({ where: { key: localGlobalSettingKey } })
          .catch(() => undefined);
      }
      await fs.promises.rm(testStorageRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('enforces live SUPER_ADMIN verification, CompanyStateWatermark drift detection, EBUSY post-commit promotion recovery, and SetupService bootstrap lock mutual exclusion', async () => {
    if (!isDbConnected || !testPrisma || !secondPrisma) {
      console.warn(blockedReason || '[BLOCKED / NOT RUN]');
      return;
    }

    const testStorageRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'coreerp-p11c-t3-'));
    let ownedCompanyId = '';
    try {
    const fixture = await createIsolatedAlphaFixture(testPrisma, testStorageRoot);
    const companyA = fixture.company;
    const superAdminA = fixture.superAdmin;
    ownedCompanyId = companyA.id;
    ownedCompanyIds.push(companyA.id);

    const baselineBackup = await BackupService.createBackup({
      companyId: companyA.id,
      passphrase: BACKUP_PASSPHRASE,
      actor: { companyId: companyA.id, userId: superAdminA.id, role: 'SUPER_ADMIN' },
      kdfParamsOverride: FAST_TEST_KDF,
      storageConfig: { storageRoot: testStorageRoot },
      prismaClient: testPrisma,
    });

    // 1. Live DB SUPER_ADMIN deactivated -> rejected 403 UNAUTHORIZED_RESTORE before safety backup or mutation
    await testPrisma.user.update({ where: { id: superAdminA.id }, data: { isActive: false } });
    await expect(
      RestoreService.restoreExistingCompany({
        targetCompanyId: companyA.id,
        archivePath: baselineBackup.archivePath,
        passphrase: BACKUP_PASSPHRASE,
        confirmReplaceExisting: true,
        confirmCompanyCode: companyA.code,
        actor: { companyId: companyA.id, userId: superAdminA.id, role: 'SUPER_ADMIN' },
        kdfParamsOverride: FAST_TEST_KDF,
        storageConfig: { storageRoot: testStorageRoot },
        prismaClient: testPrisma,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED_RESTORE', statusCode: 403 });
    await testPrisma.user.update({ where: { id: superAdminA.id }, data: { isActive: true } });

    // 2. CompanyStateWatermark drift between safety backup and destructive restore tx -> 409 CONCURRENT_MODIFICATION_DETECTED
    await expect(
      RestoreService.restoreExistingCompany({
        targetCompanyId: companyA.id,
        archivePath: baselineBackup.archivePath,
        passphrase: BACKUP_PASSPHRASE,
        confirmReplaceExisting: true,
        confirmCompanyCode: companyA.code,
        actor: { companyId: companyA.id, userId: superAdminA.id, role: 'SUPER_ADMIN' },
        kdfParamsOverride: FAST_TEST_KDF,
        storageConfig: { storageRoot: testStorageRoot },
        prismaClient: testPrisma,
        testHooks: {
          onAfterSafetyBackupBeforeRestoreTx: async () => {
            // Simulate concurrent out-of-band writer modifying company state after safety backup
            await secondPrisma!.company.update({
              where: { id: companyA.id },
              data: { name: 'Alpha Concurrent Drift Writer' },
            });
          },
        },
      })
    ).rejects.toMatchObject({ code: 'CONCURRENT_MODIFICATION_DETECTED', statusCode: 409 });
    expect((await testPrisma.company.findUnique({ where: { id: companyA.id } }))?.name).toBe(
      'Alpha Concurrent Drift Writer'
    );
    await testPrisma.company.update({
      where: { id: companyA.id },
      data: { name: 'Phase 11C Alpha Corp' },
    });

    // 3. Post-commit EBUSY during file promotion -> FILE_PROMOTION_PENDING_RECOVERY,
    //    blocks new backup/restore (409 UNRESOLVED_RESTORE_JOURNAL), then Reconciler rolls forward cleanly!
    const receiptPath = fixture.receiptPath;
    const expectedReceiptBytes = await fs.promises.readFile(receiptPath);
    const expectedReceiptSha = sha256Hex(expectedReceiptBytes);
    const preEbusyReceipt = Buffer.from('PRE-EBUSY-MUTATED-RECEIPT');
    await fs.promises.writeFile(receiptPath, preEbusyReceipt);
    await testPrisma.expenseClaimAttachment.updateMany({
      where: { companyId: companyA.id, fileName: 'alpha-exp-receipt.pdf' },
      data: { sha256Hash: sha256Hex(preEbusyReceipt), fileSizeBytes: preEbusyReceipt.length },
    });

    await expect(
      RestoreService.restoreExistingCompany({
        targetCompanyId: companyA.id,
        archivePath: baselineBackup.archivePath,
        passphrase: BACKUP_PASSPHRASE,
        confirmReplaceExisting: true,
        confirmCompanyCode: companyA.code,
        actor: { companyId: companyA.id, userId: superAdminA.id, role: 'SUPER_ADMIN' },
        kdfParamsOverride: FAST_TEST_KDF,
        storageConfig: { storageRoot: testStorageRoot },
        prismaClient: testPrisma,
        testHooks: {
          onBeforeFilePromote: () => {
            const err = Object.assign(new Error('EBUSY: target directory locked'), { code: 'EBUSY' });
            throw err;
          },
        },
      })
    ).rejects.toMatchObject({ code: 'FILE_PROMOTION_PENDING_RECOVERY', statusCode: 500 });

    // Journal MUST be preserved in PROMOTION_PENDING_RECOVERY and block new backups & restores!
    const pendingListed = await RestoreJournalService.listJournals({ storageRoot: testStorageRoot });
    expect(pendingListed.journals).toHaveLength(1);
    expect(pendingListed.journals[0].companyId).toBe(companyA.id);
    expect(pendingListed.journals[0].state).toBe('PROMOTION_PENDING_RECOVERY');

    await expect(
      BackupService.createBackup({
        companyId: companyA.id,
        passphrase: BACKUP_PASSPHRASE,
        actor: { companyId: companyA.id, userId: superAdminA.id, role: 'SUPER_ADMIN' },
        kdfParamsOverride: FAST_TEST_KDF,
        storageConfig: { storageRoot: testStorageRoot },
        prismaClient: testPrisma,
      })
    ).rejects.toMatchObject({ code: 'UNRESOLVED_RESTORE_JOURNAL', statusCode: 409 });

    // Run RestoreReconcilerService -> MUST roll forward cleanly and unblock operations!
    const ebusyReconcileReport = await RestoreReconcilerService.reconcilePendingRestores({
      prismaClient: testPrisma,
      storageConfig: { storageRoot: testStorageRoot },
    });
    expect(ebusyReconcileReport.reconciledCount).toBe(1);
    expect(ebusyReconcileReport.failedCount).toBe(0);
    expect(ebusyReconcileReport.outcomes[0].resolution).toBe('ROLLED_FORWARD');
    expect(sha256Hex(await fs.promises.readFile(receiptPath))).toBe(expectedReceiptSha);
    expect((await RestoreJournalService.listJournals({ storageRoot: testStorageRoot })).journals).toHaveLength(0);
    } finally {
      if (ownedCompanyId) {
        await wipeCompanyRowsInReverseOrder(testPrisma, ownedCompanyId).catch(() => undefined);
      }
      await fs.promises.rm(testStorageRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('recovers deterministically from REAL child-process SIGKILL crashes across all 4 restore boundaries', async () => {
    if (!isDbConnected || !testPrisma || !secondPrisma) {
      console.warn(blockedReason || '[BLOCKED / NOT RUN]');
      return;
    }

    const testDbUrl = process.env.TEST_DATABASE_URL!;
    const crashStorageRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'coreerp-p11c-t4-'));
    let ownedCompanyId = '';
    try {
    const fixture = await createIsolatedAlphaFixture(testPrisma, crashStorageRoot);
    const companyA = fixture.company;
    const superAdminA = fixture.superAdmin;
    ownedCompanyId = companyA.id;
    ownedCompanyIds.push(companyA.id);

    const receiptPath = fixture.receiptPath;
    const brandingDir = fixture.brandingDir;
    const originalReceiptBytes = await fs.promises.readFile(receiptPath);
    const originalReceiptSha = sha256Hex(originalReceiptBytes);
    const brandingFiles = (await fs.promises.readdir(brandingDir)).sort();
    expect(brandingFiles.length).toBeGreaterThanOrEqual(2);
    const firstBrandingFile = brandingFiles[0];
    const firstBrandingPath = path.join(brandingDir, firstBrandingFile);
    const originalBrandingBytes = await fs.promises.readFile(firstBrandingPath);
    const originalBrandingSha = sha256Hex(originalBrandingBytes);

    // Clean baseline archive to restore during every SIGKILL boundary run
    const cleanArchive = await BackupService.createBackup({
      companyId: companyA.id,
      passphrase: BACKUP_PASSPHRASE,
      actor: { companyId: companyA.id, userId: superAdminA.id, role: 'SUPER_ADMIN' },
      kdfParamsOverride: FAST_TEST_KDF,
      storageConfig: { storageRoot: crashStorageRoot },
      prismaClient: testPrisma,
    });

    const workerScript = path.resolve(process.cwd(), 'tests/helpers/phase11c-crash-worker.ts');

    const spawnSigkillWorker = async (
      boundary:
        | 'BEFORE_DB_COMMIT'
        | 'AFTER_DB_COMMIT_BEFORE_PROMOTE'
        | 'MID_PROMOTION_AFTER_RECEIPTS'
        | 'AFTER_PROMOTE_BEFORE_CLEANUP'
    ): Promise<{ signal: NodeJS.Signals | null; code: number | null; stdout: string; stderr: string }> => {
      const payload = JSON.stringify({
        boundary,
        testDatabaseUrl: testDbUrl,
        targetCompanyId: companyA.id,
        companyCode: companyA.code,
        actorUserId: superAdminA.id,
        archivePath: cleanArchive.archivePath,
        passphrase: BACKUP_PASSPHRASE,
        storageRoot: crashStorageRoot,
        bankEncryptionKey: KEY_V2,
        bankActiveKeyId: 'p11ck2',
      });

      return await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--import', 'tsx', workerScript], {
          env: {
            ...process.env,
            NODE_ENV: 'test',
            PHASE11C_CRASH_WORKER_PAYLOAD: payload,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString('utf8');
        });
        child.on('error', reject);
        child.on('close', (code, signal) => {
          resolve({ signal, code, stdout, stderr });
        });
      });
    };

    const mutateCompanyForCrashRun = async (marker: string) => {
      await testPrisma!.company.update({
        where: { id: companyA.id },
        data: { name: `PRE_CRASH_${marker}` },
      });
      const dirtyReceipt = Buffer.from(`DIRTY-RECEIPT-${marker}`);
      const dirtyBranding = Buffer.from(`DIRTY-BRANDING-${marker}`);
      await fs.promises.writeFile(receiptPath, dirtyReceipt);
      await fs.promises.writeFile(firstBrandingPath, dirtyBranding);
      await testPrisma!.expenseClaimAttachment.updateMany({
        where: { companyId: companyA.id, fileName: 'alpha-exp-receipt.pdf' },
        data: { sha256Hash: sha256Hex(dirtyReceipt), fileSizeBytes: dirtyReceipt.length },
      });
      return {
        dirtyReceiptSha: sha256Hex(dirtyReceipt),
        dirtyBrandingSha: sha256Hex(dirtyBranding),
      };
    };

    // --- BOUNDARY 1: SIGKILL BEFORE DB COMMIT ---
    const b1Dirty = await mutateCompanyForCrashRun('B1');
    const b1Run = await spawnSigkillWorker('BEFORE_DB_COMMIT');
    assertHardCrashTermination(b1Run, 'BEFORE_DB_COMMIT');

    // Mid-crash state: DB rolled back by PostgreSQL, live files untouched, PREPARED journal on disk
    expect((await testPrisma.company.findUnique({ where: { id: companyA.id } }))?.name).toBe('PRE_CRASH_B1');
    expect(sha256Hex(await fs.promises.readFile(receiptPath))).toBe(b1Dirty.dirtyReceiptSha);
    const b1Journals = await RestoreJournalService.listJournals({ storageRoot: crashStorageRoot });
    expect(b1Journals.journals).toHaveLength(1);
    expect(b1Journals.journals[0].state).toBe('PREPARED');

    // Reconcile after restart -> CLEANED_UNCOMMITTED; DB & live files stay at pre-crash state; journal & staging gone
    const b1Reconcile = await RestoreReconcilerService.reconcilePendingRestores({
      prismaClient: testPrisma,
      storageConfig: { storageRoot: crashStorageRoot },
    });
    expect(b1Reconcile.reconciledCount).toBe(1);
    expect(b1Reconcile.outcomes[0].resolution).toBe('CLEANED_UNCOMMITTED');
    expect(b1Reconcile.outcomes[0].dbCommitWitnessFound).toBe(false);
    expect((await testPrisma.company.findUnique({ where: { id: companyA.id } }))?.name).toBe('PRE_CRASH_B1');
    expect(sha256Hex(await fs.promises.readFile(receiptPath))).toBe(b1Dirty.dirtyReceiptSha);
    expect(fs.existsSync(b1Journals.journals[0].stagedDirs.receipts)).toBe(false);
    expect((await RestoreJournalService.listJournals({ storageRoot: crashStorageRoot })).journals).toHaveLength(0);

    // --- BOUNDARY 2: SIGKILL AFTER DB COMMIT, BEFORE FILE PROMOTE ---
    const b2Dirty = await mutateCompanyForCrashRun('B2');
    const b2Run = await spawnSigkillWorker('AFTER_DB_COMMIT_BEFORE_PROMOTE');
    assertHardCrashTermination(b2Run, 'AFTER_DB_COMMIT_BEFORE_PROMOTE');

    // Mid-crash state: DB durably committed to NEW baseline, live files still OLD dirty, backup blocked 409!
    expect((await testPrisma.company.findUnique({ where: { id: companyA.id } }))?.name).toBe(
      'Phase 11C Alpha Corp'
    );
    expect(sha256Hex(await fs.promises.readFile(receiptPath))).toBe(b2Dirty.dirtyReceiptSha);
    expect(sha256Hex(await fs.promises.readFile(firstBrandingPath))).toBe(b2Dirty.dirtyBrandingSha);
    await expect(
      BackupService.createBackup({
        companyId: companyA.id,
        passphrase: BACKUP_PASSPHRASE,
        actor: { companyId: companyA.id, userId: superAdminA.id, role: 'SUPER_ADMIN' },
        kdfParamsOverride: FAST_TEST_KDF,
        storageConfig: { storageRoot: crashStorageRoot },
        prismaClient: testPrisma,
      })
    ).rejects.toMatchObject({ code: 'UNRESOLVED_RESTORE_JOURNAL', statusCode: 409 });

    // Reconcile after restart -> ROLLED_FORWARD; both receipts & branding match restored SHA-256!
    const b2Reconcile = await RestoreReconcilerService.reconcilePendingRestores({
      prismaClient: testPrisma,
      storageConfig: { storageRoot: crashStorageRoot },
    });
    expect(b2Reconcile.reconciledCount).toBe(1);
    expect(b2Reconcile.outcomes[0].resolution).toBe('ROLLED_FORWARD');
    expect(b2Reconcile.outcomes[0].dbCommitWitnessFound).toBe(true);
    expect(sha256Hex(await fs.promises.readFile(receiptPath))).toBe(originalReceiptSha);
    expect(sha256Hex(await fs.promises.readFile(firstBrandingPath))).toBe(originalBrandingSha);
    expect((await RestoreJournalService.listJournals({ storageRoot: crashStorageRoot })).journals).toHaveLength(0);

    // --- BOUNDARY 3: SIGKILL MID-PROMOTION (AFTER RECEIPTS PROMOTED, BEFORE BRANDING PROMOTED) ---
    const b3Dirty = await mutateCompanyForCrashRun('B3');
    const b3Run = await spawnSigkillWorker('MID_PROMOTION_AFTER_RECEIPTS');
    assertHardCrashTermination(b3Run, 'MID_PROMOTION_AFTER_RECEIPTS');

    // Mid-crash state: receipts ALREADY promoted to restored SHA, branding STILL dirty, journal PROMOTING!
    expect(sha256Hex(await fs.promises.readFile(receiptPath))).toBe(originalReceiptSha);
    expect(sha256Hex(await fs.promises.readFile(firstBrandingPath))).toBe(b3Dirty.dirtyBrandingSha);
    const b3Journals = await RestoreJournalService.listJournals({ storageRoot: crashStorageRoot });
    expect(b3Journals.journals).toHaveLength(1);
    expect(b3Journals.journals[0].state).toBe('PROMOTING');
    expect(b3Journals.journals[0].areaStatus.receipts).toBe('PROMOTED');
    expect(b3Journals.journals[0].areaStatus.branding).toBe('PENDING');

    // Reconcile after restart -> ROLLED_FORWARD finishes branding & cleans staging/rollback/journal!
    const b3Reconcile = await RestoreReconcilerService.reconcilePendingRestores({
      prismaClient: testPrisma,
      storageConfig: { storageRoot: crashStorageRoot },
    });
    expect(b3Reconcile.reconciledCount).toBe(1);
    expect(b3Reconcile.outcomes[0].resolution).toBe('ROLLED_FORWARD');
    expect(sha256Hex(await fs.promises.readFile(receiptPath))).toBe(originalReceiptSha);
    expect(sha256Hex(await fs.promises.readFile(firstBrandingPath))).toBe(originalBrandingSha);
    expect((await RestoreJournalService.listJournals({ storageRoot: crashStorageRoot })).journals).toHaveLength(0);

    // --- BOUNDARY 4: SIGKILL AFTER ALL FILES PROMOTED, BEFORE CLEANUP ---
    await mutateCompanyForCrashRun('B4');
    const b4Run = await spawnSigkillWorker('AFTER_PROMOTE_BEFORE_CLEANUP');
    assertHardCrashTermination(b4Run, 'AFTER_PROMOTE_BEFORE_CLEANUP');

    // Mid-crash state: DB & both live file areas already restored, COMPLETED journal still on disk
    expect(sha256Hex(await fs.promises.readFile(receiptPath))).toBe(originalReceiptSha);
    expect(sha256Hex(await fs.promises.readFile(firstBrandingPath))).toBe(originalBrandingSha);
    const b4Journals = await RestoreJournalService.listJournals({ storageRoot: crashStorageRoot });
    expect(b4Journals.journals).toHaveLength(1);
    expect(b4Journals.journals[0].state).toBe('COMPLETED');

    // Reconcile after restart -> CLEANED_COMPLETED; removes rollback/staging/journal cleanly
    const b4Reconcile = await RestoreReconcilerService.reconcilePendingRestores({
      prismaClient: testPrisma,
      storageConfig: { storageRoot: crashStorageRoot },
    });
    expect(b4Reconcile.reconciledCount).toBe(1);
    expect(b4Reconcile.outcomes[0].resolution).toBe('CLEANED_COMPLETED');
    expect(sha256Hex(await fs.promises.readFile(receiptPath))).toBe(originalReceiptSha);
    expect(sha256Hex(await fs.promises.readFile(firstBrandingPath))).toBe(originalBrandingSha);
    expect((await RestoreJournalService.listJournals({ storageRoot: crashStorageRoot })).journals).toHaveLength(0);
    expect(fs.existsSync(b4Journals.journals[0].rollbackDirs.receipts)).toBe(false);

    // --- FINAL CHECK: Shared Fresh-Install Bootstrap Advisory Lock blocks BOTH SetupService & RestoreService ---
    const companiesToWipe = await testPrisma.company.findMany({ select: { id: true } });
    for (const c of companiesToWipe) {
      await wipeCompanyRowsInReverseOrder(testPrisma, c.id);
    }
    expect(await testPrisma.company.count()).toBe(0);

    const [bootKey1, bootKey2] = computeFreshInstallBootstrapLockKeys();
    let releaseBootLock!: () => void;
    const bootLockHeld = new Promise<void>((resolve) => {
      releaseBootLock = resolve;
    });
    let bootLockAcquired!: () => void;
    const bootLockReady = new Promise<void>((resolve) => {
      bootLockAcquired = resolve;
    });

    const bootLockTask = secondPrisma.$transaction(
      async (tx) => {
        const res = await tx.$queryRaw<Array<{ acquired: boolean }>>(
          Prisma.sql`SELECT pg_try_advisory_xact_lock(${bootKey1}::int, ${bootKey2}::int)::boolean AS acquired`
        );
        expect(res[0]?.acquired).toBe(true);
        bootLockAcquired();
        await bootLockHeld;
      },
      { timeout: 15_000 }
    );

    await bootLockReady;
    try {
      await expect(
        RestoreService.restoreFreshInstallation({
          archivePath: cleanArchive.archivePath,
          passphrase: BACKUP_PASSPHRASE,
          confirmFreshInstallRecovery: true,
          storageConfig: { storageRoot: crashStorageRoot },
          prismaClient: testPrisma,
        })
      ).rejects.toMatchObject({ code: 'RESTORE_IN_PROGRESS', statusCode: 409 });

      await expect(
        SetupService.bootstrapInitialSetup({
          company: {
            name: 'Race Co',
            code: 'RACECO',
            currency: 'USD',
            timezone: 'UTC',
          },
          superAdmin: {
            fullName: 'Race Admin',
            email: 'race@example.com',
            password: 'RacePassword123!',
            confirmPassword: 'RacePassword123!',
          },
        })
      ).rejects.toMatchObject({ code: 'FRESH_INSTALL_IN_PROGRESS', statusCode: 409 });
    } finally {
      releaseBootLock();
      await bootLockTask;
    }
    } finally {
      if (ownedCompanyId) {
        await wipeCompanyRowsInReverseOrder(testPrisma, ownedCompanyId).catch(() => undefined);
      }
      await fs.promises.rm(crashStorageRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 120_000);

  it('verifies Part 1 follow-up remediations on PostgreSQL 16 (HIGH-1 branding roundtrip, MEDIUM-1 watermark + FOR UPDATE, MEDIUM-2 post-COMMIT socket drop, LOW-1 delete/prune advisory lock)', async () => {
    if (!isDbConnected || !testPrisma || !secondPrisma) {
      console.warn(blockedReason || '[BLOCKED / NOT RUN]');
      return;
    }

    // Isolate follow-up remediation test storage from prior crash-boundary tests so any
    // un-reconciled recovery artifact from an earlier test failure cannot leak into listJournals().
    const followupStorageRoot = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'coreerp-p11c-followup-')
    );
    try {
    const storageConfig = { storageRoot: followupStorageRoot };
    const existingCompanies = await testPrisma.company.findMany({ select: { id: true } });
    for (const c of existingCompanies) {
      await wipeCompanyRowsInReverseOrder(testPrisma, c.id);
    }

    const tok = generateUniqueFixtureIdentifiers('P11CF');
    const company = await testPrisma.company.create({
      data: {
        code: tok.companyCode,
        name: 'Phase 11C Followup Corp',
        currency: 'USD',
        timezone: 'UTC',
        isConfigured: true,
      },
    });
    ownedCompanyIds.push(company.id);

    const admin = await testPrisma.user.create({
      data: {
        companyId: company.id,
        email: `super_${tok.runToken}@followup.test`,
        fullName: 'Followup SuperAdmin',
        passwordHash: '$2b$10$dummyhashfortestingonly1234567890123456789012345678901',
        role: 'SUPER_ADMIN',
        isActive: true,
        tokenVersion: 1,
      },
    });

    // --- HIGH-1: Seed ACTIVE, ARCHIVED (DOC_BRANDING_SNAPSHOT), PENDING_APPROVAL, and REJECTED branding assets ---
    const validPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('pg16-followup-png-bytes'),
    ]);
    const brandingDir = path.join(followupStorageRoot, 'branding', company.id);
    const receiptsDir = path.join(followupStorageRoot, 'receipts', company.id);
    await fs.promises.mkdir(brandingDir, { recursive: true });
    await fs.promises.mkdir(receiptsDir, { recursive: true });

    const activeId = crypto.randomUUID();
    const archivedId = crypto.randomUUID();
    const pendingId = crypto.randomUUID();
    const rejectedId = crypto.randomUUID();

    const writeBranding = async (assetId: string, status: string, suffix: string) => {
      const bin = Buffer.concat([validPng, Buffer.from(suffix)]);
      const sha = sha256Hex(bin);
      const meta = {
        id: assetId,
        companyId: company.id,
        slot: 'logo',
        status,
        mimeType: 'image/png',
        storageKey: `${assetId}.png`,
        sha256Hash: sha,
        fileSizeBytes: bin.byteLength,
      };
      await fs.promises.writeFile(path.join(brandingDir, `${assetId}.png`), bin);
      await fs.promises.writeFile(
        path.join(brandingDir, `${assetId}.meta.json`),
        JSON.stringify(meta),
        'utf8'
      );
      return { meta, sha };
    };

    const activeAsset = await writeBranding(activeId, 'ACTIVE', 'active');
    const archivedAsset = await writeBranding(archivedId, 'ARCHIVED', 'archived');
    const pendingAsset = await writeBranding(pendingId, 'PENDING_APPROVAL', 'pending');
    const rejectedAsset = await writeBranding(rejectedId, 'REJECTED', 'rejected');

    await testPrisma.companySetting.create({
      data: {
        companyId: company.id,
        key: BRANDING_ASSETS_SETTING_KEY,
        value: JSON.stringify({ logo: activeAsset.meta }),
      },
    });
    await testPrisma.companySetting.create({
      data: {
        companyId: company.id,
        key: `DOC_BRANDING_SNAPSHOT:INVOICE:${tok.runToken}`,
        value: JSON.stringify({ logoAssetId: archivedId }),
      },
    });
    await testPrisma.companySettingsChangeRequest.create({
      data: {
        companyId: company.id,
        requestedById: admin.id,
        status: 'PENDING',
        payload: {
          type: 'COMPANY_BRANDING_ASSET',
          operation: 'UPLOAD',
          asset: pendingAsset.meta,
        },
      },
    });
    await testPrisma.companySettingsChangeRequest.create({
      data: {
        companyId: company.id,
        requestedById: admin.id,
        status: 'REJECTED',
        payload: {
          type: 'COMPANY_BRANDING_ASSET',
          operation: 'UPLOAD',
          asset: rejectedAsset.meta,
        },
      },
    });

    // --- MEDIUM-1: Add dotfiles & underscore-prefixed files alongside live storage ---
    await fs.promises.writeFile(path.join(receiptsDir, '.DS_Store'), 'macos-junk');
    await fs.promises.writeFile(path.join(receiptsDir, '_temp_upload'), 'ignored-temp');
    await fs.promises.writeFile(path.join(brandingDir, '.keep'), 'ignored-dot');

    // Create a real backup containing all 4 branding asset lifecycle states
    const backup = await BackupService.createBackup({
      companyId: company.id,
      passphrase: BACKUP_PASSPHRASE,
      triggerType: 'MANUAL',
      storageConfig,
      prismaClient: testPrisma,
      kdfParamsOverride: FAST_TEST_KDF,
      actor: { companyId: company.id, userId: admin.id, role: 'SUPER_ADMIN' },
    });

    // --- LOW-1: Two-connection PG16 advisory-lock contention on deleteBackup() & pruneRetention() ---
    const [lockKey1, lockKey2] = computeCompanyBackupAdvisoryLockKeys(company.id);
    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((r) => {
      releaseLock = r;
    });
    let lockReady!: () => void;
    const waitLockReady = new Promise<void>((r) => {
      lockReady = r;
    });

    const lockTx = secondPrisma.$transaction(
      async (tx) => {
        const res = await tx.$queryRaw<Array<{ acquired: boolean }>>(
          Prisma.sql`SELECT pg_try_advisory_xact_lock(${lockKey1}::int, ${lockKey2}::int)::boolean AS acquired`
        );
        expect(res[0]?.acquired).toBe(true);
        lockReady();
        await lockHeld;
      },
      { timeout: 15_000 }
    );
    await waitLockReady;
    try {
      await expect(
        BackupService.deleteBackup({
          companyId: company.id,
          backupId: backup.backup.backupId,
          storageConfig,
          prismaClient: testPrisma,
          actor: { companyId: company.id, userId: admin.id, role: 'SUPER_ADMIN' },
        })
      ).rejects.toMatchObject({ code: 'BACKUP_IN_PROGRESS', statusCode: 409 });

      await expect(
        BackupService.pruneRetention({
          companyId: company.id,
          policy: { maxCount: 1, minKeepCount: 1 },
          storageConfig,
          prismaClient: testPrisma,
          actor: { companyId: company.id, userId: admin.id, role: 'SUPER_ADMIN' },
        })
      ).rejects.toMatchObject({ code: 'BACKUP_IN_PROGRESS', statusCode: 409 });
    } finally {
      releaseLock();
      await lockTx;
    }

    // --- MEDIUM-1: Restore existing company with dotfiles/_tmp files present & HIGH-1 branding assets intact ---
    const restoreRes = await RestoreService.restoreExistingCompany({
      targetCompanyId: company.id,
      archivePath: backup.archivePath,
      passphrase: BACKUP_PASSPHRASE,
      confirmReplaceExisting: true,
      confirmCompanyCode: company.code,
      storageConfig,
      prismaClient: testPrisma,
      kdfParamsOverride: FAST_TEST_KDF,
      actor: {
        companyId: company.id,
        userId: admin.id,
        role: 'SUPER_ADMIN',
      },
    });
    expect(restoreRes.mode).toBe('EXISTING_COMPANY');
    expect(sha256Hex(await fs.promises.readFile(path.join(brandingDir, `${activeId}.png`)))).toBe(activeAsset.sha);
    expect(sha256Hex(await fs.promises.readFile(path.join(brandingDir, `${archivedId}.png`)))).toBe(archivedAsset.sha);
    expect(sha256Hex(await fs.promises.readFile(path.join(brandingDir, `${pendingId}.png`)))).toBe(pendingAsset.sha);
    expect(sha256Hex(await fs.promises.readFile(path.join(brandingDir, `${rejectedId}.png`)))).toBe(rejectedAsset.sha);

    // --- MEDIUM-2: Real PG16 post-COMMIT transport failure for EXISTING_COMPANY ---
    const priorWitnesses = await testPrisma.auditLog.findMany({
      where: { companyId: company.id, action: 'COMPANY_RESTORE_COMPLETED' },
      select: { id: true },
    });
    const priorWitnessIds = new Set(priorWitnesses.map((w) => w.id));

    const dropOnceExisting = new Proxy(testPrisma, {
      get(target, prop, receiver) {
        if (prop === '$transaction') {
          let dropped = false;
          return async (...args: Parameters<PrismaClient['$transaction']>) => {
            const result = await (target.$transaction as (...a: unknown[]) => Promise<unknown>)(...args);
            if (!dropped) {
              const latestWitness = await target.auditLog.findFirst({
                where: { companyId: company.id, action: 'COMPANY_RESTORE_COMPLETED' },
                orderBy: { createdAt: 'desc' },
              });
              if (latestWitness && !priorWitnessIds.has(latestWitness.id)) {
                dropped = true;
                throw new Error('ECONNRESET: simulated transport drop right after PostgreSQL COMMIT');
              }
            }
            return result;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as PrismaClient;

    await expect(
      RestoreService.restoreExistingCompany({
        targetCompanyId: company.id,
        archivePath: backup.archivePath,
        passphrase: BACKUP_PASSPHRASE,
        confirmReplaceExisting: true,
        confirmCompanyCode: company.code,
        storageConfig,
        prismaClient: dropOnceExisting,
        kdfParamsOverride: FAST_TEST_KDF,
        actor: {
          companyId: company.id,
          userId: admin.id,
          role: 'SUPER_ADMIN',
        },
      })
    ).rejects.toMatchObject({ code: 'FILE_PROMOTION_PENDING_RECOVERY', statusCode: 500 });

    const pendingAfterExistingDrop = await RestoreJournalService.listJournals(storageConfig);
    expect(pendingAfterExistingDrop.journals).toHaveLength(1);
    expect(pendingAfterExistingDrop.journals[0].companyId).toBe(company.id);
    expect(pendingAfterExistingDrop.journals[0].state).toBe('PROMOTION_PENDING_RECOVERY');

    const reconciledExisting = await RestoreReconcilerService.reconcilePendingRestores({
      prismaClient: testPrisma,
      storageConfig,
    });
    expect(reconciledExisting.reconciledCount).toBe(1);
    expect(reconciledExisting.outcomes[0].resolution).toBe('ROLLED_FORWARD');
    expect((await RestoreJournalService.listJournals(storageConfig)).journals).toHaveLength(0);

    // --- MEDIUM-2: Real PG16 post-COMMIT transport failure for FRESH_INSTALL ---
    await wipeCompanyRowsInReverseOrder(testPrisma, company.id);
    await fs.promises.rm(brandingDir, { recursive: true, force: true });

    const dropOnceFresh = new Proxy(testPrisma, {
      get(target, prop, receiver) {
        if (prop === '$transaction') {
          let dropped = false;
          return async (...args: Parameters<PrismaClient['$transaction']>) => {
            const result = await (target.$transaction as (...a: unknown[]) => Promise<unknown>)(...args);
            if (!dropped) {
              dropped = true;
              throw new Error('ECONNRESET: simulated fresh-install socket drop right after COMMIT');
            }
            return result;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as PrismaClient;

    await expect(
      RestoreService.restoreFreshInstallation({
        archivePath: backup.archivePath,
        passphrase: BACKUP_PASSPHRASE,
        confirmFreshInstallRecovery: true,
        storageConfig,
        prismaClient: dropOnceFresh,
      })
    ).rejects.toMatchObject({ code: 'FILE_PROMOTION_PENDING_RECOVERY', statusCode: 500 });

    const pendingAfterFreshDrop = await RestoreJournalService.listJournals(storageConfig);
    expect(pendingAfterFreshDrop.journals).toHaveLength(1);
    expect(pendingAfterFreshDrop.journals[0].companyId).toBe(company.id);
    expect(pendingAfterFreshDrop.journals[0].state).toBe('PROMOTION_PENDING_RECOVERY');

    const reconciledFresh = await RestoreReconcilerService.reconcilePendingRestores({
      prismaClient: testPrisma,
      storageConfig,
    });
    expect(reconciledFresh.reconciledCount).toBe(1);
    expect(reconciledFresh.outcomes[0].resolution).toBe('ROLLED_FORWARD');
    expect((await RestoreJournalService.listJournals(storageConfig)).journals).toHaveLength(0);
    expect(sha256Hex(await fs.promises.readFile(path.join(brandingDir, `${activeId}.png`)))).toBe(activeAsset.sha);
    expect(sha256Hex(await fs.promises.readFile(path.join(brandingDir, `${archivedId}.png`)))).toBe(archivedAsset.sha);
    expect(sha256Hex(await fs.promises.readFile(path.join(brandingDir, `${pendingId}.png`)))).toBe(pendingAsset.sha);
    expect(sha256Hex(await fs.promises.readFile(path.join(brandingDir, `${rejectedId}.png`)))).toBe(rejectedAsset.sha);

    // Cleanup test backup cleanly using deleteBackup now that lock is free
    const del = await BackupService.deleteBackup({
      companyId: company.id,
      backupId: backup.backup.backupId,
      allowPinned: true,
      storageConfig,
      prismaClient: testPrisma,
      actor: { companyId: company.id, userId: admin.id, role: 'SUPER_ADMIN' },
    });
    expect(del.deleted).toBe(true);
    } finally {
      await fs.promises.rm(followupStorageRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 120_000);

  it('Phase 11D: validates real BrandingAssetService-uploaded JPG logo and PNG seal through Backup -> Download/Upload copy -> Restore Preview without mutating live DB', async () => {
    const rtStorageRoot = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'coreerp-phase11d-branding-rt-')
    );
    const prevStorageRoot = process.env.STORAGE_ROOT;
    process.env.STORAGE_ROOT = rtStorageRoot;
    const storageConfig = { storageRoot: rtStorageRoot };

    const makeValidPng = (width: number, height: number): Buffer => {
      const crc32 = (buf: Buffer): number => {
        let crc = 0xffffffff;
        for (let i = 0; i < buf.length; i++) {
          crc ^= buf[i];
          for (let j = 0; j < 8; j++) {
            crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
          }
        }
        return (crc ^ 0xffffffff) >>> 0;
      };
      const chunk = (type: string, data: Buffer) => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length, 0);
        const t = Buffer.from(type, 'ascii');
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
        return Buffer.concat([len, t, data, crc]);
      };
      const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(width, 0);
      ihdr.writeUInt32BE(height, 4);
      ihdr[8] = 8;
      ihdr[9] = 6;
      const stride = width * 4 + 1;
      const raw = Buffer.alloc(stride * height, 0x7f);
      for (let y = 0; y < height; y++) raw[y * stride] = 0;
      return Buffer.concat([
        sig,
        chunk('IHDR', ihdr),
        chunk('IDAT', zlib.deflateSync(raw)),
        chunk('IEND', Buffer.alloc(0)),
      ]);
    };

    const makeValidJpeg = (width: number, height: number): Buffer => {
      const soi = Buffer.from([0xff, 0xd8]);
      const app0 = Buffer.from([
        0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00,
        0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
      ]);
      const dqt = Buffer.concat([
        Buffer.from([0xff, 0xdb, 0x00, 0x43, 0x00]),
        Buffer.alloc(64, 0x10),
      ]);
      const sof0 = Buffer.alloc(19);
      sof0[0] = 0xff;
      sof0[1] = 0xc0;
      sof0.writeUInt16BE(17, 2);
      sof0[4] = 8;
      sof0.writeUInt16BE(height, 5);
      sof0.writeUInt16BE(width, 7);
      sof0[9] = 3;
      sof0[10] = 1; sof0[11] = 0x11; sof0[12] = 0;
      sof0[13] = 2; sof0[14] = 0x11; sof0[15] = 0;
      sof0[16] = 3; sof0[17] = 0x11; sof0[18] = 0;
      const dhtDc = Buffer.from([
        0xff, 0xc4, 0x00, 0x14, 0x00,
        0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      ]);
      const dhtAc = Buffer.from([
        0xff, 0xc4, 0x00, 0x14, 0x10,
        0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      ]);
      const sos = Buffer.from([
        0xff, 0xda, 0x00, 0x0c, 0x03,
        0x01, 0x00, 0x02, 0x00, 0x03, 0x00, 0x00, 0x3f, 0x00,
      ]);
      return Buffer.concat([soi, app0, dqt, sof0, dhtDc, dhtAc, sos, Buffer.from([0x00, 0x3f]), Buffer.from([0xff, 0xd9])]);
    };

    try {
      const tok = generateUniqueFixtureIdentifiers('P11DB');
      const company = await testPrisma.company.create({
        data: {
          code: tok.companyCode,
          name: 'Phase 11D Branding Corp',
          currency: 'INR',
          timezone: 'Asia/Kolkata',
          isConfigured: true,
        },
      });
      ownedCompanyIds.push(company.id);

      const superAdmin = await testPrisma.user.create({
        data: {
          companyId: company.id,
          email: `super_${tok.runToken}@branding11d.test`,
          fullName: 'Branding SuperAdmin',
          passwordHash: '$2b$10$dummyhashfortestingonly1234567890123456789012345678901',
          role: 'SUPER_ADMIN',
          isActive: true,
          tokenVersion: 1,
        },
      });

      const actor = {
        id: superAdmin.id,
        userId: superAdmin.id,
        companyId: company.id,
        email: superAdmin.email,
        fullName: superAdmin.fullName,
        role: 'SUPER_ADMIN' as const,
        isActive: true,
        tokenVersion: 1,
      };

      const logoBytes = makeValidJpeg(240, 100);
      const sealBytes = makeValidPng(160, 160);

      const logoUpload = await BrandingAssetService.uploadCompanyAsset(actor, {
        assetType: 'LOGO',
        fileName: 'company-logo.jpg',
        mimeType: 'image/jpeg',
        buffer: logoBytes,
      });
      const sealUpload = await BrandingAssetService.uploadCompanyAsset(actor, {
        assetType: 'SEAL',
        fileName: 'company-seal.png',
        mimeType: 'image/png',
        buffer: sealBytes,
      });

      // Confirm on-disk metadata produced by BrandingAssetService uses filename-only storageKey
      const logoDiskMeta = JSON.parse(
        await fs.promises.readFile(
          path.join(rtStorageRoot, 'branding', company.id, `${logoUpload.asset.id}.meta.json`),
          'utf8'
        )
      ) as { storageKey: string };
      expect(logoDiskMeta.storageKey).toBe(`${logoUpload.asset.id}.jpg`);

      const sealDiskMeta = JSON.parse(
        await fs.promises.readFile(
          path.join(rtStorageRoot, 'branding', company.id, `${sealUpload.asset.id}.meta.json`),
          'utf8'
        )
      ) as { storageKey: string };
      expect(sealDiskMeta.storageKey).toBe(`${sealUpload.asset.id}.png`);

      // Backup -> simulate Download/Upload copy -> Restore Preview validation (non-destructive)
      const backup = await BackupService.createBackup({
        companyId: company.id,
        passphrase: BACKUP_PASSPHRASE,
        triggerType: 'MANUAL',
        storageConfig,
        prismaClient: testPrisma,
        kdfParamsOverride: FAST_TEST_KDF,
        actor: { companyId: company.id, userId: superAdmin.id, role: 'SUPER_ADMIN' },
      });

      const uploadedCopyPath = path.join(rtStorageRoot, 'simulated-upload.cebk');
      await fs.promises.copyFile(backup.archivePath, uploadedCopyPath);

      const previewSummary = await RestoreValidatorService.validateArchiveSummaryOnly({
        archivePath: uploadedCopyPath,
        passphrase: BACKUP_PASSPHRASE,
        expectedCompanyId: company.id,
      });
      expect(previewSummary.valid).toBe(true);
      expect(previewSummary.companyId).toBe(company.id);

      // Verify both branding assets remain readable through BrandingAssetService
      const logoRead = await BrandingAssetService.getCompanyAssetFile(company.id, logoUpload.asset.id);
      const sealRead = await BrandingAssetService.getCompanyAssetFile(company.id, sealUpload.asset.id);
      expect(sha256Hex(await fs.promises.readFile(logoRead.filePath))).toBe(sha256Hex(logoBytes));
      expect(sha256Hex(await fs.promises.readFile(sealRead.filePath))).toBe(sha256Hex(sealBytes));

      await BackupService.deleteBackup({
        companyId: company.id,
        backupId: backup.backup.backupId,
        allowPinned: true,
        storageConfig,
        prismaClient: testPrisma,
        actor: { companyId: company.id, userId: superAdmin.id, role: 'SUPER_ADMIN' },
      });
    } finally {
      if (prevStorageRoot === undefined) {
        delete process.env.STORAGE_ROOT;
      } else {
        process.env.STORAGE_ROOT = prevStorageRoot;
      }
      await fs.promises.rm(rtStorageRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 120_000);
});
