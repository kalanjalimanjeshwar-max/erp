import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

vi.mock('../../src/server/db/health.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/server/db/health.js')>();
  return {
    ...actual,
    checkPostgresHealth: vi.fn(actual.checkPostgresHealth),
  };
});

import { createApp } from '../../src/server/app.js';
import { prisma } from '../../src/server/db/client.js';
import { checkPostgresHealth } from '../../src/server/db/health.js';
import { SetupService } from '../../src/server/services/setup.service.js';
import { EmployeeService } from '../../src/server/services/employee.service.js';
import {
  CompanyService,
  DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY,
  deriveDefaultEmployeeLedgerGroupPendingLockKeys,
  selectDefaultEmployeeLiabilityGroup,
} from '../../src/server/services/company.service.js';
import { selectPreviewDefaultEmployeeLiabilityGroup } from '../../src/client/pages/CompanyAdminPage.js';
import { CoaService } from '../../src/server/services/coa.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { ReceiptService } from '../../src/server/services/receipt.service.js';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import { BrandingAssetService } from '../../src/server/services/branding-asset.service.js';
import { BiometricMappingService } from '../../src/server/services/biometric-mapping.service.js';
import { WorkPolicyService } from '../../src/server/services/work-policy.service.js';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import {
  AuthUser,
  EmployeeLedgerGroupOption,
  UpdateDefaultEmployeeLedgerGroupRequest,
} from '../../src/shared/types.js';

interface MockGroupRow {
  id: string;
  companyId: string;
  code: string;
  name: string;
  rootType: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'INCOME' | 'EXPENSE';
  isSystem: boolean;
}

interface MockLedgerRow {
  id: string;
  companyId: string;
  groupId: string;
  code: string | null;
  name: string;
  employeeId: string | null;
  paymentClassification: string | null;
  openingBalance: Decimal | number | string;
  openingBalanceType: 'DEBIT' | 'CREDIT';
  currency: string;
  isActive: boolean;
  isSystem: boolean;
  group?: MockGroupRow;
}

interface MockEmployeeRow {
  id: string;
  companyId: string;
  employeeCode: string;
  fullName: string;
  email: string | null;
  phone: string | null;
  address: string | null;
  photoUrl: string | null;
  dateOfBirth: Date | null;
  dateOfJoining: Date;
  departmentId: string | null;
  designationId: string | null;
  shiftId: string | null;
  dailyWorkingHours: number | null;
  monthlyLeaveAllowance: number | null;
  employmentType: string;
  status: string;
  notes: string | null;
  biometricDeviceId: string | null;
  userId: string | null;
  ledgerId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

describe('Batch 2 — Employee Main Ledger Auto-Creation, Option A Fallback & Governance', () => {
  const app = createApp();
  const companyA = '11111111-1111-4111-8111-111111111111';
  const companyB = '22222222-2222-4222-8222-222222222222';

  const superAdminA: AuthUser = {
    id: 'user-super-a',
    userId: 'user-super-a',
    companyId: companyA,
    email: 'super@alpha.test',
    fullName: 'Sara SuperAdmin',
    role: 'SUPER_ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  const adminA: AuthUser = {
    id: 'user-admin-a',
    userId: 'user-admin-a',
    companyId: companyA,
    email: 'admin@alpha.test',
    fullName: 'Alice Admin',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  const employeeA: AuthUser = {
    id: 'user-emp-a',
    userId: 'user-emp-a',
    companyId: companyA,
    email: 'emp@alpha.test',
    fullName: 'Evan Employee',
    role: 'EMPLOYEE',
    isActive: true,
    tokenVersion: 1,
  };

  let groups: MockGroupRow[];
  let ledgers: MockLedgerRow[];
  let employees: MockEmployeeRow[];
  let settings: Map<string, string>;
  let changeRequests: any[];
  let salaryRevisions: any[];
  let seq: number;

  let auditLogSpy: ReturnType<typeof vi.spyOn>;
  let journalCreateServiceSpy: ReturnType<typeof vi.spyOn>;
  let journalEntryCreateSpy: ReturnType<typeof vi.spyOn>;
  let journalLineCreateSpy: ReturnType<typeof vi.spyOn>;

  const settingKey = (cid: string, key: string) => `${cid}::${key}`;

  const seedStandardGroups = (cid: string) => {
    const standard: MockGroupRow[] = [
      { id: `grp-${cid}-1000`, companyId: cid, code: '1000', name: 'Assets', rootType: 'ASSET', isSystem: true },
      { id: `grp-${cid}-2000`, companyId: cid, code: '2000', name: 'Liabilities', rootType: 'LIABILITY', isSystem: true },
      { id: `grp-${cid}-2100`, companyId: cid, code: '2100', name: 'Employees & Payroll', rootType: 'LIABILITY', isSystem: true },
      { id: `grp-${cid}-2200`, companyId: cid, code: '2200', name: 'Tax & Statutory Liabilities', rootType: 'LIABILITY', isSystem: true },
      { id: `grp-${cid}-3000`, companyId: cid, code: '3000', name: 'Equity', rootType: 'EQUITY', isSystem: true },
      { id: `grp-${cid}-4000`, companyId: cid, code: '4000', name: 'Income', rootType: 'INCOME', isSystem: true },
      { id: `grp-${cid}-5000`, companyId: cid, code: '5000', name: 'Expenses', rootType: 'EXPENSE', isSystem: true },
    ];
    groups.push(...standard);
    return standard;
  };

  const authenticateAs = (user: AuthUser) => {
    vi.spyOn(AuthService, 'verifySessionToken').mockReturnValue({
      userId: user.id,
      email: user.email,
      companyId: user.companyId,
      role: user.role,
      tokenVersion: user.tokenVersion,
      exp: Date.now() + 60_000,
    });
    vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(user);
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    groups = [];
    ledgers = [];
    employees = [];
    settings = new Map();
    changeRequests = [];
    salaryRevisions = [];
    seq = 0;

    seedStandardGroups(companyA);
    seedStandardGroups(companyB);

    auditLogSpy = vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
    journalCreateServiceSpy = vi.spyOn(JournalService, 'createJournal').mockResolvedValue({
      id: 'unexpected-jv',
    } as any);
    journalEntryCreateSpy = vi.spyOn(prisma.journalEntry, 'create').mockResolvedValue({} as any);
    journalLineCreateSpy = vi.spyOn(prisma.journalLine, 'create').mockResolvedValue({} as any);

    vi.spyOn(BiometricMappingService, 'listMappingsForEmployee').mockResolvedValue([]);
    vi.spyOn(WorkPolicyService, 'listRevisionsForEmployee').mockResolvedValue([]);
    vi.spyOn(WorkPolicyService, 'resolveCompanyTimezone').mockResolvedValue('UTC');
    vi.spyOn(WorkPolicyService, 'createInitialRevisionTx').mockResolvedValue(undefined as any);
    vi.spyOn(PermissionService, 'hasPermission').mockImplementation(async (_cid, role, _mod, _action) => {
      return role !== 'EMPLOYEE';
    });

    vi.spyOn(prisma, '$queryRaw').mockResolvedValue([] as any);
    vi.spyOn(prisma, '$executeRaw').mockResolvedValue(0 as any);
    vi.spyOn(prisma, '$executeRawUnsafe').mockResolvedValue(0 as any);

    // Transactional mock with real snapshot/rollback semantics so atomicity is truly tested.
    // When two transactions interleave concurrently (H-1 race test), do not let the losing
    // read-only/P2025-rejected transaction overwrite the winning transaction's committed state.
    let activeTxCount = 0;
    let hadOverlap = false;
    vi.spyOn(prisma, '$transaction').mockImplementation((async (cb: any) => {
      activeTxCount += 1;
      if (activeTxCount > 1) {
        hadOverlap = true;
      }
      const groupsSnap = groups.map((g) => ({ ...g }));
      const ledgersSnap = ledgers.map((l) => ({ ...l }));
      const employeesSnap = employees.map((e) => ({ ...e }));
      const settingsSnap = new Map(settings);
      const changeReqSnap = changeRequests.map((c) => ({ ...c }));
      const salarySnap = salaryRevisions.map((s) => ({ ...s }));
      try {
        return await cb(prisma);
      } catch (err) {
        if (!hadOverlap) {
          groups = groupsSnap;
          ledgers = ledgersSnap;
          employees = employeesSnap;
          settings = settingsSnap;
          changeRequests = changeReqSnap;
          salaryRevisions = salarySnap;
        }
        throw err;
      } finally {
        activeTxCount -= 1;
        if (activeTxCount === 0) {
          hadOverlap = false;
        }
      }
    }) as any);

    vi.spyOn(prisma.company, 'findUnique').mockImplementation((async (args: any) => {
      if (args?.where?.id === companyA) {
        return { id: companyA, code: 'ALPHA', name: 'Alpha Corp', currency: 'AED', timezone: 'Asia/Dubai' };
      }
      if (args?.where?.id === companyB) {
        return { id: companyB, code: 'BETA', name: 'Beta Corp', currency: 'USD', timezone: 'UTC' };
      }
      return null;
    }) as any);

    vi.spyOn(prisma.companySetting, 'findUnique').mockImplementation((async (args: any) => {
      const k = settingKey(args.where.companyId_key.companyId, args.where.companyId_key.key);
      const val = settings.get(k);
      if (val === undefined) return null;
      return {
        id: `set-${k}`,
        companyId: args.where.companyId_key.companyId,
        key: args.where.companyId_key.key,
        value: val,
      } as any;
    }) as any);

    vi.spyOn(prisma.companySetting, 'upsert').mockImplementation((async (args: any) => {
      const k = settingKey(args.where.companyId_key.companyId, args.where.companyId_key.key);
      const val = args.update?.value ?? args.create?.value ?? '';
      settings.set(k, val);
      return {
        id: `set-${k}`,
        companyId: args.where.companyId_key.companyId,
        key: args.where.companyId_key.key,
        value: val,
      } as any;
    }) as any);

    vi.spyOn(prisma.companySetting, 'findMany').mockImplementation((async (args: any) => {
      const cid = args?.where?.companyId;
      const keyIn: string[] | undefined = Array.isArray(args?.where?.key?.in)
        ? args.where.key.in
        : undefined;
      const exactKey: string | undefined =
        typeof args?.where?.key === 'string' ? args.where.key : undefined;
      const out: any[] = [];
      for (const [k, v] of settings.entries()) {
        const [c, key] = k.split('::');
        if (cid && c !== cid) continue;
        if (keyIn && !keyIn.includes(key)) continue;
        if (exactKey && key !== exactKey) continue;
        out.push({ id: `set-${k}`, companyId: c, key, value: v });
      }
      return out as any;
    }) as any);

    vi.spyOn(prisma.companySetting, 'deleteMany').mockImplementation((async (args: any) => {
      const cid = args?.where?.companyId;
      const key = args?.where?.key;
      const k = settingKey(cid, key);
      const existed = settings.delete(k);
      return { count: existed ? 1 : 0 } as any;
    }) as any);

    vi.spyOn(prisma.currencyConfig, 'findUnique').mockResolvedValue({
      code: 'AED',
      symbol: 'AED',
      name: 'UAE Dirham',
      decimalPlaces: 2,
      isActive: true,
    } as any);

    vi.spyOn(prisma.accountGroup, 'count').mockImplementation((async (args: any) => {
      return groups.filter((g) => g.companyId === args?.where?.companyId).length;
    }) as any);

    vi.spyOn(prisma.accountGroup, 'findMany').mockImplementation((async (args: any) => {
      return groups.filter((g) => {
        if (args?.where?.companyId && g.companyId !== args.where.companyId) return false;
        if (args?.where?.rootType && g.rootType !== args.where.rootType) return false;
        return true;
      });
    }) as any);

    vi.spyOn(prisma.accountGroup, 'findFirst').mockImplementation((async (args: any) => {
      return (
        groups.find((g) => {
          if (args?.where?.id && g.id !== args.where.id) return false;
          if (args?.where?.companyId && g.companyId !== args.where.companyId) return false;
          if (args?.where?.rootType && g.rootType !== args.where.rootType) return false;
          if (args?.where?.name && g.name !== args.where.name) return false;
          return true;
        }) ?? null
      );
    }) as any);

    vi.spyOn(prisma.accountGroup, 'findUnique').mockImplementation((async (args: any) => {
      if (args?.where?.id) return groups.find((g) => g.id === args.where.id) ?? null;
      if (args?.where?.companyId_name) {
        const { companyId, name } = args.where.companyId_name;
        return groups.find((g) => g.companyId === companyId && g.name === name) ?? null;
      }
      return null;
    }) as any);

    vi.spyOn(prisma.accountGroup, 'create').mockImplementation((async ({ data }: any) => {
      const dup = groups.find((g) => g.companyId === data.companyId && g.name === data.name);
      if (dup) {
        const err: any = new Error('Unique constraint failed');
        err.code = 'P2002';
        throw err;
      }
      const row: MockGroupRow = {
        id: `grp-${++seq}`,
        companyId: data.companyId,
        code: data.code,
        name: data.name,
        rootType: data.rootType,
        isSystem: Boolean(data.isSystem),
      };
      groups.push(row);
      return row as any;
    }) as any);

    const attachGroup = (l: MockLedgerRow) => ({
      ...l,
      group: groups.find((g) => g.id === l.groupId),
    });

    vi.spyOn(prisma.accountLedger, 'findFirst').mockImplementation((async (args: any) => {
      const where = args?.where ?? {};
      const match = ledgers.find((l) => {
        if (where.companyId && l.companyId !== where.companyId) return false;
        if (where.id && l.id !== where.id) return false;
        if (where.employeeId && l.employeeId !== where.employeeId) return false;
        if (where.code && l.code !== where.code) return false;
        if (where.name && l.name !== where.name) return false;
        if (Array.isArray(where.OR)) {
          const ok = where.OR.some((clause: any) => {
            if (clause.employeeId && l.employeeId === clause.employeeId) return true;
            if (clause.code && l.code === clause.code) return true;
            if (clause.name && l.name === clause.name) return true;
            return false;
          });
          if (!ok) return false;
        }
        return true;
      });
      return match ? (attachGroup(match) as any) : null;
    }) as any);

    vi.spyOn(prisma.accountLedger, 'findUnique').mockImplementation((async (args: any) => {
      const match = ledgers.find((l) => l.id === args?.where?.id);
      return match ? (attachGroup(match) as any) : null;
    }) as any);

    const nextUuid = () => {
      seq += 1;
      return `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
    };

    vi.spyOn(prisma.accountLedger, 'create').mockImplementation((async ({ data }: any) => {
      const dup = ledgers.find(
        (l) =>
          l.companyId === data.companyId &&
          ((data.employeeId && l.employeeId === data.employeeId) ||
            (data.code && l.code === data.code) ||
            l.name === data.name)
      );
      if (dup) {
        const err: any = new Error('Unique constraint failed on AccountLedger');
        err.code = 'P2002';
        err.meta = { target: ['companyId', 'code'] };
        throw err;
      }
      const row: MockLedgerRow = {
        id: nextUuid(),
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
        isSystem: data.isSystem ?? false,
      };
      ledgers.push(row);
      return attachGroup(row) as any;
    }) as any);

    vi.spyOn(prisma.accountLedger, 'updateMany').mockImplementation((async (args: any) => {
      const matched = ledgers.filter((l) => {
        if (args?.where?.id && l.id !== args.where.id) return false;
        if (args?.where?.companyId && l.companyId !== args.where.companyId) return false;
        return true;
      });
      for (const l of matched) {
        Object.assign(l, args.data);
      }
      return { count: matched.length } as any;
    }) as any);

    const buildEmpWithIncludes = (emp: MockEmployeeRow) => {
      const linkedLedger = emp.ledgerId ? ledgers.find((l) => l.id === emp.ledgerId) ?? null : null;
      const revs = salaryRevisions.filter((r) => r.employeeId === emp.id);
      return {
        ...emp,
        department: null,
        designation: null,
        shift: null,
        user: null,
        ledger: linkedLedger ? attachGroup(linkedLedger) : null,
        salaryRevisions: revs.slice(0, 1).map((r) => ({ fixedSalary: r.fixedSalary })),
        _count: { salaryRevisions: revs.length },
      };
    };

    vi.spyOn(prisma.employee, 'findUnique').mockImplementation((async (args: any) => {
      const where = args?.where ?? {};
      let found: MockEmployeeRow | undefined;
      if (where.id) {
        found = employees.find((e) => e.id === where.id);
      } else if (where.companyId_employeeCode) {
        found = employees.find(
          (e) =>
            e.companyId === where.companyId_employeeCode.companyId &&
            e.employeeCode === where.companyId_employeeCode.employeeCode
        );
      }
      if (!found) return null;
      return args?.include ? (buildEmpWithIncludes(found) as any) : (found as any);
    }) as any);

    vi.spyOn(prisma.employee, 'create').mockImplementation((async ({ data }: any) => {
      const dup = employees.find(
        (e) => e.companyId === data.companyId && e.employeeCode === data.employeeCode
      );
      if (dup) {
        const err: any = new Error('Unique constraint failed on Employee');
        err.code = 'P2002';
        err.meta = { target: ['companyId', 'employeeCode'] };
        throw err;
      }
      const row: MockEmployeeRow = {
        id: nextUuid(),
        companyId: data.companyId,
        employeeCode: data.employeeCode,
        fullName: data.fullName,
        email: data.email ?? null,
        phone: data.phone ?? null,
        address: data.address ?? null,
        photoUrl: data.photoUrl ?? null,
        dateOfBirth: data.dateOfBirth ?? null,
        dateOfJoining: data.dateOfJoining,
        departmentId: data.departmentId ?? null,
        designationId: data.designationId ?? null,
        shiftId: data.shiftId ?? null,
        dailyWorkingHours: data.dailyWorkingHours ?? null,
        monthlyLeaveAllowance: data.monthlyLeaveAllowance ?? null,
        employmentType: data.employmentType ?? 'FULL_TIME',
        status: data.status ?? 'ACTIVE',
        notes: data.notes ?? null,
        biometricDeviceId: data.biometricDeviceId ?? null,
        userId: null,
        ledgerId: null,
        createdAt: new Date('2026-10-01T00:00:00.000Z'),
        updatedAt: new Date('2026-10-01T00:00:00.000Z'),
      };
      employees.push(row);
      return row as any;
    }) as any);

    vi.spyOn(prisma.employee, 'updateMany').mockImplementation((async (args: any) => {
      const matched = employees.filter((e) => {
        if (args?.where?.id && e.id !== args.where.id) return false;
        if (args?.where?.companyId && e.companyId !== args.where.companyId) return false;
        if (args?.where?.ledgerId === null && e.ledgerId !== null) return false;
        return true;
      });
      for (const emp of matched) {
        if (args?.data?.ledgerId !== undefined) emp.ledgerId = args.data.ledgerId;
      }
      return { count: matched.length } as any;
    }) as any);

    vi.spyOn(prisma.employee, 'update').mockImplementation((async (args: any) => {
      const emp = employees.find((e) => e.id === args?.where?.id);
      if (!emp) throw new Error('Employee not found');
      Object.assign(emp, args.data);
      return emp as any;
    }) as any);

    vi.spyOn(prisma.employee, 'findFirst').mockImplementation((async (args: any) => {
      const where = args?.where ?? {};
      return (
        employees.find((e) => {
          if (where.companyId && e.companyId !== where.companyId) return false;
          if (where.ledgerId && e.ledgerId !== where.ledgerId) return false;
          if (where.id?.not && e.id === where.id.not) return false;
          return true;
        }) ?? null
      ) as any;
    }) as any);

    vi.spyOn(prisma.expenseClaim, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.payslip, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.paymentVoucher, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.companyBankAccount, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.customer, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.journalLine, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.customerReceipt, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.invoiceLine, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.expenseClaimLine, 'findFirst').mockResolvedValue(null);

    vi.spyOn(prisma.salaryRevision, 'create').mockImplementation((async ({ data }: any) => {
      const rec = { id: `sal-${++seq}`, ...data };
      salaryRevisions.push(rec);
      return rec as any;
    }) as any);

    vi.spyOn(prisma.companySettingsChangeRequest, 'create').mockImplementation((async ({ data }: any) => {
      const rec = {
        id: nextUuid(),
        ...data,
        status: 'PENDING',
        rejectionReason: null,
        reviewedById: null,
        reviewedAt: null,
        appliedAt: null,
        createdAt: new Date('2026-10-01T00:00:00.000Z'),
        updatedAt: new Date('2026-10-01T00:00:00.000Z'),
        requestedBy: { fullName: adminA.fullName, email: adminA.email },
        reviewedBy: null,
      };
      changeRequests.push(rec);
      return rec as any;
    }) as any);

    vi.spyOn(prisma.companySettingsChangeRequest, 'findMany').mockImplementation((async (args: any) => {
      return changeRequests.filter((r) => {
        if (args?.where?.companyId && r.companyId !== args.where.companyId) return false;
        if (args?.where?.status && r.status !== args.where.status) return false;
        return true;
      }) as any;
    }) as any);

    vi.spyOn(prisma.companySettingsChangeRequest, 'findUnique').mockImplementation((async (args: any) => {
      return (changeRequests.find((r) => r.id === args?.where?.id) ?? null) as any;
    }) as any);

    vi.spyOn(prisma.companySettingsChangeRequest, 'findFirst').mockImplementation((async (args: any) => {
      return (
        changeRequests.find((r) => {
          if (args?.where?.id && r.id !== args.where.id) return false;
          if (args?.where?.companyId && r.companyId !== args.where.companyId) return false;
          if (args?.where?.status && r.status !== args.where.status) return false;
          return true;
        }) ?? null
      );
    }) as any);

    vi.spyOn(prisma.companySettingsChangeRequest, 'update').mockImplementation((async (args: any) => {
      const where = args?.where ?? {};
      const rec = changeRequests.find(
        (r) =>
          r.id === where.id &&
          (!where.companyId || r.companyId === where.companyId) &&
          (!where.status || r.status === where.status)
      );
      if (!rec) {
        const err: any = new Error('Record to update not found.');
        err.code = 'P2025';
        throw err;
      }
      Object.assign(rec, args.data, {
        reviewedBy: { fullName: superAdminA.fullName },
        reviewedAt: args.data?.reviewedAt ?? new Date('2026-10-01T01:00:00.000Z'),
      });
      return rec as any;
    }) as any);

    vi.spyOn(prisma.companySettingsChangeRequest, 'updateMany').mockImplementation((async (args: any) => {
      const matched = changeRequests.filter(
        (r) =>
          (!args?.where?.id || r.id === args.where.id) &&
          (!args?.where?.companyId || r.companyId === args.where.companyId) &&
          (!args?.where?.status || r.status === args.where.status)
      );
      for (const r of matched) {
        Object.assign(r, args.data);
      }
      return { count: matched.length } as any;
    }) as any);
  });

  // ---------------------------------------------------------------------------
  // 1. Core Automatic Creation Invariants
  // ---------------------------------------------------------------------------
  describe('1. Automatic Employee Main Ledger Creation on Registration', () => {
    it('creates exactly one LIABILITY / EMPLOYEE_PAYABLE / 0.0000 ledger linked both ways, uses company currency, and writes zero journal entries', async () => {
      const created = await EmployeeService.createEmployee(
        adminA,
        {
          employeeCode: '1001',
          fullName: 'Aarav Sharma',
          dateOfJoining: '2026-04-01',
          initialSalary: '5500.00',
          monthlyLeaveAllowance: 4,
        },
        'corr-auto-1'
      );

      expect(employees).toHaveLength(1);
      expect(ledgers).toHaveLength(1);

      const ledger = ledgers[0];
      expect(ledger.companyId).toBe(companyA);
      expect(ledger.employeeId).toBe(created.id);
      expect(created.ledgerId).toBe(ledger.id);
      expect(ledger.code).toBe('EMP-1001');
      expect(ledger.name).toBe('Aarav Sharma (1001)');
      expect(ledger.paymentClassification).toBe('EMPLOYEE_PAYABLE');
      expect(new Decimal(ledger.openingBalance).equals(new Decimal(0))).toBe(true);
      expect(ledger.openingBalanceType).toBe('CREDIT');
      expect(ledger.isActive).toBe(true);
      expect(ledger.currency).toBe('AED');

      // Group must be 2100 Employees & Payroll (LIABILITY)
      const ledgerGroup = groups.find((g) => g.id === ledger.groupId);
      expect(ledgerGroup?.code).toBe('2100');
      expect(ledgerGroup?.name).toBe('Employees & Payroll');
      expect(ledgerGroup?.rootType).toBe('LIABILITY');

      // Zero JournalEntry or JournalLine rows created
      expect(journalCreateServiceSpy).not.toHaveBeenCalled();
      expect(journalEntryCreateSpy).not.toHaveBeenCalled();
      expect(journalLineCreateSpy).not.toHaveBeenCalled();

      // Preserves initial salary and work policy hooks
      expect(salaryRevisions).toHaveLength(1);
      expect(WorkPolicyService.createInitialRevisionTx).toHaveBeenCalledTimes(1);

      // Atomic transactional audit logs for both EMPLOYEE_MAIN_LEDGER_CREATED and EMPLOYEE_CREATE
      const ledgerAuditCall = auditLogSpy.mock.calls.find(
        (c) => c[0]?.action === 'EMPLOYEE_MAIN_LEDGER_CREATED'
      );
      expect(ledgerAuditCall).toBeTruthy();
      expect(ledgerAuditCall?.[0]?.companyId).toBe(companyA);
      expect(ledgerAuditCall?.[0]?.entity).toBe('AccountLedger');
      expect(ledgerAuditCall?.[0]?.entityId).toBe(ledger.id);
      expect(ledgerAuditCall?.[1]).toBe(prisma); // passed txClient

      const empAuditCall = auditLogSpy.mock.calls.find(
        (c) => c[0]?.action === 'EMPLOYEE_CREATE'
      );
      expect(empAuditCall).toBeTruthy();
      expect(empAuditCall?.[0]?.details?.ledgerId).toBe(ledger.id);
      expect(empAuditCall?.[1]).toBe(prisma);
    });

    it('uses configured DEFAULT_EMPLOYEE_LEDGER_GROUP_ID when set to a valid company LIABILITY group', async () => {
      const customGroup: MockGroupRow = {
        id: 'grp-custom-staff',
        companyId: companyA,
        code: '2150',
        name: 'Staff Payable Ledgers',
        rootType: 'LIABILITY',
        isSystem: false,
      };
      groups.push(customGroup);
      settings.set(settingKey(companyA, DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY), customGroup.id);

      const created = await EmployeeService.createEmployee(adminA, {
        employeeCode: '2001',
        fullName: 'Meera Nair',
        dateOfJoining: '2026-04-01',
      });

      expect(ledgers).toHaveLength(1);
      expect(ledgers[0].groupId).toBe(customGroup.id);
      expect(created.ledgerId).toBe(ledgers[0].id);
    });

    it('fails closed (400) and rolls back employee when configured DEFAULT_EMPLOYEE_LEDGER_GROUP_ID is non-LIABILITY (no silent fallback)', async () => {
      const assetGroup = groups.find((g) => g.companyId === companyA && g.rootType === 'ASSET')!;
      settings.set(settingKey(companyA, DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY), assetGroup.id);

      await expect(
        EmployeeService.createEmployee(adminA, {
          employeeCode: '2002',
          fullName: 'Asset Misconfig',
          dateOfJoining: '2026-04-01',
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'INVALID_DEFAULT_EMPLOYEE_LEDGER_GROUP',
      });

      // Entire transaction rolled back — zero orphaned employee or ledger
      expect(employees).toHaveLength(0);
      expect(ledgers).toHaveLength(0);
    });

    it('fails closed (400) when configured DEFAULT_EMPLOYEE_LEDGER_GROUP_ID belongs to another company or is missing', async () => {
      const companyBLiability = groups.find(
        (g) => g.companyId === companyB && g.code === '2100'
      )!;
      settings.set(settingKey(companyA, DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY), companyBLiability.id);

      await expect(
        EmployeeService.createEmployee(adminA, {
          employeeCode: '2003',
          fullName: 'Cross Tenant Group',
          dateOfJoining: '2026-04-01',
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'INVALID_DEFAULT_EMPLOYEE_LEDGER_GROUP',
      });
      expect(employees).toHaveLength(0);
      expect(ledgers).toHaveLength(0);

      settings.set(settingKey(companyA, DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY), 'non-existent-group');
      await expect(
        EmployeeService.createEmployee(adminA, {
          employeeCode: '2004',
          fullName: 'Deleted Group',
          dateOfJoining: '2026-04-01',
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'INVALID_DEFAULT_EMPLOYEE_LEDGER_GROUP',
      });
      expect(employees).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------
  // 2. Option A Fallback & Fresh Company Initialization
  // ---------------------------------------------------------------------------
  describe('2. Option A Safe Default Group Fallback', () => {
    it('initializes standard COA groups via CoaService.ensureDefaultGroupsTx on a fresh company with 0 groups and selects 2100 Employees & Payroll', async () => {
      // Remove all groups for companyA to simulate fresh company
      groups = groups.filter((g) => g.companyId !== companyA);
      const ensureSpy = vi.spyOn(CoaService, 'ensureDefaultGroupsTx');

      const created = await EmployeeService.createEmployee(adminA, {
        employeeCode: '3001',
        fullName: 'Fresh Tenant Employee',
        dateOfJoining: '2026-05-01',
      });

      expect(ensureSpy).toHaveBeenCalledTimes(1);
      expect(ledgers).toHaveLength(1);
      const selectedGroup = groups.find((g) => g.id === ledgers[0].groupId);
      expect(selectedGroup?.companyId).toBe(companyA);
      expect(selectedGroup?.code).toBe('2100');
      expect(selectedGroup?.name).toBe('Employees & Payroll');
      expect(selectedGroup?.rootType).toBe('LIABILITY');
      expect(created.ledgerId).toBe(ledgers[0].id);
    });

    it('fails closed (400 MISSING_LIABILITY_GROUP) when company has groups but no eligible Employee/Payroll LIABILITY group (e.g. only Tax/Loan/generic Liabilities)', async () => {
      groups = [
        { id: 'g-tax', companyId: companyA, code: '2200', name: 'Tax & Statutory Liabilities', rootType: 'LIABILITY', isSystem: true },
        { id: 'g-loan', companyId: companyA, code: '2300', name: 'Bank Loans', rootType: 'LIABILITY', isSystem: false },
        { id: 'g-gen', companyId: companyA, code: '2000', name: 'Liabilities', rootType: 'LIABILITY', isSystem: true },
      ];

      await expect(
        EmployeeService.createEmployee(adminA, {
          employeeCode: '3002',
          fullName: 'No Eligible Group',
          dateOfJoining: '2026-05-01',
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'MISSING_LIABILITY_GROUP',
      });

      expect(employees).toHaveLength(0);
      expect(ledgers).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------
  // 3. Atomicity, Collisions (Fail-Closed), Length Validation & P2002
  // ---------------------------------------------------------------------------
  describe('3. Atomicity, Fail-Closed Collisions & Validation', () => {
    it('rolls back employee creation atomically if AccountLedger creation throws unexpectedly', async () => {
      vi.spyOn(prisma.accountLedger, 'create').mockRejectedValueOnce(
        new Error('Simulated DB write failure during ledger creation')
      );

      await expect(
        EmployeeService.createEmployee(adminA, {
          employeeCode: '4001',
          fullName: 'Rollback Target',
          dateOfJoining: '2026-05-01',
        })
      ).rejects.toThrow(/Simulated DB write failure/);

      // Employee must NOT exist in store after rollback
      expect(employees).toHaveLength(0);
      expect(ledgers).toHaveLength(0);
    });

    it('fails closed with 409 EMPLOYEE_LEDGER_CODE_CONFLICT when an unrelated ledger already uses EMP-<code> (never overwrites, steals, or suffixes)', async () => {
      ledgers.push({
        id: 'unrelated-ledger-code',
        companyId: companyA,
        groupId: `grp-${companyA}-2000`,
        code: 'EMP-5001',
        name: 'Legacy External Ledger',
        employeeId: null,
        paymentClassification: null,
        openingBalance: 0,
        openingBalanceType: 'CREDIT',
        currency: 'AED',
        isActive: true,
        isSystem: false,
      });

      await expect(
        EmployeeService.createEmployee(adminA, {
          employeeCode: '5001',
          fullName: 'Collision Code Employee',
          dateOfJoining: '2026-05-01',
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'EMPLOYEE_LEDGER_CODE_CONFLICT',
      });

      // Unrelated ledger untouched, no new ledger created, employee rolled back
      expect(employees).toHaveLength(0);
      expect(ledgers).toHaveLength(1);
      expect(ledgers[0].id).toBe('unrelated-ledger-code');
      expect(ledgers[0].employeeId).toBeNull();
      expect(ledgers[0].name).toBe('Legacy External Ledger');
    });

    it('fails closed with 409 EMPLOYEE_LEDGER_NAME_CONFLICT when an unrelated ledger already uses <fullName> (<code>)', async () => {
      ledgers.push({
        id: 'unrelated-ledger-name',
        companyId: companyA,
        groupId: `grp-${companyA}-2000`,
        code: 'OTHER-99',
        name: 'Priya Menon (5002)',
        employeeId: null,
        paymentClassification: null,
        openingBalance: 0,
        openingBalanceType: 'CREDIT',
        currency: 'AED',
        isActive: true,
        isSystem: false,
      });

      await expect(
        EmployeeService.createEmployee(adminA, {
          employeeCode: '5002',
          fullName: 'Priya Menon',
          dateOfJoining: '2026-05-01',
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'EMPLOYEE_LEDGER_NAME_CONFLICT',
      });

      expect(employees).toHaveLength(0);
      expect(ledgers).toHaveLength(1);
      expect(ledgers[0].employeeId).toBeNull();
    });

    it('rejects duplicate employeeCode cleanly with 409 without creating a duplicate ledger', async () => {
      await EmployeeService.createEmployee(adminA, {
        employeeCode: 'DUP-1',
        fullName: 'First User',
        dateOfJoining: '2026-05-01',
      });
      expect(employees).toHaveLength(1);
      expect(ledgers).toHaveLength(1);

      await expect(
        EmployeeService.createEmployee(adminA, {
          employeeCode: 'DUP-1',
          fullName: 'Second User',
          dateOfJoining: '2026-05-01',
        })
      ).rejects.toMatchObject({ statusCode: 409 });

      expect(employees).toHaveLength(1);
      expect(ledgers).toHaveLength(1);
    });

    it('fails closed (400) if generated ledger code > 32 chars or ledger name > 128 chars', async () => {
      await expect(
        EmployeeService.createEmployee(adminA, {
          employeeCode: 'A'.repeat(29), // EMP- + 29 = 33 chars > 32
          fullName: 'Long Code',
          dateOfJoining: '2026-05-01',
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'EMPLOYEE_LEDGER_CODE_TOO_LONG',
      });

      await expect(
        EmployeeService.createEmployee(adminA, {
          employeeCode: 'E1',
          fullName: 'B'.repeat(125), // 125 + ' (E1)' = 130 > 128
          dateOfJoining: '2026-05-01',
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'EMPLOYEE_LEDGER_NAME_TOO_LONG',
      });

      expect(employees).toHaveLength(0);
      expect(ledgers).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------
  // 4. Default Employee Ledger Group Configuration API & Maker-Checker Governance
  // ---------------------------------------------------------------------------
  describe('4. Default Employee Ledger Group Configuration API & Governance', () => {
    it('GET /api/company/employee-ledger-group returns only company LIABILITY groups and active fallback source', async () => {
      authenticateAs(adminA);

      const res = await request(app)
        .get('/api/company/employee-ledger-group')
        .set('Authorization', 'Bearer valid-token');

      expect(res.status).toBe(200);
      expect(res.body.effectiveSource).toBe('DEFAULT_FALLBACK');
      expect(res.body.effectiveGroup?.id).toBe(`grp-${companyA}-2100`);
      expect(res.body.eligibleGroups.length).toBeGreaterThan(0);
      // Every returned group must be companyA & LIABILITY
      for (const grp of res.body.eligibleGroups) {
        expect(grp.rootType).toBe('LIABILITY');
        expect(grp.id.startsWith(`grp-${companyA}-`)).toBe(true);
      }
      // Must NOT include ASSET/EXPENSE/INCOME/EQUITY or companyB groups
      expect(
        res.body.eligibleGroups.some((g: any) => g.rootType !== 'LIABILITY')
      ).toBe(false);
    });

    it('PUT /api/company/employee-ledger-group applies immediately for SUPER_ADMIN with atomic audit', async () => {
      authenticateAs(superAdminA);
      const customLiability: MockGroupRow = {
        id: 'grp-custom-liab-a',
        companyId: companyA,
        code: '2199',
        name: 'Executive Payroll Payable',
        rootType: 'LIABILITY',
        isSystem: false,
      };
      groups.push(customLiability);

      const res = await request(app)
        .put('/api/company/employee-ledger-group')
        .set('Authorization', 'Bearer valid-token')
        .send({ groupId: customLiability.id, reason: 'Standardize employee ledgers' });

      expect(res.status).toBe(200);
      expect(res.body.pendingApproval).toBe(false);
      expect(res.body.configuredGroupId).toBe(customLiability.id);
      expect(res.body.effectiveSource).toBe('EXPLICIT_SETTING');
      expect(settings.get(settingKey(companyA, DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY))).toBe(
        customLiability.id
      );

      const auditCall = auditLogSpy.mock.calls.find(
        (c) => c[0]?.action === 'DEFAULT_EMPLOYEE_LEDGER_GROUP_UPDATED'
      );
      expect(auditCall).toBeTruthy();
      expect(auditCall?.[1]).toBe(prisma);
    });

    it('PUT /api/company/employee-ledger-group submits PENDING Maker-Checker request for ADMIN and applies upon SUPER_ADMIN approval', async () => {
      authenticateAs(adminA);
      const customLiability: MockGroupRow = {
        id: 'grp-mc-liab-a',
        companyId: companyA,
        code: '2180',
        name: 'Contractor & Staff Payables',
        rootType: 'LIABILITY',
        isSystem: false,
      };
      groups.push(customLiability);

      const res = await request(app)
        .put('/api/company/employee-ledger-group')
        .set('Authorization', 'Bearer valid-token')
        .send({ groupId: customLiability.id, reason: 'Route employee ledgers to 2180' });

      expect(res.status).toBe(202);
      expect(res.body.pendingApproval).toBe(true);
      expect(res.body.changeRequest.payload?.type).toBe('DEFAULT_EMPLOYEE_LEDGER_GROUP');
      // Setting not applied yet
      expect(settings.get(settingKey(companyA, DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY))).toBeUndefined();

      // SUPER_ADMIN approves the request
      const approval = await CompanyService.approveChangeRequest(
        superAdminA,
        res.body.changeRequest.id,
        'corr-approve-1'
      );

      expect(approval.request.status).toBe('APPROVED');
      expect(settings.get(settingKey(companyA, DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY))).toBe(
        customLiability.id
      );
      expect(
        auditLogSpy.mock.calls.some(
          (c) => c[0]?.action === 'DEFAULT_EMPLOYEE_LEDGER_GROUP_UPDATED'
        )
      ).toBe(true);
    });

    it('rejects non-LIABILITY and cross-company groups with 400 and blocks EMPLOYEE role with 403', async () => {
      authenticateAs(superAdminA);
      const assetGroupA = groups.find((g) => g.companyId === companyA && g.rootType === 'ASSET')!;
      const liabGroupB = groups.find((g) => g.companyId === companyB && g.code === '2100')!;

      const resAsset = await request(app)
        .put('/api/company/employee-ledger-group')
        .set('Authorization', 'Bearer valid-token')
        .send({ groupId: assetGroupA.id });
      expect(resAsset.status).toBe(400);

      const resCrossTenant = await request(app)
        .put('/api/company/employee-ledger-group')
        .set('Authorization', 'Bearer valid-token')
        .send({ groupId: liabGroupB.id });
      expect(resCrossTenant.status).toBe(400);

      // EMPLOYEE role blocked with 403
      authenticateAs(employeeA);
      const resEmpGet = await request(app)
        .get('/api/company/employee-ledger-group')
        .set('Authorization', 'Bearer valid-token');
      expect(resEmpGet.status).toBe(403);

      const resEmpPut = await request(app)
        .put('/api/company/employee-ledger-group')
        .set('Authorization', 'Bearer valid-token')
        .send({ groupId: `grp-${companyA}-2100` });
      expect(resEmpPut.status).toBe(403);

      // Service-level RBAC check directly
      await expect(
        CompanyService.updateDefaultEmployeeLedgerGroup(employeeA, { groupId: `grp-${companyA}-2100` })
      ).rejects.toMatchObject({ statusCode: 403 });
    });
  });

  // ---------------------------------------------------------------------------
  // 5. Manual linkEmployeeLedger Compatibility & Second-Ledger Protection
  // ---------------------------------------------------------------------------
  describe('5. Manual linkEmployeeLedger Compatibility', () => {
    it('rejects creating a second ledger for an already-linked employee with 409 EMPLOYEE_ALREADY_HAS_LEDGER', async () => {
      const created = await EmployeeService.createEmployee(adminA, {
        employeeCode: '6001',
        fullName: 'Single Ledger Enforced',
        dateOfJoining: '2026-05-01',
      });
      expect(ledgers).toHaveLength(1);

      await expect(
        EmployeeService.linkEmployeeLedger(adminA, created.id, { createLedger: true })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'EMPLOYEE_ALREADY_HAS_LEDGER',
      });
      expect(ledgers).toHaveLength(1);
    });

    it('uses configured DEFAULT_EMPLOYEE_LEDGER_GROUP_ID when linkEmployeeLedger is called with createLedger: true and no explicit groupId', async () => {
      const customGroup: MockGroupRow = {
        id: 'grp-manual-default',
        companyId: companyA,
        code: '2160',
        name: 'Contract Employees Payable',
        rootType: 'LIABILITY',
        isSystem: false,
      };
      groups.push(customGroup);
      settings.set(settingKey(companyA, DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY), customGroup.id);

      const legacyEmpId = '30000000-0000-4000-8000-000000000099';
      employees.push({
        id: legacyEmpId,
        companyId: companyA,
        employeeCode: 'LEG-99',
        fullName: 'Legacy Unlinked',
        email: null,
        phone: null,
        address: null,
        photoUrl: null,
        dateOfBirth: null,
        dateOfJoining: new Date('2026-01-01T00:00:00.000Z'),
        departmentId: null,
        designationId: null,
        shiftId: null,
        dailyWorkingHours: 8,
        monthlyLeaveAllowance: 4,
        employmentType: 'FULL_TIME',
        status: 'ACTIVE',
        notes: null,
        biometricDeviceId: null,
        userId: null,
        ledgerId: null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      });

      const linked = await EmployeeService.linkEmployeeLedger(adminA, legacyEmpId, {
        createLedger: true,
      });

      expect(linked.ledgerId).toBeTruthy();
      expect(ledgers).toHaveLength(1);
      expect(ledgers[0].groupId).toBe(customGroup.id);
      expect(ledgers[0].code).toBe('EMP-LEG-99');
      expect(ledgers[0].paymentClassification).toBe('EMPLOYEE_PAYABLE');
    });
  });

  // ---------------------------------------------------------------------------
  // 6. Batch 2 Gap-Closure Regressions (H-1, M-1, M-2, M-3, M-7, M-8, L-1, L-3, L-5)
  // ---------------------------------------------------------------------------
  describe('6. Batch 2 Gap-Closure Regressions', () => {
    it('H-1: prevents concurrent double-approval and approve/reject races via atomic PENDING claim', async () => {
      const customLiability: MockGroupRow = {
        id: 'grp-race-2170',
        companyId: companyA,
        code: '2170',
        name: 'Operations Payroll Payable',
        rootType: 'LIABILITY',
        isSystem: false,
      };
      groups.push(customLiability);

      const submitted = await CompanyService.updateDefaultEmployeeLedgerGroup(adminA, {
        groupId: customLiability.id,
        reason: 'Route operations staff ledgers',
      });
      const reqId = submitted.changeRequest!.id;

      // Simulate concurrent double-approval race
      const [r1, r2] = await Promise.allSettled([
        CompanyService.approveChangeRequest(superAdminA, reqId, 'corr-race-1'),
        CompanyService.approveChangeRequest(superAdminA, reqId, 'corr-race-2'),
      ]);

      const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
      const rejected = [r1, r2].filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toMatchObject({
        statusCode: 409,
        code: 'CHANGE_REQUEST_ALREADY_PROCESSED',
      });

      // Audit event emitted exactly once for the winning approval, inside tx
      const groupUpdatedAudits = auditLogSpy.mock.calls.filter(
        (c) => c[0]?.action === 'DEFAULT_EMPLOYEE_LEDGER_GROUP_UPDATED'
      );
      expect(groupUpdatedAudits).toHaveLength(1);
      expect(groupUpdatedAudits[0][1]).toBe(prisma);

      const approvedAudits = auditLogSpy.mock.calls.filter(
        (c) => c[0]?.action === 'COMPANY_SETTINGS_CHANGE_APPROVED'
      );
      expect(approvedAudits).toHaveLength(1);
      expect(approvedAudits[0][1]).toBe(prisma);

      // Rejecting an already-approved request must fail with 409
      await expect(
        CompanyService.rejectChangeRequest(superAdminA, reqId, 'Too late')
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'CHANGE_REQUEST_ALREADY_PROCESSED',
      });
    });

    it('H-1 & M-8: rejects approving a rejected request, rejects re-rejecting, and fails closed if target group became non-LIABILITY before approval', async () => {
      const tempGroup: MockGroupRow = {
        id: 'grp-reval-2185',
        companyId: companyA,
        code: '2185',
        name: 'Temporary Staff Payable',
        rootType: 'LIABILITY',
        isSystem: false,
      };
      groups.push(tempGroup);

      const submitted = await CompanyService.updateDefaultEmployeeLedgerGroup(adminA, {
        groupId: tempGroup.id,
        reason: 'Pending change',
      });
      const reqId = submitted.changeRequest!.id;

      // Mutate group to ASSET before approval -> approveChangeRequest re-validates inside tx and fails closed
      tempGroup.rootType = 'ASSET';
      await expect(
        CompanyService.approveChangeRequest(superAdminA, reqId)
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'INVALID_DEFAULT_EMPLOYEE_LEDGER_GROUP',
      });
      expect(changeRequests.find((r) => r.id === reqId)?.status).toBe('PENDING');
      expect(settings.get(settingKey(companyA, DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY))).toBeUndefined();

      // Reject the pending request -> status becomes REJECTED and setting stays unset
      const rejected = await CompanyService.rejectChangeRequest(superAdminA, reqId, 'Invalid group');
      expect(rejected.status).toBe('REJECTED');

      // Re-rejecting or approving the rejected request fails with 409
      await expect(
        CompanyService.rejectChangeRequest(superAdminA, reqId, 'Duplicate reject')
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'CHANGE_REQUEST_ALREADY_PROCESSED',
      });
      await expect(
        CompanyService.approveChangeRequest(superAdminA, reqId)
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'CHANGE_REQUEST_ALREADY_PROCESSED',
      });
    });

    it('M-1: retries transient PostgreSQL serialization failure in createEmployee without creating duplicate employees, ledgers, or journals', async () => {
      const serializationErr: any = new Error('could not serialize access due to concurrent update');
      serializationErr.code = 'P2034';

      const originalCreate = (prisma.accountLedger.create as any).getMockImplementation();
      let attempts = 0;
      vi.spyOn(prisma.accountLedger, 'create').mockImplementation((async (args: any) => {
        attempts += 1;
        if (attempts === 1) {
          throw serializationErr;
        }
        return originalCreate(args);
      }) as any);

      const created = await EmployeeService.createEmployee(adminA, {
        employeeCode: 'RETRY-1',
        fullName: 'Retry Safe Employee',
        dateOfJoining: '2026-06-01',
      });

      expect(attempts).toBe(2);
      expect(employees).toHaveLength(1);
      expect(ledgers).toHaveLength(1);
      expect(created.ledgerId).toBe(ledgers[0].id);
      expect(journalEntryCreateSpy).not.toHaveBeenCalled();
      expect(journalLineCreateSpy).not.toHaveBeenCalled();

      // Exhausted retries map to 409 CONCURRENT_TRANSACTION_CONFLICT with clean rollback
      vi.spyOn(prisma.accountLedger, 'create').mockRejectedValue(serializationErr);
      await expect(
        EmployeeService.createEmployee(adminA, {
          employeeCode: 'RETRY-FAIL',
          fullName: 'Exhausted Retry Employee',
          dateOfJoining: '2026-06-01',
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'CONCURRENT_TRANSACTION_CONFLICT',
      });
      expect(employees).toHaveLength(1);
      expect(ledgers).toHaveLength(1);
    });

    it('M-2: CompanyService.getBaseCurrency returns valid currency, defaults to USD only when empty, and never swallows txClient query errors', async () => {
      // Valid currency
      const validTx = {
        company: {
          findUnique: vi.fn().mockResolvedValue({ currency: ' inr ' }),
        },
      };
      expect(await CompanyService.getBaseCurrency(companyA, validTx)).toBe('INR');

      // Genuinely absent/empty currency defaults to USD
      const emptyTx = {
        company: {
          findUnique: vi.fn().mockResolvedValue({ currency: '   ' }),
        },
      };
      expect(await CompanyService.getBaseCurrency(companyA, emptyTx)).toBe('USD');

      // Transaction query failure MUST propagate (never silently return USD on aborted tx)
      const abortedTx = {
        company: {
          findUnique: vi.fn().mockRejectedValue(
            Object.assign(new Error('current transaction is aborted'), { code: '25P02' })
          ),
        },
      };
      await expect(CompanyService.getBaseCurrency(companyA, abortedTx)).rejects.toThrow(
        /current transaction is aborted/
      );
    });

    it('M-3 & M-7: executes real AuditService.log and rolls back employee + ledger, change request, approval, and rejection on prisma.auditLog.create failure', async () => {
      // Restore the default stub so the REAL AuditService.log(..., tx) runs against prisma.auditLog.create
      auditLogSpy.mockRestore();
      const auditCreateSpy = vi.spyOn(prisma.auditLog, 'create');

      // 1. Registration audit failure rolls back BOTH employee and ledger
      auditCreateSpy.mockRejectedValueOnce(new Error('Audit DB write failure during registration'));
      await expect(
        EmployeeService.createEmployee(adminA, {
          employeeCode: 'AUD-ROLL-1',
          fullName: 'Audit Rollback Employee',
          dateOfJoining: '2026-06-01',
        })
      ).rejects.toThrow(/Audit DB write failure during registration/);
      expect(employees).toHaveLength(0);
      expect(ledgers).toHaveLength(0);

      // 2. ADMIN Maker-Checker request audit failure rolls back pending change request
      const customLiability: MockGroupRow = {
        id: 'grp-aud-2190',
        companyId: companyA,
        code: '2190',
        name: 'Audit Test Staff Payable',
        rootType: 'LIABILITY',
        isSystem: false,
      };
      groups.push(customLiability);

      auditCreateSpy.mockRejectedValueOnce(new Error('Audit DB write failure during change request'));
      await expect(
        CompanyService.updateDefaultEmployeeLedgerGroup(adminA, {
          groupId: customLiability.id,
          reason: 'Should roll back on audit failure',
        })
      ).rejects.toThrow(/Audit DB write failure during change request/);
      expect(changeRequests).toHaveLength(0);

      // 3. Approval audit failure (COMPANY_SETTINGS_CHANGE_APPROVED) rolls back BOTH setting & APPROVED status
      auditCreateSpy.mockResolvedValueOnce({ id: 'aud-req-1' } as any);
      const createdReq = await CompanyService.updateDefaultEmployeeLedgerGroup(adminA, {
        groupId: customLiability.id,
        reason: 'Approval audit rollback test',
      });
      const reqId = createdReq.changeRequest!.id;
      auditCreateSpy.mockResolvedValueOnce({ id: 'aud-grp-1' } as any); // DEFAULT_EMPLOYEE_LEDGER_GROUP_UPDATED succeeds
      auditCreateSpy.mockRejectedValueOnce(new Error('Audit DB write failure on approval')); // COMPANY_SETTINGS_CHANGE_APPROVED throws

      await expect(
        CompanyService.approveChangeRequest(superAdminA, reqId)
      ).rejects.toThrow(/Audit DB write failure on approval/);

      expect(changeRequests.find((r) => r.id === reqId)?.status).toBe('PENDING');
      expect(
        settings.get(settingKey(companyA, DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY))
      ).toBeUndefined();

      // 4. Rejection audit failure rolls back REJECTED status to PENDING
      auditCreateSpy.mockRejectedValueOnce(new Error('Audit DB write failure on rejection'));
      await expect(
        CompanyService.rejectChangeRequest(superAdminA, reqId, 'Audit fail rollback')
      ).rejects.toThrow(/Audit DB write failure on rejection/);
      expect(changeRequests.find((r) => r.id === reqId)?.status).toBe('PENDING');
      expect(auditCreateSpy).toHaveBeenCalledTimes(6);
    });

    it('M-8 & L-3: pending ADMIN request does not affect createEmployee before approval, persists reason, deduplicates pending requests, and supports { groupId: null } reset', async () => {
      const customLiability: MockGroupRow = {
        id: 'grp-pending-2195',
        companyId: companyA,
        code: '2195',
        name: 'Pending Custom Staff Group',
        rootType: 'LIABILITY',
        isSystem: false,
      };
      groups.push(customLiability);

      // ADMIN submits pending request with reason (with extra whitespace)
      const pendingRes = await CompanyService.updateDefaultEmployeeLedgerGroup(adminA, {
        groupId: customLiability.id,
        reason: '  Move new hires to 2195  ',
      });
      expect(pendingRes.pendingApproval).toBe(true);
      expect((pendingRes.changeRequest?.payload as any)?.reason).toBe('Move new hires to 2195');

      // Duplicate pending ADMIN request is rejected with 409
      await expect(
        CompanyService.updateDefaultEmployeeLedgerGroup(adminA, {
          groupId: `grp-${companyA}-2100`,
          reason: 'Second concurrent request',
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'PENDING_DEFAULT_EMPLOYEE_LEDGER_GROUP_REQUEST_EXISTS',
      });

      // Employee created while request is PENDING MUST still use active fallback (2100), NOT pending 2195
      const empWhilePending = await EmployeeService.createEmployee(adminA, {
        employeeCode: 'PEND-1',
        fullName: 'Created While Pending',
        dateOfJoining: '2026-06-01',
      });
      const pendingEmpLedger = ledgers.find((l) => l.id === empWhilePending.ledgerId)!;
      expect(pendingEmpLedger.groupId).toBe(`grp-${companyA}-2100`);

      // SUPER_ADMIN approves -> reason propagated to audit and setting active
      await CompanyService.approveChangeRequest(superAdminA, pendingRes.changeRequest!.id);
      const updatedAudit = auditLogSpy.mock.calls.find(
        (c) => c[0]?.action === 'DEFAULT_EMPLOYEE_LEDGER_GROUP_UPDATED'
      );
      expect(updatedAudit?.[0]?.metadata?.reason).toBe('Move new hires to 2195');
      expect(
        settings.get(settingKey(companyA, DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY))
      ).toBe(customLiability.id);

      // SUPER_ADMIN resets to Option A default via { groupId: null }
      const resetRes = await CompanyService.updateDefaultEmployeeLedgerGroup(superAdminA, {
        groupId: null,
        reason: 'Reset to system default',
      });
      expect(resetRes.pendingApproval).toBe(false);
      expect(resetRes.configuredGroupId).toBeNull();
      expect(resetRes.effectiveSource).toBe('DEFAULT_FALLBACK');
      expect(resetRes.effectiveGroup?.code).toBe('2100');
      expect(
        settings.get(settingKey(companyA, DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY))
      ).toBeUndefined();
    });

    it('M-8: exercises savepoint P2002 recovery in provisionEmployeeMainLedgerTx, createEmployee P2002 catch, and CoaService.ensureDefaultGroupsTx', async () => {
      // 1. CoaService.ensureDefaultGroupsTx recovers cleanly from concurrent P2002 inside savepoint
      const coaSql: string[] = [];
      const coaP2002 = Object.assign(new Error('Unique constraint failed on AccountGroup'), {
        code: 'P2002',
      });
      const coaTx: any = {
        $executeRawUnsafe: vi.fn().mockImplementation(async (sql: string) => {
          coaSql.push(sql);
          return 0;
        }),
        accountGroup: {
          count: vi.fn().mockResolvedValue(0),
          create: vi.fn().mockRejectedValueOnce(coaP2002),
        },
      };
      await expect(CoaService.ensureDefaultGroupsTx(coaTx, companyA)).resolves.toBeUndefined();
      expect(coaSql).toEqual([
        'SAVEPOINT sp_coa_ensure_default_groups',
        'ROLLBACK TO SAVEPOINT sp_coa_ensure_default_groups',
        'RELEASE SAVEPOINT sp_coa_ensure_default_groups',
      ]);

      // 2. provisionEmployeeMainLedgerTx savepoint P2002 recovery fails closed on unrelated ledger conflict
      const unrelatedCollidingLedger: MockLedgerRow = {
        id: 'unrelated-p2002-code',
        companyId: companyA,
        groupId: `grp-${companyA}-2000`,
        code: 'EMP-RACE-9',
        name: 'Concurrent Unrelated Ledger',
        employeeId: null,
        paymentClassification: null,
        openingBalance: 0,
        openingBalanceType: 'CREDIT',
        currency: 'AED',
        isActive: true,
        isSystem: false,
      };
      const provSql: string[] = [];
      const provP2002 = Object.assign(new Error('Unique constraint failed on AccountLedger'), {
        code: 'P2002',
        meta: { target: ['companyId', 'code'] },
      });
      const provTx: any = {
        $executeRawUnsafe: vi.fn().mockImplementation(async (sql: string) => {
          provSql.push(sql);
          return 0;
        }),
        company: { findUnique: vi.fn().mockResolvedValue({ currency: 'AED' }) },
        companySetting: { findUnique: vi.fn().mockResolvedValue(null) },
        accountGroup: {
          findMany: vi.fn().mockResolvedValue(groups.filter((g) => g.companyId === companyA)),
          count: vi.fn().mockResolvedValue(7),
        },
        accountLedger: {
          findFirst: vi
            .fn()
            .mockResolvedValueOnce(null) // pre-check sees nothing
            .mockResolvedValueOnce(unrelatedCollidingLedger), // post-savepoint recovery sees unrelated ledger
          create: vi.fn().mockRejectedValueOnce(provP2002),
        },
      };
      await expect(
        EmployeeService.provisionEmployeeMainLedgerTx(provTx, {
          companyId: companyA,
          employee: {
            id: 'emp-race-9',
            employeeCode: 'RACE-9',
            fullName: 'Race Employee',
            ledgerId: null,
          },
          operation: 'REGISTRATION',
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'EMPLOYEE_LEDGER_CODE_CONFLICT',
      });
      expect(provSql).toEqual([
        'SAVEPOINT sp_employee_ledger_create',
        'ROLLBACK TO SAVEPOINT sp_employee_ledger_create',
        'RELEASE SAVEPOINT sp_employee_ledger_create',
      ]);

      // 3. createEmployee in-transaction P2002 catch maps concurrent employeeCode collision to 409 DUPLICATE_EMPLOYEE_CODE
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValueOnce(null);
      vi.spyOn(prisma.employee, 'create').mockRejectedValueOnce(
        Object.assign(new Error('Unique constraint failed'), {
          code: 'P2002',
          meta: { target: ['companyId', 'employeeCode'] },
        })
      );
      await expect(
        EmployeeService.createEmployee(adminA, {
          employeeCode: 'CONC-EMP',
          fullName: 'Concurrent Code Race',
          dateOfJoining: '2026-06-01',
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'DUPLICATE_EMPLOYEE_CODE',
      });
      expect(ledgers).toHaveLength(0);
    });

    it('L-1: provisionEmployeeMainLedgerTx repairs valid one-sided employee-owned ledger without resolving or initializing default groups', async () => {
      // Configure an INVALID default group to prove one-sided repair does NOT depend on default group resolution
      settings.set(settingKey(companyA, DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY), 'deleted-group-id');
      const resolveSpy = vi.spyOn(EmployeeService, 'resolveDefaultEmployeeLedgerGroupTx');
      const ensureSpy = vi.spyOn(CoaService, 'ensureDefaultGroupsTx');

      const empId = '40000000-0000-4000-8000-000000000001';
      const existingOwnedLedger: MockLedgerRow = {
        id: '50000000-0000-4000-8000-000000000001',
        companyId: companyA,
        groupId: `grp-${companyA}-2100`,
        code: 'EMP-L1-01',
        name: 'One Sided Repair (L1-01)',
        employeeId: empId,
        paymentClassification: 'EMPLOYEE_PAYABLE',
        openingBalance: 0,
        openingBalanceType: 'CREDIT',
        currency: 'AED',
        isActive: true,
        isSystem: false,
      };
      ledgers.push(existingOwnedLedger);

      const res = await EmployeeService.provisionEmployeeMainLedgerTx(prisma, {
        companyId: companyA,
        employee: {
          id: empId,
          employeeCode: 'L1-01',
          fullName: 'One Sided Repair',
          ledgerId: null,
        },
        operation: 'MANUAL_LINK',
      });

      expect(res.createdLedger).toBe(false);
      expect(res.groupSource).toBe('EXISTING_LEDGER');
      expect(res.ledger.id).toBe(existingOwnedLedger.id);
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(ensureSpy).not.toHaveBeenCalled();
    });

    it('L-5: manual linkEmployeeLedger({ ledgerId }) atomically normalizes verified unclassified LIABILITY ledger to EMPLOYEE_PAYABLE while blocking incompatible ledgers', async () => {
      const legacyEmpId = '60000000-0000-4000-8000-000000000001';
      const unclassifiedLedgerId = '70000000-0000-4000-8000-000000000001';
      const supplierLedgerId = '70000000-0000-4000-8000-000000000002';

      employees.push({
        id: legacyEmpId,
        companyId: companyA,
        employeeCode: 'L5-01',
        fullName: 'Legacy Manual Link',
        email: null,
        phone: null,
        address: null,
        photoUrl: null,
        dateOfBirth: null,
        dateOfJoining: new Date('2026-01-01T00:00:00.000Z'),
        departmentId: null,
        designationId: null,
        shiftId: null,
        dailyWorkingHours: 8,
        monthlyLeaveAllowance: 4,
        employmentType: 'FULL_TIME',
        status: 'ACTIVE',
        notes: null,
        biometricDeviceId: null,
        userId: null,
        ledgerId: null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      });

      ledgers.push(
        {
          id: unclassifiedLedgerId,
          companyId: companyA,
          groupId: `grp-${companyA}-2100`,
          code: 'EMP-L5-01',
          name: 'Legacy Manual Link (L5-01)',
          employeeId: null,
          paymentClassification: null,
          openingBalance: 0,
          openingBalanceType: 'CREDIT',
          currency: 'AED',
          isActive: true,
          isSystem: false,
        },
        {
          id: supplierLedgerId,
          companyId: companyA,
          groupId: `grp-${companyA}-2000`,
          code: 'SUP-01',
          name: 'Acme Vendor Payable',
          employeeId: null,
          paymentClassification: 'SUPPLIER_PAYABLE',
          openingBalance: 0,
          openingBalanceType: 'CREDIT',
          currency: 'AED',
          isActive: true,
          isSystem: false,
        }
      );

      // Incompatible SUPPLIER_PAYABLE ledger MUST fail closed and remain untouched
      await expect(
        EmployeeService.linkEmployeeLedger(adminA, legacyEmpId, { ledgerId: supplierLedgerId })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'INVALID_EMPLOYEE_LEDGER_CLASSIFICATION',
      });
      expect(ledgers.find((l) => l.id === supplierLedgerId)?.employeeId).toBeNull();
      expect(ledgers.find((l) => l.id === supplierLedgerId)?.paymentClassification).toBe(
        'SUPPLIER_PAYABLE'
      );

      // Verified unclassified LIABILITY ledger links cleanly and is atomically normalized to EMPLOYEE_PAYABLE
      const linked = await EmployeeService.linkEmployeeLedger(adminA, legacyEmpId, {
        ledgerId: unclassifiedLedgerId,
      });
      expect(linked.ledgerId).toBe(unclassifiedLedgerId);
      const updatedLedger = ledgers.find((l) => l.id === unclassifiedLedgerId)!;
      expect(updatedLedger.employeeId).toBe(legacyEmpId);
      expect(updatedLedger.paymentClassification).toBe('EMPLOYEE_PAYABLE');

      const linkAudit = auditLogSpy.mock.calls.find((c) => c[0]?.action === 'EMPLOYEE_LEDGER_LINK');
      expect(linkAudit?.[0]?.details).toMatchObject({
        ledgerId: unclassifiedLedgerId,
        paymentClassification: 'EMPLOYEE_PAYABLE',
        normalizedPaymentClassification: true,
        previousPaymentClassification: null,
      });
    });
  });

  // ---------------------------------------------------------------------------
  // 7. Residual Gap Closure Regressions (NEW-1, NEW-2, NEW-3, NEW-4, NEW-5)
  // ---------------------------------------------------------------------------
  describe('7. Residual Gap Closure Regressions (NEW-1 through NEW-5)', () => {
    const adminB: AuthUser = {
      id: 'user-admin-b',
      userId: 'user-admin-b',
      companyId: companyB,
      email: 'admin@beta.test',
      fullName: 'Bob Beta Admin',
      role: 'ADMIN',
      isActive: true,
      tokenVersion: 1,
    };

    it('NEW-1 & AUDIT-NEW-1: serializes concurrent same-company ADMIN pending requests via $executeRaw advisory lock (never $queryRaw), isolates tenants, enforces per-tx lock-before-lookup, fails closed outside test mode, and releases lock on rollback (mock simulation — real PostgreSQL pending H-3)', async () => {
      // 1. Deterministic 64-bit advisory lock keys are strictly tenant-scoped
      const keysA1 = deriveDefaultEmployeeLedgerGroupPendingLockKeys(companyA);
      const keysA2 = deriveDefaultEmployeeLedgerGroupPendingLockKeys(companyA);
      const keysB = deriveDefaultEmployeeLedgerGroupPendingLockKeys(companyB);
      expect(keysA1).toEqual(keysA2);
      expect(keysA1).not.toEqual(keysB);

      const groupA1: MockGroupRow = {
        id: 'grp-new1-a1',
        companyId: companyA,
        code: '2171',
        name: 'Alpha Payroll Group A1',
        rootType: 'LIABILITY',
        isSystem: false,
      };
      const groupA2: MockGroupRow = {
        id: 'grp-new1-a2',
        companyId: companyA,
        code: '2172',
        name: 'Alpha Payroll Group A2',
        rootType: 'LIABILITY',
        isSystem: false,
      };
      const groupB1: MockGroupRow = {
        id: 'grp-new1-b1',
        companyId: companyB,
        code: '2171',
        name: 'Beta Payroll Group B1',
        rootType: 'LIABILITY',
        isSystem: false,
      };
      groups.push(groupA1, groupA2, groupB1);

      // Simulate PostgreSQL per-key transaction-scoped advisory lock via $executeRaw (unit-mock level only)
      const lockQueues = new Map<string, Promise<void>>();
      const txTraces: Array<{ txId: number; steps: string[] }> = [];
      let txSeq = 0;
      const advisoryQueryRawCalls: string[] = [];
      const advisoryExecuteRawCalls: Array<{ txId: number; key: string; sql: string }> = [];
      const originalFindMany = (prisma.companySettingsChangeRequest.findMany as any).getMockImplementation();
      const origCreate = (prisma.companySettingsChangeRequest.create as any).getMockImplementation();

      vi.spyOn(prisma, '$transaction').mockImplementation((async (cb: any) => {
        const txId = ++txSeq;
        const trace = { txId, steps: [] as string[] };
        txTraces.push(trace);
        const heldReleases: Array<() => void> = [];
        const txCreatedRequestIds = new Set<string>();

        const txChangeRequestDelegate = new Proxy(prisma.companySettingsChangeRequest, {
          get(target, prop) {
            if (prop === 'findMany') {
              return vi.fn().mockImplementation(async (args: any) => {
                trace.steps.push(`findMany:${args?.where?.companyId}`);
                return originalFindMany(args);
              });
            }
            if (prop === 'create') {
              return vi.fn().mockImplementation(async (args: any) => {
                trace.steps.push(`create:${args?.data?.companyId}`);
                const created = await origCreate(args);
                if (created?.id) txCreatedRequestIds.add(created.id);
                return created;
              });
            }
            return (target as any)[prop];
          },
        });

        const txQueryRaw = vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
          const sql = Array.isArray(strings) ? strings.join(' ') : String(strings);
          if (sql.includes('pg_advisory_xact_lock')) {
            advisoryQueryRawCalls.push(sql);
          }
          return [];
        });

        const txExecuteRaw = vi.fn().mockImplementation(async (strings: TemplateStringsArray, ...values: any[]) => {
          const sql = Array.isArray(strings) ? strings.join(' ') : String(strings);
          if (sql.includes('pg_advisory_xact_lock')) {
            const key = `${values[0]}:${values[1]}`;
            advisoryExecuteRawCalls.push({ txId, key, sql });
            const prev = lockQueues.get(key) || Promise.resolve();
            let release!: () => void;
            const gate = new Promise<void>((resolve) => {
              release = resolve;
            });
            const next = prev.then(() => gate, () => gate);
            lockQueues.set(key, next);
            await prev;
            trace.steps.push(`advisory_lock:${key}`);
            heldReleases.push(() => {
              release();
              if (lockQueues.get(key) === next) {
                lockQueues.delete(key);
              }
            });
          }
          return 0;
        });

        const txProxy = new Proxy(prisma, {
          get(target, prop) {
            if (prop === '$queryRaw') return txQueryRaw;
            if (prop === '$executeRaw') return txExecuteRaw;
            if (prop === 'companySettingsChangeRequest') return txChangeRequestDelegate;
            return (target as any)[prop];
          },
        });

        try {
          return await cb(txProxy);
        } catch (err) {
          // Roll back only rows created by this failing transaction
          if (txCreatedRequestIds.size > 0) {
            changeRequests = changeRequests.filter((r) => !txCreatedRequestIds.has(r.id));
          }
          throw err;
        } finally {
          for (const rel of heldReleases) rel();
        }
      }) as any);

      // 2. Concurrent same-company ADMIN requests serialize -> exactly 1 succeeds, 1 fails 409;
      //    concurrent companyB ADMIN request does NOT conflict with companyA.
      const [resA1, resA2, resB1] = await Promise.allSettled([
        CompanyService.updateDefaultEmployeeLedgerGroup(adminA, {
          groupId: groupA1.id,
          reason: 'First concurrent A request',
        }),
        CompanyService.updateDefaultEmployeeLedgerGroup(adminA, {
          groupId: groupA2.id,
          reason: 'Second concurrent A request',
        }),
        CompanyService.updateDefaultEmployeeLedgerGroup(adminB, {
          groupId: groupB1.id,
          reason: 'Independent company B request',
        }),
      ]);

      const aFulfilled = [resA1, resA2].filter((r) => r.status === 'fulfilled');
      const aRejected = [resA1, resA2].filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      expect(aFulfilled).toHaveLength(1);
      expect(aRejected).toHaveLength(1);
      expect(aRejected[0].reason).toMatchObject({
        statusCode: 409,
        code: 'PENDING_DEFAULT_EMPLOYEE_LEDGER_GROUP_REQUEST_EXISTS',
      });
      expect(resB1.status).toBe('fulfilled');

      // AUDIT-NEW-1: advisory lock MUST execute via $executeRaw (void-safe in Prisma 6), NEVER $queryRaw
      expect(advisoryQueryRawCalls).toHaveLength(0);
      expect(advisoryExecuteRawCalls).toHaveLength(3);
      const keyStrA = `${keysA1[0]}:${keysA1[1]}`;
      const keyStrB = `${keysB[0]}:${keysB[1]}`;
      expect(advisoryExecuteRawCalls.filter((c) => c.key === keyStrA)).toHaveLength(2);
      expect(advisoryExecuteRawCalls.filter((c) => c.key === keyStrB)).toHaveLength(1);

      // AUDIT-NEW-4: assert lock-before-findMany ordering for EVERY transaction / company
      expect(txTraces).toHaveLength(3);
      for (const trace of txTraces) {
        const lockIdx = trace.steps.findIndex((s) => s.startsWith('advisory_lock:'));
        const findIdx = trace.steps.findIndex((s) => s.startsWith('findMany:'));
        expect(lockIdx).toBeGreaterThanOrEqual(0);
        expect(findIdx).toBeGreaterThan(lockIdx);
        if (trace.steps[findIdx] === `findMany:${companyA}`) {
          expect(trace.steps[lockIdx]).toBe(`advisory_lock:${keyStrA}`);
        } else {
          expect(trace.steps[findIdx]).toBe(`findMany:${companyB}`);
          expect(trace.steps[lockIdx]).toBe(`advisory_lock:${keyStrB}`);
        }
      }

      // Exactly 1 pending request per company
      expect(changeRequests.filter((r) => r.companyId === companyA && r.status === 'PENDING')).toHaveLength(1);
      expect(changeRequests.filter((r) => r.companyId === companyB && r.status === 'PENDING')).toHaveLength(1);

      // Sequential duplicate for companyA also returns 409
      await expect(
        CompanyService.updateDefaultEmployeeLedgerGroup(adminA, { groupId: groupA2.id })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'PENDING_DEFAULT_EMPLOYEE_LEDGER_GROUP_REQUEST_EXISTS',
      });

      // 3. Audit failure rolls back request creation and releases lock so retry succeeds
      changeRequests = [];
      auditLogSpy.mockRestore();
      const auditCreateSpy = vi
        .spyOn(prisma.auditLog, 'create')
        .mockRejectedValueOnce(new Error('Simulated audit DB failure'))
        .mockResolvedValue({ id: 'aud-new1-ok' } as any);

      await expect(
        CompanyService.updateDefaultEmployeeLedgerGroup(adminA, {
          groupId: groupA1.id,
          reason: 'Should roll back',
        })
      ).rejects.toThrow(/Simulated audit DB failure/);
      expect(changeRequests).toHaveLength(0);
      expect(lockQueues.size).toBe(0);

      // Subsequent request succeeds immediately after lock release
      const afterRollback = await CompanyService.updateDefaultEmployeeLedgerGroup(adminA, {
        groupId: groupA1.id,
        reason: 'Clean retry after rollback',
      });
      expect(afterRollback.pendingApproval).toBe(true);
      expect(changeRequests).toHaveLength(1);

      // 4. AUDIT-NEW-1 fail-closed outside NODE_ENV === 'test' when $executeRaw is unavailable
      changeRequests = [];
      const prevNodeEnv = process.env.NODE_ENV;
      const missingExecTxSpy = vi.spyOn(prisma, '$transaction').mockImplementationOnce((async (cb: any) => {
        const txWithoutExecuteRaw = new Proxy(prisma, {
          get(target, prop) {
            if (prop === '$executeRaw') return undefined;
            return (target as any)[prop];
          },
        });
        return cb(txWithoutExecuteRaw);
      }) as any);
      try {
        process.env.NODE_ENV = 'production';
        await expect(
          CompanyService.updateDefaultEmployeeLedgerGroup(adminA, {
            groupId: groupA1.id,
            reason: 'Should fail closed when $executeRaw is unavailable',
          })
        ).rejects.toMatchObject({
          statusCode: 500,
          code: 'ADVISORY_LOCK_UNAVAILABLE',
        });
      } finally {
        process.env.NODE_ENV = prevNodeEnv;
      }
      expect(missingExecTxSpy).toHaveBeenCalled();
      expect(changeRequests).toHaveLength(0);

      // 5. SUPER_ADMIN immediate update behavior remains unchanged
      const superRes = await CompanyService.updateDefaultEmployeeLedgerGroup(superAdminA, {
        groupId: groupA2.id,
        reason: 'Immediate super admin update',
      });
      expect(superRes.pendingApproval).toBe(false);
      expect(superRes.configuredGroupId).toBe(groupA2.id);
      expect(auditCreateSpy).toHaveBeenCalled();
    });

    it('NEW-2 & AUDIT-NEW-3: linkEmployeeLedger blocks normalizing unclassified LIABILITY ledgers referenced by all non-employee workflows/settings, scopes all checks by companyId, enforces lock->check->update ordering, and fails closed outside test mode', async () => {
      const targetEmpId = '80000000-0000-4000-8000-000000000001';
      const otherEmpId = '80000000-0000-4000-8000-000000000002';
      const cleanLedgerId = '90000000-0000-4000-8000-000000000001';
      const pvPaidToLedgerId = '90000000-0000-4000-8000-000000000002';
      const pvAdvanceLedgerId = '90000000-0000-4000-8000-000000000003';
      const pvPaidFromLedgerId = '90000000-0000-4000-8000-000000000004';
      const bankRefLedgerId = '90000000-0000-4000-8000-000000000005';
      const custRefLedgerId = '90000000-0000-4000-8000-000000000006';
      const otherEmpLedgerId = '90000000-0000-4000-8000-000000000007';
      const cashLedgerId = '90000000-0000-4000-8000-000000000008';
      const bankClassLedgerId = '90000000-0000-4000-8000-000000000009';
      const custClassLedgerId = '90000000-0000-4000-8000-000000000010';
      const controlLedgerId = '90000000-0000-4000-8000-000000000011';
      const jlRefLedgerId = '90000000-0000-4000-8000-000000000012';
      const expClaimBankRefLedgerId = '90000000-0000-4000-8000-000000000013';
      const receiptRecvRefLedgerId = '90000000-0000-4000-8000-000000000014';
      const receiptArRefLedgerId = '90000000-0000-4000-8000-000000000015';
      const invLineRevRefLedgerId = '90000000-0000-4000-8000-000000000016';
      const expLineRefLedgerId = '90000000-0000-4000-8000-000000000017';
      const settingTaxLedgerId = '90000000-0000-4000-8000-000000000018';
      const settingArLedgerId = '90000000-0000-4000-8000-000000000019';
      const settingRevLedgerId = '90000000-0000-4000-8000-000000000020';
      const settingPayrollExpLedgerId = '90000000-0000-4000-8000-000000000021';

      const baseEmpFields = {
        companyId: companyA,
        email: null,
        phone: null,
        address: null,
        photoUrl: null,
        dateOfBirth: null,
        dateOfJoining: new Date('2026-01-01T00:00:00.000Z'),
        departmentId: null,
        designationId: null,
        shiftId: null,
        dailyWorkingHours: 8,
        monthlyLeaveAllowance: 4,
        employmentType: 'FULL_TIME',
        status: 'ACTIVE',
        notes: null,
        biometricDeviceId: null,
        userId: null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      };

      employees.push(
        { ...baseEmpFields, id: targetEmpId, employeeCode: 'N2-1', fullName: 'Target Emp', ledgerId: null },
        { ...baseEmpFields, id: otherEmpId, employeeCode: 'N2-2', fullName: 'Other Emp', ledgerId: otherEmpLedgerId }
      );

      const makeLedger = (
        id: string,
        code: string,
        name: string,
        paymentClassification: string | null,
        employeeId: string | null = null
      ): MockLedgerRow => ({
        id,
        companyId: companyA,
        groupId: `grp-${companyA}-2100`,
        code,
        name,
        employeeId,
        paymentClassification,
        openingBalance: 0,
        openingBalanceType: 'CREDIT',
        currency: 'AED',
        isActive: true,
        isSystem: false,
      });

      ledgers.push(
        makeLedger(cleanLedgerId, 'EMP-N2-1', 'Target Emp (N2-1)', null),
        makeLedger(pvPaidToLedgerId, 'LEG-PV1', 'Legacy Vendor A', null),
        makeLedger(pvAdvanceLedgerId, 'LEG-PV2', 'Legacy Vendor B', null),
        makeLedger(pvPaidFromLedgerId, 'LEG-PV3', 'Legacy Funding Account', null),
        makeLedger(bankRefLedgerId, 'LEG-BNK', 'Legacy Operating Facility', null),
        makeLedger(custRefLedgerId, 'LEG-CUS', 'Legacy Counterparty', null),
        makeLedger(otherEmpLedgerId, 'EMP-N2-2', 'Other Emp (N2-2)', 'EMPLOYEE_PAYABLE', otherEmpId),
        makeLedger(cashLedgerId, 'CASH-1', 'Petty Cash Liability', 'CASH'),
        makeLedger(bankClassLedgerId, 'BANK-1', 'Overdraft Bank', 'BANK'),
        makeLedger(custClassLedgerId, 'CUST-1', 'Client Credit', 'CUSTOMER_RECEIVABLE'),
        makeLedger(controlLedgerId, 'CTRL-1', 'Accounts Payable', null),
        makeLedger(jlRefLedgerId, 'LEG-JL1', 'Legacy General Ledger Posting', null),
        makeLedger(expClaimBankRefLedgerId, 'LEG-ECB', 'Legacy Claim Reimbursement Source', null),
        makeLedger(receiptRecvRefLedgerId, 'LEG-RCR', 'Legacy Receipt Clearing', null),
        makeLedger(receiptArRefLedgerId, 'LEG-RCA', 'Legacy Receipt Counterparty', null),
        makeLedger(invLineRevRefLedgerId, 'LEG-ILR', 'Legacy Billing Line Account', null),
        makeLedger(expLineRefLedgerId, 'LEG-ECL', 'Legacy Expense Line Account', null),
        makeLedger(settingTaxLedgerId, 'LEG-STX', 'Legacy Configured Account Alpha', null),
        makeLedger(settingArLedgerId, 'LEG-SAR', 'Legacy Configured Account Beta', null),
        makeLedger(settingRevLedgerId, 'LEG-SRV', 'Legacy Configured Account Gamma', null),
        makeLedger(settingPayrollExpLedgerId, 'LEG-SPE', 'Legacy Configured Account Delta', null)
      );

      // 1. PaymentVoucher references (paidToLedgerId, advanceLedgerId, paymentFromLedgerId)
      vi.spyOn(prisma.paymentVoucher, 'findFirst').mockResolvedValueOnce({
        id: 'pv-1',
        voucherNumber: 'PV-001',
        paidToLedgerId: pvPaidToLedgerId,
        advanceLedgerId: null,
        paymentFromLedgerId: 'other-ledger',
      } as any);
      await expect(
        EmployeeService.linkEmployeeLedger(adminA, targetEmpId, { ledgerId: pvPaidToLedgerId })
      ).rejects.toMatchObject({ statusCode: 409, code: 'LEDGER_REFERENCED_BY_NON_EMPLOYEE_WORKFLOW' });
      expect(ledgers.find((l) => l.id === pvPaidToLedgerId)?.paymentClassification).toBeNull();
      expect(employees.find((e) => e.id === targetEmpId)?.ledgerId).toBeNull();

      vi.spyOn(prisma.paymentVoucher, 'findFirst').mockResolvedValueOnce({
        id: 'pv-2',
        voucherNumber: 'PV-002',
        paidToLedgerId: 'other-ledger',
        advanceLedgerId: pvAdvanceLedgerId,
        paymentFromLedgerId: 'other-ledger',
      } as any);
      await expect(
        EmployeeService.linkEmployeeLedger(adminA, targetEmpId, { ledgerId: pvAdvanceLedgerId })
      ).rejects.toMatchObject({ statusCode: 409, code: 'LEDGER_REFERENCED_BY_NON_EMPLOYEE_WORKFLOW' });
      expect(ledgers.find((l) => l.id === pvAdvanceLedgerId)?.paymentClassification).toBeNull();

      vi.spyOn(prisma.paymentVoucher, 'findFirst').mockResolvedValueOnce({
        id: 'pv-3',
        voucherNumber: 'PV-003',
        paidToLedgerId: 'other-ledger',
        advanceLedgerId: null,
        paymentFromLedgerId: pvPaidFromLedgerId,
      } as any);
      await expect(
        EmployeeService.linkEmployeeLedger(adminA, targetEmpId, { ledgerId: pvPaidFromLedgerId })
      ).rejects.toMatchObject({ statusCode: 409, code: 'LEDGER_REFERENCED_BY_NON_EMPLOYEE_WORKFLOW' });
      expect(ledgers.find((l) => l.id === pvPaidFromLedgerId)?.paymentClassification).toBeNull();

      // 2. CompanyBankAccount.ledgerId reference
      vi.spyOn(prisma.companyBankAccount, 'findFirst').mockResolvedValueOnce({
        id: 'cba-1',
        bankName: 'First National Bank',
      } as any);
      await expect(
        EmployeeService.linkEmployeeLedger(adminA, targetEmpId, { ledgerId: bankRefLedgerId })
      ).rejects.toMatchObject({ statusCode: 409, code: 'LEDGER_REFERENCED_BY_NON_EMPLOYEE_WORKFLOW' });
      expect(ledgers.find((l) => l.id === bankRefLedgerId)?.paymentClassification).toBeNull();

      // 3. Customer.receivableLedgerId reference
      vi.spyOn(prisma.customer, 'findFirst').mockResolvedValueOnce({
        id: 'cust-1',
        code: 'C-001',
        name: 'Acme Buyer',
      } as any);
      await expect(
        EmployeeService.linkEmployeeLedger(adminA, targetEmpId, { ledgerId: custRefLedgerId })
      ).rejects.toMatchObject({ statusCode: 409, code: 'LEDGER_REFERENCED_BY_NON_EMPLOYEE_WORKFLOW' });
      expect(ledgers.find((l) => l.id === custRefLedgerId)?.paymentClassification).toBeNull();

      // 4. AUDIT-NEW-3: JournalLine.ledgerId reference
      vi.spyOn(prisma.journalLine, 'findFirst').mockResolvedValueOnce({
        id: 'jl-1',
        journalId: 'jv-1',
      } as any);
      await expect(
        EmployeeService.linkEmployeeLedger(adminA, targetEmpId, { ledgerId: jlRefLedgerId })
      ).rejects.toMatchObject({ statusCode: 409, code: 'LEDGER_REFERENCED_BY_NON_EMPLOYEE_WORKFLOW' });
      expect(ledgers.find((l) => l.id === jlRefLedgerId)?.paymentClassification).toBeNull();

      // 5. AUDIT-NEW-3: ExpenseClaim.bankLedgerId reference
      const origExpClaimFindFirst = (prisma.expenseClaim.findFirst as any).getMockImplementation();
      vi.spyOn(prisma.expenseClaim, 'findFirst').mockImplementation((async (args: any) => {
        if (args?.where?.bankLedgerId === expClaimBankRefLedgerId) {
          return { id: 'ec-1', claimNumber: 'EXP-001' } as any;
        }
        return origExpClaimFindFirst ? origExpClaimFindFirst(args) : null;
      }) as any);
      await expect(
        EmployeeService.linkEmployeeLedger(adminA, targetEmpId, { ledgerId: expClaimBankRefLedgerId })
      ).rejects.toMatchObject({ statusCode: 409, code: 'LEDGER_REFERENCED_BY_NON_EMPLOYEE_WORKFLOW' });
      expect(ledgers.find((l) => l.id === expClaimBankRefLedgerId)?.paymentClassification).toBeNull();
      vi.spyOn(prisma.expenseClaim, 'findFirst').mockResolvedValue(null);

      // 6. AUDIT-NEW-3: CustomerReceipt.receivingLedgerId AND receivableLedgerId references
      vi.spyOn(prisma.customerReceipt, 'findFirst').mockResolvedValueOnce({
        id: 'rcpt-1',
        receiptNumber: 'RCPT-001',
        receivingLedgerId: receiptRecvRefLedgerId,
        receivableLedgerId: 'other-ledger',
      } as any);
      await expect(
        EmployeeService.linkEmployeeLedger(adminA, targetEmpId, { ledgerId: receiptRecvRefLedgerId })
      ).rejects.toMatchObject({ statusCode: 409, code: 'LEDGER_REFERENCED_BY_NON_EMPLOYEE_WORKFLOW' });
      expect(ledgers.find((l) => l.id === receiptRecvRefLedgerId)?.paymentClassification).toBeNull();

      vi.spyOn(prisma.customerReceipt, 'findFirst').mockResolvedValueOnce({
        id: 'rcpt-2',
        receiptNumber: 'RCPT-002',
        receivingLedgerId: 'other-ledger',
        receivableLedgerId: receiptArRefLedgerId,
      } as any);
      await expect(
        EmployeeService.linkEmployeeLedger(adminA, targetEmpId, { ledgerId: receiptArRefLedgerId })
      ).rejects.toMatchObject({ statusCode: 409, code: 'LEDGER_REFERENCED_BY_NON_EMPLOYEE_WORKFLOW' });
      expect(ledgers.find((l) => l.id === receiptArRefLedgerId)?.paymentClassification).toBeNull();

      // 7. AUDIT-NEW-3: InvoiceLine.revenueLedgerId reference (tenant-scoped via invoice: { companyId })
      vi.spyOn(prisma.invoiceLine, 'findFirst').mockResolvedValueOnce({
        id: 'invl-1',
        invoiceId: 'inv-1',
      } as any);
      await expect(
        EmployeeService.linkEmployeeLedger(adminA, targetEmpId, { ledgerId: invLineRevRefLedgerId })
      ).rejects.toMatchObject({ statusCode: 409, code: 'LEDGER_REFERENCED_BY_NON_EMPLOYEE_WORKFLOW' });
      expect(ledgers.find((l) => l.id === invLineRevRefLedgerId)?.paymentClassification).toBeNull();

      // 8. AUDIT-NEW-3: ExpenseClaimLine.expenseLedgerId reference
      vi.spyOn(prisma.expenseClaimLine, 'findFirst').mockResolvedValueOnce({
        id: 'ecl-1',
        claimId: 'ec-2',
      } as any);
      await expect(
        EmployeeService.linkEmployeeLedger(adminA, targetEmpId, { ledgerId: expLineRefLedgerId })
      ).rejects.toMatchObject({ statusCode: 409, code: 'LEDGER_REFERENCED_BY_NON_EMPLOYEE_WORKFLOW' });
      expect(ledgers.find((l) => l.id === expLineRefLedgerId)?.paymentClassification).toBeNull();

      // 9. AUDIT-NEW-3: CompanySetting references (all 4 non-employee default ledger keys, including trimmed values)
      const settingCases: Array<{ key: string; ledgerId: string; rawVal: string }> = [
        { key: 'DEFAULT_TAX_PAYABLE_LEDGER_ID', ledgerId: settingTaxLedgerId, rawVal: `  ${settingTaxLedgerId}  ` },
        { key: 'DEFAULT_RECEIVABLES_LEDGER_ID', ledgerId: settingArLedgerId, rawVal: settingArLedgerId },
        { key: 'DEFAULT_REVENUE_LEDGER_ID', ledgerId: settingRevLedgerId, rawVal: settingRevLedgerId },
        { key: 'PAYROLL_EXPENSE_LEDGER_ID', ledgerId: settingPayrollExpLedgerId, rawVal: settingPayrollExpLedgerId },
      ];
      for (const sc of settingCases) {
        settings.set(settingKey(companyA, sc.key), sc.rawVal);
        await expect(
          EmployeeService.linkEmployeeLedger(adminA, targetEmpId, { ledgerId: sc.ledgerId })
        ).rejects.toMatchObject({ statusCode: 409, code: 'LEDGER_REFERENCED_BY_NON_EMPLOYEE_WORKFLOW' });
        expect(ledgers.find((l) => l.id === sc.ledgerId)?.paymentClassification).toBeNull();
        settings.delete(settingKey(companyA, sc.key));
      }

      // 10. AUDIT-NEW-3 fail-closed outside test mode when a reference delegate is missing
      const prevNodeEnv = process.env.NODE_ENV;
      vi.spyOn(prisma, '$transaction').mockImplementationOnce((async (cb: any) => {
        const txMissingJournalLine = new Proxy(prisma, {
          get(target, prop) {
            if (prop === 'journalLine') return undefined;
            return (target as any)[prop];
          },
        });
        return cb(txMissingJournalLine);
      }) as any);
      try {
        process.env.NODE_ENV = 'production';
        await expect(
          EmployeeService.linkEmployeeLedger(adminA, targetEmpId, { ledgerId: cleanLedgerId })
        ).rejects.toMatchObject({
          statusCode: 500,
          code: 'LEDGER_REFERENCE_CHECK_UNAVAILABLE',
        });
      } finally {
        process.env.NODE_ENV = prevNodeEnv;
      }
      expect(ledgers.find((l) => l.id === cleanLedgerId)?.paymentClassification).toBeNull();

      // 11. Existing protections preserved (another employee's ledger, CASH, BANK, CUSTOMER_RECEIVABLE, shared control)
      await expect(
        EmployeeService.linkEmployeeLedger(adminA, targetEmpId, { ledgerId: otherEmpLedgerId })
      ).rejects.toMatchObject({ statusCode: 409, code: 'EMPLOYEE_LEDGER_ALREADY_LINKED' });
      for (const badId of [cashLedgerId, bankClassLedgerId, custClassLedgerId]) {
        await expect(
          EmployeeService.linkEmployeeLedger(adminA, targetEmpId, { ledgerId: badId })
        ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_EMPLOYEE_LEDGER_CLASSIFICATION' });
      }
      await expect(
        EmployeeService.linkEmployeeLedger(adminA, targetEmpId, { ledgerId: controlLedgerId })
      ).rejects.toMatchObject({ statusCode: 400, code: 'SHARED_CONTROL_LEDGER_NOT_ALLOWED' });

      // Employee still unlinked after all rejections
      expect(employees.find((e) => e.id === targetEmpId)?.ledgerId).toBeNull();

      // 12. Clean unreferenced unclassified LIABILITY ledger: verify exact lock -> ref-checks -> updateMany order
      //     AND verify tenant companyId scoping on every single reference query.
      const cleanOrder: string[] = [];
      const capturedRefWheres: Record<string, any> = {};

      const origQueryRaw = (prisma.$queryRaw as any).getMockImplementation();
      vi.spyOn(prisma, '$queryRaw').mockImplementation((async (strings: TemplateStringsArray, ...vals: any[]) => {
        const sql = Array.isArray(strings) ? strings.join(' ') : String(strings);
        if (sql.includes('FROM "Employee"') && sql.includes('FOR UPDATE')) {
          cleanOrder.push(`lock:Employee:${vals[0]}`);
        } else if (sql.includes('FROM "AccountLedger"') && sql.includes('FOR UPDATE')) {
          cleanOrder.push(`lock:AccountLedger:${vals[0]}`);
        }
        return origQueryRaw ? origQueryRaw(strings, ...vals) : [];
      }) as any);

      const wrapRefCheck = (name: string, delegate: any, method: 'findFirst' | 'findMany') => {
        const orig = delegate[method].getMockImplementation();
        vi.spyOn(delegate, method).mockImplementation((async (args: any) => {
          cleanOrder.push(`ref:${name}`);
          capturedRefWheres[name] = args?.where;
          return orig ? orig(args) : method === 'findMany' ? [] : null;
        }) as any);
      };
      wrapRefCheck('paymentVoucher', prisma.paymentVoucher, 'findFirst');
      wrapRefCheck('companyBankAccount', prisma.companyBankAccount, 'findFirst');
      wrapRefCheck('customer', prisma.customer, 'findFirst');
      wrapRefCheck('journalLine', prisma.journalLine, 'findFirst');
      {
        const origExp = (prisma.expenseClaim.findFirst as any).getMockImplementation();
        vi.spyOn(prisma.expenseClaim, 'findFirst').mockImplementation((async (args: any) => {
          if (args?.where?.bankLedgerId) {
            cleanOrder.push('ref:expenseClaim');
            capturedRefWheres.expenseClaim = args?.where;
          }
          return origExp ? origExp(args) : null;
        }) as any);
      }
      wrapRefCheck('customerReceipt', prisma.customerReceipt, 'findFirst');
      wrapRefCheck('invoiceLine', prisma.invoiceLine, 'findFirst');
      wrapRefCheck('expenseClaimLine', prisma.expenseClaimLine, 'findFirst');
      wrapRefCheck('companySetting', prisma.companySetting, 'findMany');

      const origLedgerUpdateMany = (prisma.accountLedger.updateMany as any).getMockImplementation();
      vi.spyOn(prisma.accountLedger, 'updateMany').mockImplementation((async (args: any) => {
        cleanOrder.push('mutate:accountLedger.updateMany');
        return origLedgerUpdateMany(args);
      }) as any);

      const linked = await EmployeeService.linkEmployeeLedger(adminA, targetEmpId, {
        ledgerId: cleanLedgerId,
      });
      expect(linked.ledgerId).toBe(cleanLedgerId);
      const updated = ledgers.find((l) => l.id === cleanLedgerId)!;
      expect(updated.employeeId).toBe(targetEmpId);
      expect(updated.paymentClassification).toBe('EMPLOYEE_PAYABLE');

      // Assert strict lock -> reference checks -> accountLedger.updateMany ordering
      const empLockIdx = cleanOrder.indexOf(`lock:Employee:${targetEmpId}`);
      const ledgerLockIdx = cleanOrder.indexOf(`lock:AccountLedger:${cleanLedgerId}`);
      const mutateIdx = cleanOrder.indexOf('mutate:accountLedger.updateMany');
      expect(empLockIdx).toBeGreaterThanOrEqual(0);
      expect(ledgerLockIdx).toBeGreaterThan(empLockIdx);
      expect(mutateIdx).toBeGreaterThan(ledgerLockIdx);
      const expectedRefNames = [
        'paymentVoucher',
        'companyBankAccount',
        'customer',
        'journalLine',
        'expenseClaim',
        'customerReceipt',
        'invoiceLine',
        'expenseClaimLine',
        'companySetting',
      ];
      for (const refName of expectedRefNames) {
        const refIdx = cleanOrder.indexOf(`ref:${refName}`);
        expect(refIdx).toBeGreaterThan(ledgerLockIdx);
        expect(refIdx).toBeLessThan(mutateIdx);
      }

      // Assert tenant companyId scoping in every single reference query
      expect(capturedRefWheres.paymentVoucher?.companyId).toBe(companyA);
      expect(capturedRefWheres.companyBankAccount?.companyId).toBe(companyA);
      expect(capturedRefWheres.customer?.companyId).toBe(companyA);
      expect(capturedRefWheres.journalLine?.companyId).toBe(companyA);
      expect(capturedRefWheres.expenseClaim?.companyId).toBe(companyA);
      expect(capturedRefWheres.customerReceipt?.companyId).toBe(companyA);
      expect(capturedRefWheres.invoiceLine?.invoice?.companyId).toBe(companyA);
      expect(capturedRefWheres.expenseClaimLine?.companyId).toBe(companyA);
      expect(capturedRefWheres.companySetting?.companyId).toBe(companyA);

      const linkAudit = auditLogSpy.mock.calls.find(
        (c) => c[0]?.action === 'EMPLOYEE_LEDGER_LINK' && c[0]?.entityId === targetEmpId
      );
      expect(linkAudit?.[0]?.details).toMatchObject({
        ledgerId: cleanLedgerId,
        paymentClassification: 'EMPLOYEE_PAYABLE',
        normalizedPaymentClassification: true,
        previousPaymentClassification: null,
      });
      expect(linkAudit?.[1]).toBe(prisma);
    });

    it('NEW-3: selectPreviewDefaultEmployeeLiabilityGroup matches backend Option A priority, exclusions (including vat/tds/deferred/unearned), and deterministic sorting', () => {
      const opt = (
        id: string,
        code: string,
        name: string,
        rootType: EmployeeLedgerGroupOption['rootType'] = 'LIABILITY'
      ): EmployeeLedgerGroupOption => ({
        id,
        code,
        name,
        rootType,
        isSystem: code === '2100',
      });

      const assertMatchesBackend = (input: EmployeeLedgerGroupOption[], expectedId: string | null) => {
        const preview = selectPreviewDefaultEmployeeLiabilityGroup(input);
        const backend = selectDefaultEmployeeLiabilityGroup(
          input.map((g) => ({ ...g, companyId: companyA })),
          companyA
        );
        expect(preview?.id ?? null).toBe(expectedId);
        expect(backend?.id ?? null).toBe(expectedId);
      };

      // 1. Eligible code 2100 wins over other eligible groups
      assertMatchesBackend(
        [
          opt('g-staff', '2050', 'Staff Payables'),
          opt('g-2100', '2100', 'Employees & Payroll'),
        ],
        'g-2100'
      );

      // 2. Ineligible code 2100 (e.g. renamed to GST Tax Payable) is rejected -> falls through to eligible group
      assertMatchesBackend(
        [
          opt('g-bad-2100', '2100', 'GST Tax Payable'),
          opt('g-emp-exact', '2150', 'Employees & Payroll'),
        ],
        'g-emp-exact'
      );

      // 3. Exact "Employees & Payroll" wins over generic keyword match even with higher code
      assertMatchesBackend(
        [
          opt('g-staff', '2050', 'Staff Payables'),
          opt('g-exact', '2190', 'Employees & Payroll'),
        ],
        'g-exact'
      );

      // 4. Deterministic sorting by (code, name) for Employee/Payroll keyword fallback regardless of input order
      const unsortedKeywordGroups = [
        opt('g-wages', '2140', 'Wages Payable'),
        opt('g-sal', '2120', 'Salaries Payable'),
        opt('g-staff-b', '2120', 'Employee Benefits Payable'),
      ];
      assertMatchesBackend(unsortedKeywordGroups, 'g-staff-b');
      assertMatchesBackend([...unsortedKeywordGroups].reverse(), 'g-staff-b');

      // 5. Excludes Tax/VAT/TDS/TCS/IGST/CGST/SGST/Statutory, Deferred/Unearned, Mortgage/Loan/Deposit/Customer, and generic Liabilities
      assertMatchesBackend(
        [
          opt('g-gen', '2000', 'Liabilities'),
          opt('g-tax', '2100', 'Payroll Tax & Statutory Liabilities'),
          opt('g-vat', '2101', 'Employee VAT Payable'),
          opt('g-tds', '2102', 'Staff TDS Payable'),
          opt('g-tcs', '2103', 'Employee TCS Payable'),
          opt('g-igst', '2104', 'Staff IGST Payable'),
          opt('g-cgst', '2105', 'Salary CGST & SGST Clearing'),
          opt('g-def', '2106', 'Employee Deferred Compensation'),
          opt('g-unearned', '2107', 'Staff Unearned Liability'),
          opt('g-mort', '2108', 'Employee Mortgage Loan Payable'),
          opt('g-cust', '2109', 'Customer Security Deposits'),
          opt('g-loan', '2110', 'Staff Loan Borrowings'),
          opt('g-asset', '1100', 'Employee Advances', 'ASSET'),
        ],
        null
      );

      // 6. Empty input -> null (never unsafe fallback)
      assertMatchesBackend([], null);
    });

    it('NEW-4A: exercises real savepoint P2002 recovery inside createEmployee (preserving external concurrent row on rollback) and employee-owned ledger recovery in provisionEmployeeMainLedgerTx (unit-mock level)', async () => {
      // 1. Full createEmployee call chain hitting P2002 inside SAVEPOINT sp_employee_ledger_create
      const savepointSql: string[] = [];
      vi.spyOn(prisma, '$executeRawUnsafe').mockImplementation((async (sql: string) => {
        savepointSql.push(sql);
        return 0;
      }) as any);

      // Use per-transaction rollback tracking so rolling back createEmployee's uncommitted writes
      // does NOT erase an unrelated external transaction's committed ledger row (AUDIT-NEW-4).
      const origEmpCreate = (prisma.employee.create as any).getMockImplementation();
      vi.spyOn(prisma, '$transaction').mockImplementationOnce((async (cb: any) => {
        const txEmpIds = new Set<string>();
        const txEmpDelegate = new Proxy(prisma.employee, {
          get(target, prop) {
            if (prop === 'create') {
              return vi.fn().mockImplementation(async (args: any) => {
                const created = await origEmpCreate(args);
                if (created?.id) txEmpIds.add(created.id);
                return created;
              });
            }
            return (target as any)[prop];
          },
        });
        const txProxy = new Proxy(prisma, {
          get(target, prop) {
            if (prop === 'employee') return txEmpDelegate;
            return (target as any)[prop];
          },
        });
        try {
          return await cb(txProxy);
        } catch (err) {
          employees = employees.filter((e) => !txEmpIds.has(e.id));
          throw err;
        }
      }) as any);

      const concurrentUnrelated: MockLedgerRow = {
        id: 'unrelated-sp-reg',
        companyId: companyA,
        groupId: `grp-${companyA}-2000`,
        code: 'EMP-SP-REG',
        name: 'Concurrent Unrelated Account',
        employeeId: null,
        paymentClassification: null,
        openingBalance: 0,
        openingBalanceType: 'CREDIT',
        currency: 'AED',
        isActive: true,
        isSystem: false,
      };
      vi.spyOn(prisma.accountLedger, 'create').mockImplementationOnce((async () => {
        // Simulate another concurrent transaction committing the colliding code right after pre-check
        ledgers.push(concurrentUnrelated);
        throw Object.assign(new Error('Unique constraint failed on AccountLedger'), {
          code: 'P2002',
          meta: { target: ['companyId', 'code'] },
        });
      }) as any);

      await expect(
        EmployeeService.createEmployee(adminA, {
          employeeCode: 'SP-REG',
          fullName: 'Savepoint Reg Employee',
          dateOfJoining: '2026-06-01',
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'EMPLOYEE_LEDGER_CODE_CONFLICT',
      });

      expect(savepointSql).toEqual([
        'SAVEPOINT sp_employee_ledger_create',
        'ROLLBACK TO SAVEPOINT sp_employee_ledger_create',
        'RELEASE SAVEPOINT sp_employee_ledger_create',
      ]);
      // Employee creation rolled back cleanly while external committed row remains intact
      expect(employees).toHaveLength(0);
      expect(ledgers).toHaveLength(1);
      expect(ledgers[0].id).toBe('unrelated-sp-reg');
      expect(journalEntryCreateSpy).not.toHaveBeenCalled();
      expect(journalLineCreateSpy).not.toHaveBeenCalled();

      // 2. Employee-owned ledger recovery via savepoint P2002 (BACKFILL mode): single binding, no duplicate ledger
      ledgers = [];
      savepointSql.length = 0;
      const backfillEmpId = 'a0000000-0000-4000-8000-000000000001';
      const concurrentOwnedLedgerId = 'b0000000-0000-4000-8000-000000000001';
      employees.push({
        id: backfillEmpId,
        companyId: companyA,
        employeeCode: 'SP-OWN',
        fullName: 'Owned Recovery Emp',
        email: null,
        phone: null,
        address: null,
        photoUrl: null,
        dateOfBirth: null,
        dateOfJoining: new Date('2026-01-01T00:00:00.000Z'),
        departmentId: null,
        designationId: null,
        shiftId: null,
        dailyWorkingHours: 8,
        monthlyLeaveAllowance: 4,
        employmentType: 'FULL_TIME',
        status: 'ACTIVE',
        notes: null,
        biometricDeviceId: null,
        userId: null,
        ledgerId: null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      });

      vi.spyOn(prisma.accountLedger, 'create').mockImplementationOnce((async () => {
        ledgers.push({
          id: concurrentOwnedLedgerId,
          companyId: companyA,
          groupId: `grp-${companyA}-2100`,
          code: 'EMP-SP-OWN',
          name: 'Owned Recovery Emp (SP-OWN)',
          employeeId: backfillEmpId,
          paymentClassification: 'EMPLOYEE_PAYABLE',
          openingBalance: 0,
          openingBalanceType: 'CREDIT',
          currency: 'AED',
          isActive: true,
          isSystem: false,
        });
        throw Object.assign(new Error('Unique constraint failed on AccountLedger'), {
          code: 'P2002',
          meta: { target: ['companyId', 'employeeId'] },
        });
      }) as any);

      const recovered = await EmployeeService.provisionEmployeeMainLedgerTx(prisma, {
        companyId: companyA,
        employee: {
          id: backfillEmpId,
          employeeCode: 'SP-OWN',
          fullName: 'Owned Recovery Emp',
          ledgerId: null,
        },
        operation: 'BACKFILL',
      });

      expect(savepointSql).toEqual([
        'SAVEPOINT sp_employee_ledger_create',
        'ROLLBACK TO SAVEPOINT sp_employee_ledger_create',
        'RELEASE SAVEPOINT sp_employee_ledger_create',
      ]);
      expect(recovered.createdLedger).toBe(false);
      expect(recovered.ledger.id).toBe(concurrentOwnedLedgerId);
      expect(ledgers).toHaveLength(1);
      expect(employees.find((e) => e.id === backfillEmpId)?.ledgerId).toBe(concurrentOwnedLedgerId);
      expect(journalEntryCreateSpy).not.toHaveBeenCalled();
      expect(journalLineCreateSpy).not.toHaveBeenCalled();
    });

    it('NEW-4B: concurrent Maker-Checker approve vs reject race exercises BOTH approve-wins and reject-wins outcomes deterministically (mock simulation)', async () => {
      const targetGroupApprove: MockGroupRow = {
        id: 'grp-race-ar-2175',
        companyId: companyA,
        code: '2175',
        name: 'Approve Wins Race Payable',
        rootType: 'LIABILITY',
        isSystem: false,
      };
      const targetGroupReject: MockGroupRow = {
        id: 'grp-race-ra-2176',
        companyId: companyA,
        code: '2176',
        name: 'Reject Wins Race Payable',
        rootType: 'LIABILITY',
        isSystem: false,
      };
      groups.push(targetGroupApprove, targetGroupReject);

      const origUpdate = (prisma.companySettingsChangeRequest.update as any).getMockImplementation();

      // Case 1: Approve wins deterministically against concurrent Reject (barrier releases reject after approve updates)
      const submitted1 = await CompanyService.updateDefaultEmployeeLedgerGroup(adminA, {
        groupId: targetGroupApprove.id,
        reason: 'Race test approve wins',
      });
      const reqId1 = submitted1.changeRequest!.id;

      let releaseReject1!: () => void;
      const waitApproveUpdate = new Promise<void>((resolve) => {
        releaseReject1 = resolve;
      });
      vi.spyOn(prisma.companySettingsChangeRequest, 'update').mockImplementation((async (args: any) => {
        if (args?.data?.status === 'REJECTED') {
          await waitApproveUpdate;
          return origUpdate(args);
        }
        const res = await origUpdate(args);
        releaseReject1();
        return res;
      }) as any);

      const [approveRes1, rejectRes1] = await Promise.allSettled([
        CompanyService.approveChangeRequest(superAdminA, reqId1, 'corr-ar-1'),
        CompanyService.rejectChangeRequest(superAdminA, reqId1, 'Concurrent rejection', 'corr-ar-2'),
      ]);

      expect(approveRes1.status).toBe('fulfilled');
      expect(rejectRes1.status).toBe('rejected');
      expect((rejectRes1 as PromiseRejectedResult).reason).toMatchObject({
        statusCode: 409,
        code: 'CHANGE_REQUEST_ALREADY_PROCESSED',
      });
      expect(changeRequests.find((r) => r.id === reqId1)?.status).toBe('APPROVED');
      expect(settings.get(settingKey(companyA, DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY))).toBe(
        targetGroupApprove.id
      );

      // Case 2: Reject wins deterministically against concurrent Approve (barrier releases approve after reject updates)
      vi.spyOn(prisma.companySettingsChangeRequest, 'update').mockImplementation(origUpdate);
      const submitted2 = await CompanyService.updateDefaultEmployeeLedgerGroup(adminA, {
        groupId: targetGroupReject.id,
        reason: 'Race test reject wins',
      });
      const reqId2 = submitted2.changeRequest!.id;

      let releaseApprove2!: () => void;
      const waitRejectUpdate = new Promise<void>((resolve) => {
        releaseApprove2 = resolve;
      });
      vi.spyOn(prisma.companySettingsChangeRequest, 'update').mockImplementation((async (args: any) => {
        if (args?.data?.status === 'APPROVED') {
          await waitRejectUpdate;
          return origUpdate(args);
        }
        const res = await origUpdate(args);
        releaseApprove2();
        return res;
      }) as any);

      const [rejectRes2, approveRes2] = await Promise.allSettled([
        CompanyService.rejectChangeRequest(superAdminA, reqId2, 'Reject arrives first', 'corr-ra-1'),
        CompanyService.approveChangeRequest(superAdminA, reqId2, 'corr-ra-2'),
      ]);

      expect(rejectRes2.status).toBe('fulfilled');
      expect(approveRes2.status).toBe('rejected');
      expect((approveRes2 as PromiseRejectedResult).reason).toMatchObject({
        statusCode: 409,
        code: 'CHANGE_REQUEST_ALREADY_PROCESSED',
      });
      expect(changeRequests.find((r) => r.id === reqId2)?.status).toBe('REJECTED');
      // Committed setting remains targetGroupApprove.id (NOT overwritten by rejected targetGroupReject.id)
      expect(settings.get(settingKey(companyA, DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY))).toBe(
        targetGroupApprove.id
      );
    });

    it('AUDIT-NEW-3: JournalService.createJournal, JournalService.postJournal, and ReceiptService.createReceipt acquire AccountLedger FOR SHARE locks in deterministic sorted UUID order before ledger validation and writes', async () => {
      const ledgerLow = '91000000-0000-4000-8000-000000000001';
      const ledgerHigh = '91000000-0000-4000-8000-000000000099';
      const journalId = '92000000-0000-4000-8000-000000000001';
      const invoiceId = '93000000-0000-4000-8000-000000000001';
      const customerId = '94000000-0000-4000-8000-000000000001';

      const assetGroup = groups.find((g) => g.companyId === companyA && g.code === '1000')!;
      const trace: string[] = [];

      // 1. JournalService.createJournal locks [ledgerLow, ledgerHigh] FOR SHARE (even though input passes [ledgerHigh, ledgerLow])
      journalCreateServiceSpy.mockRestore();
      vi.spyOn(prisma.payslip, 'findMany').mockResolvedValue([]);
      vi.spyOn(BrandingAssetService, 'captureDocumentSnapshot').mockResolvedValue(null as any);
      vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockResolvedValue({
        formattedNumber: 'JV-2026-00001',
        sequenceNumber: 1,
        prefix: 'JV',
        fiscalYear: '2026',
        documentType: 'JOURNAL_VOUCHER',
        companyId: companyA,
        paddingZeros: 5,
      });
      const openFiscalPeriod = {
        id: 'fp-1',
        companyId: companyA,
        name: 'FY2026',
        startDate: new Date('2026-01-01T00:00:00.000Z'),
        endDate: new Date('2026-12-31T23:59:59.999Z'),
        status: 'OPEN',
      };
      vi.spyOn(prisma.fiscalPeriod, 'findMany').mockResolvedValue([openFiscalPeriod] as any);
      vi.spyOn(prisma.fiscalPeriod, 'findUnique').mockResolvedValue(openFiscalPeriod as any);
      vi.spyOn(prisma.accountLedger, 'findMany').mockImplementation((async () => {
        trace.push('accountLedger.findMany');
        return [
          {
            id: ledgerLow,
            companyId: companyA,
            name: 'Accounts Receivable Control',
            isActive: true,
            group: { id: assetGroup.id, name: assetGroup.name, rootType: 'ASSET' },
          },
          {
            id: ledgerHigh,
            companyId: companyA,
            name: 'Operating Bank Account',
            isActive: true,
            group: { id: assetGroup.id, name: assetGroup.name, rootType: 'ASSET' },
          },
        ] as any;
      }) as any);
      vi.spyOn(prisma.journalEntry, 'findFirst').mockResolvedValue(null);
      const mockJournalDate = new Date('2026-06-15T00:00:00.000Z');
      vi.spyOn(prisma.journalEntry, 'findUnique').mockResolvedValue({
        id: journalId,
        voucherNumber: 'JV-2026-0001',
        companyId: companyA,
        entryDate: mockJournalDate,
        fiscalPeriodId: 'fp-1',
        narration: 'Lock ordering verification',
        reference: null,
        status: 'DRAFT',
        totalDebit: new Decimal(100),
        totalCredit: new Decimal(100),
        createdAt: mockJournalDate,
        updatedAt: mockJournalDate,
        lines: [],
      } as any);
      vi.spyOn(prisma.journalEntry, 'create').mockImplementation((async (args: any) => {
        trace.push('journalEntry.create');
        return {
          id: journalId,
          voucherNumber: 'JV-2026-0001',
          companyId: companyA,
          entryDate: mockJournalDate,
          status: args?.data?.status ?? 'DRAFT',
          totalDebit: new Decimal(100),
          totalCredit: new Decimal(100),
          createdAt: mockJournalDate,
          updatedAt: mockJournalDate,
          lines: [],
        } as any;
      }) as any);
      vi.spyOn(prisma, '$queryRaw').mockImplementation((async (strings: TemplateStringsArray, ...vals: any[]) => {
        const sql = Array.isArray(strings) ? strings.join(' ') : String(strings);
        if (sql.includes('FROM "AccountLedger"') && sql.includes('FOR SHARE')) {
          trace.push(`FOR_SHARE:AccountLedger:${vals[0]}`);
        } else if (sql.includes('FROM "JournalEntry"') && sql.includes('FOR UPDATE')) {
          trace.push(`FOR_UPDATE:JournalEntry:${vals[0]}`);
        } else if (sql.includes('FROM "Invoice"') && sql.includes('FOR UPDATE')) {
          trace.push(`FOR_UPDATE:Invoice:${vals[0]}`);
        }
        return [];
      }) as any);

      await JournalService.createJournal(adminA, {
        entryDate: '2026-06-15',
        narration: 'Lock ordering verification',
        autoPost: false,
        lines: [
          { ledgerId: ledgerHigh, debit: '100.0000', credit: '0.0000' },
          { ledgerId: ledgerLow, debit: '0.0000', credit: '100.0000' },
        ],
      });

      const createShareLow = trace.indexOf(`FOR_SHARE:AccountLedger:${ledgerLow}`);
      const createShareHigh = trace.indexOf(`FOR_SHARE:AccountLedger:${ledgerHigh}`);
      const createFindMany = trace.indexOf('accountLedger.findMany');
      const createInsert = trace.indexOf('journalEntry.create');
      expect(createShareLow).toBeGreaterThanOrEqual(0);
      expect(createShareHigh).toBeGreaterThan(createShareLow);
      expect(createFindMany).toBeGreaterThan(createShareHigh);
      expect(createInsert).toBeGreaterThan(createFindMany);

      // 2. JournalService.postJournal locks JournalEntry FOR UPDATE -> AccountLedger FOR SHARE (sorted) -> findMany -> updateMany
      trace.length = 0;
      const draftJournal = {
        id: journalId,
        companyId: companyA,
        voucherNumber: 'JV-2026-0001',
        status: 'DRAFT',
        entryDate: mockJournalDate,
        fiscalPeriodId: 'fp-1',
        narration: 'Lock ordering verification',
        reference: null,
        totalDebit: new Decimal(100),
        totalCredit: new Decimal(100),
        createdAt: mockJournalDate,
        updatedAt: mockJournalDate,
        lines: [
          {
            id: 'jl-h',
            ledgerId: ledgerHigh,
            lineNumber: 1,
            debit: new Decimal(100),
            credit: new Decimal(0),
            ledger: { code: '1010', name: 'Operating Bank Account', group: { rootType: 'ASSET' } },
          },
          {
            id: 'jl-l',
            ledgerId: ledgerLow,
            lineNumber: 2,
            debit: new Decimal(0),
            credit: new Decimal(100),
            ledger: { code: '1100', name: 'Accounts Receivable Control', group: { rootType: 'ASSET' } },
          },
        ],
      };
      vi.spyOn(prisma.journalEntry, 'findUnique')
        .mockResolvedValueOnce(draftJournal as any)
        .mockResolvedValueOnce({ ...draftJournal, status: 'POSTED' } as any);
      vi.spyOn(prisma.journalEntry, 'updateMany').mockImplementation((async () => {
        trace.push('journalEntry.updateMany');
        return { count: 1 } as any;
      }) as any);

      await JournalService.postJournal(adminA, journalId);

      const postJeLock = trace.indexOf(`FOR_UPDATE:JournalEntry:${journalId}`);
      const postShareLow = trace.indexOf(`FOR_SHARE:AccountLedger:${ledgerLow}`);
      const postShareHigh = trace.indexOf(`FOR_SHARE:AccountLedger:${ledgerHigh}`);
      const postFindMany = trace.indexOf('accountLedger.findMany');
      const postUpdate = trace.indexOf('journalEntry.updateMany');
      expect(postJeLock).toBeGreaterThanOrEqual(0);
      expect(postShareLow).toBeGreaterThan(postJeLock);
      expect(postShareHigh).toBeGreaterThan(postShareLow);
      expect(postFindMany).toBeGreaterThan(postShareHigh);
      expect(postUpdate).toBeGreaterThan(postFindMany);

      // 3. ReceiptService.createReceipt locks Invoice FOR UPDATE -> AccountLedger FOR SHARE (sorted) -> accountLedger.findUnique -> customerReceipt.create
      trace.length = 0;
      vi.spyOn(prisma.customer, 'findUnique').mockResolvedValue({
        id: customerId,
        companyId: companyA,
        name: 'Alpha Client',
        isActive: true,
        receivableLedgerId: ledgerLow,
      } as any);
      vi.spyOn(prisma.customer, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.companyBankAccount, 'findMany').mockResolvedValue([
        {
          id: 'cba-audit-new-3',
          ledgerId: ledgerHigh,
          bankName: 'Operating Bank',
          accountHolderName: 'CoreERP',
          accountType: 'CURRENT',
          isActive: true,
        },
      ] as any);
      vi.spyOn(prisma.customerReceipt, 'findFirst').mockResolvedValue(null);
      vi.spyOn(prisma.invoice, 'findUnique').mockResolvedValue({
        id: invoiceId,
        companyId: companyA,
        customerId,
        invoiceNumber: 'INV-001',
        status: 'ISSUED',
        currency: 'AED',
        totalAmount: new Decimal(100),
        amountPaid: new Decimal(0),
        balanceDue: new Decimal(100),
      } as any);
      vi.spyOn(prisma.accountLedger, 'findUnique').mockImplementation((async (args: any) => {
        trace.push(`accountLedger.findUnique:${args?.where?.id}`);
        if (args?.where?.id === ledgerHigh) {
          return {
            id: ledgerHigh,
            companyId: companyA,
            name: 'Operating Bank Account',
            isActive: true,
            paymentClassification: null,
            group: { id: assetGroup.id, name: 'Bank Accounts', rootType: 'ASSET' },
          } as any;
        }
        if (args?.where?.id === ledgerLow) {
          return {
            id: ledgerLow,
            companyId: companyA,
            name: 'Accounts Receivable',
            isActive: true,
            paymentClassification: 'CUSTOMER_RECEIVABLE',
            group: { id: assetGroup.id, name: 'Receivables', rootType: 'ASSET' },
          } as any;
        }
        return null;
      }) as any);
      vi.spyOn(JournalService, 'createJournal').mockImplementation((async () => {
        trace.push('JournalService.createJournal');
        return { id: journalId, voucherNumber: 'JV-RCPT-1' } as any;
      }) as any);
      vi.spyOn(prisma.customerReceipt, 'create').mockImplementation((async () => {
        trace.push('customerReceipt.create');
        return { id: 'rcpt-created-1', receiptNumber: 'RCPT-001' } as any;
      }) as any);
      vi.spyOn(prisma.receiptAllocation, 'create').mockResolvedValue({ id: 'ra-1' } as any);
      vi.spyOn(prisma.invoice, 'update').mockResolvedValue({ id: invoiceId } as any);
      vi.spyOn(ReceiptService, 'getReceiptById').mockResolvedValue({
        id: 'rcpt-created-1',
        receiptNumber: 'RCPT-001',
      } as any);

      await ReceiptService.createReceipt(adminA, {
        customerId,
        receiptDate: '2026-06-15',
        amount: 100,
        paymentMethod: 'BANK_TRANSFER',
        receivingLedgerId: ledgerHigh,
        allocations: [{ invoiceId, amount: 100 }],
      });

      const rcptInvLock = trace.indexOf(`FOR_UPDATE:Invoice:${invoiceId}`);
      const rcptShareLow = trace.indexOf(`FOR_SHARE:AccountLedger:${ledgerLow}`);
      const rcptShareHigh = trace.indexOf(`FOR_SHARE:AccountLedger:${ledgerHigh}`);
      const rcptReadHigh = trace.indexOf(`accountLedger.findUnique:${ledgerHigh}`);
      const rcptReadLow = trace.indexOf(`accountLedger.findUnique:${ledgerLow}`);
      const rcptCreate = trace.indexOf('customerReceipt.create');
      expect(rcptInvLock).toBeGreaterThanOrEqual(0);
      expect(rcptShareLow).toBeGreaterThan(rcptInvLock);
      expect(rcptShareHigh).toBeGreaterThan(rcptShareLow);
      expect(rcptReadHigh).toBeGreaterThan(rcptShareHigh);
      expect(rcptReadLow).toBeGreaterThan(rcptShareHigh);
      expect(rcptCreate).toBeGreaterThan(rcptReadLow);
    });

    it('NEW-4D & NEW-5: GET /api/company/employee-ledger-group returns pending ADMIN request with trimmed reason while preserving committed effective group, and accepts shared DTO with/without reason', async () => {
      const committedGroup: MockGroupRow = {
        id: 'grp-committed-2165',
        companyId: companyA,
        code: '2165',
        name: 'Committed Staff Payable',
        rootType: 'LIABILITY',
        isSystem: false,
      };
      const pendingGroup: MockGroupRow = {
        id: 'grp-pending-2166',
        companyId: companyA,
        code: '2166',
        name: 'Proposed Staff Payable',
        rootType: 'LIABILITY',
        isSystem: false,
      };
      groups.push(committedGroup, pendingGroup);

      // Shared DTO compiles both without reason and with optional reason / null reset
      const dtoWithoutReason: UpdateDefaultEmployeeLedgerGroupRequest = {
        groupId: committedGroup.id,
      };
      const dtoWithReason: UpdateDefaultEmployeeLedgerGroupRequest = {
        groupId: pendingGroup.id,
        reason: '   Quarterly payroll restructure   ',
      };
      const dtoNullReset: UpdateDefaultEmployeeLedgerGroupRequest = {
        groupId: null,
      };
      expect(dtoNullReset.groupId).toBeNull();

      // SUPER_ADMIN commits baseline group without reason
      await CompanyService.updateDefaultEmployeeLedgerGroup(superAdminA, dtoWithoutReason);

      // ADMIN submits pending request with reason via HTTP PUT
      authenticateAs(adminA);
      const putRes = await request(app)
        .put('/api/company/employee-ledger-group')
        .set('Authorization', 'Bearer valid-token')
        .send(dtoWithReason);
      expect(putRes.status).toBe(202);
      expect(putRes.body.pendingApproval).toBe(true);

      // HTTP GET returns pending request with trimmed reason AND keeps committed group active
      const getRes = await request(app)
        .get('/api/company/employee-ledger-group')
        .set('Authorization', 'Bearer valid-token');
      expect(getRes.status).toBe(200);
      expect(getRes.body.pendingApproval).toBe(true);
      expect(getRes.body.pendingChangeRequest?.status).toBe('PENDING');
      expect(getRes.body.pendingChangeRequest?.payload?.groupId).toBe(pendingGroup.id);
      expect(getRes.body.pendingChangeRequest?.payload?.reason).toBe(
        'Quarterly payroll restructure'
      );
      expect(getRes.body.configuredGroupId).toBe(committedGroup.id);
      expect(getRes.body.effectiveGroup?.id).toBe(committedGroup.id);
      expect(getRes.body.effectiveSource).toBe('EXPLICIT_SETTING');
    });
  });

  // ---------------------------------------------------------------------------
  // 10. BLOCKER 1 — Permanent GET Read-Only & Transactional COA Initialization
  // ---------------------------------------------------------------------------
  describe('10. BLOCKER 1 — Permanent GET Read-Only & Transactional COA Initialization', () => {
    const spyOnGetMutationMethods = () => {
      const mutationMethods = [
        'create',
        'createMany',
        'update',
        'updateMany',
        'upsert',
        'delete',
        'deleteMany',
      ] as const;
      const delegates = [
        ['accountGroup', prisma.accountGroup],
        ['companySetting', prisma.companySetting],
        ['companySettingsChangeRequest', prisma.companySettingsChangeRequest],
        ['auditLog', prisma.auditLog],
      ] as const;

      const spies: Array<{ label: string; spy: ReturnType<typeof vi.spyOn> }> = [];
      for (const [delegateName, delegate] of delegates) {
        for (const method of mutationMethods) {
          if (typeof (delegate as any)?.[method] === 'function') {
            const spy = vi.spyOn(delegate as any, method);
            spy.mockClear();
            spies.push({ label: `${delegateName}.${method}`, spy });
          }
        }
      }

      return {
        spies,
        expectNoMutations: () => {
          expect(spies.length).toBeGreaterThan(0);
          for (const { label, spy } of spies) {
            expect(spy, `Expected GET not to invoke prisma.${label}`).not.toHaveBeenCalled();
          }
        },
      };
    };

    it('GET /api/company/employee-ledger-group and CompanyService.getDefaultEmployeeLedgerGroup never call CoaService.ensureDefaultGroups/Tx and perform zero DB writes even when AccountGroups are empty', async () => {
      // Simulate a company with ZERO AccountGroups (no LIABILITY groups)
      groups = groups.filter((g) => g.companyId !== companyA);

      const ensureGroupsSpy = vi.spyOn(CoaService, 'ensureDefaultGroups');
      const ensureGroupsTxSpy = vi.spyOn(CoaService, 'ensureDefaultGroupsTx');
      const mutations = spyOnGetMutationMethods();
      const txSpy = vi.spyOn(prisma, '$transaction');
      txSpy.mockClear();
      auditLogSpy.mockClear();

      authenticateAs(adminA);
      const httpRes = await request(app)
        .get('/api/company/employee-ledger-group')
        .set('Authorization', 'Bearer valid-token');

      expect(httpRes.status).toBe(200);
      expect(httpRes.body.configuredGroupId).toBeNull();
      expect(httpRes.body.configuredGroup).toBeNull();
      expect(httpRes.body.effectiveGroup).toBeNull();
      expect(httpRes.body.effectiveSource).toBe('NONE');
      expect(httpRes.body.eligibleGroups).toEqual([]);
      expect(httpRes.body.configurationError).toMatch(
        /No eligible Employee\/Payroll LIABILITY Account Group/i
      );

      // Direct service invocation must also remain strictly read-only
      const svcRes = await CompanyService.getDefaultEmployeeLedgerGroup(superAdminA);
      expect(svcRes.effectiveGroup).toBeNull();
      expect(svcRes.effectiveSource).toBe('NONE');
      expect(svcRes.configurationError).toMatch(
        /No eligible Employee\/Payroll LIABILITY Account Group/i
      );

      // Zero COA seeding calls and zero DB mutations of any kind
      expect(ensureGroupsSpy).not.toHaveBeenCalled();
      expect(ensureGroupsTxSpy).not.toHaveBeenCalled();
      mutations.expectNoMutations();
      expect(txSpy).not.toHaveBeenCalled();
      expect(auditLogSpy).not.toHaveBeenCalled();

      // Company A still has 0 groups; Company B groups remain completely untouched
      expect(groups.filter((g) => g.companyId === companyA)).toHaveLength(0);
      expect(groups.filter((g) => g.companyId === companyB).length).toBeGreaterThan(0);
    });

    it('GET returns explicit valid LIABILITY group without writes, and never silently falls back for invalid, missing, or cross-company configured groups', async () => {
      const ensureGroupsSpy = vi.spyOn(CoaService, 'ensureDefaultGroups');
      const ensureGroupsTxSpy = vi.spyOn(CoaService, 'ensureDefaultGroupsTx');
      const mutations = spyOnGetMutationMethods();
      const txSpy = vi.spyOn(prisma, '$transaction');
      txSpy.mockClear();
      auditLogSpy.mockClear();

      // 1. Explicitly configured valid LIABILITY group in companyA
      const customLiab: MockGroupRow = {
        id: 'grp-explicit-liab-a',
        companyId: companyA,
        code: '2155',
        name: 'Staff Dues Payable',
        rootType: 'LIABILITY',
        isSystem: false,
      };
      groups.push(customLiab);
      settings.set(settingKey(companyA, DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY), customLiab.id);

      authenticateAs(adminA);
      const validRes = await request(app)
        .get('/api/company/employee-ledger-group')
        .set('Authorization', 'Bearer valid-token');

      expect(validRes.status).toBe(200);
      expect(validRes.body.configuredGroupId).toBe(customLiab.id);
      expect(validRes.body.configuredGroup?.id).toBe(customLiab.id);
      expect(validRes.body.effectiveGroup?.id).toBe(customLiab.id);
      expect(validRes.body.effectiveSource).toBe('EXPLICIT_SETTING');
      expect(validRes.body.configurationError).toBeNull();

      // 2. Explicitly configured non-LIABILITY (ASSET) group -> MUST NOT silently fall back to 2100
      const assetGroupA = groups.find((g) => g.companyId === companyA && g.rootType === 'ASSET')!;
      settings.set(settingKey(companyA, DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY), assetGroupA.id);

      const invalidTypeRes = await request(app)
        .get('/api/company/employee-ledger-group')
        .set('Authorization', 'Bearer valid-token');

      expect(invalidTypeRes.status).toBe(200);
      expect(invalidTypeRes.body.configuredGroupId).toBe(assetGroupA.id);
      expect(invalidTypeRes.body.configuredGroup).toBeNull();
      expect(invalidTypeRes.body.effectiveGroup).toBeNull();
      expect(invalidTypeRes.body.effectiveSource).toBe('NONE');
      expect(invalidTypeRes.body.configurationError).toMatch(
        /missing, belongs to another company, or is not a LIABILITY/i
      );

      // 3. Explicitly configured cross-company LIABILITY group (companyB) -> MUST NOT fall back or expose companyB
      const liabGroupB = groups.find((g) => g.companyId === companyB && g.code === '2100')!;
      settings.set(settingKey(companyA, DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY), liabGroupB.id);

      const crossTenantRes = await request(app)
        .get('/api/company/employee-ledger-group')
        .set('Authorization', 'Bearer valid-token');

      expect(crossTenantRes.status).toBe(200);
      expect(crossTenantRes.body.configuredGroupId).toBe(liabGroupB.id);
      expect(crossTenantRes.body.configuredGroup).toBeNull();
      expect(crossTenantRes.body.effectiveGroup).toBeNull();
      expect(crossTenantRes.body.effectiveSource).toBe('NONE');
      expect(crossTenantRes.body.configurationError).toMatch(
        /missing, belongs to another company, or is not a LIABILITY/i
      );
      expect(
        crossTenantRes.body.eligibleGroups.some((g: any) => g.id === liabGroupB.id)
      ).toBe(false);

      // Zero writes across all three GET checks
      expect(ensureGroupsSpy).not.toHaveBeenCalled();
      expect(ensureGroupsTxSpy).not.toHaveBeenCalled();
      mutations.expectNoMutations();
      expect(txSpy).not.toHaveBeenCalled();
      expect(auditLogSpy).not.toHaveBeenCalled();
    });

    it('GET returns configurationError without writes, transactions, or silent fallback when configured DEFAULT_EMPLOYEE_LEDGER_GROUP_ID does not exist', async () => {
      const nonExistentGroupId = '99999999-9999-4999-8999-999999999999';
      const initialCompanyAGroupIds = groups
        .filter((g) => g.companyId === companyA)
        .map((g) => g.id);
      const initialTotalGroups = groups.length;

      // CompanySetting points to a non-existent AccountGroup ID even though valid LIABILITY groups exist
      settings.set(
        settingKey(companyA, DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY),
        nonExistentGroupId
      );

      const ensureGroupsSpy = vi.spyOn(CoaService, 'ensureDefaultGroups');
      const ensureGroupsTxSpy = vi.spyOn(CoaService, 'ensureDefaultGroupsTx');
      const mutations = spyOnGetMutationMethods();
      const txSpy = vi.spyOn(prisma, '$transaction');
      txSpy.mockClear();
      auditLogSpy.mockClear();

      authenticateAs(adminA);
      const httpRes = await request(app)
        .get('/api/company/employee-ledger-group')
        .set('Authorization', 'Bearer valid-token');

      expect(httpRes.status).toBe(200);
      expect(httpRes.body.configuredGroupId).toBe(nonExistentGroupId);
      expect(httpRes.body.configuredGroup).toBeNull();
      expect(httpRes.body.effectiveGroup).toBeNull();
      expect(httpRes.body.effectiveSource).toBe('NONE');
      expect(httpRes.body.configurationError).toBe(
        'The configured Default Employee Ledger Group is missing, belongs to another company, or is not a LIABILITY account group. Please select a valid LIABILITY account group.'
      );
      expect(httpRes.body.eligibleGroups.length).toBeGreaterThan(0);

      // Direct service call must also preserve validation error with zero mutations and no silent fallback
      const svcRes = await CompanyService.getDefaultEmployeeLedgerGroup(superAdminA);
      expect(svcRes.configuredGroupId).toBe(nonExistentGroupId);
      expect(svcRes.configuredGroup).toBeNull();
      expect(svcRes.effectiveGroup).toBeNull();
      expect(svcRes.effectiveSource).toBe('NONE');
      expect(svcRes.configurationError).toBe(
        'The configured Default Employee Ledger Group is missing, belongs to another company, or is not a LIABILITY account group. Please select a valid LIABILITY account group.'
      );
      expect(svcRes.eligibleGroups.length).toBeGreaterThan(0);

      // Zero COA seeding, zero DB mutations, zero transactions, zero audit writes
      expect(ensureGroupsSpy).not.toHaveBeenCalled();
      expect(ensureGroupsTxSpy).not.toHaveBeenCalled();
      mutations.expectNoMutations();
      expect(txSpy).not.toHaveBeenCalled();
      expect(auditLogSpy).not.toHaveBeenCalled();

      // AccountGroups were neither created nor repaired
      expect(groups).toHaveLength(initialTotalGroups);
      expect(groups.filter((g) => g.companyId === companyA).map((g) => g.id)).toEqual(
        initialCompanyAGroupIds
      );
      expect(
        settings.get(settingKey(companyA, DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY))
      ).toBe(nonExistentGroupId);
    });

    it('Fresh Company setup (SetupService.bootstrapInitialSetup) initializes standard COA groups transactionally, is idempotent on repeat, and rolls back completely on initialization failure', async () => {
      vi.mocked(checkPostgresHealth).mockResolvedValue({
        status: 'connected',
        database: 'PostgreSQL',
        latencyMs: 2,
      });

      let setupCompanies: any[] = [];
      let setupUsers: any[] = [];
      let setupCurrencies: any[] = [];
      let setupGroups: any[] = [];
      let setupAudits: any[] = [];
      let failOnThirdGroupCreate = false;
      let groupCreateAttempt = 0;

      const makeTx = () => ({
        company: {
          count: vi.fn(async () => setupCompanies.length),
          findUnique: vi.fn(async ({ where }: any) =>
            setupCompanies.find((c) => c.code === where.code) || null
          ),
          create: vi.fn(async ({ data }: any) => {
            const row = { id: `comp-setup-${setupCompanies.length + 1}`, ...data };
            setupCompanies.push(row);
            return row;
          }),
        },
        user: {
          count: vi.fn(async ({ where }: any) =>
            setupUsers.filter((u) => !where?.role || u.role === where.role).length
          ),
          findFirst: vi.fn(async ({ where }: any) =>
            setupUsers.find((u) => u.email === where.email) || null
          ),
          create: vi.fn(async ({ data }: any) => {
            const row = { id: `user-setup-${setupUsers.length + 1}`, ...data };
            setupUsers.push(row);
            return row;
          }),
        },
        currencyConfig: {
          create: vi.fn(async ({ data }: any) => {
            const row = { id: `cur-setup-${setupCurrencies.length + 1}`, ...data };
            setupCurrencies.push(row);
            return row;
          }),
        },
        accountGroup: {
          count: vi.fn(async ({ where }: any) =>
            setupGroups.filter((g) => g.companyId === where.companyId).length
          ),
          create: vi.fn(async ({ data }: any) => {
            groupCreateAttempt += 1;
            if (failOnThirdGroupCreate && groupCreateAttempt === 3) {
              throw new Error('Simulated COA group initialization failure');
            }
            const row = { id: `grp-setup-${setupGroups.length + 1}`, ...data };
            setupGroups.push(row);
            return row;
          }),
        },
        auditLog: {
          create: vi.fn(async ({ data }: any) => {
            const row = { id: `aud-setup-${setupAudits.length + 1}`, ...data };
            setupAudits.push(row);
            return row;
          }),
        },
        $executeRawUnsafe: vi.fn(async () => 0),
      });

      vi.spyOn(prisma.company, 'count').mockImplementation((async () => setupCompanies.length) as any);
      vi.spyOn(prisma.user, 'count').mockImplementation((async (args: any) =>
        setupUsers.filter((u) => !args?.where?.role || u.role === args.where.role).length
      ) as any);
      vi.spyOn(prisma, '$transaction').mockImplementation((async (cb: any) => {
        const compSnap = setupCompanies.map((r) => ({ ...r }));
        const userSnap = setupUsers.map((r) => ({ ...r }));
        const curSnap = setupCurrencies.map((r) => ({ ...r }));
        const grpSnap = setupGroups.map((r) => ({ ...r }));
        const audSnap = setupAudits.map((r) => ({ ...r }));
        try {
          return await cb(makeTx());
        } catch (err) {
          setupCompanies = compSnap;
          setupUsers = userSnap;
          setupCurrencies = curSnap;
          setupGroups = grpSnap;
          setupAudits = audSnap;
          throw err;
        }
      }) as any);

      const bootstrapPayload = {
        company: {
          name: 'FreshCo ERP Ltd',
          code: 'FRESHCO',
          currency: 'INR',
          timezone: 'Asia/Kolkata',
        },
        superAdmin: {
          fullName: 'Founder Admin',
          email: 'founder@freshco.test',
          password: 'StrongPassword123!',
          confirmPassword: 'StrongPassword123!',
        },
      };

      // 1. Failure during COA group initialization rolls back the entire setup transaction
      failOnThirdGroupCreate = true;
      await expect(SetupService.bootstrapInitialSetup(bootstrapPayload)).rejects.toThrow(
        'Simulated COA group initialization failure'
      );
      expect(setupCompanies).toHaveLength(0);
      expect(setupUsers).toHaveLength(0);
      expect(setupCurrencies).toHaveLength(0);
      expect(setupGroups).toHaveLength(0);
      expect(setupAudits).toHaveLength(0);

      // 2. Clean fresh setup initializes Company + Currency + SuperAdmin + all 6 standard COA groups atomically
      failOnThirdGroupCreate = false;
      groupCreateAttempt = 0;
      const setupResult = await SetupService.bootstrapInitialSetup(bootstrapPayload);
      expect(setupResult.success).toBe(true);
      expect(setupCompanies).toHaveLength(1);
      expect(setupUsers).toHaveLength(1);
      expect(setupCurrencies).toHaveLength(1);
      expect(setupAudits).toHaveLength(1);
      expect(setupGroups.map((g) => g.code)).toEqual(['1000', '2000', '3000', '4000', '5000', '2100']);
      const liabilitiesGroup = setupGroups.find((g) => g.code === '2000');
      const empPayrollGroup = setupGroups.find((g) => g.code === '2100');
      expect(empPayrollGroup?.rootType).toBe('LIABILITY');
      expect(empPayrollGroup?.parentGroupId).toBe(liabilitiesGroup?.id);

      // 3. Repeated setup is rejected with 409 and creates zero duplicates
      await expect(SetupService.bootstrapInitialSetup(bootstrapPayload)).rejects.toMatchObject({
        statusCode: 409,
      });
      expect(setupGroups).toHaveLength(6);

      // 4. Repeated CoaService.ensureDefaultGroupsTx is a zero-write idempotent no-op
      const txRepeat = makeTx();
      await CoaService.ensureDefaultGroupsTx(txRepeat, setupResult.company.id);
      expect(txRepeat.accountGroup.create).not.toHaveBeenCalled();
      expect(setupGroups).toHaveLength(6);
    });

    it('Employee creation initializes required default groups transactionally and rolls back cleanly on COA initialization failure', async () => {
      // Start companyA with 0 AccountGroups
      groups = groups.filter((g) => g.companyId !== companyA);

      // 1. Force failure on 2nd group create -> entire createEmployee transaction rolls back
      let createCount = 0;
      const origGroupCreate = (prisma.accountGroup.create as any).getMockImplementation();
      vi.spyOn(prisma.accountGroup, 'create').mockImplementation((async (args: any) => {
        createCount += 1;
        if (createCount === 2) {
          throw new Error('Simulated DB error during employee COA init');
        }
        return origGroupCreate(args);
      }) as any);

      await expect(
        EmployeeService.createEmployee(adminA, {
          employeeCode: 'B1-FAIL',
          fullName: 'Rollback Employee',
          dateOfJoining: '2026-06-01',
        })
      ).rejects.toThrow('Simulated DB error during employee COA init');

      // Complete rollback: 0 groups, 0 employees, 0 ledgers for companyA
      expect(groups.filter((g) => g.companyId === companyA)).toHaveLength(0);
      expect(employees).toHaveLength(0);
      expect(ledgers).toHaveLength(0);

      // 2. Restore normal create -> employee creation initializes groups transactionally and links 2100
      vi.spyOn(prisma.accountGroup, 'create').mockImplementation(origGroupCreate);
      const created = await EmployeeService.createEmployee(adminA, {
        employeeCode: 'B1-OK',
        fullName: 'Initialized Employee',
        dateOfJoining: '2026-06-01',
      });

      expect(created.ledgerId).toBeTruthy();
      expect(groups.filter((g) => g.companyId === companyA).map((g) => g.code)).toEqual([
        '1000',
        '2000',
        '3000',
        '4000',
        '5000',
        '2100',
      ]);
      const empLedger = ledgers.find((l) => l.id === created.ledgerId);
      const empGroup = groups.find((g) => g.id === empLedger?.groupId);
      expect(empGroup?.code).toBe('2100');
      expect(empGroup?.rootType).toBe('LIABILITY');
    });

    it('Preserves Maker-Checker workflow and cross-company isolation with strictly read-only GET', async () => {
      // Seed a pending Maker-Checker request in companyB so we prove companyA GET never sees it
      changeRequests.push({
        id: 'cr-company-b-pending',
        companyId: companyB,
        requestedById: 'user-admin-b',
        status: 'PENDING',
        payload: {
          type: 'DEFAULT_EMPLOYEE_LEDGER_GROUP',
          operation: 'SET',
          settingKey: DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY,
          groupId: `grp-${companyB}-2100`,
          reason: 'Company B secret change',
        },
        createdAt: new Date(),
        updatedAt: new Date(),
        requestedBy: { fullName: 'Bob Beta', email: 'bob@beta.test' },
        reviewedBy: null,
      });

      const targetGroupA: MockGroupRow = {
        id: 'grp-mc-b1-a',
        companyId: companyA,
        code: '2190',
        name: 'Payroll Accruals Payable',
        rootType: 'LIABILITY',
        isSystem: false,
      };
      groups.push(targetGroupA);

      // Before companyA submits any request, companyA GET must NOT see companyB's pending request or groups
      authenticateAs(adminA);
      const preGet = await request(app)
        .get('/api/company/employee-ledger-group')
        .set('Authorization', 'Bearer valid-token');
      expect(preGet.status).toBe(200);
      expect(preGet.body.pendingApproval).toBe(false);
      expect(preGet.body.pendingChangeRequest).toBeUndefined();
      expect(preGet.body.eligibleGroups.every((g: any) => !g.id.includes(companyB))).toBe(true);

      // ADMIN submits Maker-Checker request (202)
      const putRes = await request(app)
        .put('/api/company/employee-ledger-group')
        .set('Authorization', 'Bearer valid-token')
        .send({ groupId: targetGroupA.id, reason: 'Route employee ledgers to 2190' });
      expect(putRes.status).toBe(202);
      expect(putRes.body.pendingApproval).toBe(true);

      // GET shows companyA pending request while remaining strictly read-only
      const ensureGroupsSpy = vi.spyOn(CoaService, 'ensureDefaultGroups');
      const groupCreateSpy = vi.spyOn(prisma.accountGroup, 'create');
      const midGet = await request(app)
        .get('/api/company/employee-ledger-group')
        .set('Authorization', 'Bearer valid-token');
      expect(midGet.status).toBe(200);
      expect(midGet.body.pendingApproval).toBe(true);
      expect(midGet.body.pendingChangeRequest?.payload?.groupId).toBe(targetGroupA.id);
      expect(midGet.body.effectiveSource).toBe('DEFAULT_FALLBACK');
      expect(ensureGroupsSpy).not.toHaveBeenCalled();
      expect(groupCreateSpy).not.toHaveBeenCalled();

      // SUPER_ADMIN approves -> setting applied atomically
      const approval = await CompanyService.approveChangeRequest(
        superAdminA,
        putRes.body.changeRequest.id,
        'corr-b1-approve'
      );
      expect(approval.request.status).toBe('APPROVED');

      const postGet = await request(app)
        .get('/api/company/employee-ledger-group')
        .set('Authorization', 'Bearer valid-token');
      expect(postGet.status).toBe(200);
      expect(postGet.body.pendingApproval).toBe(false);
      expect(postGet.body.configuredGroupId).toBe(targetGroupA.id);
      expect(postGet.body.effectiveSource).toBe('EXPLICIT_SETTING');
      expect(ensureGroupsSpy).not.toHaveBeenCalled();
      expect(groupCreateSpy).not.toHaveBeenCalled();
    });
  });
});
