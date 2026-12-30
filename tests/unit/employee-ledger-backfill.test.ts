import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'path';
import { pathToFileURL } from 'url';
import request from 'supertest';
import { createApp } from '../../src/server/app.js';
import { prisma } from '../../src/server/db/client.js';
import { EmployeeLedgerBackfillService } from '../../src/server/accounting/employee-ledger-backfill.service.js';
import {
  isDirectCliExecution,
  parseEmployeeLedgerBackfillCliArgs,
  runEmployeeLedgerBackfillCli,
} from '../../scripts/backfill-employee-ledgers.js';
import { DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY } from '../../src/server/services/company.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { Decimal } from '../../src/server/accounting/decimal-math.js';

interface MockGroup {
  id: string;
  companyId: string;
  code: string;
  name: string;
  rootType: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'INCOME' | 'EXPENSE';
  isSystem: boolean;
}

interface MockLedger {
  id: string;
  companyId: string;
  groupId: string;
  code: string | null;
  name: string;
  employeeId: string | null;
  paymentClassification: string | null;
  openingBalance: Decimal | number;
  openingBalanceType: 'DEBIT' | 'CREDIT';
  currency: string;
  isActive: boolean;
  isSystem: boolean;
  createdAt?: Date;
}

interface MockEmployee {
  id: string;
  companyId: string;
  employeeCode: string;
  fullName: string;
  ledgerId: string | null;
  createdAt: Date;
}

describe('Batch 2 — Legacy Employee Main Ledger Backfill Service & CLI', () => {
  const companyA = '11111111-1111-4111-8111-111111111111';
  const companyB = '22222222-2222-4222-8222-222222222222';
  const app = createApp();

  let groups: MockGroup[];
  let ledgers: MockLedger[];
  let employees: MockEmployee[];
  let settings: Map<string, string>;
  let seq: number;

  let auditLogSpy: ReturnType<typeof vi.spyOn>;
  let ledgerCreateSpy: ReturnType<typeof vi.spyOn>;
  let ledgerUpdateSpy: ReturnType<typeof vi.spyOn>;
  let employeeUpdateSpy: ReturnType<typeof vi.spyOn>;
  let employeeUpdateManySpy: ReturnType<typeof vi.spyOn>;
  let groupCreateSpy: ReturnType<typeof vi.spyOn>;
  let journalEntryCreateSpy: ReturnType<typeof vi.spyOn>;
  let journalEntryUpdateSpy: ReturnType<typeof vi.spyOn>;
  let journalLineCreateSpy: ReturnType<typeof vi.spyOn>;
  let journalLineUpdateSpy: ReturnType<typeof vi.spyOn>;

  const sk = (cid: string, key: string) => `${cid}::${key}`;

  const attachGroup = (l: MockLedger) => ({
    ...l,
    group: groups.find((g) => g.id === l.groupId) ?? null,
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    seq = 0;
    settings = new Map();
    groups = [
      { id: 'grp-a-1000', companyId: companyA, code: '1000', name: 'Assets', rootType: 'ASSET', isSystem: true },
      { id: 'grp-a-2000', companyId: companyA, code: '2000', name: 'Liabilities', rootType: 'LIABILITY', isSystem: true },
      { id: 'grp-a-2100', companyId: companyA, code: '2100', name: 'Employees & Payroll', rootType: 'LIABILITY', isSystem: true },
      { id: 'grp-b-2100', companyId: companyB, code: '2100', name: 'Employees & Payroll', rootType: 'LIABILITY', isSystem: true },
    ];
    ledgers = [];
    employees = [];

    auditLogSpy = vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
    journalEntryCreateSpy = vi.spyOn(prisma.journalEntry, 'create').mockResolvedValue({} as any);
    journalEntryUpdateSpy = vi.spyOn(prisma.journalEntry, 'update').mockResolvedValue({} as any);
    journalLineCreateSpy = vi.spyOn(prisma.journalLine, 'create').mockResolvedValue({} as any);
    journalLineUpdateSpy = vi.spyOn(prisma.journalLine, 'update').mockResolvedValue({} as any);

    vi.spyOn(prisma, '$queryRaw').mockResolvedValue([] as any);
    vi.spyOn(prisma, '$executeRawUnsafe').mockResolvedValue(0 as any);
    vi.spyOn(prisma, '$transaction').mockImplementation((async (cb: any) => {
      const groupsSnap = groups.map((g) => ({ ...g }));
      const ledgersSnap = ledgers.map((l) => ({ ...l }));
      const employeesSnap = employees.map((e) => ({ ...e }));
      try {
        return await cb(prisma);
      } catch (err) {
        groups = groupsSnap;
        ledgers = ledgersSnap;
        employees = employeesSnap;
        throw err;
      }
    }) as any);

    vi.spyOn(prisma.company, 'findUnique').mockImplementation((async (args: any) => {
      if (args?.where?.id === companyA) return { id: companyA, code: 'ALPHA', name: 'Alpha', currency: 'INR' } as any;
      if (args?.where?.id === companyB) return { id: companyB, code: 'BETA', name: 'Beta', currency: 'USD' } as any;
      return null;
    }) as any);

    vi.spyOn(prisma.companySetting, 'findUnique').mockImplementation((async (args: any) => {
      const k = sk(args.where.companyId_key.companyId, args.where.companyId_key.key);
      const val = settings.get(k);
      if (val === undefined) return null;
      return { id: k, companyId: args.where.companyId_key.companyId, key: args.where.companyId_key.key, value: val } as any;
    }) as any);

    vi.spyOn(prisma.accountGroup, 'count').mockImplementation((async (args: any) => {
      return groups.filter((g) => g.companyId === args?.where?.companyId).length;
    }) as any);

    vi.spyOn(prisma.accountGroup, 'findMany').mockImplementation((async (args: any) => {
      return groups.filter((g) => {
        if (args?.where?.companyId && g.companyId !== args.where.companyId) return false;
        if (args?.where?.rootType && g.rootType !== args.where.rootType) return false;
        return true;
      }) as any;
    }) as any);

    vi.spyOn(prisma.accountGroup, 'findFirst').mockImplementation((async (args: any) => {
      return (
        groups.find((g) => {
          if (args?.where?.id && g.id !== args.where.id) return false;
          if (args?.where?.companyId && g.companyId !== args.where.companyId) return false;
          if (args?.where?.rootType && g.rootType !== args.where.rootType) return false;
          return true;
        }) ?? null
      ) as any;
    }) as any);

    groupCreateSpy = vi.spyOn(prisma.accountGroup, 'create').mockImplementation((async ({ data }: any) => {
      const row: MockGroup = {
        id: `grp-new-${++seq}`,
        companyId: data.companyId,
        code: data.code,
        name: data.name,
        rootType: data.rootType,
        isSystem: Boolean(data.isSystem),
      };
      groups.push(row);
      return row as any;
    }) as any);

    vi.spyOn(prisma.accountLedger, 'findMany').mockImplementation((async (args: any) => {
      return ledgers
        .filter((l) => {
          if (args?.where?.companyId && l.companyId !== args.where.companyId) return false;
          if (args?.where?.employeeId && l.employeeId !== args.where.employeeId) return false;
          return true;
        })
        .map(attachGroup) as any;
    }) as any);

    vi.spyOn(prisma.accountLedger, 'findFirst').mockImplementation((async (args: any) => {
      const where = args?.where ?? {};
      const match = ledgers.find((l) => {
        if (where.id && l.id !== where.id) return false;
        if (where.companyId && l.companyId !== where.companyId) return false;
        if (where.employeeId && l.employeeId !== where.employeeId) return false;
        if (Array.isArray(where.OR)) {
          return where.OR.some((clause: any) => {
            if (clause.employeeId && l.employeeId === clause.employeeId) return true;
            if (clause.code && l.code === clause.code) return true;
            if (clause.name && l.name === clause.name) return true;
            return false;
          });
        }
        return true;
      });
      return match ? (attachGroup(match) as any) : null;
    }) as any);

    vi.spyOn(prisma.accountLedger, 'findUnique').mockImplementation((async (args: any) => {
      const match = ledgers.find((l) => l.id === args?.where?.id);
      return match ? (attachGroup(match) as any) : null;
    }) as any);

    ledgerCreateSpy = vi.spyOn(prisma.accountLedger, 'create').mockImplementation((async ({ data }: any) => {
      const row: MockLedger = {
        id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(++seq).padStart(12, '0')}`,
        companyId: data.companyId,
        groupId: data.groupId,
        code: data.code ?? null,
        name: data.name,
        employeeId: data.employeeId ?? null,
        paymentClassification: data.paymentClassification ?? null,
        openingBalance: data.openingBalance ?? 0,
        openingBalanceType: data.openingBalanceType ?? 'CREDIT',
        currency: data.currency ?? 'INR',
        isActive: data.isActive ?? true,
        isSystem: false,
      };
      ledgers.push(row);
      return attachGroup(row) as any;
    }) as any);

    ledgerUpdateSpy = vi.spyOn(prisma.accountLedger, 'update').mockResolvedValue({} as any);

    const hydrateEmp = (emp: MockEmployee) => {
      const l = emp.ledgerId ? ledgers.find((x) => x.id === emp.ledgerId) ?? null : null;
      return { ...emp, ledger: l ? attachGroup(l) : null };
    };

    vi.spyOn(prisma.employee, 'findMany').mockImplementation((async (args: any) => {
      const where = args?.where ?? {};
      const filtered = employees
        .filter((e) => {
          if (where.companyId && e.companyId !== where.companyId) return false;
          if (Array.isArray(where.OR)) {
            const matchesCursor = where.OR.some((clause: any) => {
              if (clause.createdAt?.gt instanceof Date) {
                return e.createdAt.getTime() > clause.createdAt.gt.getTime();
              }
              if (clause.createdAt instanceof Date && typeof clause.id?.gt === 'string') {
                return (
                  e.createdAt.getTime() === clause.createdAt.getTime() &&
                  e.id > clause.id.gt
                );
              }
              return false;
            });
            if (!matchesCursor) return false;
          }
          return true;
        })
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
      const skip = args?.skip ?? 0;
      const take = args?.take ?? filtered.length;
      return filtered.slice(skip, skip + take).map(hydrateEmp) as any;
    }) as any);

    vi.spyOn(prisma.employee, 'findUnique').mockImplementation((async (args: any) => {
      const found = employees.find((e) => e.id === args?.where?.id);
      return found ? (hydrateEmp(found) as any) : null;
    }) as any);

    vi.spyOn(prisma.employee, 'findFirst').mockImplementation((async (args: any) => {
      const where = args?.where ?? {};
      const found = employees.find((e) => {
        if (where.companyId && e.companyId !== where.companyId) return false;
        if (where.ledgerId && e.ledgerId !== where.ledgerId) return false;
        if (where.id?.not && e.id === where.id.not) return false;
        return true;
      });
      return found ?? null;
    }) as any);

    employeeUpdateManySpy = vi.spyOn(prisma.employee, 'updateMany').mockImplementation((async (args: any) => {
      const matched = employees.filter((e) => {
        if (args?.where?.id && e.id !== args.where.id) return false;
        if (args?.where?.companyId && e.companyId !== args.where.companyId) return false;
        if (args?.where?.ledgerId === null && e.ledgerId !== null) return false;
        return true;
      });
      for (const e of matched) {
        if (args?.data?.ledgerId !== undefined) e.ledgerId = args.data.ledgerId;
      }
      return { count: matched.length } as any;
    }) as any);

    employeeUpdateSpy = vi.spyOn(prisma.employee, 'update').mockImplementation((async (args: any) => {
      const emp = employees.find((e) => e.id === args?.where?.id);
      if (!emp) throw new Error('Employee not found');
      Object.assign(emp, args.data);
      return emp as any;
    }) as any);

    vi.spyOn(prisma.expenseClaim, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.payslip, 'findFirst').mockResolvedValue(null);
  });

  // ---------------------------------------------------------------------------
  // 1. Dry-Run & Inventory Zero-Write Guarantees
  // ---------------------------------------------------------------------------
  it('dry-run and inventory report WOULD_CREATE / WOULD_REPAIR_LINK / SKIPPED_ALREADY_LINKED with ZERO database writes (even on a fresh tenant with 0 COA groups)', async () => {
    // Simulate a fresh tenant with 0 groups to verify dry-run NEVER writes AccountGroup rows
    groups = [];

    employees.push({
      id: 'emp-missing-1',
      companyId: companyA,
      employeeCode: 'E001',
      fullName: 'Legacy Missing',
      ledgerId: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    });

    const inv = await EmployeeLedgerBackfillService.inspectCompanyEmployees({
      companyId: companyA,
    });

    expect(inv.dryRun).toBe(true);
    expect(inv.defaultGroupSource).toBe('WOULD_INITIALIZE_DEFAULTS');
    expect(inv.totalScanned).toBe(1);
    expect(inv.wouldCreateCount).toBe(1);
    expect(inv.createdCount).toBe(0);
    expect(inv.items[0].action).toBe('WOULD_CREATE');
    expect(inv.items[0].ledgerCode).toBe('EMP-E001');
    expect(inv.items[0].ledgerName).toBe('Legacy Missing (E001)');

    // Strict zero-write verification
    expect(groupCreateSpy).not.toHaveBeenCalled();
    expect(ledgerCreateSpy).not.toHaveBeenCalled();
    expect(ledgerUpdateSpy).not.toHaveBeenCalled();
    expect(employeeUpdateSpy).not.toHaveBeenCalled();
    expect(employeeUpdateManySpy).not.toHaveBeenCalled();
    expect(auditLogSpy).not.toHaveBeenCalled();
    expect(journalEntryCreateSpy).not.toHaveBeenCalled();
    expect(journalLineCreateSpy).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // 2. Confirmed Execution: Cases A, B, C & Repeatable Idempotency
  // ---------------------------------------------------------------------------
  it('handles Case A (skip consistent), Case B (repair one-sided link), Case C (create missing ledger) and is strictly idempotent on re-run', async () => {
    const empAId = '10000000-0000-4000-8000-000000000001';
    const empBId = '10000000-0000-4000-8000-000000000002';
    const empCId = '10000000-0000-4000-8000-000000000003';
    const ledAId = '20000000-0000-4000-8000-000000000001';
    const ledBId = '20000000-0000-4000-8000-000000000002';

    // Case A: Consistent linked employee
    ledgers.push({
      id: ledAId,
      companyId: companyA,
      groupId: 'grp-a-2100',
      code: 'EMP-A1',
      name: 'Alice Consistent (A1)',
      employeeId: empAId,
      paymentClassification: 'EMPLOYEE_PAYABLE',
      openingBalance: 0,
      openingBalanceType: 'CREDIT',
      currency: 'INR',
      isActive: true,
      isSystem: false,
    });
    employees.push({
      id: empAId,
      companyId: companyA,
      employeeCode: 'A1',
      fullName: 'Alice Consistent',
      ledgerId: ledAId,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    });

    // Case B: One-sided valid employee-owned ledger (Employee.ledgerId = null)
    ledgers.push({
      id: ledBId,
      companyId: companyA,
      groupId: 'grp-a-2100',
      code: 'EMP-B1',
      name: 'Bob OneSided (B1)',
      employeeId: empBId,
      paymentClassification: 'EMPLOYEE_PAYABLE',
      openingBalance: 0,
      openingBalanceType: 'CREDIT',
      currency: 'INR',
      isActive: true,
      isSystem: false,
    });
    employees.push({
      id: empBId,
      companyId: companyA,
      employeeCode: 'B1',
      fullName: 'Bob OneSided',
      ledgerId: null,
      createdAt: new Date('2026-01-02T00:00:00.000Z'),
    });

    // Case C: Missing ledger entirely
    employees.push({
      id: empCId,
      companyId: companyA,
      employeeCode: 'C1',
      fullName: 'Clara Legacy',
      ledgerId: null,
      createdAt: new Date('2026-01-03T00:00:00.000Z'),
    });

    // Dry-run first
    const drySummary = await EmployeeLedgerBackfillService.backfillCompanyEmployeeLedgers({
      companyId: companyA,
      dryRun: true,
      batchSize: 2, // also exercises multi-batch pagination
    });
    expect(drySummary.totalScanned).toBe(3);
    expect(drySummary.skippedAlreadyLinkedCount).toBe(1);
    expect(drySummary.wouldRepairLinkCount).toBe(1);
    expect(drySummary.wouldCreateCount).toBe(1);
    expect(drySummary.anomalyCount).toBe(0);
    expect(ledgerCreateSpy).not.toHaveBeenCalled();

    // Confirmed live run
    const liveSummary = await EmployeeLedgerBackfillService.backfillCompanyEmployeeLedgers({
      companyId: companyA,
      dryRun: false,
      batchSize: 2,
      actorUserId: 'user-ops-1',
    });

    expect(liveSummary.dryRun).toBe(false);
    expect(liveSummary.totalScanned).toBe(3);
    expect(liveSummary.skippedAlreadyLinkedCount).toBe(1);
    expect(liveSummary.repairedLinkCount).toBe(1);
    expect(liveSummary.createdCount).toBe(1);
    expect(liveSummary.anomalyCount).toBe(0);
    expect(liveSummary.errorCount).toBe(0);

    // Case B repaired
    expect(employees.find((e) => e.id === empBId)?.ledgerId).toBe(ledBId);

    // Case C created with exact Batch 2 invariants
    const empC = employees.find((e) => e.id === empCId)!;
    expect(empC.ledgerId).toBeTruthy();
    const createdLedger = ledgers.find((l) => l.id === empC.ledgerId)!;
    expect(createdLedger.employeeId).toBe(empCId);
    expect(createdLedger.code).toBe('EMP-C1');
    expect(createdLedger.name).toBe('Clara Legacy (C1)');
    expect(createdLedger.paymentClassification).toBe('EMPLOYEE_PAYABLE');
    expect(new Decimal(createdLedger.openingBalance).equals(new Decimal(0))).toBe(true);
    expect(createdLedger.openingBalanceType).toBe('CREDIT');
    expect(createdLedger.groupId).toBe('grp-a-2100');

    // Transactional audit logs written for both Case B repair and Case C create
    const backfillAudits = auditLogSpy.mock.calls.filter(
      (c) => c[0]?.action === 'EMPLOYEE_MAIN_LEDGER_BACKFILLED'
    );
    expect(backfillAudits).toHaveLength(2);
    expect(backfillAudits.every((c) => c[1] === prisma)).toBe(true);

    // ZERO historical journal modifications
    expect(journalEntryCreateSpy).not.toHaveBeenCalled();
    expect(journalEntryUpdateSpy).not.toHaveBeenCalled();
    expect(journalLineCreateSpy).not.toHaveBeenCalled();
    expect(journalLineUpdateSpy).not.toHaveBeenCalled();

    // Re-running confirmed backfill is strictly idempotent (zero duplicate ledgers)
    const ledgerCountAfterFirstRun = ledgers.length;
    const secondRun = await EmployeeLedgerBackfillService.backfillCompanyEmployeeLedgers({
      companyId: companyA,
      dryRun: false,
    });
    expect(secondRun.totalScanned).toBe(3);
    expect(secondRun.skippedAlreadyLinkedCount).toBe(3);
    expect(secondRun.createdCount).toBe(0);
    expect(secondRun.repairedLinkCount).toBe(0);
    expect(ledgers).toHaveLength(ledgerCountAfterFirstRun);
  });

  // ---------------------------------------------------------------------------
  // 3. Case D Anomalies — Skipped Safely Without Mutation
  // ---------------------------------------------------------------------------
  it('detects and skips all Case D anomalies (split-brain, cross-company, non-LIABILITY, wrong classification, shared control, collision) without mutating records', async () => {
    settings.set(sk(companyA, 'PAYROLL_PAYABLE_LEDGER_ID'), 'led-shared-payroll');

    // D1: Split-brain (Employee.ledgerId = led-d1-a, owned ledger = led-d1-b)
    ledgers.push(
      {
        id: 'led-d1-a',
        companyId: companyA,
        groupId: 'grp-a-2100',
        code: 'EMP-D1A',
        name: 'Split A (D1)',
        employeeId: null,
        paymentClassification: 'EMPLOYEE_PAYABLE',
        openingBalance: 0,
        openingBalanceType: 'CREDIT',
        currency: 'INR',
        isActive: true,
        isSystem: false,
      },
      {
        id: 'led-d1-b',
        companyId: companyA,
        groupId: 'grp-a-2100',
        code: 'EMP-D1B',
        name: 'Split B (D1)',
        employeeId: 'emp-d1',
        paymentClassification: 'EMPLOYEE_PAYABLE',
        openingBalance: 0,
        openingBalanceType: 'CREDIT',
        currency: 'INR',
        isActive: true,
        isSystem: false,
      }
    );
    employees.push({
      id: 'emp-d1',
      companyId: companyA,
      employeeCode: 'D1',
      fullName: 'Split Brain',
      ledgerId: 'led-d1-a',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    });

    // D2: Non-LIABILITY ledger (ASSET)
    ledgers.push({
      id: 'led-d2-asset',
      companyId: companyA,
      groupId: 'grp-a-1000',
      code: 'EMP-D2',
      name: 'Asset Employee (D2)',
      employeeId: 'emp-d2',
      paymentClassification: 'EMPLOYEE_PAYABLE',
      openingBalance: 0,
      openingBalanceType: 'DEBIT',
      currency: 'INR',
      isActive: true,
      isSystem: false,
    });
    employees.push({
      id: 'emp-d2',
      companyId: companyA,
      employeeCode: 'D2',
      fullName: 'Asset Employee',
      ledgerId: 'led-d2-asset',
      createdAt: new Date('2026-01-02T00:00:00.000Z'),
    });

    // D3: Cross-company linked ledger
    ledgers.push({
      id: 'led-d3-cross',
      companyId: companyB,
      groupId: 'grp-b-2100',
      code: 'EMP-D3',
      name: 'Cross Company (D3)',
      employeeId: 'emp-d3',
      paymentClassification: 'EMPLOYEE_PAYABLE',
      openingBalance: 0,
      openingBalanceType: 'CREDIT',
      currency: 'USD',
      isActive: true,
      isSystem: false,
    });
    employees.push({
      id: 'emp-d3',
      companyId: companyA,
      employeeCode: 'D3',
      fullName: 'Cross Company',
      ledgerId: 'led-d3-cross',
      createdAt: new Date('2026-01-03T00:00:00.000Z'),
    });

    // D4: Wrong paymentClassification
    ledgers.push({
      id: 'led-d4-cls',
      companyId: companyA,
      groupId: 'grp-a-2100',
      code: 'EMP-D4',
      name: 'Wrong Class (D4)',
      employeeId: 'emp-d4',
      paymentClassification: 'SUPPLIER_PAYABLE',
      openingBalance: 0,
      openingBalanceType: 'CREDIT',
      currency: 'INR',
      isActive: true,
      isSystem: false,
    });
    employees.push({
      id: 'emp-d4',
      companyId: companyA,
      employeeCode: 'D4',
      fullName: 'Wrong Class',
      ledgerId: 'led-d4-cls',
      createdAt: new Date('2026-01-04T00:00:00.000Z'),
    });

    // D5: Shared PAYROLL_PAYABLE_LEDGER_ID control ledger
    ledgers.push({
      id: 'led-shared-payroll',
      companyId: companyA,
      groupId: 'grp-a-2100',
      code: '2101',
      name: 'Payroll Payable',
      employeeId: 'emp-d5',
      paymentClassification: 'EMPLOYEE_PAYABLE',
      openingBalance: 0,
      openingBalanceType: 'CREDIT',
      currency: 'INR',
      isActive: true,
      isSystem: true,
    });
    employees.push({
      id: 'emp-d5',
      companyId: companyA,
      employeeCode: 'D5',
      fullName: 'Shared Control',
      ledgerId: 'led-shared-payroll',
      createdAt: new Date('2026-01-05T00:00:00.000Z'),
    });

    // D6: Missing ledger but colliding code on unrelated ledger
    ledgers.push({
      id: 'led-d6-unrelated',
      companyId: companyA,
      groupId: 'grp-a-2000',
      code: 'EMP-D6',
      name: 'Unrelated Ledger Holding Code',
      employeeId: null,
      paymentClassification: null,
      openingBalance: 0,
      openingBalanceType: 'CREDIT',
      currency: 'INR',
      isActive: true,
      isSystem: false,
    });
    employees.push({
      id: 'emp-d6',
      companyId: companyA,
      employeeCode: 'D6',
      fullName: 'Code Collision',
      ledgerId: null,
      createdAt: new Date('2026-01-06T00:00:00.000Z'),
    });

    const summary = await EmployeeLedgerBackfillService.backfillCompanyEmployeeLedgers({
      companyId: companyA,
      dryRun: false,
    });

    expect(summary.totalScanned).toBe(6);
    expect(summary.anomalyCount).toBe(6);
    expect(summary.createdCount).toBe(0);
    expect(summary.repairedLinkCount).toBe(0);

    const byEmp = Object.fromEntries(summary.items.map((i) => [i.employeeId, i]));
    expect(byEmp['emp-d1'].anomalyCode).toBe('SPLIT_BRAIN_LINK');
    expect(byEmp['emp-d2'].anomalyCode).toBe('NON_LIABILITY_LEDGER');
    expect(byEmp['emp-d3'].anomalyCode).toBe('CROSS_COMPANY_LEDGER');
    expect(byEmp['emp-d4'].anomalyCode).toBe('INVALID_PAYMENT_CLASSIFICATION');
    expect(byEmp['emp-d5'].anomalyCode).toBe('SHARED_CONTROL_LEDGER');
    expect(byEmp['emp-d6'].anomalyCode).toBe('EMPLOYEE_LEDGER_CODE_CONFLICT');

    // No writes occurred for any anomaly
    expect(ledgerCreateSpy).not.toHaveBeenCalled();
    expect(ledgerUpdateSpy).not.toHaveBeenCalled();
    expect(employeeUpdateSpy).not.toHaveBeenCalled();
    expect(employeeUpdateManySpy).not.toHaveBeenCalled();
  });

  it('flags missing-ledger employees as anomaly when configured DEFAULT_EMPLOYEE_LEDGER_GROUP_ID is invalid (no fallback)', async () => {
    settings.set(sk(companyA, DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY), 'grp-a-1000'); // ASSET!
    employees.push({
      id: 'emp-bad-cfg',
      companyId: companyA,
      employeeCode: 'BAD1',
      fullName: 'Bad Config',
      ledgerId: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    });

    const summary = await EmployeeLedgerBackfillService.backfillCompanyEmployeeLedgers({
      companyId: companyA,
      dryRun: false,
    });

    expect(summary.configurationError).toMatch(/must be LIABILITY/i);
    expect(summary.anomalyCount).toBe(1);
    expect(summary.createdCount).toBe(0);
    expect(summary.items[0].anomalyCode).toBe('INVALID_DEFAULT_EMPLOYEE_LEDGER_GROUP');
    expect(ledgerCreateSpy).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // 4. CLI Argument Parsing & No HTTP Backfill Endpoint
  // ---------------------------------------------------------------------------
  it('validates CLI arguments safely (requires --company-id, defaults to dry-run, rejects conflicting flags, bounds batch-size)', () => {
    // Missing --company-id
    const missing = parseEmployeeLedgerBackfillCliArgs(['--dry-run']);
    expect(missing.error).toMatch(/--company-id/i);

    // Defaults to dry-run
    const def = parseEmployeeLedgerBackfillCliArgs(['--company-id', companyA]);
    expect(def.error).toBeNull();
    expect(def.isDryRun).toBe(true);
    expect(def.isConfirmed).toBe(false);
    expect(def.batchSize).toBe(50);

    // Inventory mode
    const inv = parseEmployeeLedgerBackfillCliArgs(['--inventory', '--company-id', companyA]);
    expect(inv.error).toBeNull();
    expect(inv.isInventory).toBe(true);
    expect(inv.isDryRun).toBe(true);
    expect(inv.isConfirmed).toBe(false);

    // Confirmed mode with custom batch size
    const confirmed = parseEmployeeLedgerBackfillCliArgs([
      '--confirm',
      '--company-id',
      companyA,
      '--batch-size',
      '25',
    ]);
    expect(confirmed.error).toBeNull();
    expect(confirmed.isConfirmed).toBe(true);
    expect(confirmed.isDryRun).toBe(false);
    expect(confirmed.batchSize).toBe(25);

    // Conflicting flags rejected
    const conflict1 = parseEmployeeLedgerBackfillCliArgs([
      '--confirm',
      '--dry-run',
      '--company-id',
      companyA,
    ]);
    expect(conflict1.error).toMatch(/Cannot combine/i);

    const conflict2 = parseEmployeeLedgerBackfillCliArgs([
      '--confirm',
      '--inventory',
      '--company-id',
      companyA,
    ]);
    expect(conflict2.error).toMatch(/Cannot combine/i);

    // Out-of-bounds batch-size rejected
    const badBatch = parseEmployeeLedgerBackfillCliArgs([
      '--dry-run',
      '--company-id',
      companyA,
      '--batch-size',
      '500',
    ]);
    expect(badBatch.error).toMatch(/between 1 and 200/i);
  });

  it('exposes NO HTTP backfill endpoint (Service + CLI only per Batch 2 architecture)', async () => {
    const r1 = await request(app).post('/api/employees/backfill-ledgers').send({ companyId: companyA });
    const r2 = await request(app).post('/api/accounting/backfill-employee-ledgers').send({ companyId: companyA });
    expect(r1.status).toBe(404);
    expect(r2.status).toBe(404);
  });

  // ---------------------------------------------------------------------------
  // 5. Batch 2 Gap-Closure Regressions (H-2, M-4, M-5, M-7, M-8, L-1, L-2)
  // ---------------------------------------------------------------------------
  describe('5. Batch 2 Gap-Closure Regressions', () => {
    it('M-5 & M-7: executes real AuditService.log and rolls back ledger creation on prisma.auditLog.create failure without polluting summary.defaultGroup*', async () => {
      // Restore the default stub so the REAL AuditService.log(..., tx) runs against prisma.auditLog.create
      auditLogSpy.mockRestore();
      const auditCreateSpy = vi
        .spyOn(prisma.auditLog, 'create')
        .mockRejectedValueOnce(new Error('Audit write failure during backfill'));

      // Fresh tenant with 0 COA groups so Case C initializes defaults inside tx
      groups = [];
      const empId = '90000000-0000-4000-8000-000000000001';
      employees.push({
        id: empId,
        companyId: companyA,
        employeeCode: 'AUD-BF1',
        fullName: 'Audit Rollback Backfill',
        ledgerId: null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      });

      const summary = await EmployeeLedgerBackfillService.backfillCompanyEmployeeLedgers({
        companyId: companyA,
        dryRun: false,
      });

      expect(auditCreateSpy).toHaveBeenCalledTimes(1);
      expect(summary.errorCount).toBe(1);
      expect(summary.createdCount).toBe(0);
      expect(summary.items[0].action).toBe('ERROR');
      // Transaction rolled back completely: no ledger, no employee link, no initialized groups
      expect(ledgers).toHaveLength(0);
      expect(groups).toHaveLength(0);
      expect(employees[0].ledgerId).toBeNull();
      // M-5: summary.defaultGroup* must NOT retain uncommitted rolled-back group ID/source
      expect(summary.defaultGroupId).toBeNull();
      expect(summary.defaultGroupSource).toBe('WOULD_INITIALIZE_DEFAULTS');
      expect(summary.defaultGroupCode).toBe('2100');
      expect(summary.defaultGroupName).toBe('Employees & Payroll');
    });

    it('L-2: deterministic (createdAt, id) keyset pagination handles equal timestamps and concurrent deletions without skips or duplicates', async () => {
      const sameTs = new Date('2026-02-01T10:00:00.000Z');
      employees.push(
        {
          id: '10000000-0000-4000-8000-000000000011',
          companyId: companyA,
          employeeCode: 'KS1',
          fullName: 'Keyset One',
          ledgerId: null,
          createdAt: sameTs,
        },
        {
          id: '10000000-0000-4000-8000-000000000012',
          companyId: companyA,
          employeeCode: 'KS2',
          fullName: 'Keyset Two',
          ledgerId: null,
          createdAt: sameTs,
        },
        {
          id: '10000000-0000-4000-8000-000000000013',
          companyId: companyA,
          employeeCode: 'KS3',
          fullName: 'Keyset Three',
          ledgerId: null,
          createdAt: sameTs,
        },
        {
          id: '10000000-0000-4000-8000-000000000014',
          companyId: companyA,
          employeeCode: 'KS4',
          fullName: 'Keyset Four',
          ledgerId: null,
          createdAt: new Date('2026-02-02T10:00:00.000Z'),
        },
        {
          id: '10000000-0000-4000-8000-000000000015',
          companyId: companyA,
          employeeCode: 'KS5',
          fullName: 'Keyset Five',
          ledgerId: null,
          createdAt: new Date('2026-02-03T10:00:00.000Z'),
        }
      );

      // Delete the first employee right after batch 1 is fetched to prove keyset cursor does not skip KS3
      const originalFindMany = (prisma.employee.findMany as any).getMockImplementation();
      let batchCalls = 0;
      vi.spyOn(prisma.employee, 'findMany').mockImplementation((async (args: any) => {
        batchCalls += 1;
        if (batchCalls === 2) {
          employees = employees.filter((e) => e.employeeCode !== 'KS1');
        }
        return originalFindMany(args);
      }) as any);

      const summary = await EmployeeLedgerBackfillService.backfillCompanyEmployeeLedgers({
        companyId: companyA,
        dryRun: true,
        batchSize: 2,
      });

      expect(batchCalls).toBe(3); // batches of 2, 2, 1
      expect(summary.totalScanned).toBe(5);
      expect(summary.wouldCreateCount).toBe(5);
      expect(summary.items.map((i) => i.employeeCode)).toEqual(['KS1', 'KS2', 'KS3', 'KS4', 'KS5']);
    });

    it('M-8 & L-1: flags Case B invalid one-sided ledgers and Case D name collisions safely, repairs valid Case B without default group config, and leaves journals untouched', async () => {
      // Invalid default setting proves valid Case B repair still works without default group resolution
      settings.set(sk(companyA, DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY), 'grp-a-1000');

      const empInvalidOneSided = '10000000-0000-4000-8000-000000000021';
      const empNameCollision = '10000000-0000-4000-8000-000000000022';
      const empValidOneSided = '10000000-0000-4000-8000-000000000023';

      // Case B invalid one-sided ledger (ASSET rootType with Employee.ledgerId = null)
      ledgers.push({
        id: '20000000-0000-4000-8000-000000000021',
        companyId: companyA,
        groupId: 'grp-a-1000',
        code: 'EMP-B-BAD',
        name: 'Bad One Sided (B-BAD)',
        employeeId: empInvalidOneSided,
        paymentClassification: 'EMPLOYEE_PAYABLE',
        openingBalance: 0,
        openingBalanceType: 'DEBIT',
        currency: 'INR',
        isActive: true,
        isSystem: false,
      });
      employees.push({
        id: empInvalidOneSided,
        companyId: companyA,
        employeeCode: 'B-BAD',
        fullName: 'Bad One Sided',
        ledgerId: null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      });

      // Case D unrelated ledger name collision (different code, identical name)
      ledgers.push({
        id: '20000000-0000-4000-8000-000000000022',
        companyId: companyA,
        groupId: 'grp-a-2000',
        code: 'CUSTOM-999',
        name: 'Name Collision (NC1)',
        employeeId: null,
        paymentClassification: null,
        openingBalance: 0,
        openingBalanceType: 'CREDIT',
        currency: 'INR',
        isActive: true,
        isSystem: false,
      });
      employees.push({
        id: empNameCollision,
        companyId: companyA,
        employeeCode: 'NC1',
        fullName: 'Name Collision',
        ledgerId: null,
        createdAt: new Date('2026-01-02T00:00:00.000Z'),
      });

      // Valid Case B one-sided ledger (repairable even with invalid default group setting)
      ledgers.push({
        id: '20000000-0000-4000-8000-000000000023',
        companyId: companyA,
        groupId: 'grp-a-2100',
        code: 'EMP-B-OK',
        name: 'Valid One Sided (B-OK)',
        employeeId: empValidOneSided,
        paymentClassification: 'EMPLOYEE_PAYABLE',
        openingBalance: 0,
        openingBalanceType: 'CREDIT',
        currency: 'INR',
        isActive: true,
        isSystem: false,
      });
      employees.push({
        id: empValidOneSided,
        companyId: companyA,
        employeeCode: 'B-OK',
        fullName: 'Valid One Sided',
        ledgerId: null,
        createdAt: new Date('2026-01-03T00:00:00.000Z'),
      });

      const summary = await EmployeeLedgerBackfillService.backfillCompanyEmployeeLedgers({
        companyId: companyA,
        dryRun: false,
      });

      const byEmp = Object.fromEntries(summary.items.map((i) => [i.employeeId, i]));
      expect(byEmp[empInvalidOneSided].action).toBe('SKIPPED_ANOMALY');
      expect(byEmp[empInvalidOneSided].anomalyCode).toBe('NON_LIABILITY_LEDGER');
      expect(employees.find((e) => e.id === empInvalidOneSided)?.ledgerId).toBeNull();

      expect(byEmp[empNameCollision].action).toBe('SKIPPED_ANOMALY');
      expect(byEmp[empNameCollision].anomalyCode).toBe('EMPLOYEE_LEDGER_NAME_CONFLICT');
      expect(ledgers.find((l) => l.code === 'CUSTOM-999')?.employeeId).toBeNull();

      expect(byEmp[empValidOneSided].action).toBe('REPAIRED_LINK');
      expect(employees.find((e) => e.id === empValidOneSided)?.ledgerId).toBe(
        '20000000-0000-4000-8000-000000000023'
      );

      // Re-run is strictly idempotent and touches zero journals
      const secondRun = await EmployeeLedgerBackfillService.backfillCompanyEmployeeLedgers({
        companyId: companyA,
        dryRun: false,
      });
      expect(secondRun.repairedLinkCount).toBe(0);
      expect(secondRun.skippedAlreadyLinkedCount).toBe(1);
      expect(journalEntryCreateSpy).not.toHaveBeenCalled();
      expect(journalEntryUpdateSpy).not.toHaveBeenCalled();
      expect(journalLineCreateSpy).not.toHaveBeenCalled();
      expect(journalLineUpdateSpy).not.toHaveBeenCalled();
    });

    it('H-2: CLI always executes prisma.$disconnect() on success, invalid args, service errors (exit 2), and exceptions (exit 1)', async () => {
      const disconnectSpy = vi.spyOn(prisma, '$disconnect').mockResolvedValue(undefined as any);
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      // 1. Invalid arguments -> exitCode 1 + disconnect called
      const badArgsCode = await runEmployeeLedgerBackfillCli(['--dry-run']);
      expect(badArgsCode).toBe(1);
      expect(disconnectSpy).toHaveBeenCalledTimes(1);

      // 2. Successful inventory -> exitCode 0 + disconnect called
      const invCode = await runEmployeeLedgerBackfillCli(['--inventory', '--company-id', companyA]);
      expect(invCode).toBe(0);
      expect(disconnectSpy).toHaveBeenCalledTimes(2);

      // 3. Successful dry-run -> exitCode 0 + disconnect called
      const dryCode = await runEmployeeLedgerBackfillCli(['--dry-run', '--company-id', companyA]);
      expect(dryCode).toBe(0);
      expect(disconnectSpy).toHaveBeenCalledTimes(3);

      // 4. Backfill summary with errorCount > 0 -> exitCode 2 + disconnect called
      vi.spyOn(
        EmployeeLedgerBackfillService,
        'backfillCompanyEmployeeLedgers'
      ).mockResolvedValueOnce({
        companyId: companyA,
        dryRun: true,
        batchSize: 50,
        defaultGroupId: 'grp-a-2100',
        defaultGroupCode: '2100',
        defaultGroupName: 'Employees & Payroll',
        defaultGroupSource: 'DEFAULT_FALLBACK',
        configurationError: null,
        totalScanned: 1,
        skippedAlreadyLinkedCount: 0,
        wouldCreateCount: 0,
        createdCount: 0,
        wouldRepairLinkCount: 0,
        repairedLinkCount: 0,
        anomalyCount: 0,
        errorCount: 1,
        items: [
          {
            employeeId: 'emp-err-1',
            employeeCode: 'ERR1',
            fullName: 'Error Case',
            action: 'ERROR',
            ledgerId: null,
            ledgerCode: null,
            ledgerName: null,
            anomalyCode: 'BACKFILL_ERROR',
            reason: 'Simulated row failure',
          },
        ],
      });
      const errCountCode = await runEmployeeLedgerBackfillCli([
        '--dry-run',
        '--company-id',
        companyA,
      ]);
      expect(errCountCode).toBe(2);
      expect(disconnectSpy).toHaveBeenCalledTimes(4);

      // 5. Unexpected thrown exception -> exitCode 1 + disconnect called
      vi.spyOn(EmployeeLedgerBackfillService, 'inspectCompanyEmployees').mockRejectedValueOnce(
        new Error('Simulated DB connection loss')
      );
      const fatalCode = await runEmployeeLedgerBackfillCli([
        '--inventory',
        '--company-id',
        companyA,
      ]);
      expect(fatalCode).toBe(1);
      expect(disconnectSpy).toHaveBeenCalledTimes(5);

      logSpy.mockRestore();
      errSpy.mockRestore();
    });

    it('M-4 & NEW-4C: isDirectCliExecution normalizes Windows drive casing, POSIX absolute/relative paths, and returns false when imported as a module', () => {
      // Windows drive-letter casing & backslash normalization
      expect(
        isDirectCliExecution(
          'file:///C:/CoreERP/scripts/backfill-employee-ledgers.ts',
          'c:\\CoreERP\\scripts\\backfill-employee-ledgers.ts',
          'win32'
        )
      ).toBe(true);

      // POSIX direct absolute match
      expect(
        isDirectCliExecution(
          'file:///app/applet/scripts/backfill-employee-ledgers.ts',
          '/app/applet/scripts/backfill-employee-ledgers.ts',
          'linux'
        )
      ).toBe(true);

      // Cross-platform relative invocation paths (resolved against process.cwd() on live host)
      const cwdUrl = pathToFileURL(
        path.resolve(process.cwd(), 'scripts/backfill-employee-ledgers.ts')
      ).href;
      expect(
        isDirectCliExecution(cwdUrl, 'scripts/backfill-employee-ledgers.ts', process.platform)
      ).toBe(true);
      expect(
        isDirectCliExecution(cwdUrl, './scripts/backfill-employee-ledgers.ts', process.platform)
      ).toBe(true);

      // Imported as a module (argv1 points to vitest / another script) -> MUST be false
      expect(
        isDirectCliExecution(
          'file:///app/applet/scripts/backfill-employee-ledgers.ts',
          '/app/applet/node_modules/vitest/vitest.mjs',
          'linux'
        )
      ).toBe(false);
      expect(
        isDirectCliExecution(
          'file:///app/applet/scripts/backfill-employee-ledgers.ts',
          undefined,
          'linux'
        )
      ).toBe(false);

      // POSIX URL-encoded space
      expect(
        isDirectCliExecution(
          'file:///app/my%20app/scripts/backfill-employee-ledgers.ts',
          '/app/my app/scripts/backfill-employee-ledgers.ts',
          'linux'
        )
      ).toBe(true);

      // Windows URL-encoded space
      expect(
        isDirectCliExecution(
          'file:///C:/Core%20ERP/scripts/backfill-employee-ledgers.ts',
          'c:\\Core ERP\\scripts\\backfill-employee-ledgers.ts',
          'win32'
        )
      ).toBe(true);

      // Non-file URL returns false
      expect(
        isDirectCliExecution(
          'https://example.com/scripts/backfill-employee-ledgers.ts',
          '/app/applet/scripts/backfill-employee-ledgers.ts',
          'linux'
        )
      ).toBe(false);
      expect(
        isDirectCliExecution(
          'https://example.com/scripts/backfill-employee-ledgers.ts',
          'C:\\CoreERP\\scripts\\backfill-employee-ledgers.ts',
          'win32'
        )
      ).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // 8. Phase 5 FIND-06: EXITED Employee Ledger Backfill Immutability
  // ---------------------------------------------------------------------------
  describe('FIND-06: EXITED employee ledger immutability in EmployeeLedgerBackfillService', () => {
    it('skips EXITED employees missing or unlinked from ledgers with EMPLOYEE_EXITED_IMMUTABLE while keeping consistent EXITED links and zero DB writes', async () => {
      const exitedMissingId = '30000000-0000-4000-8000-000000000001';
      const exitedOneSidedId = '30000000-0000-4000-8000-000000000002';
      const exitedConsistentId = '30000000-0000-4000-8000-000000000003';
      const oneSidedLedgerId = '40000000-0000-4000-8000-000000000002';
      const consistentLedgerId = '40000000-0000-4000-8000-000000000003';

      ledgers.push(
        {
          id: oneSidedLedgerId,
          companyId: companyA,
          groupId: 'grp-a-2100',
          code: 'EMP-EX2',
          name: 'Exited OneSided (EX2)',
          employeeId: exitedOneSidedId,
          paymentClassification: 'EMPLOYEE_PAYABLE',
          openingBalance: 0,
          openingBalanceType: 'CREDIT',
          currency: 'INR',
          isActive: true,
          isSystem: false,
        },
        {
          id: consistentLedgerId,
          companyId: companyA,
          groupId: 'grp-a-2100',
          code: 'EMP-EX3',
          name: 'Exited Consistent (EX3)',
          employeeId: exitedConsistentId,
          paymentClassification: 'EMPLOYEE_PAYABLE',
          openingBalance: 0,
          openingBalanceType: 'CREDIT',
          currency: 'INR',
          isActive: true,
          isSystem: false,
        }
      );

      employees.push(
        {
          id: exitedMissingId,
          companyId: companyA,
          employeeCode: 'EX1',
          fullName: 'Exited Missing',
          status: 'EXITED',
          ledgerId: null,
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
        } as MockEmployee & { status: string },
        {
          id: exitedOneSidedId,
          companyId: companyA,
          employeeCode: 'EX2',
          fullName: 'Exited OneSided',
          status: 'EXITED',
          ledgerId: null,
          createdAt: new Date('2026-01-02T00:00:00.000Z'),
        } as MockEmployee & { status: string },
        {
          id: exitedConsistentId,
          companyId: companyA,
          employeeCode: 'EX3',
          fullName: 'Exited Consistent',
          status: 'EXITED',
          ledgerId: consistentLedgerId,
          createdAt: new Date('2026-01-03T00:00:00.000Z'),
        } as MockEmployee & { status: string }
      );

      const drySummary = await EmployeeLedgerBackfillService.backfillCompanyEmployeeLedgers({
        companyId: companyA,
        dryRun: true,
      });

      expect(drySummary.totalScanned).toBe(3);
      expect(drySummary.wouldCreateCount).toBe(0);
      expect(drySummary.wouldRepairLinkCount).toBe(0);
      expect(drySummary.skippedAlreadyLinkedCount).toBe(1);
      expect(drySummary.anomalyCount).toBe(2);
      expect(drySummary.errorCount).toBe(0);
      expect(
        drySummary.items.filter((i) => i.anomalyCode === 'EMPLOYEE_EXITED_IMMUTABLE').map((i) => i.employeeCode)
      ).toEqual(['EX1', 'EX2']);

      const liveSummary = await EmployeeLedgerBackfillService.backfillCompanyEmployeeLedgers({
        companyId: companyA,
        dryRun: false,
        actorUserId: '10000000-0000-4000-8000-000000000099',
      });

      expect(liveSummary.createdCount).toBe(0);
      expect(liveSummary.repairedLinkCount).toBe(0);
      expect(liveSummary.skippedAlreadyLinkedCount).toBe(1);
      expect(liveSummary.anomalyCount).toBe(2);
      expect(liveSummary.errorCount).toBe(0);
      expect(ledgerCreateSpy).not.toHaveBeenCalled();
      expect(employeeUpdateSpy).not.toHaveBeenCalled();
      expect(employeeUpdateManySpy).not.toHaveBeenCalled();
      expect(journalEntryCreateSpy).not.toHaveBeenCalled();
      expect(journalLineCreateSpy).not.toHaveBeenCalled();
    });

    it('aborts ledger creation if an ACTIVE employee concurrently transitions to EXITED before the tx lock check', async () => {
      const raceEmpId = '30000000-0000-4000-8000-000000000009';
      employees.push({
        id: raceEmpId,
        companyId: companyA,
        employeeCode: 'EXR1',
        fullName: 'Concurrent Exit',
        status: 'ACTIVE',
        ledgerId: null,
        createdAt: new Date('2026-01-05T00:00:00.000Z'),
      } as MockEmployee & { status: string });

      // Simulate concurrent resign committing EXITED right when tx acquires FOR UPDATE
      vi.spyOn(prisma, '$queryRaw').mockImplementation((async () => {
        (employees[0] as any).status = 'EXITED';
        return [{ id: raceEmpId }] as any;
      }) as any);

      const summary = await EmployeeLedgerBackfillService.backfillCompanyEmployeeLedgers({
        companyId: companyA,
        dryRun: false,
        actorUserId: '10000000-0000-4000-8000-000000000099',
      });

      expect(summary.createdCount).toBe(0);
      expect(summary.anomalyCount).toBe(1);
      expect(summary.items[0].action).toBe('SKIPPED_ANOMALY');
      expect(summary.items[0].anomalyCode).toBe('EMPLOYEE_EXITED_IMMUTABLE');
      expect(ledgerCreateSpy).not.toHaveBeenCalled();
      expect(employeeUpdateManySpy).not.toHaveBeenCalled();
    });
  });
});

