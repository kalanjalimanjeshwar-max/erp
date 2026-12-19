import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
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
import { ContraService } from '../../src/server/services/contra.service.js';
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
      { label: 'companyBankAccount', run: () => client.companyBankAccount.deleteMany({ where: { companyId } }) },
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
    vi.useRealTimers();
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

  // =========================================================================
  // Shared helper for isolated DEF-04 PG16 Concurrency & Date Window fixtures
  // =========================================================================
  const seedControlTenant = async (
    client: PrismaClient,
    options?: { name?: string; timezone?: string }
  ) => {
    const companyId = crypto.randomUUID();
    const saId = crypto.randomUUID();
    const adminId = crypto.randomUUID();
    const shortId = companyId.slice(0, 8);
    createdCompanyIds.add(companyId);

    await client.company.create({
      data: {
        id: companyId,
        code: `D04-${shortId}`,
        name: options?.name ?? 'DEF-04 Controls Co',
        currency: 'USD',
        timezone: options?.timezone ?? 'UTC',
      },
    });

    await client.user.createMany({
      data: [
        {
          id: saId,
          companyId,
          email: `sa-${saId.slice(0, 8)}@coreerp.local`,
          fullName: 'DEF-04 Super Admin',
          passwordHash: '$2a$10$abcdefghijklmnopqrstuuNOPASSWORDHASHFORTESTONLY123456',
          role: 'SUPER_ADMIN',
          isActive: true,
        },
        {
          id: adminId,
          companyId,
          email: `adm-${adminId.slice(0, 8)}@coreerp.local`,
          fullName: 'DEF-04 Admin',
          passwordHash: '$2a$10$abcdefghijklmnopqrstuuNOPASSWORDHASHFORTESTONLY123456',
          role: 'ADMIN',
          isActive: true,
        },
      ],
    });

    const grpCash = crypto.randomUUID();
    const grpBank = crypto.randomUUID();
    const grpInc = crypto.randomUUID();
    await client.accountGroup.createMany({
      data: [
        { id: grpCash, companyId, code: '1000', name: 'Cash in Hand', rootType: 'ASSET' },
        { id: grpBank, companyId, code: '1010', name: 'Bank Accounts', rootType: 'ASSET' },
        { id: grpInc, companyId, code: '4000', name: 'Operating Income', rootType: 'INCOME' },
      ],
    });

    const cashId = crypto.randomUUID();
    const bankId = crypto.randomUUID();
    const revId = crypto.randomUUID();
    await client.accountLedger.createMany({
      data: [
        {
          id: cashId,
          companyId,
          groupId: grpCash,
          code: '1001',
          name: 'Main Cash Box',
          currency: 'USD',
          openingBalance: '10000.0000',
          openingBalanceType: 'DEBIT',
        },
        {
          id: bankId,
          companyId,
          groupId: grpBank,
          code: '1011',
          name: 'Operating Bank Account',
          currency: 'USD',
          openingBalance: '10000.0000',
          openingBalanceType: 'DEBIT',
        },
        {
          id: revId,
          companyId,
          groupId: grpInc,
          code: '4001',
          name: 'Service Revenue',
          currency: 'USD',
          openingBalance: '0.0000',
          openingBalanceType: 'CREDIT',
        },
      ],
    });

    await client.companyBankAccount.create({
      data: {
        companyId,
        bankName: 'DEF-04 Operating Bank',
        accountHolderName: options?.name ?? 'DEF-04 Controls Co',
        accountNumber: `D04-${shortId}-001`,
        accountType: 'CURRENT',
        currency: 'USD',
        isDefault: false,
        isActive: true,
        ledgerId: bankId,
      },
    });

    const superAdmin: AuthUser = {
      id: saId,
      userId: saId,
      companyId,
      email: `sa-${saId.slice(0, 8)}@coreerp.local`,
      fullName: 'DEF-04 Super Admin',
      role: 'SUPER_ADMIN',
      isActive: true,
      tokenVersion: 1,
    };
    const admin: AuthUser = {
      id: adminId,
      userId: adminId,
      companyId,
      email: `adm-${adminId.slice(0, 8)}@coreerp.local`,
      fullName: 'DEF-04 Admin',
      role: 'ADMIN',
      isActive: true,
      tokenVersion: 1,
    };

    return { companyId, superAdmin, admin, cashId, bankId, revId };
  };

  // =========================================================================
  // DEF-04 Concurrency A: FiscalPeriod closePeriod vs Journal autoPost & postJournal
  // =========================================================================
  it('DEF-04 Concurrency A: serializes concurrent closePeriod (FOR UPDATE) vs Journal autoPost & draft postJournal (FOR SHARE) on PG16', async (ctx) => {
    const client = await assertDatabaseSafety(ctx);
    const { companyId, superAdmin, admin, cashId, revId } = await seedControlTenant(client, {
      name: 'DEF04 Close vs Post Co',
    });

    // Scenario A1: Concurrent closePeriod vs createJournal({ autoPost: true }) on the same OPEN period
    const periodAutoPost = await FiscalPeriodService.createPeriod(superAdmin, {
      periodName: 'May 2026',
      fiscalYear: 2026,
      periodNumber: 5,
      startDate: '2026-05-01',
      endDate: '2026-05-31',
    });

    const [closeAutoRes, createAutoRes] = await Promise.allSettled([
      FiscalPeriodService.closePeriod(admin, periodAutoPost.id),
      JournalService.createJournal(superAdmin, {
        entryDate: '2026-05-15',
        narration: 'Concurrent autoPost racing closePeriod',
        autoPost: true,
        lines: [
          { ledgerId: cashId, debit: '250.0000', credit: '0.0000' },
          { ledgerId: revId, debit: '0.0000', credit: '250.0000' },
        ],
      }),
    ]);

    // Under FOR UPDATE vs FOR SHARE serialization:
    // - If closePeriod locks first: period commits CLOSED and createJournal sees CLOSED and rejects.
    // - If createJournal locks first: POSTED journal commits cleanly (zero drafts), then closePeriod commits CLOSED.
    expect(closeAutoRes.status).toBe('fulfilled');
    const persistedAutoPeriod = await client.fiscalPeriod.findUnique({
      where: { id: periodAutoPost.id },
    });
    expect(persistedAutoPeriod?.status).toBe('CLOSED');

    const journalsInAutoPeriod = await client.journalEntry.findMany({
      where: { companyId, fiscalPeriodId: periodAutoPost.id },
    });
    if (createAutoRes.status === 'fulfilled') {
      expect(journalsInAutoPeriod).toHaveLength(1);
      expect(journalsInAutoPeriod[0].status).toBe('POSTED');
    } else {
      expect(String(createAutoRes.reason?.message || createAutoRes.reason)).toMatch(/closed|locked/i);
      expect(journalsInAutoPeriod).toHaveLength(0);
    }

    // Scenario A2: Concurrent closePeriod vs postJournal(draft) on an OPEN period containing 1 DRAFT journal
    const periodDraftPost = await FiscalPeriodService.createPeriod(superAdmin, {
      periodName: 'Jun 2026',
      fiscalYear: 2026,
      periodNumber: 6,
      startDate: '2026-06-01',
      endDate: '2026-06-30',
    });
    const draft = await JournalService.createJournal(admin, {
      entryDate: '2026-06-10',
      narration: 'Draft racing closePeriod vs postJournal',
      autoPost: false,
      lines: [
        { ledgerId: cashId, debit: '120.0000', credit: '0.0000' },
        { ledgerId: revId, debit: '0.0000', credit: '120.0000' },
      ],
    });

    const [closeDraftRes, postDraftRes] = await Promise.allSettled([
      FiscalPeriodService.closePeriod(admin, periodDraftPost.id),
      JournalService.postJournal(superAdmin, draft.id),
    ]);

    // Under row-lock serialization:
    // - If closePeriod locks first: DRAFT blocks close (409 FISCAL_PERIOD_CLOSE_BLOCKED), leaving period OPEN so postJournal succeeds.
    // - If postJournal locks first: draft transitions to POSTED, then closePeriod observes 0 blockers and transitions to CLOSED.
    expect(postDraftRes.status).toBe('fulfilled');
    const persistedDraft = await client.journalEntry.findUnique({ where: { id: draft.id } });
    const persistedDraftPeriod = await client.fiscalPeriod.findUnique({
      where: { id: periodDraftPost.id },
    });
    expect(persistedDraft?.status).toBe('POSTED');

    if (closeDraftRes.status === 'fulfilled') {
      expect(persistedDraftPeriod?.status).toBe('CLOSED');
    } else {
      expect(closeDraftRes.reason).toMatchObject({
        statusCode: 409,
        code: 'FISCAL_PERIOD_CLOSE_BLOCKED',
      });
      expect(persistedDraftPeriod?.status).toBe('OPEN');
    }
  });

  // =========================================================================
  // DEF-04 Concurrency B: Duplicate concurrent closePeriod
  // =========================================================================
  it('DEF-04 Concurrency B: allows strictly one winner on duplicate concurrent closePeriod and rejects the loser with 409 FISCAL_PERIOD_INVALID_TRANSITION', async (ctx) => {
    const client = await assertDatabaseSafety(ctx);
    const { companyId, superAdmin, admin } = await seedControlTenant(client, {
      name: 'DEF04 Dup Close Co',
    });

    const period = await FiscalPeriodService.createPeriod(superAdmin, {
      periodName: 'Jul 2026',
      fiscalYear: 2026,
      periodNumber: 7,
      startDate: '2026-07-01',
      endDate: '2026-07-31',
    });

    const results = await Promise.allSettled([
      FiscalPeriodService.closePeriod(admin, period.id),
      FiscalPeriodService.closePeriod(superAdmin, period.id),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({
      statusCode: 409,
      code: 'FISCAL_PERIOD_INVALID_TRANSITION',
    });

    const finalPeriod = await client.fiscalPeriod.findUnique({ where: { id: period.id } });
    expect(finalPeriod?.status).toBe('CLOSED');

    const closeAudits = await client.auditLog.count({
      where: { companyId, entityId: period.id, action: 'FISCAL_PERIOD_CLOSED' },
    });
    expect(closeAudits).toBe(1);
  });

  // =========================================================================
  // DEF-04 Concurrency C: Concurrent lockPeriod vs reopenPeriod on CLOSED period
  // =========================================================================
  it('DEF-04 Concurrency C: serializes concurrent lockPeriod vs reopenPeriod on a CLOSED period and enforces permanent LOCKED immutability', async (ctx) => {
    const client = await assertDatabaseSafety(ctx);
    const { superAdmin, admin } = await seedControlTenant(client, {
      name: 'DEF04 Lock vs Reopen Co',
    });

    const period = await FiscalPeriodService.createPeriod(superAdmin, {
      periodName: 'Aug 2026',
      fiscalYear: 2026,
      periodNumber: 8,
      startDate: '2026-08-01',
      endDate: '2026-08-31',
    });
    await FiscalPeriodService.closePeriod(admin, period.id);

    const [lockRes, reopenRes] = await Promise.allSettled([
      FiscalPeriodService.lockPeriod(admin, period.id),
      FiscalPeriodService.reopenPeriod(superAdmin, period.id, {
        reason: 'Concurrent reopen racing permanent lock',
      }),
    ]);

    // Strictly one transition must win under FiscalPeriod FOR UPDATE serialization
    const fulfilledCount = [lockRes, reopenRes].filter((r) => r.status === 'fulfilled').length;
    expect(fulfilledCount).toBe(1);

    const afterRace = await client.fiscalPeriod.findUnique({ where: { id: period.id } });

    if (lockRes.status === 'fulfilled') {
      expect(reopenRes.status).toBe('rejected');
      if (reopenRes.status === 'rejected') {
        expect(reopenRes.reason).toMatchObject({
          statusCode: 409,
          code: 'FISCAL_PERIOD_PERMANENTLY_LOCKED',
        });
      }
      expect(afterRace?.status).toBe('LOCKED');
      expect(afterRace?.isLocked).toBe(true);
    } else {
      expect(reopenRes.status).toBe('fulfilled');
      expect(lockRes.reason).toMatchObject({
        statusCode: 409,
        code: 'FISCAL_PERIOD_MUST_BE_CLOSED_BEFORE_LOCK',
      });
      expect(afterRace?.status).toBe('OPEN');
      expect(afterRace?.isLocked).toBe(false);

      // Re-close and lock permanently to verify irreversibility regardless of which branch won
      await FiscalPeriodService.closePeriod(superAdmin, period.id);
      await FiscalPeriodService.lockPeriod(superAdmin, period.id);
    }

    // Permanent LOCKED irreversibility invariant
    await expect(
      FiscalPeriodService.reopenPeriod(superAdmin, period.id, {
        reason: 'Post-lock reopen must always be permanently rejected',
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'FISCAL_PERIOD_PERMANENTLY_LOCKED',
    });
  });

  // =========================================================================
  // DEF-04 Concurrency D: Duplicate concurrent createPeriod unique constraint
  // =========================================================================
  it('DEF-04 Concurrency D: prevents duplicate rows on concurrent createPeriod for identical (companyId, fiscalYear, periodNumber)', async (ctx) => {
    const client = await assertDatabaseSafety(ctx);
    const { companyId, superAdmin, admin } = await seedControlTenant(client, {
      name: 'DEF04 Dup Create Co',
    });

    const payload = {
      periodName: 'Sep 2026',
      fiscalYear: 2026,
      periodNumber: 9,
      startDate: '2026-09-01',
      endDate: '2026-09-30',
    };

    const results = await Promise.allSettled([
      FiscalPeriodService.createPeriod(superAdmin, payload),
      FiscalPeriodService.createPeriod(admin, payload),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    // Document & assert actual existing production contract:
    // - If transaction 2 runs after transaction 1 commits: application pre-check throws 409 FISCAL_PERIOD_DUPLICATE.
    // - If both transactions pass findFirst concurrently before insert: PostgreSQL @@unique([companyId, fiscalYear, periodNumber]) raises Prisma P2002.
    const err = rejected[0].reason as { statusCode?: number; code?: string };
    const isMappedDuplicate = err?.statusCode === 409 && err?.code === 'FISCAL_PERIOD_DUPLICATE';
    const isPrismaUniqueConstraint = err?.code === 'P2002';
    expect(isMappedDuplicate || isPrismaUniqueConstraint).toBe(true);

    const rowCount = await client.fiscalPeriod.count({
      where: { companyId, fiscalYear: 2026, periodNumber: 9 },
    });
    expect(rowCount).toBe(1);
  });

  // =========================================================================
  // DEF-04 Date Window A & B: Posting +/-3 day boundaries (Journal & Contra) + SUPER_ADMIN override
  // =========================================================================
  it('DEF-04 Date Window A & B: enforces +/-3 day posting boundaries on Journal & Contra and SUPER_ADMIN override with atomic WARN AuditLog on PG16', async (ctx) => {
    const client = await assertDatabaseSafety(ctx);
    const { companyId, superAdmin, admin, cashId, bankId, revId } = await seedControlTenant(client, {
      name: 'DEF04 Date Window Co',
      timezone: 'UTC',
    });

    await FiscalPeriodService.createPeriod(superAdmin, {
      periodName: 'Jun 2026',
      fiscalYear: 2026,
      periodNumber: 6,
      startDate: '2026-06-01',
      endDate: '2026-06-30',
    });

    await CompanyService.updateFinancialControls(superAdmin, {
      manualJournalFourEyesEnabled: false,
      contraFourEyesEnabled: false,
      dateWindowControlEnabled: true,
      maxBackdateDays: 3,
      maxFutureDays: 3,
    });

    // Pin ONLY Date to 2026-06-15T12:00:00Z -> inclusive window is 2026-06-12 .. 2026-06-18
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-15T12:00:00.000Z'));

    try {
      // 1. Journal boundaries for ADMIN: today - 3 and today + 3 succeed; today - 4 and today + 4 reject 403
      const jMinOk = await JournalService.createJournal(admin, {
        entryDate: '2026-06-12',
        narration: 'Journal at exact -3 day boundary',
        autoPost: true,
        lines: [
          { ledgerId: cashId, debit: '100.0000', credit: '0.0000' },
          { ledgerId: revId, debit: '0.0000', credit: '100.0000' },
        ],
      });
      expect(jMinOk.status).toBe('POSTED');

      const jMaxOk = await JournalService.createJournal(admin, {
        entryDate: '2026-06-18',
        narration: 'Journal at exact +3 day boundary',
        autoPost: true,
        lines: [
          { ledgerId: cashId, debit: '110.0000', credit: '0.0000' },
          { ledgerId: revId, debit: '0.0000', credit: '110.0000' },
        ],
      });
      expect(jMaxOk.status).toBe('POSTED');

      await expect(
        JournalService.createJournal(admin, {
          entryDate: '2026-06-11',
          narration: 'Journal at -4 days (outside window)',
          autoPost: true,
          lines: [
            { ledgerId: cashId, debit: '120.0000', credit: '0.0000' },
            { ledgerId: revId, debit: '0.0000', credit: '120.0000' },
          ],
        })
      ).rejects.toMatchObject({ statusCode: 403, code: 'POSTING_DATE_OUTSIDE_WINDOW' });

      await expect(
        JournalService.createJournal(admin, {
          entryDate: '2026-06-19',
          narration: 'Journal at +4 days (outside window)',
          autoPost: true,
          lines: [
            { ledgerId: cashId, debit: '130.0000', credit: '0.0000' },
            { ledgerId: revId, debit: '0.0000', credit: '130.0000' },
          ],
        })
      ).rejects.toMatchObject({ statusCode: 403, code: 'POSTING_DATE_OUTSIDE_WINDOW' });

      // 2. Contra boundaries for ADMIN: today - 3 and today + 3 succeed; today - 4 and today + 4 reject 403
      const cMinOk = await ContraService.createContraEntry(admin, {
        entryDate: '2026-06-12',
        sourceLedgerId: cashId,
        destinationLedgerId: bankId,
        amount: '200.0000',
        narration: 'Contra at exact -3 day boundary',
        autoPost: true,
      });
      expect(cMinOk.status).toBe('POSTED');

      const cMaxOk = await ContraService.createContraEntry(admin, {
        entryDate: '2026-06-18',
        sourceLedgerId: bankId,
        destinationLedgerId: cashId,
        amount: '210.0000',
        narration: 'Contra at exact +3 day boundary',
        autoPost: true,
      });
      expect(cMaxOk.status).toBe('POSTED');

      await expect(
        ContraService.createContraEntry(admin, {
          entryDate: '2026-06-11',
          sourceLedgerId: cashId,
          destinationLedgerId: bankId,
          amount: '220.0000',
          narration: 'Contra at -4 days (outside window)',
          autoPost: true,
        })
      ).rejects.toMatchObject({ statusCode: 403, code: 'POSTING_DATE_OUTSIDE_WINDOW' });

      await expect(
        ContraService.createContraEntry(admin, {
          entryDate: '2026-06-19',
          sourceLedgerId: cashId,
          destinationLedgerId: bankId,
          amount: '230.0000',
          narration: 'Contra at +4 days (outside window)',
          autoPost: true,
        })
      ).rejects.toMatchObject({ statusCode: 403, code: 'POSTING_DATE_OUTSIDE_WINDOW' });

      // 3. SUPER_ADMIN override: missing reason & reason < 5 chars -> 400 DATE_OVERRIDE_REASON_REQUIRED
      await expect(
        JournalService.createJournal(superAdmin, {
          entryDate: '2026-06-11',
          narration: 'Missing override reason',
          autoPost: true,
          lines: [
            { ledgerId: cashId, debit: '140.0000', credit: '0.0000' },
            { ledgerId: revId, debit: '0.0000', credit: '140.0000' },
          ],
        })
      ).rejects.toMatchObject({ statusCode: 400, code: 'DATE_OVERRIDE_REASON_REQUIRED' });

      await expect(
        ContraService.createContraEntry(superAdmin, {
          entryDate: '2026-06-19',
          sourceLedgerId: cashId,
          destinationLedgerId: bankId,
          amount: '240.0000',
          narration: 'Short override reason',
          dateOverrideReason: 'abcd',
          autoPost: true,
        })
      ).rejects.toMatchObject({ statusCode: 400, code: 'DATE_OVERRIDE_REASON_REQUIRED' });

      // 4. SUPER_ADMIN override with valid reason (>= 5 chars) succeeds and commits atomic WARN AuditLog
      const overrideJournal = await JournalService.createJournal(superAdmin, {
        entryDate: '2026-06-11',
        narration: 'Approved backdated journal override',
        dateOverrideReason: 'CFO approved backdated accrual entry',
        autoPost: true,
        lines: [
          { ledgerId: cashId, debit: '150.0000', credit: '0.0000' },
          { ledgerId: revId, debit: '0.0000', credit: '150.0000' },
        ],
      });
      expect(overrideJournal.status).toBe('POSTED');

      const overrideContra = await ContraService.createContraEntry(superAdmin, {
        entryDate: '2026-06-19',
        sourceLedgerId: cashId,
        destinationLedgerId: bankId,
        amount: '250.0000',
        narration: 'Approved future-dated contra override',
        dateOverrideReason: 'Treasury approved scheduled transfer',
        autoPost: true,
      });
      expect(overrideContra.status).toBe('POSTED');

      const overrideAudits = await client.auditLog.findMany({
        where: { companyId, action: 'DATE_WINDOW_OVERRIDE_USED' },
      });
      expect(overrideAudits).toHaveLength(2);
      expect(overrideAudits.every((a) => a.severity === 'WARN')).toBe(true);
      expect(new Set(overrideAudits.map((a) => a.entityId))).toEqual(
        new Set([overrideJournal.id, overrideContra.id])
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // =========================================================================
  // DEF-04 Date Window C: Company timezone divergence (Asia/Kolkata vs America/Los_Angeles)
  // =========================================================================
  it('DEF-04 Date Window C: evaluates posting date window using company-configured timezone (Asia/Kolkata vs America/Los_Angeles)', async (ctx) => {
    const client = await assertDatabaseSafety(ctx);
    const asia = await seedControlTenant(client, {
      name: 'DEF04 Asia Kolkata Co',
      timezone: 'Asia/Kolkata',
    });
    const americas = await seedControlTenant(client, {
      name: 'DEF04 Americas LA Co',
      timezone: 'America/Los_Angeles',
    });

    for (const tenant of [asia, americas]) {
      await FiscalPeriodService.createPeriod(tenant.superAdmin, {
        periodName: 'Jun 2026',
        fiscalYear: 2026,
        periodNumber: 6,
        startDate: '2026-06-01',
        endDate: '2026-06-30',
      });
      await CompanyService.updateFinancialControls(tenant.superAdmin, {
        manualJournalFourEyesEnabled: false,
        contraFourEyesEnabled: false,
        dateWindowControlEnabled: true,
        maxBackdateDays: 3,
        maxFutureDays: 3,
      });
    }

    // 2026-06-15T01:30:00Z -> Asia/Kolkata is 2026-06-15 (window 06-12..06-18), America/Los_Angeles is 2026-06-14 (window 06-11..06-17)
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-15T01:30:00.000Z'));

    try {
      // 2026-06-11: allowed in LA (-3 days), blocked in Kolkata (-4 days)
      const laAllowed = await JournalService.createJournal(americas.admin, {
        entryDate: '2026-06-11',
        narration: 'Within PDT -3 day window',
        autoPost: true,
        lines: [
          { ledgerId: americas.cashId, debit: '50.0000', credit: '0.0000' },
          { ledgerId: americas.revId, debit: '0.0000', credit: '50.0000' },
        ],
      });
      expect(laAllowed.status).toBe('POSTED');

      await expect(
        JournalService.createJournal(asia.admin, {
          entryDate: '2026-06-11',
          narration: 'Outside IST -3 day window',
          autoPost: true,
          lines: [
            { ledgerId: asia.cashId, debit: '50.0000', credit: '0.0000' },
            { ledgerId: asia.revId, debit: '0.0000', credit: '50.0000' },
          ],
        })
      ).rejects.toMatchObject({ statusCode: 403, code: 'POSTING_DATE_OUTSIDE_WINDOW' });

      // 2026-06-18: allowed in Kolkata (+3 days), blocked in LA (+4 days)
      const istAllowed = await JournalService.createJournal(asia.admin, {
        entryDate: '2026-06-18',
        narration: 'Within IST +3 day window',
        autoPost: true,
        lines: [
          { ledgerId: asia.cashId, debit: '60.0000', credit: '0.0000' },
          { ledgerId: asia.revId, debit: '0.0000', credit: '60.0000' },
        ],
      });
      expect(istAllowed.status).toBe('POSTED');

      await expect(
        JournalService.createJournal(americas.admin, {
          entryDate: '2026-06-18',
          narration: 'Outside PDT +3 day window',
          autoPost: true,
          lines: [
            { ledgerId: americas.cashId, debit: '60.0000', credit: '0.0000' },
            { ledgerId: americas.revId, debit: '0.0000', credit: '60.0000' },
          ],
        })
      ).rejects.toMatchObject({ statusCode: 403, code: 'POSTING_DATE_OUTSIDE_WINDOW' });
    } finally {
      vi.useRealTimers();
    }
  });

  // =========================================================================
  // DEF-04 Date Window D & E: FiscalPeriod exact boundaries & Leap Year 2028
  // =========================================================================
  it('DEF-04 Date Window D & E: enforces exact FiscalPeriod startDate/endDate/outside-range boundaries and generates Leap Year 2028 Feb 29 period on PG16', async (ctx) => {
    const client = await assertDatabaseSafety(ctx);
    const { superAdmin, admin, cashId, revId } = await seedControlTenant(client, {
      name: 'DEF04 Boundaries & Leap Co',
    });

    const aprPeriod = await FiscalPeriodService.createPeriod(superAdmin, {
      periodName: 'Apr 2026',
      fiscalYear: 2026,
      periodNumber: 4,
      startDate: '2026-04-01',
      endDate: '2026-04-30',
    });

    // Exact startDate and endDate succeed on OPEN period
    const onStart = await JournalService.createJournal(admin, {
      entryDate: '2026-04-01',
      narration: 'Exact startDate posting',
      autoPost: true,
      lines: [
        { ledgerId: cashId, debit: '100.0000', credit: '0.0000' },
        { ledgerId: revId, debit: '0.0000', credit: '100.0000' },
      ],
    });
    expect(onStart.status).toBe('POSTED');
    expect(onStart.fiscalPeriodId).toBe(aprPeriod.id);

    const onEnd = await JournalService.createJournal(admin, {
      entryDate: '2026-04-30',
      narration: 'Exact endDate posting',
      autoPost: true,
      lines: [
        { ledgerId: cashId, debit: '100.0000', credit: '0.0000' },
        { ledgerId: revId, debit: '0.0000', credit: '100.0000' },
      ],
    });
    expect(onEnd.status).toBe('POSTED');
    expect(onEnd.fiscalPeriodId).toBe(aprPeriod.id);

    // startDate - 1 and endDate + 1 reject with 400 when no covering period exists
    for (const uncoveredDate of ['2026-03-31', '2026-05-01']) {
      await expect(
        JournalService.createJournal(admin, {
          entryDate: uncoveredDate,
          narration: `Uncovered date ${uncoveredDate}`,
          autoPost: true,
          lines: [
            { ledgerId: cashId, debit: '50.0000', credit: '0.0000' },
            { ledgerId: revId, debit: '0.0000', credit: '50.0000' },
          ],
        })
      ).rejects.toMatchObject({ statusCode: 400 });
    }

    // CLOSED and LOCKED reject exact startDate and endDate
    await FiscalPeriodService.closePeriod(admin, aprPeriod.id);
    for (const boundaryDate of ['2026-04-01', '2026-04-30']) {
      await expect(
        JournalService.createJournal(superAdmin, {
          entryDate: boundaryDate,
          narration: `Closed boundary ${boundaryDate}`,
          autoPost: true,
          lines: [
            { ledgerId: cashId, debit: '25.0000', credit: '0.0000' },
            { ledgerId: revId, debit: '0.0000', credit: '25.0000' },
          ],
        })
      ).rejects.toThrow(/closed|locked/i);
    }

    await FiscalPeriodService.lockPeriod(superAdmin, aprPeriod.id);
    for (const boundaryDate of ['2026-04-01', '2026-04-30']) {
      await expect(
        JournalService.createJournal(superAdmin, {
          entryDate: boundaryDate,
          narration: `Locked boundary ${boundaryDate}`,
          autoPost: true,
          lines: [
            { ledgerId: cashId, debit: '25.0000', credit: '0.0000' },
            { ledgerId: revId, debit: '0.0000', credit: '25.0000' },
          ],
        })
      ).rejects.toThrow(/closed|locked/i);
    }

    // Leap year 2028 generation produces Feb 2028 ending on 2028-02-29
    const fy2028 = await FiscalPeriodService.generateFiscalYearPeriods(superAdmin, {
      fiscalYear: 2028,
      startMonth: 1,
    });
    expect(fy2028).toHaveLength(12);
    const feb2028 = fy2028.find((p) => p.periodNumber === 2);
    const mar2028 = fy2028.find((p) => p.periodNumber === 3);
    expect(feb2028?.startDate).toBe('2028-02-01');
    expect(feb2028?.endDate).toBe('2028-02-29');
    expect(mar2028?.startDate).toBe('2028-03-01');

    // Valid leap-day posting succeeds inside generated Feb 2028 period
    const leapJournal = await JournalService.createJournal(admin, {
      entryDate: '2028-02-29',
      narration: 'Leap day posting inside generated Feb 2028 period',
      autoPost: true,
      lines: [
        { ledgerId: cashId, debit: '300.0000', credit: '0.0000' },
        { ledgerId: revId, debit: '0.0000', credit: '300.0000' },
      ],
    });
    expect(leapJournal.status).toBe('POSTED');
    expect(leapJournal.entryDate).toBe('2028-02-29');
    expect(leapJournal.fiscalPeriodId).toBe(feb2028?.id);
  });
});
