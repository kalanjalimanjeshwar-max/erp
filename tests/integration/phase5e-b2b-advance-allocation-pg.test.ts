/**
 * CoreERP Phase 5E-B2-B: Employee Advance Allocation Service
 * PostgreSQL 16 Live Integration Tests
 *
 * Scope & Safety:
 * 1. Strictly requires COREERP_INTEGRATION_TEST_MODE=true and TEST_DATABASE_URL targeting
 *    isolated localhost|127.0.0.1:5434/core_erp_integration_test with DATABASE_URL unset.
 * 2. Verifies PostgreSQL major version 16 and current_database() === 'core_erp_integration_test'.
 * 3. Fails closed inside integration mode and skips cleanly outside it via assertIntegrationDbReady().
 * 4. Creates uniquely identified owned companies (Company A + Company B) with zero global wipes.
 *    Cleans up strictly owned rows in FK-safe reverse order in afterAll().
 * 5. Execute serially on Windows PG16 via:
 *      npm run test:integration -- tests/integration/phase5e-b2b-advance-allocation-pg.test.ts
 */

import { Prisma, PrismaClient } from '@prisma/client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/server/app.js';
import {
  configureIntegrationPrismaClient,
  resetPrismaClientForTesting,
} from '../../src/server/db/client.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import { CoaService } from '../../src/server/services/coa.service.js';
import { PaymentVoucherService } from '../../src/server/services/payment-voucher.service.js';
import {
  EmployeeAdvanceAllocationError,
  EmployeeAdvanceAllocationService,
} from '../../src/server/services/employee-advance-allocation.service.js';
import {
  assertIntegrationDbReady,
  assertPgConstraintRejection,
  checkTcpPortReachable,
  disconnectIntegrationClients,
  generateUniqueFixtureIdentifiers,
  INTEGRATION_TEST_DB_NAME,
  runOwnedCleanupSteps,
  throwIfCleanupErrors,
  validateIntegrationDatabaseTarget,
} from '../helpers/integration-fixture-manager.js';
import type { AuthUser } from '../../src/shared/types.js';

const TEST_PASSWORD_HASH = '$2b$10$dummyhashfortestingonly1234567890123456789012345678901';
const BASE_DATE = new Date('2026-12-15T00:00:00.000Z');
const JOINING_DATE = new Date('2025-01-10T00:00:00.000Z');
const APPROVED_AT = new Date('2026-12-16T09:00:00.000Z');
const POSTED_AT = new Date('2026-12-15T12:00:00.000Z');

function makeActor(params: {
  id: string;
  companyId: string;
  email: string;
  fullName: string;
  role?: AuthUser['role'];
  tokenVersion?: number;
}): AuthUser {
  return {
    id: params.id,
    userId: params.id,
    companyId: params.companyId,
    email: params.email,
    fullName: params.fullName,
    role: params.role ?? 'ADMIN',
    isActive: true,
    tokenVersion: params.tokenVersion ?? 1,
    defaultBranchId: null,
    allowedBranchIds: [],
    effectivePermissions: {
      PAYMENT_VOUCHER: { VIEW: true, CREATE: true, EDIT: true, APPROVE: true },
    },
  };
}

describe('PostgreSQL 16 Integration Test: Phase 5E-B2-B EmployeeAdvanceAllocationService', () => {
  let blockedReason: string | undefined;
  let isDbConnected = false;
  let testPrisma: PrismaClient | null = null;

  let companyAId = '';
  let companyBId = '';

  let makerAId = '';
  let checkerAId = '';
  let posterAId = '';
  let makerBId = '';

  let makerAActor!: AuthUser;
  let checkerAActor!: AuthUser;
  let makerBActor!: AuthUser;

  let bankLedgerAId = '';
  let pooledAdvanceLedgerAId = '';
  let dedicatedLedgerE1Id = '';
  let pooledAdvanceLedgerBId = '';

  let empE1Id = '';
  let empE2Id = '';
  let empE3Id = '';

  let headerVoucherAId = '';
  let lineVoucherAId = '';
  let lineA1Id = '';
  let lineA2Id = '';
  let raceVoucherAId = '';

  beforeAll(async () => {
    const target = validateIntegrationDatabaseTarget({
      integrationMode: process.env.COREERP_INTEGRATION_TEST_MODE,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      databaseUrl: process.env.DATABASE_URL,
      suiteLabel: 'Phase 5E-B2-B EmployeeAdvanceAllocationService PostgreSQL 16 integration test',
    });

    if (target.status === 'blocked') {
      blockedReason = target.reason;
      console.warn(`\n${blockedReason}\n`);
      return;
    }

    const reachable = await checkTcpPortReachable(target.host, target.port);
    if (!reachable) {
      blockedReason = `[BLOCKED / NOT RUN] PostgreSQL integration target ${target.host}:${target.port}/${INTEGRATION_TEST_DB_NAME} is unreachable.`;
      console.warn(`\n${blockedReason}\n`);
      return;
    }

    testPrisma = configureIntegrationPrismaClient(target.cleanedUrl);
    await testPrisma.$connect();

    const versionRows = await testPrisma.$queryRaw<
      Array<{ current_database: string; ver: string }>
    >`
      SELECT current_database(), version() AS ver
    `;
    const dbName = versionRows[0]?.current_database ?? '';
    const ver = versionRows[0]?.ver ?? '';
    if (dbName !== INTEGRATION_TEST_DB_NAME || !ver.includes('PostgreSQL 16')) {
      blockedReason = `[BLOCKED / NOT RUN] Unexpected database/version: db=${dbName}, version=${ver}`;
      console.warn(`\n${blockedReason}\n`);
      return;
    }

    isDbConnected = true;

    const tokA = generateUniqueFixtureIdentifiers('p5eb2bA');
    const tokB = generateUniqueFixtureIdentifiers('p5eb2bB');

    // Pre-assign IDs immediately so afterAll cleanup works even on partial setup failure
    companyAId = tokA.companyId;
    companyBId = tokB.companyId;

    await Promise.all([
      testPrisma.company.create({
        data: {
          id: companyAId,
          code: tokA.companyCode,
          name: `Phase5E-B2-B Company A ${tokA.runToken}`,
          currency: 'USD',
          timezone: 'UTC',
          fiscalYearStartMonth: 1,
          isConfigured: true,
        },
      }),
      testPrisma.company.create({
        data: {
          id: companyBId,
          code: tokB.companyCode,
          name: `Phase5E-B2-B Company B ${tokB.runToken}`,
          currency: 'USD',
          timezone: 'UTC',
          fiscalYearStartMonth: 1,
          isConfigured: true,
        },
      }),
    ]);

    const [makerA, checkerA, posterA, makerB] = await Promise.all([
      testPrisma.user.create({
        data: {
          companyId: companyAId,
          email: `maker-a-${tokA.runToken}@p5eb2b.local`,
          fullName: 'Maker A',
          passwordHash: TEST_PASSWORD_HASH,
          role: 'ADMIN',
          isActive: true,
          tokenVersion: 1,
        },
      }),
      testPrisma.user.create({
        data: {
          companyId: companyAId,
          email: `checker-a-${tokA.runToken}@p5eb2b.local`,
          fullName: 'Checker A',
          passwordHash: TEST_PASSWORD_HASH,
          role: 'ADMIN',
          isActive: true,
          tokenVersion: 2,
        },
      }),
      testPrisma.user.create({
        data: {
          companyId: companyAId,
          email: `poster-a-${tokA.runToken}@p5eb2b.local`,
          fullName: 'Poster A',
          passwordHash: TEST_PASSWORD_HASH,
          role: 'ADMIN',
          isActive: true,
          tokenVersion: 3,
        },
      }),
      testPrisma.user.create({
        data: {
          companyId: companyBId,
          email: `maker-b-${tokB.runToken}@p5eb2b.local`,
          fullName: 'Maker B',
          passwordHash: TEST_PASSWORD_HASH,
          role: 'ADMIN',
          isActive: true,
          tokenVersion: 1,
        },
      }),
    ]);

    makerAId = makerA.id;
    checkerAId = checkerA.id;
    posterAId = posterA.id;
    makerBId = makerB.id;

    makerAActor = makeActor({
      id: makerAId,
      companyId: companyAId,
      email: makerA.email,
      fullName: makerA.fullName,
      tokenVersion: 1,
    });
    checkerAActor = makeActor({
      id: checkerAId,
      companyId: companyAId,
      email: checkerA.email,
      fullName: checkerA.fullName,
      tokenVersion: 2,
    });
    makerBActor = makeActor({
      id: makerBId,
      companyId: companyBId,
      email: makerB.email,
      fullName: makerB.fullName,
      tokenVersion: 1,
    });

    const [assetGroupA, assetGroupB] = await Promise.all([
      testPrisma.accountGroup.create({
        data: {
          companyId: companyAId,
          code: '1000',
          name: `Assets ${tokA.runToken}`,
          rootType: 'ASSET',
          isSystem: true,
        },
      }),
      testPrisma.accountGroup.create({
        data: {
          companyId: companyBId,
          code: '1000',
          name: `Assets ${tokB.runToken}`,
          rootType: 'ASSET',
          isSystem: true,
        },
      }),
    ]);

    const empE1 = await testPrisma.employee.create({
      data: {
        companyId: companyAId,
        employeeCode: `E1-${tokA.runToken.slice(0, 6)}`,
        fullName: 'Employee E1',
        dateOfJoining: JOINING_DATE,
        employmentType: 'FULL_TIME',
        status: 'EXITED',
        lastWorkingDate: BASE_DATE,
      },
    });
    empE1Id = empE1.id;

    const empE2 = await testPrisma.employee.create({
      data: {
        companyId: companyAId,
        employeeCode: `E2-${tokA.runToken.slice(0, 6)}`,
        fullName: 'Employee E2 Rehire',
        dateOfJoining: JOINING_DATE,
        employmentType: 'FULL_TIME',
        status: 'EXITED',
        lastWorkingDate: BASE_DATE,
        previousEmployeeId: empE1Id,
        rehireApprovedAt: APPROVED_AT,
      },
    });
    empE2Id = empE2.id;

    const [empE3] = await Promise.all([
      testPrisma.employee.create({
        data: {
          companyId: companyAId,
          employeeCode: `E3-${tokA.runToken.slice(0, 6)}`,
          fullName: 'Employee E3 Rehire',
          dateOfJoining: JOINING_DATE,
          employmentType: 'FULL_TIME',
          status: 'ACTIVE',
          previousEmployeeId: empE2Id,
          rehireApprovedAt: APPROVED_AT,
        },
      }),
      testPrisma.employee.create({
        data: {
          companyId: companyBId,
          employeeCode: `B1-${tokB.runToken.slice(0, 6)}`,
          fullName: 'Employee B1',
          dateOfJoining: JOINING_DATE,
          employmentType: 'FULL_TIME',
          status: 'ACTIVE',
        },
      }),
    ]);
    empE3Id = empE3.id;

    const [bankLedgerA, pooledA, dedicatedE1, pooledB] = await Promise.all([
      testPrisma.accountLedger.create({
        data: {
          companyId: companyAId,
          groupId: assetGroupA.id,
          code: '1101',
          name: 'Operating Bank A',
          currency: 'USD',
          openingBalance: new Prisma.Decimal('0.0000'),
          openingBalanceType: 'DEBIT',
        },
      }),
      testPrisma.accountLedger.create({
        data: {
          companyId: companyAId,
          groupId: assetGroupA.id,
          code: '1201',
          name: 'Pooled Advances A',
          paymentClassification: 'EMPLOYEE_ADVANCE',
          currency: 'USD',
          openingBalance: new Prisma.Decimal('0.0000'),
          openingBalanceType: 'DEBIT',
        },
      }),
      testPrisma.accountLedger.create({
        data: {
          companyId: companyAId,
          groupId: assetGroupA.id,
          code: '1202',
          name: 'Dedicated Advance E1',
          employeeId: empE1Id,
          paymentClassification: 'EMPLOYEE_ADVANCE',
          currency: 'USD',
          openingBalance: new Prisma.Decimal('0.0000'),
          openingBalanceType: 'DEBIT',
        },
      }),
      testPrisma.accountLedger.create({
        data: {
          companyId: companyBId,
          groupId: assetGroupB.id,
          code: '1201',
          name: 'Pooled Advances B',
          paymentClassification: 'EMPLOYEE_ADVANCE',
          currency: 'USD',
          openingBalance: new Prisma.Decimal('0.0000'),
          openingBalanceType: 'DEBIT',
        },
      }),
    ]);

    bankLedgerAId = bankLedgerA.id;
    pooledAdvanceLedgerAId = pooledA.id;
    dedicatedLedgerE1Id = dedicatedE1.id;
    pooledAdvanceLedgerBId = pooledB.id;

    const createBalancedJournal = async (params: {
      voucherNumber: string;
      narration: string;
      amount: string;
    }) => {
      const decAmount = new Prisma.Decimal(params.amount);
      const je = await testPrisma!.journalEntry.create({
        data: {
          companyId: companyAId,
          voucherNumber: params.voucherNumber,
          entryDate: BASE_DATE,
          status: 'POSTED',
          narration: params.narration,
          totalDebit: decAmount,
          totalCredit: decAmount,
          createdByUserId: makerAId,
          postedByUserId: checkerAId,
          postedAt: POSTED_AT,
        },
      });
      await testPrisma!.journalLine.createMany({
        data: [
          {
            journalId: je.id,
            companyId: companyAId,
            ledgerId: pooledAdvanceLedgerAId,
            lineNumber: 1,
            debit: decAmount,
            credit: new Prisma.Decimal('0.0000'),
          },
          {
            journalId: je.id,
            companyId: companyAId,
            ledgerId: bankLedgerAId,
            lineNumber: 2,
            debit: new Prisma.Decimal('0.0000'),
            credit: decAmount,
          },
        ],
      });
      return je;
    };

    const [jeHeader, jeLine, jeRace] = await Promise.all([
      createBalancedJournal({
        voucherNumber: `JVH-${tokA.runToken.slice(0, 8)}`,
        narration: 'Pooled advance header voucher',
        amount: '1000.0000',
      }),
      createBalancedJournal({
        voucherNumber: `JVL-${tokA.runToken.slice(0, 8)}`,
        narration: 'Multi-line advance voucher',
        amount: '600.0000',
      }),
      createBalancedJournal({
        voucherNumber: `JVR-${tokA.runToken.slice(0, 8)}`,
        narration: 'Concurrency race voucher',
        amount: '500.0000',
      }),
    ]);

    const [headerVoucher, lineVoucher, raceVoucher] = await Promise.all([
      testPrisma.paymentVoucher.create({
        data: {
          companyId: companyAId,
          voucherNumber: `PVH-${tokA.runToken.slice(0, 8)}`,
          voucherDate: BASE_DATE,
          category: 'EMPLOYEE_ADVANCE',
          status: 'POSTED',
          paymentMethod: 'CASH',
          currency: 'USD',
          amount: new Prisma.Decimal('1000.0000'),
          paidToLedgerId: pooledAdvanceLedgerAId,
          advanceLedgerId: pooledAdvanceLedgerAId,
          bankAccountId: null,
          paymentFromLedgerId: bankLedgerAId,
          journalEntryId: jeHeader.id,
          narration: 'Pooled advance header voucher',
          createdByUserId: makerAId,
          approvedByUserId: checkerAId,
          approvedAt: APPROVED_AT,
          postedByUserId: checkerAId,
          postedAt: POSTED_AT,
        },
      }),
      testPrisma.paymentVoucher.create({
        data: {
          companyId: companyAId,
          voucherNumber: `PVL-${tokA.runToken.slice(0, 8)}`,
          voucherDate: BASE_DATE,
          category: 'EMPLOYEE_ADVANCE',
          status: 'POSTED',
          paymentMethod: 'CASH',
          currency: 'USD',
          amount: new Prisma.Decimal('600.0000'),
          paidToLedgerId: null,
          advanceLedgerId: null,
          bankAccountId: null,
          paymentFromLedgerId: bankLedgerAId,
          journalEntryId: jeLine.id,
          narration: 'Multi-line advance voucher (null header ledger)',
          createdByUserId: makerAId,
          approvedByUserId: checkerAId,
          approvedAt: APPROVED_AT,
          postedByUserId: checkerAId,
          postedAt: POSTED_AT,
        },
      }),
      testPrisma.paymentVoucher.create({
        data: {
          companyId: companyAId,
          voucherNumber: `PVR-${tokA.runToken.slice(0, 8)}`,
          voucherDate: BASE_DATE,
          category: 'EMPLOYEE_ADVANCE',
          status: 'POSTED',
          paymentMethod: 'CASH',
          currency: 'USD',
          amount: new Prisma.Decimal('500.0000'),
          paidToLedgerId: pooledAdvanceLedgerAId,
          advanceLedgerId: pooledAdvanceLedgerAId,
          bankAccountId: null,
          paymentFromLedgerId: bankLedgerAId,
          journalEntryId: jeRace.id,
          narration: 'Concurrency race voucher',
          createdByUserId: makerAId,
          approvedByUserId: checkerAId,
          approvedAt: APPROVED_AT,
          postedByUserId: checkerAId,
          postedAt: POSTED_AT,
        },
      }),
    ]);

    headerVoucherAId = headerVoucher.id;
    lineVoucherAId = lineVoucher.id;
    raceVoucherAId = raceVoucher.id;

    const [lineA1, lineA2] = await Promise.all([
      testPrisma.paymentVoucherLine.create({
        data: {
          companyId: companyAId,
          paymentVoucherId: lineVoucherAId,
          lineNumber: 1,
          ledgerId: pooledAdvanceLedgerAId,
          advanceLedgerId: pooledAdvanceLedgerAId,
          amount: new Prisma.Decimal('350.0000'),
          description: 'Pooled line 1',
        },
      }),
      testPrisma.paymentVoucherLine.create({
        data: {
          companyId: companyAId,
          paymentVoucherId: lineVoucherAId,
          lineNumber: 2,
          ledgerId: dedicatedLedgerE1Id,
          advanceLedgerId: dedicatedLedgerE1Id,
          amount: new Prisma.Decimal('250.0000'),
          description: 'Dedicated E1 line 2',
        },
      }),
    ]);
    lineA1Id = lineA1.id;
    lineA2Id = lineA2.id;
  });

  afterAll(async () => {
    const cleanupErrors: string[] = [];
    if (testPrisma && isDbConnected) {
      const ownedCompanyIds = [companyAId, companyBId].filter(Boolean);
      if (ownedCompanyIds.length > 0) {
        const ownedErrors = await runOwnedCleanupSteps(
          `phase5e-b2b-advance-allocation-pg(${ownedCompanyIds.join(',')})`,
          [
            {
              label: 'auditLog',
              run: async () => {
                await testPrisma!.auditLog.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              },
            },
            {
              label: 'finalSettlementAdvanceRecovery',
              run: async () => {
                await testPrisma!.finalSettlementAdvanceRecovery.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              },
            },
            {
              label: 'finalSettlement',
              run: async () => {
                await testPrisma!.finalSettlement.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              },
            },
            {
              label: 'employeeAdvanceAllocation',
              run: async () => {
                await testPrisma!.employeeAdvanceAllocation.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              },
            },
            {
              label: 'paymentVoucherLine',
              run: async () => {
                await testPrisma!.paymentVoucherLine.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              },
            },
            {
              label: 'paymentVoucher',
              run: async () => {
                await testPrisma!.paymentVoucher.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              },
            },
            {
              label: 'journalLine',
              run: async () => {
                await testPrisma!.journalLine.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              },
            },
            {
              label: 'journalEntry',
              run: async () => {
                await testPrisma!.journalEntry.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              },
            },
            {
              label: 'accountLedger',
              run: async () => {
                await testPrisma!.accountLedger.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              },
            },
            {
              label: 'accountGroup',
              run: async () => {
                await testPrisma!.accountGroup.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              },
            },
            {
              label: 'employee',
              run: async () => {
                await testPrisma!.employee.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              },
            },
            {
              label: 'branch',
              run: async () => {
                await testPrisma!.branch.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              },
            },
            {
              label: 'user',
              run: async () => {
                await testPrisma!.user.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              },
            },
            {
              label: 'company',
              run: async () => {
                await testPrisma!.company.deleteMany({
                  where: { id: { in: ownedCompanyIds } },
                });
              },
            },
          ]
        );
        cleanupErrors.push(...ownedErrors);
      }
    }

    if (testPrisma) {
      await disconnectIntegrationClients([{ label: 'testPrisma', client: testPrisma }]);
    }
    resetPrismaClientForTesting();
    throwIfCleanupErrors(cleanupErrors);
  });

  it('creates header & line allocations, enforces M-1/E1-E3 isolation, and persists atomic AuditLog rows', async (ctx) => {
    assertIntegrationDbReady(ctx, { isDbConnected, blockedReason });

    const allocE1 = await EmployeeAdvanceAllocationService.createAllocation(makerAActor, {
      employeeId: empE1Id,
      paymentVoucherId: headerVoucherAId,
      allocatedAmount: '300.2500',
      notes: 'E1 header allocation',
    });

    const allocLineE3 = await EmployeeAdvanceAllocationService.createAllocation(makerAActor, {
      employeeId: empE3Id,
      paymentVoucherId: lineVoucherAId,
      paymentVoucherLineId: lineA1Id,
      allocatedAmount: '150.1250',
      notes: 'E3 line allocation on null-header voucher',
    });

    // Cross-company read isolation
    await expect(
      EmployeeAdvanceAllocationService.getAllocationById(makerBActor, allocE1.id)
    ).rejects.toMatchObject({ statusCode: 404 });

    // Cross-employee dedicated ledger on line 2 rejected
    await expect(
      EmployeeAdvanceAllocationService.createAllocation(makerAActor, {
        employeeId: empE2Id,
        paymentVoucherId: lineVoucherAId,
        paymentVoucherLineId: lineA2Id,
        allocatedAmount: '50.0000',
      })
    ).rejects.toMatchObject({ code: 'ADVANCE_LEDGER_EMPLOYEE_MISMATCH' });

    // Duplicate active header allocation rejected
    await expect(
      EmployeeAdvanceAllocationService.createAllocation(makerAActor, {
        employeeId: empE1Id,
        paymentVoucherId: headerVoucherAId,
        allocatedAmount: '10.0000',
      })
    ).rejects.toMatchObject({ code: 'DUPLICATE_ACTIVE_ALLOCATION', statusCode: 409 });

    // Four-eyes separation enforced in service and at DB CHECK level
    await expect(
      EmployeeAdvanceAllocationService.approveAllocation(makerAActor, allocE1.id)
    ).rejects.toMatchObject({ code: 'FOUR_EYES_VIOLATION', statusCode: 403 });

    // Checker approval succeeds
    const approvedE1 = await EmployeeAdvanceAllocationService.approveAllocation(
      checkerAActor,
      allocE1.id
    );
    expect(approvedE1.status).toBe('APPROVED');

    // E3 eligibility does NOT inherit E1's approved allocation
    const e3Eligible = await EmployeeAdvanceAllocationService.getEligibleAllocationsForSettlement(
      checkerAActor,
      empE3Id
    );
    expect(e3Eligible.some((item) => item.id === allocE1.id)).toBe(false);

    // Atomic audit trail persisted
    const auditCount = await testPrisma!.auditLog.count({
      where: {
        companyId: companyAId,
        entity: 'EmployeeAdvanceAllocation',
        entityId: allocE1.id,
      },
    });
    expect(auditCount).toBe(2);

    // Direct DB constraint check: partial unique index still rejects duplicate active row
    await assertPgConstraintRejection(
      testPrisma!.employeeAdvanceAllocation.create({
        data: {
          companyId: companyAId,
          employeeId: empE1Id,
          paymentVoucherId: headerVoucherAId,
          advanceLedgerId: pooledAdvanceLedgerAId,
          currency: 'USD',
          allocatedAmount: new Prisma.Decimal('10.0000'),
          recoveredAmount: new Prisma.Decimal('0.0000'),
          remainingAmount: new Prisma.Decimal('10.0000'),
          status: 'DRAFT',
          createdByUserId: makerAId,
        },
      }),
      {
        label: 'Duplicate active header allocation',
        expectedConstraintName: 'EmployeeAdvanceAllocation_active_header_key',
        expectedPgSqlState: '23505',
        expectedPrismaCode: 'P2002',
        expectedPattern: /EmployeeAdvanceAllocation_active_header_key/i,
      }
    );
  });

  it('prevents voucher over-allocation under concurrent creation attempts with zero deadlocks', async (ctx) => {
    assertIntegrationDbReady(ctx, { isDbConnected, blockedReason });

    // raceVoucherAId has capacity 500.0000. Three concurrent requests for 300.0000 each
    // must result in EXACTLY one success and two capacity rejections.
    const results = await Promise.allSettled([
      EmployeeAdvanceAllocationService.createAllocation(makerAActor, {
        employeeId: empE1Id,
        paymentVoucherId: raceVoucherAId,
        allocatedAmount: '300.0000',
      }),
      EmployeeAdvanceAllocationService.createAllocation(makerAActor, {
        employeeId: empE2Id,
        paymentVoucherId: raceVoucherAId,
        allocatedAmount: '300.0000',
      }),
      EmployeeAdvanceAllocationService.createAllocation(makerAActor, {
        employeeId: empE3Id,
        paymentVoucherId: raceVoucherAId,
        allocatedAmount: '300.0000',
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(2);
    for (const rej of rejected) {
      expect(rej.reason).toBeInstanceOf(EmployeeAdvanceAllocationError);
      expect(rej.reason.code).toBe('EXCEEDS_VOUCHER_CAPACITY');
    }
  });

  it('serializes concurrent approval attempts so exactly one succeeds and enforces release/void guards', async (ctx) => {
    assertIntegrationDbReady(ctx, { isDbConnected, blockedReason });

    const draft = await EmployeeAdvanceAllocationService.createAllocation(makerAActor, {
      employeeId: empE2Id,
      paymentVoucherId: headerVoucherAId,
      allocatedAmount: '200.0000',
    });

    const approvalResults = await Promise.allSettled([
      EmployeeAdvanceAllocationService.approveAllocation(checkerAActor, draft.id),
      EmployeeAdvanceAllocationService.approveAllocation(checkerAActor, draft.id),
    ]);

    const appFulfilled = approvalResults.filter((r) => r.status === 'fulfilled');
    const appRejected = approvalResults.filter(
      (r) => r.status === 'rejected'
    ) as PromiseRejectedResult[];

    expect(appFulfilled).toHaveLength(1);
    expect(appRejected).toHaveLength(1);
    expect(appRejected[0].reason.code).toBe('INVALID_STATUS_TRANSITION');

    // Release succeeds with mandatory reason and frees capacity
    const released = await EmployeeAdvanceAllocationService.releaseAllocation(
      checkerAActor,
      draft.id,
      'Releasing for test verification'
    );
    expect(released.status).toBe('RELEASED');

    // Re-allocating after release succeeds cleanly for the same employee/voucher
    const replacement = await EmployeeAdvanceAllocationService.createAllocation(makerAActor, {
      employeeId: empE2Id,
      paymentVoucherId: headerVoucherAId,
      allocatedAmount: '200.0000',
    });

    // Void with mandatory reason
    const voided = await EmployeeAdvanceAllocationService.voidAllocation(
      checkerAActor,
      replacement.id,
      'Voiding duplicate draft'
    );
    expect(voided.status).toBe('VOIDED');
    expect(voided.voidedByUserId).toBe(checkerAId);
    expect(pooledAdvanceLedgerBId).toBeTruthy();
  });

  it('M-2 & M-3(#1-#3): enforces multi-line selection, concurrent line capacity race, active_line_key unique index, and VOUCHER_LINE_MISMATCH', async (ctx) => {
    assertIntegrationDbReady(ctx, { isDbConnected, blockedReason });

    // M-2: Header-level allocation rejected on multi-line voucher
    await expect(
      EmployeeAdvanceAllocationService.createAllocation(makerAActor, {
        employeeId: empE2Id,
        paymentVoucherId: lineVoucherAId,
        allocatedAmount: '10.0000',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'LINE_SELECTION_REQUIRED' });

    // M-3(#3): Line belonging to another voucher rejected with real persisted rows
    await expect(
      EmployeeAdvanceAllocationService.createAllocation(makerAActor, {
        employeeId: empE2Id,
        paymentVoucherId: headerVoucherAId,
        paymentVoucherLineId: lineA1Id,
        allocatedAmount: '10.0000',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'VOUCHER_LINE_MISMATCH' });

    // M-3(#2): Partial unique index EmployeeAdvanceAllocation_active_line_key enforced by PG16
    await assertPgConstraintRejection(
      testPrisma!.employeeAdvanceAllocation.create({
        data: {
          companyId: companyAId,
          employeeId: empE3Id,
          paymentVoucherId: lineVoucherAId,
          paymentVoucherLineId: lineA1Id,
          advanceLedgerId: pooledAdvanceLedgerAId,
          currency: 'USD',
          allocatedAmount: new Prisma.Decimal('10.0000'),
          recoveredAmount: new Prisma.Decimal('0.0000'),
          remainingAmount: new Prisma.Decimal('10.0000'),
          status: 'DRAFT',
          createdByUserId: makerAId,
        },
      }),
      {
        label: 'Duplicate active line allocation',
        expectedConstraintName: 'EmployeeAdvanceAllocation_active_line_key',
        expectedPgSqlState: '23505',
        expectedPrismaCode: 'P2002',
        expectedPattern: /EmployeeAdvanceAllocation_active_line_key/i,
      }
    );

    // M-3(#1): lineA1Id has 350.0000 total minus 150.1250 existing = 199.8750 remaining.
    // Two concurrent 120.0000 allocations must produce exactly 1 success and 1 EXCEEDS_LINE_CAPACITY.
    const lineRace = await Promise.allSettled([
      EmployeeAdvanceAllocationService.createAllocation(makerAActor, {
        employeeId: empE1Id,
        paymentVoucherId: lineVoucherAId,
        paymentVoucherLineId: lineA1Id,
        allocatedAmount: '120.0000',
      }),
      EmployeeAdvanceAllocationService.createAllocation(makerAActor, {
        employeeId: empE2Id,
        paymentVoucherId: lineVoucherAId,
        paymentVoucherLineId: lineA1Id,
        allocatedAmount: '120.0000',
      }),
    ]);

    const lineFulfilled = lineRace.filter((r) => r.status === 'fulfilled');
    const lineRejected = lineRace.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(lineFulfilled).toHaveLength(1);
    expect(lineRejected).toHaveLength(1);
    expect(lineRejected[0].reason.code).toBe('EXCEEDS_LINE_CAPACITY');
  });

  it('M-3(#4-#6): blocks release/void on active recovery and allows release/void on CANCELLED/REVERSED settlements', async (ctx) => {
    assertIntegrationDbReady(ctx, { isDbConnected, blockedReason });

    const activeAlloc = await EmployeeAdvanceAllocationService.createAllocation(makerAActor, {
      employeeId: empE2Id,
      paymentVoucherId: headerVoucherAId,
      allocatedAmount: '50.0000',
    });
    await EmployeeAdvanceAllocationService.approveAllocation(checkerAActor, activeAlloc.id);

    const draftFs = await testPrisma!.finalSettlement.create({
      data: {
        companyId: companyAId,
        settlementNumber: `FS-DRAFT-${Date.now()}`,
        employeeId: empE2Id,
        status: 'DRAFT',
        outcome: 'ZERO',
        currency: 'USD',
        periodStartDate: BASE_DATE,
        lastWorkingDate: BASE_DATE,
        settlementDate: BASE_DATE,
        createdByUserId: makerAId,
      },
    });
    await testPrisma!.finalSettlementAdvanceRecovery.create({
      data: {
        companyId: companyAId,
        finalSettlementId: draftFs.id,
        paymentVoucherId: headerVoucherAId,
        advanceLedgerId: pooledAdvanceLedgerAId,
        advanceAllocationId: activeAlloc.id,
        voucherAmountSnapshot: new Prisma.Decimal('1000.0000'),
        recoveryAmount: new Prisma.Decimal('50.0000'),
      },
    });

    await expect(
      EmployeeAdvanceAllocationService.releaseAllocation(checkerAActor, activeAlloc.id, 'Blocked')
    ).rejects.toMatchObject({ statusCode: 409, code: 'ALLOCATION_HAS_ACTIVE_RECOVERY' });
    await expect(
      EmployeeAdvanceAllocationService.voidAllocation(checkerAActor, activeAlloc.id, 'Blocked')
    ).rejects.toMatchObject({ statusCode: 409, code: 'ALLOCATION_HAS_ACTIVE_RECOVERY' });

    // Cancel settlement -> release is now allowed
    await testPrisma!.finalSettlement.update({
      where: { id: draftFs.id },
      data: { status: 'CANCELLED', cancelledByUserId: checkerAId, cancelledAt: APPROVED_AT },
    });
    const released = await EmployeeAdvanceAllocationService.releaseAllocation(
      checkerAActor,
      activeAlloc.id,
      'Settlement cancelled'
    );
    expect(released.status).toBe('RELEASED');

    // Reversed settlement -> void is allowed
    const revAlloc = await EmployeeAdvanceAllocationService.createAllocation(makerAActor, {
      employeeId: empE2Id,
      paymentVoucherId: headerVoucherAId,
      allocatedAmount: '40.0000',
    });
    await EmployeeAdvanceAllocationService.approveAllocation(checkerAActor, revAlloc.id);

    const jeOrig = await testPrisma!.journalEntry.create({
      data: {
        companyId: companyAId,
        voucherNumber: `JFSO-${Date.now().toString().slice(-8)}`,
        entryDate: BASE_DATE,
        status: 'REVERSED',
        narration: 'F&F origin',
        totalDebit: new Prisma.Decimal('10.0000'),
        totalCredit: new Prisma.Decimal('10.0000'),
        createdByUserId: makerAId,
        postedByUserId: checkerAId,
        postedAt: POSTED_AT,
      },
    });
    const jeRev = await testPrisma!.journalEntry.create({
      data: {
        companyId: companyAId,
        voucherNumber: `JFSR-${Date.now().toString().slice(-8)}`,
        entryDate: BASE_DATE,
        status: 'POSTED',
        narration: 'F&F reversal',
        totalDebit: new Prisma.Decimal('10.0000'),
        totalCredit: new Prisma.Decimal('10.0000'),
        createdByUserId: makerAId,
        postedByUserId: checkerAId,
        postedAt: POSTED_AT,
      },
    });
    const reversedFs = await testPrisma!.finalSettlement.create({
      data: {
        companyId: companyAId,
        settlementNumber: `FS-REV-${Date.now()}`,
        employeeId: empE2Id,
        status: 'REVERSED',
        outcome: 'ZERO',
        currency: 'USD',
        periodStartDate: BASE_DATE,
        lastWorkingDate: BASE_DATE,
        settlementDate: BASE_DATE,
        createdByUserId: makerAId,
        accountsApprovedByUserId: checkerAId,
        accountsApprovedAt: APPROVED_AT,
        postedByUserId: posterAId,
        postedAt: POSTED_AT,
        reversedByUserId: checkerAId,
        reversedAt: APPROVED_AT,
        journalEntryId: jeOrig.id,
        reversalJournalEntryId: jeRev.id,
      },
    });
    await testPrisma!.finalSettlementAdvanceRecovery.create({
      data: {
        companyId: companyAId,
        finalSettlementId: reversedFs.id,
        paymentVoucherId: headerVoucherAId,
        advanceLedgerId: pooledAdvanceLedgerAId,
        advanceAllocationId: revAlloc.id,
        voucherAmountSnapshot: new Prisma.Decimal('1000.0000'),
        recoveryAmount: new Prisma.Decimal('40.0000'),
      },
    });

    const voided = await EmployeeAdvanceAllocationService.voidAllocation(
      checkerAActor,
      revAlloc.id,
      'Settlement reversed'
    );
    expect(voided.status).toBe('VOIDED');
  });

  it('M-3(#7-#8): verifies all PostgreSQL CHECK constraints and nullable voidedByUserId read compatibility', async (ctx) => {
    assertIntegrationDbReady(ctx, { isDbConnected, blockedReason });

    const baseData = {
      companyId: companyAId,
      employeeId: empE3Id,
      paymentVoucherId: headerVoucherAId,
      advanceLedgerId: pooledAdvanceLedgerAId,
      currency: 'USD',
      createdByUserId: makerAId,
    };

    await assertPgConstraintRejection(
      testPrisma!.employeeAdvanceAllocation.create({
        data: {
          ...baseData,
          allocatedAmount: new Prisma.Decimal('0.0000'),
          recoveredAmount: new Prisma.Decimal('0.0000'),
          remainingAmount: new Prisma.Decimal('0.0000'),
          status: 'VOIDED',
          voidedAt: APPROVED_AT,
          voidReason: 'Bad amount',
        },
      }),
      {
        label: 'amounts_chk',
        expectedConstraintName: 'EmployeeAdvanceAllocation_amounts_chk',
        expectedPgSqlState: '23514',
        expectedPattern: /EmployeeAdvanceAllocation_amounts_chk/i,
      }
    );

    await assertPgConstraintRejection(
      testPrisma!.employeeAdvanceAllocation.create({
        data: {
          ...baseData,
          allocatedAmount: new Prisma.Decimal('10.0000'),
          recoveredAmount: new Prisma.Decimal('0.0000'),
          remainingAmount: new Prisma.Decimal('9.0000'),
          status: 'VOIDED',
          voidedAt: APPROVED_AT,
          voidReason: 'Bad math',
        },
      }),
      {
        label: 'remaining_math_chk',
        expectedConstraintName: 'EmployeeAdvanceAllocation_remaining_math_chk',
        expectedPgSqlState: '23514',
        expectedPattern: /EmployeeAdvanceAllocation_remaining_math_chk/i,
      }
    );

    await assertPgConstraintRejection(
      testPrisma!.employeeAdvanceAllocation.create({
        data: {
          ...baseData,
          allocatedAmount: new Prisma.Decimal('10.0000'),
          recoveredAmount: new Prisma.Decimal('0.0000'),
          remainingAmount: new Prisma.Decimal('10.0000'),
          status: 'APPROVED',
          approvedByUserId: makerAId,
          approvedAt: APPROVED_AT,
        },
      }),
      {
        label: 'four_eyes_chk',
        expectedConstraintName: 'EmployeeAdvanceAllocation_four_eyes_chk',
        expectedPgSqlState: '23514',
        expectedPattern: /EmployeeAdvanceAllocation_four_eyes_chk/i,
      }
    );

    await assertPgConstraintRejection(
      testPrisma!.employeeAdvanceAllocation.create({
        data: {
          ...baseData,
          allocatedAmount: new Prisma.Decimal('10.0000'),
          recoveredAmount: new Prisma.Decimal('0.0000'),
          remainingAmount: new Prisma.Decimal('10.0000'),
          status: 'APPROVED',
          approvedByUserId: null,
          approvedAt: null,
        },
      }),
      {
        label: 'approved_actor_chk',
        expectedConstraintName: 'EmployeeAdvanceAllocation_approved_actor_chk',
        expectedPgSqlState: '23514',
        expectedPattern: /EmployeeAdvanceAllocation_approved_actor_chk/i,
      }
    );

    await assertPgConstraintRejection(
      testPrisma!.employeeAdvanceAllocation.create({
        data: {
          ...baseData,
          allocatedAmount: new Prisma.Decimal('10.0000'),
          recoveredAmount: new Prisma.Decimal('5.0000'),
          remainingAmount: new Prisma.Decimal('5.0000'),
          status: 'APPROVED',
          approvedByUserId: checkerAId,
          approvedAt: APPROVED_AT,
        },
      }),
      {
        label: 'recovered_state_chk',
        expectedConstraintName: 'EmployeeAdvanceAllocation_recovered_state_chk',
        expectedPgSqlState: '23514',
        expectedPattern: /EmployeeAdvanceAllocation_recovered_state_chk/i,
      }
    );

    await assertPgConstraintRejection(
      testPrisma!.employeeAdvanceAllocation.create({
        data: {
          ...baseData,
          allocatedAmount: new Prisma.Decimal('10.0000'),
          recoveredAmount: new Prisma.Decimal('0.0000'),
          remainingAmount: new Prisma.Decimal('10.0000'),
          status: 'RELEASED',
          releasedByUserId: checkerAId,
          releasedAt: APPROVED_AT,
          releaseReason: '   ',
        },
      }),
      {
        label: 'released_actor_chk',
        expectedConstraintName: 'EmployeeAdvanceAllocation_released_actor_chk',
        expectedPgSqlState: '23514',
        expectedPattern: /EmployeeAdvanceAllocation_released_actor_chk/i,
      }
    );

    await assertPgConstraintRejection(
      testPrisma!.employeeAdvanceAllocation.create({
        data: {
          ...baseData,
          allocatedAmount: new Prisma.Decimal('10.0000'),
          recoveredAmount: new Prisma.Decimal('0.0000'),
          remainingAmount: new Prisma.Decimal('10.0000'),
          status: 'VOIDED',
          voidedByUserId: checkerAId,
          voidedAt: APPROVED_AT,
          voidReason: '   ',
        },
      }),
      {
        label: 'voided_actor_chk',
        expectedConstraintName: 'EmployeeAdvanceAllocation_voided_actor_chk',
        expectedPgSqlState: '23514',
        expectedPattern: /EmployeeAdvanceAllocation_voided_actor_chk/i,
      }
    );

    // M-3(#8): Historical VOIDED row with NULL voidedByUserId reads safely
    const historicalVoid = await testPrisma!.employeeAdvanceAllocation.create({
      data: {
        ...baseData,
        allocatedAmount: new Prisma.Decimal('15.0000'),
        recoveredAmount: new Prisma.Decimal('0.0000'),
        remainingAmount: new Prisma.Decimal('15.0000'),
        status: 'VOIDED',
        voidedByUserId: null,
        voidedAt: APPROVED_AT,
        voidReason: 'Historical migration void',
      },
    });
    const detail = await EmployeeAdvanceAllocationService.getAllocationById(
      checkerAActor,
      historicalVoid.id
    );
    expect(detail.voidedByUserId).toBeNull();
    expect(detail.voidedByUserName).toBeNull();
  });

  it('M-3(#9-#12), H-1, M-1, & M-4: enforces cross-company mutations, list/eligible/employee lookup, BRANCH_ADMIN redaction, COA/reversal guards, and HTTP RBAC', async (ctx) => {
    assertIntegrationDbReady(ctx, { isDbConnected, blockedReason });

    const draftA = await EmployeeAdvanceAllocationService.createAllocation(makerAActor, {
      employeeId: empE3Id,
      paymentVoucherId: headerVoucherAId,
      allocatedAmount: '25.0000',
    });

    // M-3(#9): Cross-company mutations all rejected
    await expect(
      EmployeeAdvanceAllocationService.createAllocation(makerBActor, {
        employeeId: empE3Id,
        paymentVoucherId: headerVoucherAId,
        allocatedAmount: '10.0000',
      })
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      EmployeeAdvanceAllocationService.approveAllocation(makerBActor, draftA.id)
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      EmployeeAdvanceAllocationService.releaseAllocation(makerBActor, draftA.id, 'Cross-tenant')
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      EmployeeAdvanceAllocationService.voidAllocation(makerBActor, draftA.id, 'Cross-tenant')
    ).rejects.toMatchObject({ statusCode: 404 });

    // M-1: COA deactivation blocked while active allocation references pooledAdvanceLedgerAId
    await expect(
      CoaService.toggleLedgerStatus(checkerAActor, pooledAdvanceLedgerAId, false)
    ).rejects.toMatchObject({ statusCode: 409, code: 'ADVANCE_LEDGER_IN_USE' });

    // H-1: PaymentVoucher reversal blocked while active allocation exists
    await expect(
      PaymentVoucherService.reversePaymentVoucher(checkerAActor, headerVoucherAId, 'Try reverse')
    ).rejects.toMatchObject({ statusCode: 409, code: 'PAYMENT_VOUCHER_HAS_ACTIVE_ALLOCATIONS' });

    // M-3(#10): listAllocations & listEligibleVouchers
    const listed = await EmployeeAdvanceAllocationService.listAllocations(checkerAActor, {
      paymentVoucherId: headerVoucherAId,
    });
    expect(listed.some((row) => row.id === draftA.id)).toBe(true);

    const eligible = await EmployeeAdvanceAllocationService.listEligibleVouchers(checkerAActor);
    const multiOption = eligible.find((v) => v.id === lineVoucherAId);
    expect(multiOption?.hasLines).toBe(true);
    expect(multiOption?.headerAdvanceLedgerId).toBeNull();

    // M-4: Minimal company-scoped employee lookup
    const empLookup = await EmployeeAdvanceAllocationService.listAllocationEmployeeOptions(
      checkerAActor,
      { page: 1, limit: 2 }
    );
    expect(empLookup.total).toBe(3);
    expect(empLookup.items).toHaveLength(2);
    expect(empLookup.totalPages).toBe(2);

    // M-3(#11): BRANCH_ADMIN redaction (with a real assigned branch so BranchScopePolicy permits read)
    const branchA = await testPrisma!.branch.create({
      data: {
        companyId: companyAId,
        code: `BR-${Date.now().toString().slice(-6)}`,
        name: 'Branch A Scope Test',
      },
    });
    const branchEmpA = await testPrisma!.employee.create({
      data: {
        companyId: companyAId,
        employeeCode: `EMP-BR-${Date.now().toString().slice(-6)}`,
        fullName: 'Branch Scoped Worker',
        employmentType: 'FULL_TIME',
        status: 'ACTIVE',
        branchId: branchA.id,
        dateOfJoining: JOINING_DATE,
      },
    });
    let branchDraftId = '';
    try {
      const branchDraft = await EmployeeAdvanceAllocationService.createAllocation(makerAActor, {
        employeeId: branchEmpA.id,
        paymentVoucherId: headerVoucherAId,
        allocatedAmount: '12.0000',
      });
      branchDraftId = branchDraft.id;
      const branchAdminA: AuthUser = {
        ...makerAActor,
        role: 'BRANCH_ADMIN',
        defaultBranchId: branchA.id,
        allowedBranchIds: [branchA.id],
      };
      const redacted = await EmployeeAdvanceAllocationService.getAllocationById(
        branchAdminA,
        branchDraft.id
      );
      expect(redacted.financialRedacted).toBe(true);
      expect(redacted.allocatedAmount).toBeNull();
      expect(redacted.history).toEqual([]);
    } finally {
      if (branchDraftId) {
        await testPrisma!.employeeAdvanceAllocation.deleteMany({ where: { id: branchDraftId } });
      }
      await testPrisma!.employee.deleteMany({ where: { id: branchEmpA.id } });
      await testPrisma!.branch.deleteMany({ where: { id: branchA.id } });
    }

    // M-3(#12): Express HTTP route & middleware RBAC check against live PG16
    const app = createApp();
    const unauthRes = await request(app).get('/api/advance-allocations/employees');
    expect(unauthRes.status).toBe(401);

    const verifySpy = vi.spyOn(AuthService, 'verifySessionToken').mockReturnValue({
      userId: checkerAActor.id,
      companyId: companyAId,
      role: checkerAActor.role,
      tokenVersion: checkerAActor.tokenVersion ?? 1,
    } as any);
    const validateSpy = vi.spyOn(AuthService, 'validateSessionUser');
    try {
      validateSpy.mockResolvedValueOnce({ ...makerAActor, role: 'EMPLOYEE' });
      const empHttp = await request(app)
        .get('/api/advance-allocations')
        .set('Authorization', 'Bearer pg-test');
      expect(empHttp.status).toBe(403);

      validateSpy.mockResolvedValueOnce(checkerAActor);
      const okHttp = await request(app)
        .get('/api/advance-allocations/employees?page=1&limit=10')
        .set('Authorization', 'Bearer pg-test');
      expect(okHttp.status).toBe(200);
      expect(okHttp.body.total).toBe(3);
    } finally {
      validateSpy.mockRestore();
      verifySpy.mockRestore();
    }

    // H-1: Concurrent reversal vs. allocation creation on raceVoucherAId stays safe
    const raceH1 = await Promise.allSettled([
      PaymentVoucherService.reversePaymentVoucher(checkerAActor, raceVoucherAId, 'Race reversal'),
      EmployeeAdvanceAllocationService.createAllocation(makerAActor, {
        employeeId: empE3Id,
        paymentVoucherId: raceVoucherAId,
        allocatedAmount: '10.0000',
      }),
    ]);
    // Because raceVoucherAId already has an active allocation from the earlier race test,
    // reversal must fail closed with 409 PAYMENT_VOUCHER_HAS_ACTIVE_ALLOCATIONS.
    const revResult = raceH1[0];
    expect(revResult.status).toBe('rejected');
    expect((revResult as PromiseRejectedResult).reason.code).toBe(
      'PAYMENT_VOUCHER_HAS_ACTIVE_ALLOCATIONS'
    );
  });
});
