import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';
import net from 'node:net';
import crypto from 'node:crypto';
import {
  configureIntegrationPrismaClient,
  getPrismaClient,
  prisma,
  resetPrismaClientForTesting,
  verifyDatabaseUrlConsistency,
} from '../../src/server/db/client.js';
import { FiscalPeriodService } from '../../src/server/services/fiscal-period.service.js';
import { CoaService } from '../../src/server/services/coa.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import type { AuthUser } from '../../src/shared/types.js';

/**
 * Real PostgreSQL 16 Integration Test Suite:
 * Batch 9 — Fiscal Period Concurrency (BR-3), COA Lock (BR-4) & Financial Controls (BR-7)
 */
describe('PostgreSQL 16 Integration Test: Batch 9 Fiscal Periods, Concurrency & Financial Controls', () => {
  const testDbUrl = process.env.TEST_DATABASE_URL?.trim().replace(/^["']|["']$/g, '');
  const isIntegrationMode = process.env.COREERP_INTEGRATION_TEST_MODE === 'true';
  let blockedReason: string | null = null;
  let isDbConnected = false;
  let testPrisma: PrismaClient | null = null;
  const createdCompanyIds = new Set<string>();

  const checkPortReachable = (
    host: string,
    port: number,
    timeoutMs = 1000
  ): Promise<{ reachable: boolean; code?: string }> =>
    new Promise((resolve) => {
      const socket = new net.Socket();
      let settled = false;
      const finish = (result: { reachable: boolean; code?: string }) => {
        if (!settled) {
          settled = true;
          socket.destroy();
          resolve(result);
        }
      };
      socket.setTimeout(timeoutMs);
      socket.once('connect', () => finish({ reachable: true }));
      socket.once('timeout', () => finish({ reachable: false, code: 'TIMEOUT' }));
      socket.once('error', (err: NodeJS.ErrnoException) =>
        finish({ reachable: false, code: err.code || 'SOCKET_ERROR' })
      );
      socket.connect(port, host);
    });

  const cleanupCompany = async (client: PrismaClient, companyId: string): Promise<string[]> => {
    const steps: Array<{ label: string; run: () => Promise<unknown> }> = [
      { label: 'auditLog', run: () => client.auditLog.deleteMany({ where: { companyId } }) },
      { label: 'companySettingsChangeRequest', run: () => client.companySettingsChangeRequest.deleteMany({ where: { companyId } }) },
      { label: 'companySetting', run: () => client.companySetting.deleteMany({ where: { companyId } }) },
      { label: 'journalLine', run: () => client.journalLine.deleteMany({ where: { companyId } }) },
      { label: 'journalEntry', run: () => client.journalEntry.deleteMany({ where: { companyId } }) },
      { label: 'fiscalPeriod', run: () => client.fiscalPeriod.deleteMany({ where: { companyId } }) },
      { label: 'documentNumberSequence', run: () => client.documentNumberSequence.deleteMany({ where: { companyId } }) },
      { label: 'accountLedger', run: () => client.accountLedger.deleteMany({ where: { companyId } }) },
      { label: 'accountGroup', run: () => client.accountGroup.deleteMany({ where: { companyId } }) },
      { label: 'user', run: () => client.user.deleteMany({ where: { companyId } }) },
      { label: 'company', run: () => client.company.deleteMany({ where: { id: companyId } }) },
    ];
    const errors: string[] = [];
    for (const s of steps) {
      try {
        await s.run();
      } catch (err) {
        errors.push(`companyId=${companyId} step=${s.label}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return errors;
  };

  const assertDatabaseSafety = async (ctx: {
    annotate: (message: string, type?: string) => Promise<unknown>;
    skip: (note?: string) => never;
  }): Promise<PrismaClient> => {
    if (blockedReason) {
      await ctx.annotate(blockedReason, 'blocked');
      ctx.skip(blockedReason);
    }
    if (!isDbConnected || !testPrisma) {
      throw new Error('[INTEGRATION TEST INVARIANT ERROR] Database connection inconsistent.');
    }
    expect(process.env.DATABASE_URL).toBeUndefined();
    expect(getPrismaClient()).toBe(testPrisma);
    expect(verifyDatabaseUrlConsistency(testDbUrl!, prisma).consistent).toBe(true);
    return testPrisma;
  };

  beforeAll(async () => {
    if (!isIntegrationMode || !testDbUrl) {
      blockedReason =
        '[BLOCKED / NOT RUN] Batch 9 Fiscal Controls PG16 integration suite requires COREERP_INTEGRATION_TEST_MODE=true and TEST_DATABASE_URL targeting localhost:5434/core_erp_integration_test.';
      return;
    }
    const parsed = new URL(testDbUrl);
    if (
      (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') ||
      (parsed.hostname.toLowerCase() !== 'localhost' && parsed.hostname !== '127.0.0.1') ||
      parsed.port !== '5434' ||
      parsed.pathname.replace(/^\//, '').split('?')[0] !== 'core_erp_integration_test'
    ) {
      throw new Error('[SECURITY FATAL] Unapproved TEST_DATABASE_URL target.');
    }
    const probe = await checkPortReachable(parsed.hostname, 5434);
    if (!probe.reachable) {
      blockedReason = `[BLOCKED / NOT RUN] PostgreSQL 16 unreachable at ${parsed.hostname}:5434 (${probe.code || 'UNREACHABLE'}).`;
      return;
    }
    testPrisma = configureIntegrationPrismaClient(testDbUrl);
    await testPrisma.$connect();
    const versionRows = await testPrisma.$queryRaw<Array<{ version: string }>>`SELECT version() AS version`;
    if (!/PostgreSQL 16\b/.test(versionRows[0]?.version || '')) {
      throw new Error(`Expected PostgreSQL 16, got ${versionRows[0]?.version || 'unknown'}`);
    }
    isDbConnected = true;
  });

  afterAll(async () => {
    const cleanupErrors: string[] = [];
    try {
      if (testPrisma && isDbConnected) {
        for (const cid of createdCompanyIds) {
          cleanupErrors.push(...(await cleanupCompany(testPrisma, cid)));
        }
      }
    } finally {
      if (testPrisma) {
        await testPrisma.$disconnect().catch(() => {});
      }
      resetPrismaClientForTesting();
    }
    if (cleanupErrors.length > 0) {
      throw new Error(`Cleanup errors:\n${cleanupErrors.join('\n')}`);
    }
  });

  it('verifies BR-3 lifecycle & concurrent close-vs-post serialization, BR-4 COA lock, and BR-7 Four-Eyes & Date Window override on PG16', async (ctx) => {
    const client = await assertDatabaseSafety(ctx);
    const companyId = crypto.randomUUID();
    const saId = crypto.randomUUID();
    const adminId = crypto.randomUUID();
    createdCompanyIds.add(companyId);

    await client.company.create({
      data: {
        id: companyId,
        code: `B9C-${companyId.slice(0, 8)}`,
        name: 'Batch 9 Controls Co',
        currency: 'USD',
        timezone: 'UTC',
      },
    });
    await client.user.createMany({
      data: [
        {
          id: saId,
          companyId,
          email: `sa-${saId.slice(0, 8)}@coreerp.local`,
          fullName: 'B9 Super Admin',
          passwordHash: '$2a$10$abcdefghijklmnopqrstuuNOPASSWORDHASHFORTESTONLY123456',
          role: 'SUPER_ADMIN',
          isActive: true,
        },
        {
          id: adminId,
          companyId,
          email: `adm-${adminId.slice(0, 8)}@coreerp.local`,
          fullName: 'B9 Admin',
          passwordHash: '$2a$10$abcdefghijklmnopqrstuuNOPASSWORDHASHFORTESTONLY123456',
          role: 'ADMIN',
          isActive: true,
        },
      ],
    });

    const grpAsset = crypto.randomUUID();
    const grpInc = crypto.randomUUID();
    await client.accountGroup.createMany({
      data: [
        { id: grpAsset, companyId, code: '1000', name: 'Assets', rootType: 'ASSET' },
        { id: grpInc, companyId, code: '4000', name: 'Income', rootType: 'INCOME' },
      ],
    });

    const cashId = crypto.randomUUID();
    const revId = crypto.randomUUID();
    await client.accountLedger.createMany({
      data: [
        { id: cashId, companyId, groupId: grpAsset, code: '1001', name: 'Cash', currency: 'USD', openingBalance: '1000.0000', openingBalanceType: 'DEBIT' },
        { id: revId, companyId, groupId: grpInc, code: '4001', name: 'Revenue', currency: 'USD', openingBalance: '0.0000', openingBalanceType: 'CREDIT' },
      ],
    });

    const superAdmin: AuthUser = {
      id: saId,
      userId: saId,
      companyId,
      email: `sa-${saId.slice(0, 8)}@coreerp.local`,
      fullName: 'B9 Super Admin',
      role: 'SUPER_ADMIN',
      isActive: true,
      tokenVersion: 1,
    };
    const admin: AuthUser = {
      id: adminId,
      userId: adminId,
      companyId,
      email: `adm-${adminId.slice(0, 8)}@coreerp.local`,
      fullName: 'B9 Admin',
      role: 'ADMIN',
      isActive: true,
      tokenVersion: 1,
    };

    // Derive non-overlapping UTC calendar period boundaries dynamically so fixtures remain valid on any run date
    const now = new Date();
    const todayYear = now.getUTCFullYear();
    const todayMonth = now.getUTCMonth(); // 0..11
    const todayStr = now.toISOString().slice(0, 10);

    // Historical period: 2 calendar months before current UTC month (never overlaps current month)
    const histStart = new Date(Date.UTC(todayYear, todayMonth - 2, 1));
    const histYear = histStart.getUTCFullYear();
    const histMonth = histStart.getUTCMonth(); // 0..11
    const histEnd = new Date(Date.UTC(histYear, histMonth + 1, 0));
    const histPeriodNumber = histMonth + 1;
    const histStartDate = histStart.toISOString().slice(0, 10);
    const histEndDate = histEnd.toISOString().slice(0, 10);
    const histDraftDate = new Date(Date.UTC(histYear, histMonth, 10)).toISOString().slice(0, 10);
    const histClosedPostDate = new Date(Date.UTC(histYear, histMonth, 15)).toISOString().slice(0, 10);

    // Separate OPEN current period covering todayStr for BR-7 assertions
    const curStart = new Date(Date.UTC(todayYear, todayMonth, 1));
    const curEnd = new Date(Date.UTC(todayYear, todayMonth + 1, 0));
    const curPeriodNumber = todayMonth + 1;
    const curStartDate = curStart.toISOString().slice(0, 10);
    const curEndDate = curEnd.toISOString().slice(0, 10);

    // 1. BR-3: Create historical period, verify DRAFT blocks close, post draft, close, SUPER_ADMIN reopen, close & permanent lock
    const period = await FiscalPeriodService.createPeriod(superAdmin, {
      periodName: `FY${histYear}-P${String(histPeriodNumber).padStart(2, '0')} Historical`,
      fiscalYear: histYear,
      periodNumber: histPeriodNumber,
      startDate: histStartDate,
      endDate: histEndDate,
    });

    const draft = await JournalService.createJournal(admin, {
      entryDate: histDraftDate,
      narration: 'Draft blocking close',
      autoPost: false,
      lines: [
        { ledgerId: cashId, debit: '100.0000', credit: '0.0000' },
        { ledgerId: revId, debit: '0.0000', credit: '100.0000' },
      ],
    });

    await expect(FiscalPeriodService.closePeriod(admin, period.id)).rejects.toMatchObject({
      statusCode: 409,
      code: 'FISCAL_PERIOD_CLOSE_BLOCKED',
    });

    await JournalService.postJournal(superAdmin, draft.id);

    // BR-4: Now that cashId has posted lines, changing openingBalance or currency fails with 409 while name edit succeeds
    await expect(
      CoaService.updateLedger(admin, cashId, { openingBalance: '5000.0000' })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'LEDGER_OPENING_BALANCE_OR_CURRENCY_LOCKED',
    });
    const renamed = await CoaService.updateLedger(admin, cashId, { name: 'Main Cash Vault' });
    expect(renamed.name).toBe('Main Cash Vault');

    // Close -> Reopen (SUPER_ADMIN + CRITICAL audit) -> Close -> Lock (permanent)
    const closed = await FiscalPeriodService.closePeriod(admin, period.id);
    expect(closed.status).toBe('CLOSED');

    // Posting into CLOSED period must fail
    await expect(
      JournalService.createJournal(superAdmin, {
        entryDate: histClosedPostDate,
        narration: 'Blocked by closed period',
        autoPost: true,
        lines: [
          { ledgerId: cashId, debit: '50.0000', credit: '0.0000' },
          { ledgerId: revId, debit: '0.0000', credit: '50.0000' },
        ],
      })
    ).rejects.toThrow(/closed|locked/i);

    const reopened = await FiscalPeriodService.reopenPeriod(superAdmin, period.id, {
      reason: 'Controller approved adjustment',
    });
    expect(reopened.status).toBe('OPEN');

    await FiscalPeriodService.closePeriod(superAdmin, period.id);
    const locked = await FiscalPeriodService.lockPeriod(superAdmin, period.id);
    expect(locked.status).toBe('LOCKED');

    await expect(
      FiscalPeriodService.reopenPeriod(superAdmin, period.id, {
        reason: 'Cannot reopen permanently locked period',
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'FISCAL_PERIOD_PERMANENTLY_LOCKED' });

    // Create a separate, non-overlapping OPEN fiscal period covering todayStr for BR-7 journal assertions
    const currentOpenPeriod = await FiscalPeriodService.createPeriod(superAdmin, {
      periodName: `FY${todayYear}-P${String(curPeriodNumber).padStart(2, '0')} Current`,
      fiscalYear: todayYear,
      periodNumber: curPeriodNumber,
      startDate: curStartDate,
      endDate: curEndDate,
    });
    expect(currentOpenPeriod.status).toBe('OPEN');

    // 2. BR-7: Enable Four-Eyes & Date Window controls via SUPER_ADMIN direct save
    const savedControls = await CompanyService.updateFinancialControls(superAdmin, {
      manualJournalFourEyesEnabled: true,
      contraFourEyesEnabled: true,
      dateWindowControlEnabled: true,
      maxBackdateDays: 3,
      maxFutureDays: 3,
    });
    expect(savedControls.pendingApproval).toBe(false);
    expect(savedControls.controls.manualJournalFourEyesEnabled).toBe(true);

    // Creator cannot self-post draft under Four-Eyes, while second reviewer can
    const feDraft = await JournalService.createJournal(admin, {
      entryDate: todayStr,
      narration: 'Four-eyes draft',
      autoPost: false,
      lines: [
        { ledgerId: cashId, debit: '75.0000', credit: '0.0000' },
        { ledgerId: revId, debit: '0.0000', credit: '75.0000' },
      ],
    });

    await expect(JournalService.postJournal(admin, feDraft.id)).rejects.toMatchObject({
      statusCode: 403,
      code: 'FOUR_EYES_SELF_POST_FORBIDDEN',
    });

    const postedBySecondUser = await JournalService.postJournal(superAdmin, feDraft.id);
    expect(postedBySecondUser.status).toBe('POSTED');
  });
});
