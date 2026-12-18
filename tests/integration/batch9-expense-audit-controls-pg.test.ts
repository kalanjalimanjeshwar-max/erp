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
import { ExpenseClaimService } from '../../src/server/services/expense-claim.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { ReportExportService } from '../../src/server/services/report-export.service.js';
import { FiscalPeriodService } from '../../src/server/services/fiscal-period.service.js';
import type { AuthUser } from '../../src/shared/types.js';

/**
 * Real PostgreSQL 16 Integration Test Suite:
 * Batch 9 — Expense Spend Basis (BR-8), Enhanced Audit Trail, and Authoritative Report Exports
 */
describe('PostgreSQL 16 Integration Test: Batch 9 Expense Spend, Audit Trail & Exports', () => {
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
      { label: 'expenseClaim', run: () => client.expenseClaim.deleteMany({ where: { companyId } }) },
      { label: 'employee', run: () => client.employee.deleteMany({ where: { companyId } }) },
      { label: 'fiscalPeriod', run: () => client.fiscalPeriod.deleteMany({ where: { companyId } }) },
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
        '[BLOCKED / NOT RUN] Batch 9 Expense & Audit PG16 integration suite requires COREERP_INTEGRATION_TEST_MODE=true and TEST_DATABASE_URL targeting localhost:5434/core_erp_integration_test.';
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

  it('verifies BR-8 Expense Summary spend basis, ExpenseClaim fiscal period delegation, Enhanced Audit Trail filtering, and CSV/XLSX/PDF export on PG16', async (ctx) => {
    const client = await assertDatabaseSafety(ctx);
    const companyId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const empId = crypto.randomUUID();
    createdCompanyIds.add(companyId);

    await client.company.create({
      data: {
        id: companyId,
        code: `B9E-${companyId.slice(0, 8)}`,
        name: 'Batch 9 Expense Audit Co',
        currency: 'USD',
        timezone: 'UTC',
      },
    });
    await client.user.create({
      data: {
        id: userId,
        companyId,
        email: `b9e-${userId.slice(0, 8)}@coreerp.local`,
        fullName: 'B9 Expense Admin',
        passwordHash: '$2a$10$abcdefghijklmnopqrstuuNOPASSWORDHASHFORTESTONLY123456',
        role: 'SUPER_ADMIN',
        isActive: true,
      },
    });
    await client.employee.create({
      data: {
        id: empId,
        companyId,
        employeeCode: `EMP-${empId.slice(0, 6)}`,
        fullName: 'Alex Morgan',
        dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
        status: 'ACTIVE',
      },
    });

    const actor: AuthUser = {
      id: userId,
      userId,
      companyId,
      email: `b9e-${userId.slice(0, 8)}@coreerp.local`,
      fullName: 'B9 Expense Admin',
      role: 'SUPER_ADMIN',
      isActive: true,
      tokenVersion: 1,
    };

    // Seed claims across all statuses to test BR-8 spend basis
    await client.expenseClaim.createMany({
      data: [
        {
          id: crypto.randomUUID(),
          companyId,
          employeeId: empId,
          claimNumber: 'EXP-PG-001',
          title: 'Draft excluded',
          originalExpenseDate: new Date('2026-02-05T00:00:00.000Z'),
          currency: 'USD',
          totalAmount: '900.0000',
          status: 'DRAFT',
        },
        {
          id: crypto.randomUUID(),
          companyId,
          employeeId: empId,
          claimNumber: 'EXP-PG-002',
          title: 'Submitted pending',
          originalExpenseDate: new Date('2026-02-06T00:00:00.000Z'),
          currency: 'USD',
          totalAmount: '300.0000',
          status: 'SUBMITTED',
        },
        {
          id: crypto.randomUUID(),
          companyId,
          employeeId: empId,
          claimNumber: 'EXP-PG-003',
          title: 'Paid actual',
          originalExpenseDate: new Date('2026-02-07T00:00:00.000Z'),
          currency: 'USD',
          totalAmount: '700.0000',
          status: 'PAID',
        },
        {
          id: crypto.randomUUID(),
          companyId,
          employeeId: empId,
          claimNumber: 'EXP-PG-004',
          title: 'Rejected excluded',
          originalExpenseDate: new Date('2026-02-08T00:00:00.000Z'),
          currency: 'USD',
          totalAmount: '450.0000',
          status: 'REJECTED',
        },
      ],
    });

    const summary = await ExpenseClaimService.getSummaryReport(actor);
    expect(summary.actualSpend).toBe(700);
    expect(summary.pendingSpend).toBe(300);

    // Closed Fiscal Period blocks ExpenseClaimService.verifyFiscalPeriodOpen
    const closedPeriod = await FiscalPeriodService.createPeriod(actor, {
      periodName: 'Jan 2026',
      fiscalYear: 2026,
      periodNumber: 1,
      startDate: '2026-01-01',
      endDate: '2026-01-31',
    });
    await FiscalPeriodService.closePeriod(actor, closedPeriod.id);

    await expect(
      ExpenseClaimService.verifyFiscalPeriodOpen(companyId, new Date('2026-01-15T00:00:00.000Z'))
    ).rejects.toThrow(/closed|locked/i);

    // Enhanced Audit Trail query + CSV/XLSX/PDF export
    const auditRes = await AuditService.queryCompanyAuditLogs(companyId, {
      entity: 'FiscalPeriod',
      limit: 10,
      offset: 0,
    });
    expect(auditRes.totalCount).toBeGreaterThanOrEqual(2);
    expect(auditRes.logs.length).toBeGreaterThanOrEqual(2);

    const csvExport = await ReportExportService.exportReport(actor, 'audit-trail', {
      format: 'csv',
      entity: 'FiscalPeriod',
    });
    expect(csvExport.buffer.toString('utf8')).toContain('FISCAL_PERIOD_CLOSED');

    const xlsxExport = await ReportExportService.exportReport(actor, 'audit-trail', {
      format: 'xlsx',
      entity: 'FiscalPeriod',
    });
    expect(xlsxExport.buffer[0]).toBe(0x50);
    expect(xlsxExport.buffer[1]).toBe(0x4b);

    const pdfExport = await ReportExportService.exportReport(actor, 'audit-trail', {
      format: 'pdf',
      entity: 'FiscalPeriod',
    });
    expect(pdfExport.buffer.subarray(0, 5).toString('utf8')).toBe('%PDF-');
  });
});
