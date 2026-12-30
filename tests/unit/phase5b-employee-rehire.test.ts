import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/server/app.js';
import { prisma } from '../../src/server/db/client.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { EmployeeService } from '../../src/server/services/employee.service.js';
import { UserService } from '../../src/server/services/user.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { WorkPolicyService } from '../../src/server/services/work-policy.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import {
  BiometricMappingService,
  BIOMETRIC_MAPPINGS_SETTING_KEY,
} from '../../src/server/services/biometric-mapping.service.js';
import { BranchScopePolicy } from '../../src/server/security/branch-scope.policy.js';
import {
  BackupCryptoService,
  BackupScryptParams,
} from '../../src/server/security/backup-crypto.service.js';
import { EncryptionService } from '../../src/server/security/encryption.service.js';
import {
  BACKUP_COMPANY_MODELS,
  CURRENT_BACKUP_MIGRATION_COUNT,
  CURRENT_BACKUP_SCHEMA_VERSION,
  sortSelfReferencingRows,
} from '../../src/server/services/backup-schema-registry.js';
import {
  RestoreValidationError,
  RestoreValidatorService,
} from '../../src/server/services/restore-validator.service.js';
import { AuthUser, Role } from '../../src/shared/types.js';
import { installUnitPrismaGuard } from '../helpers/unit-prisma-guard.js';

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const BRANCH_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const BRANCH_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const TERMINAL_A = '77777777-7777-4777-8777-777777777771';

const USER_SUPER = '10000000-0000-4000-8000-000000000001';
const USER_ADMIN = '10000000-0000-4000-8000-000000000002';
const USER_BRANCH_ADMIN = '10000000-0000-4000-8000-000000000004';
const USER_OLD_EMP = '10000000-0000-4000-8000-000000000010';
const USER_NEW_EMP = '10000000-0000-4000-8000-000000000020';

const EMP_OLD_ID = '30000000-0000-4000-8000-000000000010';
const EMP_NEW_ID = '30000000-0000-4000-8000-000000000020';
const EMP_THIRD_ID = '30000000-0000-4000-8000-000000000030';
const LEDGER_NEW_ID = '40000000-0000-4000-8000-000000000020';

const FAST_KDF: BackupScryptParams = { N: 16384, r: 8, p: 1, keyLen: 32 };
const BACKUP_PASSPHRASE = 'Phase5B-Validator-Passphrase-2026!#';

function makeActor(overrides: Partial<AuthUser> & { role: Role; id: string }): AuthUser {
  const isCompanyWide =
    overrides.isCompanyWide ??
    (overrides.role === 'SUPER_ADMIN' || overrides.role === 'ADMIN' || overrides.role === 'VICE_ADMIN');
  return {
    id: overrides.id,
    userId: overrides.userId ?? overrides.id,
    companyId: overrides.companyId ?? COMPANY_A,
    email: overrides.email ?? `${overrides.role.toLowerCase()}@acme.test`,
    fullName: overrides.fullName ?? `${overrides.role} Actor`,
    role: overrides.role,
    isActive: true,
    tokenVersion: 1,
    effectivePermissions: {} as any,
    allowedBranchIds: overrides.allowedBranchIds ?? (isCompanyWide ? [] : [BRANCH_A]),
    defaultBranchId: overrides.defaultBranchId ?? (isCompanyWide ? null : BRANCH_A),
    isCompanyWide,
  };
}

function makeExitedEmployee(overrides: Record<string, unknown> = {}) {
  return {
    id: EMP_OLD_ID,
    companyId: COMPANY_A,
    employeeCode: 'EMP-101',
    fullName: 'Anita Rao',
    email: 'anita.old@acme.test',
    phone: '+91-9000000001',
    address: 'Bengaluru',
    photoUrl: null,
    dateOfBirth: new Date('1992-05-10T00:00:00.000Z'),
    dateOfJoining: new Date('2024-01-15T00:00:00.000Z'),
    departmentId: null,
    designationId: null,
    branchId: BRANCH_A,
    shiftId: null,
    dailyWorkingHours: 8,
    monthlyLeaveAllowance: 4,
    employmentType: 'FULL_TIME',
    status: 'EXITED',
    notes: 'Completed employment period 1',
    biometricDeviceId: '101',
    userId: USER_OLD_EMP,
    ledgerId: '40000000-0000-4000-8000-000000000010',
    resignationDate: new Date('2026-06-01T00:00:00.000Z'),
    lastWorkingDate: new Date('2026-06-30T00:00:00.000Z'),
    resignationReason: 'Personal move',
    approvedById: USER_SUPER,
    approvedAt: new Date('2026-06-02T00:00:00.000Z'),
    previousEmployeeId: null,
    rehireReason: null,
    rehireApprovedById: null,
    rehireApprovedAt: null,
    createdAt: new Date('2024-01-15T00:00:00.000Z'),
    updatedAt: new Date('2026-06-30T00:00:00.000Z'),
    user: {
      id: USER_OLD_EMP,
      email: 'anita.old@acme.test',
      isActive: false,
      role: 'EMPLOYEE' as Role,
    },
    ...overrides,
  };
}

async function buildArchiveWithEmployees(
  tempDir: string,
  employees: Record<string, unknown>[]
): Promise<string> {
  const nowIso = '2026-12-30T00:00:00.000Z';
  const rowsByModel = new Map<string, Record<string, unknown>[]>();
  for (const desc of BACKUP_COMPANY_MODELS) {
    rowsByModel.set(desc.modelName, []);
  }
  rowsByModel.set('Company', [
    {
      id: COMPANY_A,
      code: 'ACME',
      name: 'Acme Rehire Test',
      currency: 'INR',
      timezone: 'UTC',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ]);
  rowsByModel.set('Branch', [
    {
      id: BRANCH_A,
      companyId: COMPANY_A,
      code: 'HQ',
      name: 'Headquarters',
      isHeadquarters: true,
      isActive: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ]);
  rowsByModel.set('User', [
    {
      id: USER_SUPER,
      companyId: COMPANY_A,
      email: 'super@acme.test',
      fullName: 'Super Admin',
      passwordHash: '$2a$10$abcdefghijklmnopqrstuu',
      role: 'SUPER_ADMIN',
      isActive: true,
      tokenVersion: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ]);
  rowsByModel.set('Employee', employees);

  const secretsPayload = {
    version: 1,
    companyId: COMPANY_A,
    secretCount: 0,
    secrets: {},
  };

  const archivePath = path.join(tempDir, `phase5b-${crypto.randomUUID()}.coreerp-backup`);
  await BackupCryptoService.writeEncryptedArchive({
    outputPath: archivePath,
    passphrase: BACKUP_PASSPHRASE,
    metadata: {
      backupId: crypto.randomUUID(),
      companyId: COMPANY_A,
      companyCode: 'ACME',
      companyName: 'Acme Rehire Test',
      createdAt: nowIso,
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
        const rows = rowsByModel.get(desc.modelName) || [];
        const ndjson = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length > 0 ? '\n' : '');
        await writer.writeBufferEntry({
          path: `db/${desc.modelName}.ndjson`,
          kind: 'database',
          content: Buffer.from(ndjson, 'utf8'),
          rowCount: rows.length,
        });
      }
      await writer.writeBufferEntry({
        path: 'secrets/bank-secrets.json',
        kind: 'secrets',
        content: Buffer.from(JSON.stringify(secretsPayload), 'utf8'),
      });
    },
  });
  return archivePath;
}

describe('Phase 5B: Complete Rehire Policy Enforcement (Unit & Contract Suite)', () => {
  beforeEach(() => {
    installUnitPrismaGuard();
    vi.spyOn(WorkPolicyService, 'resolveCompanyTimezone').mockResolvedValue('UTC');
    vi.spyOn(WorkPolicyService, 'listRevisionsForEmployee').mockResolvedValue([]);
    vi.spyOn(BiometricMappingService, 'listMappingsForEmployee').mockResolvedValue([]);
    vi.spyOn(CompanyService, 'getPermittedMonthlyLeaveAllowances').mockResolvedValue([2, 3, 4]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('1. EXITED Employee Immutability Enforcement', () => {
    it('blocks updateEmployee, activateEmployee, deactivateEmployee, createEmployeeLogin, linkEmployeeLedger, createSalaryRevision, createWorkPolicyRevision, and biometric mapping edits on EXITED employees with 409 EMPLOYEE_EXITED_IMMUTABLE', async () => {
      const superActor = makeActor({ id: USER_SUPER, role: 'SUPER_ADMIN' });
      const exitedRow = makeExitedEmployee({ userId: null, ledgerId: null });

      vi.spyOn(prisma.employee, 'findFirst').mockResolvedValue(exitedRow as any);
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValue(exitedRow as any);
      vi.spyOn(prisma, '$transaction').mockImplementation((async (fn: any) =>
        fn({
          employee: {
            findFirst: vi.fn().mockResolvedValue(exitedRow),
            findUnique: vi.fn().mockResolvedValue(exitedRow),
          },
        })) as any);
      const updateSpy = vi.spyOn(prisma.employee, 'update');

      await expect(
        EmployeeService.updateEmployee(superActor, EMP_OLD_ID, { fullName: 'Edited Exited' })
      ).rejects.toMatchObject({ statusCode: 409, code: 'EMPLOYEE_EXITED_IMMUTABLE' });

      await expect(
        EmployeeService.activateEmployee(superActor, EMP_OLD_ID)
      ).rejects.toMatchObject({ statusCode: 409, code: 'EMPLOYEE_EXITED_IMMUTABLE' });

      await expect(
        EmployeeService.deactivateEmployee(superActor, EMP_OLD_ID)
      ).rejects.toMatchObject({ statusCode: 409, code: 'EMPLOYEE_EXITED_IMMUTABLE' });

      await expect(
        EmployeeService.createEmployeeLogin(superActor, EMP_OLD_ID, {
          email: 'new-login@acme.test',
          password: 'ValidPassword#123',
          role: 'EMPLOYEE',
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'EMPLOYEE_EXITED_IMMUTABLE' });

      await expect(
        EmployeeService.linkEmployeeLedger(superActor, EMP_OLD_ID, { ledgerId: LEDGER_NEW_ID })
      ).rejects.toMatchObject({ statusCode: 409, code: 'EMPLOYEE_EXITED_IMMUTABLE' });

      await expect(
        EmployeeService.createSalaryRevision(superActor, EMP_OLD_ID, {
          fixedSalary: 90000,
          effectiveFrom: '2026-07-01',
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'EMPLOYEE_EXITED_IMMUTABLE' });

      await expect(
        EmployeeService.createWorkPolicyRevision(superActor, EMP_OLD_ID, {
          effectiveFrom: '2026-07-01',
          dailyWorkingHours: 8,
          monthlyLeaveAllowance: 4,
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'EMPLOYEE_EXITED_IMMUTABLE' });

      await expect(
        BiometricMappingService.replaceEmployeeMappings(superActor, EMP_OLD_ID, [
          { terminalId: TERMINAL_A, enrollmentId: '101', source: 'EXPLICIT' },
        ])
      ).rejects.toMatchObject({ statusCode: 409, code: 'EMPLOYEE_EXITED_IMMUTABLE' });

      expect(updateSpy).not.toHaveBeenCalled();
    });

    it('blocks direct creation or update with status EXITED at both service and HTTP controller layers', async () => {
      const app = createApp();
      const superActor = makeActor({ id: USER_SUPER, role: 'SUPER_ADMIN' });

      await expect(
        EmployeeService.createEmployee(superActor, {
          employeeCode: 'EMP-DIRECT-EXIT',
          fullName: 'Direct Exit',
          dateOfJoining: '2026-07-01',
          status: 'EXITED',
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'EMPLOYEE_EXITED_IMMUTABLE' });

      const superToken = AuthService.generateSessionToken({
        userId: USER_SUPER,
        companyId: COMPANY_A,
        email: 'super@acme.test',
        role: 'SUPER_ADMIN',
        tokenVersion: 1,
      });
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
        id: USER_SUPER,
        companyId: COMPANY_A,
        email: 'super@acme.test',
        fullName: 'Super Admin',
        role: 'SUPER_ADMIN',
        isActive: true,
        tokenVersion: 1,
        company: { id: COMPANY_A, code: 'ACME', name: 'Acme', currency: 'INR', timezone: 'UTC' },
      } as any);
      vi.spyOn(PermissionService, 'getEffectivePermissionsForRole').mockResolvedValue({
        EMPLOYEE: ['VIEW', 'CREATE', 'EDIT', 'DEACTIVATE'],
      } as any);
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);

      const postRes = await request(app)
        .post('/api/employees')
        .set('Authorization', `Bearer ${superToken}`)
        .send({
          employeeCode: 'EMP-DIRECT-EXIT',
          fullName: 'Direct Exit',
          dateOfJoining: '2026-07-01',
          status: 'EXITED',
        });
      expect(postRes.status).toBe(409);
      expect(postRes.body.error.code).toBe('EMPLOYEE_EXITED_IMMUTABLE');

      const patchRes = await request(app)
        .patch(`/api/employees/${EMP_OLD_ID}`)
        .set('Authorization', `Bearer ${superToken}`)
        .send({ status: 'EXITED' });
      expect(patchRes.status).toBe(409);
      expect(patchRes.body.error.code).toBe('EMPLOYEE_EXITED_IMMUTABLE');
    });
  });

  describe('2. Permanent Deactivation of Users Linked to EXITED Employees', () => {
    it('blocks UserService.updateUserStatus, updateUserRole, resetUserPassword, EmployeeService.toggleEmployeeLoginStatus, and BranchScopePolicy.assignUserBranchAccess with 409 USER_PERMANENTLY_DEACTIVATED_RESIGNED', async () => {
      const superActor = makeActor({ id: USER_SUPER, role: 'SUPER_ADMIN' });
      const oldUserRecord = {
        id: USER_OLD_EMP,
        companyId: COMPANY_A,
        email: 'anita.old@acme.test',
        fullName: 'Anita Rao',
        role: 'EMPLOYEE' as Role,
        isActive: false,
        tokenVersion: 2,
      };
      const exitedEmp = makeExitedEmployee();

      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(oldUserRecord as any);
      vi.spyOn(prisma.user, 'findFirst').mockResolvedValue(oldUserRecord as any);
      vi.spyOn(prisma.employee, 'findFirst').mockResolvedValue(exitedEmp as any);
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValue(exitedEmp as any);
      const userUpdateSpy = vi.spyOn(prisma.user, 'update');

      await expect(
        UserService.updateUserStatus(superActor, USER_OLD_EMP, true)
      ).rejects.toMatchObject({ statusCode: 409, code: 'USER_PERMANENTLY_DEACTIVATED_RESIGNED' });

      await expect(
        UserService.updateUserRole(superActor, USER_OLD_EMP, 'ADMIN')
      ).rejects.toMatchObject({ statusCode: 409, code: 'USER_PERMANENTLY_DEACTIVATED_RESIGNED' });

      await expect(
        UserService.resetUserPassword(superActor, USER_OLD_EMP, 'ResetPass#2026!')
      ).rejects.toMatchObject({ statusCode: 409, code: 'USER_PERMANENTLY_DEACTIVATED_RESIGNED' });

      await expect(
        EmployeeService.toggleEmployeeLoginStatus(superActor, EMP_OLD_ID, true)
      ).rejects.toMatchObject({ statusCode: 409, code: 'USER_PERMANENTLY_DEACTIVATED_RESIGNED' });

      const txMock: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: USER_OLD_EMP }]),
        $queryRawUnsafe: vi.fn().mockResolvedValue([{ id: USER_OLD_EMP }]),
        user: { findFirst: vi.fn().mockResolvedValue({ id: USER_OLD_EMP, companyId: COMPANY_A }) },
        branch: { findFirst: vi.fn().mockResolvedValue({ id: BRANCH_A, companyId: COMPANY_A, isActive: true }) },
        employee: { findFirst: vi.fn().mockResolvedValue({ id: EMP_OLD_ID, employeeCode: 'EMP-101', status: 'EXITED' }) },
        userBranchAccess: {
          create: vi.fn(),
          findFirst: vi.fn().mockResolvedValue({ id: 'uba-1', companyId: COMPANY_A, userId: USER_OLD_EMP, branchId: BRANCH_A, isPrimary: false }),
          updateMany: vi.fn(),
          update: vi.fn(),
        },
      };
      await expect(
        BranchScopePolicy.assignUserBranchAccess(
          { companyId: COMPANY_A, userId: USER_OLD_EMP, branchId: BRANCH_A, isPrimary: true },
          txMock
        )
      ).rejects.toMatchObject({ statusCode: 409, code: 'USER_PERMANENTLY_DEACTIVATED_RESIGNED' });
      expect(txMock.userBranchAccess.create).not.toHaveBeenCalled();

      await expect(
        BranchScopePolicy.reassignPrimaryBranch(
          { companyId: COMPANY_A, userId: USER_OLD_EMP, newPrimaryBranchId: BRANCH_A },
          txMock
        )
      ).rejects.toMatchObject({ statusCode: 409, code: 'USER_PERMANENTLY_DEACTIVATED_RESIGNED' });
      expect(txMock.userBranchAccess.findFirst).not.toHaveBeenCalled();
      expect(txMock.userBranchAccess.updateMany).not.toHaveBeenCalled();
      expect(txMock.userBranchAccess.update).not.toHaveBeenCalled();
      expect(userUpdateSpy).not.toHaveBeenCalled();
    });

    it('blocks UserService.createUser from attaching a new User to an EXITED employee (409 EMPLOYEE_EXITED_IMMUTABLE)', async () => {
      const superActor = makeActor({ id: USER_SUPER, role: 'SUPER_ADMIN' });
      const userCreateSpy = vi.fn();
      const txMock: any = {
        user: {
          findUnique: vi.fn().mockResolvedValue(null),
          create: userCreateSpy,
        },
        employee: {
          findUnique: vi.fn().mockResolvedValue(makeExitedEmployee({ userId: null })),
          findFirst: vi.fn().mockResolvedValue(makeExitedEmployee({ userId: null })),
        },
      };
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValue(makeExitedEmployee({ userId: null }) as any);
      vi.spyOn(prisma.employee, 'findFirst').mockResolvedValue(makeExitedEmployee({ userId: null }) as any);
      vi.spyOn(prisma, '$transaction').mockImplementation((async (fn: any) => fn(txMock)) as any);

      await expect(
        UserService.createUser(superActor, {
          email: 'attach-exited@acme.test',
          fullName: 'Anita Rao',
          password: 'ValidPassword#123',
          role: 'EMPLOYEE',
          employeeId: EMP_OLD_ID,
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'EMPLOYEE_EXITED_IMMUTABLE' });
      expect(userCreateSpy).not.toHaveBeenCalled();
    });
  });

  describe('3. Rehire Eligibility, Identity Uniqueness & Date Overlap Rules', () => {
    function setupRehireTxMock(prevEmpOverride: Record<string, unknown> = {}, overrides: Record<string, any> = {}) {
      const prevEmp = makeExitedEmployee(prevEmpOverride);
      const txMock: any = {
        $queryRawUnsafe: vi.fn().mockResolvedValue([{ id: prevEmp.id }]),
        $executeRawUnsafe: vi.fn().mockResolvedValue(0),
        employee: {
          findFirst: vi.fn(async (args: any) => {
            if (args?.where?.id === prevEmp.id) return prevEmp;
            if (args?.where?.previousEmployeeId === prevEmp.id) return overrides.existingSuccessor ?? null;
            if (args?.where?.employeeCode) return overrides.dupCode ?? null;
            return null;
          }),
          create: vi.fn(async ({ data }: any) => ({
            id: EMP_NEW_ID,
            ...data,
            createdAt: new Date('2026-08-01T00:00:00.000Z'),
            updatedAt: new Date('2026-08-01T00:00:00.000Z'),
          })),
          findUnique: vi.fn(async () => ({
            id: EMP_NEW_ID,
            companyId: COMPANY_A,
            employeeCode: 'EMP-201',
            fullName: 'Anita Rao',
            email: 'anita.rehire@acme.test',
            phone: '+91-9000000001',
            address: 'Bengaluru',
            dateOfBirth: new Date('1992-05-10T00:00:00.000Z'),
            dateOfJoining: new Date('2026-08-01T00:00:00.000Z'),
            departmentId: null,
            designationId: null,
            branchId: BRANCH_A,
            shiftId: null,
            dailyWorkingHours: 8,
            monthlyLeaveAllowance: 4,
            employmentType: 'FULL_TIME',
            status: 'ACTIVE',
            notes: null,
            biometricDeviceId: null,
            userId: USER_NEW_EMP,
            ledgerId: LEDGER_NEW_ID,
            resignationDate: null,
            lastWorkingDate: null,
            resignationReason: null,
            approvedById: null,
            approvedAt: null,
            previousEmployeeId: prevEmp.id,
            rehireReason: 'Returned as Senior Lead',
            rehireApprovedById: USER_SUPER,
            rehireApprovedAt: new Date('2026-08-01T00:00:00.000Z'),
            department: null,
            designation: null,
            branch: { id: BRANCH_A, code: 'HQ', name: 'Headquarters' },
            shift: null,
            user: { email: 'anita.rehire@acme.test', isActive: true },
            previousEmployee: { id: prevEmp.id, employeeCode: prevEmp.employeeCode, fullName: prevEmp.fullName },
            rehiredEmployees: [],
            ledger: { code: 'EMP-EMP-201', name: 'Anita Rao (EMP-201)' },
            salaryRevisions: [{ fixedSalary: '95000.00' }],
            _count: { salaryRevisions: 1 },
            createdAt: new Date('2026-08-01T00:00:00.000Z'),
            updatedAt: new Date('2026-08-01T00:00:00.000Z'),
          })),
        },
        user: {
          findUnique: vi.fn().mockResolvedValue(overrides.dupUser ?? null),
          create: vi.fn(async ({ data }: any) => ({ id: USER_NEW_EMP, ...data })),
        },
        branch: {
          findFirst: vi.fn().mockResolvedValue(
            overrides.targetBranch === undefined
              ? { id: BRANCH_A, code: 'HQ', name: 'Headquarters', isActive: true }
              : overrides.targetBranch
          ),
        },
        salaryRevision: {
          create: vi.fn().mockResolvedValue({ id: 'sal-new-1' }),
        },
        auditLog: {
          create: vi.fn().mockResolvedValue({ id: 'audit-rehire-1' }),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementation((async (fn: any) => fn(txMock)) as any);
      vi.spyOn(EmployeeService as any, 'provisionEmployeeMainLedgerTx').mockResolvedValue({
        ledger: { id: LEDGER_NEW_ID, code: 'EMP-EMP-201', name: 'Anita Rao (EMP-201)' },
      });
      vi.spyOn(WorkPolicyService, 'createInitialRevisionTx').mockResolvedValue({} as any);
      vi.spyOn(BiometricMappingService, 'deactivateMappingsForEmployee').mockResolvedValue(1);
      return txMock;
    }

    it('rejects rehire of ACTIVE/INACTIVE employee, active previous User, and already-rehired employee', async () => {
      const superActor = makeActor({ id: USER_SUPER, role: 'SUPER_ADMIN' });
      const basePayload = {
        employeeCode: 'EMP-201',
        dateOfJoining: '2026-08-01',
        branchId: BRANCH_A,
        loginEmail: 'anita.rehire@acme.test',
        loginPassword: 'StrongRehirePassword#2026!',
        loginRole: 'EMPLOYEE' as Role,
      };

      setupRehireTxMock({ status: 'ACTIVE' });
      await expect(
        EmployeeService.rehireEmployee(superActor, EMP_OLD_ID, basePayload)
      ).rejects.toMatchObject({ statusCode: 409, code: 'REHIRE_REQUIRES_EXITED_EMPLOYEE' });

      setupRehireTxMock({ status: 'INACTIVE' });
      await expect(
        EmployeeService.rehireEmployee(superActor, EMP_OLD_ID, basePayload)
      ).rejects.toMatchObject({ statusCode: 409, code: 'REHIRE_REQUIRES_EXITED_EMPLOYEE' });

      setupRehireTxMock({
        status: 'EXITED',
        user: { id: USER_OLD_EMP, email: 'anita.old@acme.test', isActive: true, role: 'EMPLOYEE' },
      });
      await expect(
        EmployeeService.rehireEmployee(superActor, EMP_OLD_ID, basePayload)
      ).rejects.toMatchObject({ statusCode: 409, code: 'PREVIOUS_USER_STILL_ACTIVE' });

      setupRehireTxMock(
        { status: 'EXITED' },
        { existingSuccessor: { id: EMP_NEW_ID, employeeCode: 'EMP-201' } }
      );
      await expect(
        EmployeeService.rehireEmployee(superActor, EMP_OLD_ID, basePayload)
      ).rejects.toMatchObject({ statusCode: 409, code: 'EMPLOYEE_ALREADY_REHIRED' });
    });

    it('rejects reusing old employeeCode, duplicate company employeeCode, reusing old loginEmail, and duplicate loginEmail', async () => {
      const superActor = makeActor({ id: USER_SUPER, role: 'SUPER_ADMIN' });

      setupRehireTxMock();
      await expect(
        EmployeeService.rehireEmployee(superActor, EMP_OLD_ID, {
          employeeCode: 'emp-101',
          dateOfJoining: '2026-08-01',
          branchId: BRANCH_A,
          loginEmail: 'anita.rehire@acme.test',
          loginPassword: 'StrongRehirePassword#2026!',
          loginRole: 'EMPLOYEE',
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'DUPLICATE_EMPLOYEE_CODE' });

      setupRehireTxMock({}, { dupCode: { id: 'other-emp' } });
      await expect(
        EmployeeService.rehireEmployee(superActor, EMP_OLD_ID, {
          employeeCode: 'EMP-999',
          dateOfJoining: '2026-08-01',
          branchId: BRANCH_A,
          loginEmail: 'anita.rehire@acme.test',
          loginPassword: 'StrongRehirePassword#2026!',
          loginRole: 'EMPLOYEE',
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'DUPLICATE_EMPLOYEE_CODE' });

      setupRehireTxMock();
      await expect(
        EmployeeService.rehireEmployee(superActor, EMP_OLD_ID, {
          employeeCode: 'EMP-201',
          dateOfJoining: '2026-08-01',
          branchId: BRANCH_A,
          loginEmail: 'ANITA.OLD@acme.test',
          loginPassword: 'StrongRehirePassword#2026!',
          loginRole: 'EMPLOYEE',
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'REHIRE_EMAIL_REUSE_FORBIDDEN' });

      setupRehireTxMock({}, { dupUser: { id: 'other-user' } });
      await expect(
        EmployeeService.rehireEmployee(superActor, EMP_OLD_ID, {
          employeeCode: 'EMP-201',
          dateOfJoining: '2026-08-01',
          branchId: BRANCH_A,
          loginEmail: 'taken@acme.test',
          loginPassword: 'StrongRehirePassword#2026!',
          loginRole: 'EMPLOYEE',
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'DUPLICATE_LOGIN_EMAIL' });
    });

    it('rejects overlapping rehire dates and supports legacy EXITED records without resignationDate/lastWorkingDate', async () => {
      const superActor = makeActor({ id: USER_SUPER, role: 'SUPER_ADMIN' });

      setupRehireTxMock();
      await expect(
        EmployeeService.rehireEmployee(superActor, EMP_OLD_ID, {
          employeeCode: 'EMP-201',
          dateOfJoining: '2026-06-30',
          branchId: BRANCH_A,
          loginEmail: 'anita.rehire@acme.test',
          loginPassword: 'StrongRehirePassword#2026!',
          loginRole: 'EMPLOYEE',
        })
      ).rejects.toMatchObject({ statusCode: 400, code: 'REHIRE_DATE_OVERLAPS_PREVIOUS_EMPLOYMENT' });

      setupRehireTxMock({ lastWorkingDate: null, resignationDate: new Date('2026-06-01T00:00:00.000Z') });
      await expect(
        EmployeeService.rehireEmployee(superActor, EMP_OLD_ID, {
          employeeCode: 'EMP-201',
          dateOfJoining: '2026-06-01',
          branchId: BRANCH_A,
          loginEmail: 'anita.rehire@acme.test',
          loginPassword: 'StrongRehirePassword#2026!',
          loginRole: 'EMPLOYEE',
        })
      ).rejects.toMatchObject({ statusCode: 400, code: 'REHIRE_DATE_OVERLAPS_PREVIOUS_EMPLOYMENT' });

      setupRehireTxMock({ resignationDate: null, lastWorkingDate: null, dateOfJoining: new Date('2024-01-15T00:00:00.000Z') });
      await expect(
        EmployeeService.rehireEmployee(superActor, EMP_OLD_ID, {
          employeeCode: 'EMP-201',
          dateOfJoining: '2023-12-31',
          branchId: BRANCH_A,
          loginEmail: 'anita.rehire@acme.test',
          loginPassword: 'StrongRehirePassword#2026!',
          loginRole: 'EMPLOYEE',
        })
      ).rejects.toMatchObject({ statusCode: 400, code: 'REHIRE_DATE_OVERLAPS_PREVIOUS_EMPLOYMENT' });

      setupRehireTxMock({ resignationDate: null, lastWorkingDate: null, dateOfJoining: new Date('2024-01-15T00:00:00.000Z') });
      const legacyResult = await EmployeeService.rehireEmployee(superActor, EMP_OLD_ID, {
        employeeCode: 'EMP-201',
        dateOfJoining: '2026-08-01',
        branchId: BRANCH_A,
        loginEmail: 'anita.rehire@acme.test',
        loginPassword: 'StrongRehirePassword#2026!',
        loginRole: 'EMPLOYEE',
        rehireReason: 'Returned as Senior Lead',
        initialSalary: 95000,
      });
      expect(legacyResult.employee.id).toBe(EMP_NEW_ID);
      expect(legacyResult.employee.previousEmployeeId).toBe(EMP_OLD_ID);
    });

    it('writes atomic EMPLOYEE_REHIRED audit log inside transaction with ZERO password or passwordHash leakage', async () => {
      const superActor = makeActor({ id: USER_SUPER, role: 'SUPER_ADMIN' });
      const txMock = setupRehireTxMock();
      const rawPassword = 'UltraSecretRehirePassword#9988!';

      const result = await EmployeeService.rehireEmployee(superActor, EMP_OLD_ID, {
        employeeCode: 'EMP-201',
        dateOfJoining: '2026-08-01',
        branchId: BRANCH_A,
        loginEmail: 'anita.rehire@acme.test',
        loginPassword: rawPassword,
        loginRole: 'EMPLOYEE',
        rehireReason: 'Returned as Senior Lead',
      });

      const rehireAuditCall = txMock.auditLog.create.mock.calls.find(
        (call: any[]) => call[0]?.data?.action === 'EMPLOYEE_REHIRED'
      );
      expect(rehireAuditCall).toBeDefined();

      const serializedAudit = JSON.stringify(rehireAuditCall![0].data);
      const serializedResponse = JSON.stringify(result);
      expect(serializedAudit).not.toContain(rawPassword);
      expect(serializedAudit).not.toContain('$2a$');
      expect(serializedAudit).not.toContain('$2b$');
      expect(serializedAudit).not.toContain('passwordHash');
      expect(serializedAudit).not.toContain('loginPassword');
      expect(serializedResponse).not.toContain(rawPassword);
      expect(serializedResponse).not.toContain('passwordHash');
    });

    it('creates a new active primary UserBranchAccess atomically inside the transaction when rehiring with role BRANCH_ADMIN', async () => {
      const superActor = makeActor({ id: USER_SUPER, role: 'SUPER_ADMIN' });
      const createdBranchAccessId = '50000000-0000-4000-8000-000000000099';
      const txMock = setupRehireTxMock(
        {},
        { targetBranch: { id: BRANCH_B, code: 'WEST', name: 'West Branch', isActive: true } }
      );
      txMock.user.findFirst = vi.fn().mockResolvedValue({ id: USER_NEW_EMP, companyId: COMPANY_A });
      txMock.userBranchAccess = {
        findFirst: vi.fn().mockResolvedValue(null),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        create: vi.fn().mockResolvedValue({
          id: createdBranchAccessId,
          companyId: COMPANY_A,
          userId: USER_NEW_EMP,
          branchId: BRANCH_B,
          isPrimary: true,
        }),
      };

      const assignSpy = vi.spyOn(BranchScopePolicy, 'assignUserBranchAccess');

      const result = await EmployeeService.rehireEmployee(superActor, EMP_OLD_ID, {
        employeeCode: 'EMP-202',
        dateOfJoining: '2026-08-01',
        branchId: BRANCH_B,
        loginEmail: 'anita.branchadmin@acme.test',
        loginPassword: 'StrongRehirePassword#2026!',
        loginRole: 'BRANCH_ADMIN',
        rehireReason: 'Promoted to West Branch Lead',
      });

      expect(result.user.id).toBe(USER_NEW_EMP);
      expect(result.user.role).toBe('BRANCH_ADMIN');
      expect(assignSpy).toHaveBeenCalledTimes(1);
      expect(assignSpy).toHaveBeenCalledWith(
        {
          companyId: COMPANY_A,
          userId: USER_NEW_EMP,
          branchId: BRANCH_B,
          isPrimary: true,
        },
        txMock
      );
      expect(txMock.userBranchAccess.create).toHaveBeenCalledTimes(1);
      expect(txMock.userBranchAccess.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            companyId: COMPANY_A,
            userId: USER_NEW_EMP,
            branchId: BRANCH_B,
            isPrimary: true,
            isActive: true,
          }),
        })
      );
      const rehireAuditCall = txMock.auditLog.create.mock.calls.find(
        (call: any[]) => call[0]?.data?.action === 'EMPLOYEE_REHIRED'
      );
      expect(rehireAuditCall).toBeDefined();
      const parsedAuditDetails = JSON.parse(rehireAuditCall![0].data.details);
      expect(parsedAuditDetails.createdBranchAccessId).toBe(createdBranchAccessId);
    });
  });

  describe('4. HTTP Route RBAC, Role Ceiling & Branch Isolation', () => {
    function stubAuthActor(
      actor: { id: string; role: Role; email: string },
      perms: Record<string, string[]>,
      allowedBranches?: string[]
    ) {
      const token = AuthService.generateSessionToken({
        userId: actor.id,
        companyId: COMPANY_A,
        email: actor.email,
        role: actor.role,
        tokenVersion: 1,
      });
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
        id: actor.id,
        companyId: COMPANY_A,
        email: actor.email,
        fullName: `${actor.role} User`,
        role: actor.role,
        isActive: true,
        tokenVersion: 1,
        company: { id: COMPANY_A, code: 'ACME', name: 'Acme', currency: 'INR', timezone: 'UTC' },
      } as any);
      vi.spyOn(PermissionService, 'getEffectivePermissionsForRole').mockResolvedValue(perms as any);
      vi.spyOn(PermissionService, 'hasPermission').mockImplementation(
        async (_cid, _role, mod, act) => Array.isArray(perms[mod]) && perms[mod].includes(act)
      );
      if (allowedBranches) {
        vi.spyOn(BranchScopePolicy, 'resolveUserBranchContextFromDb').mockResolvedValue({
          isCompanyWide: false,
          allowedBranchIds: Object.freeze(allowedBranches),
          defaultBranchId: allowedBranches[0] ?? null,
        });
      }
      return token;
    }

    it('requires BOTH EMPLOYEE:CREATE and USER:CREATE, blocks BRANCH_ADMIN, blocks ADMIN assigning SUPER_ADMIN, and returns 201 for authorized ADMIN', async () => {
      const app = createApp();
      vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
      const payload = {
        employeeCode: 'EMP-201',
        dateOfJoining: '2026-08-01',
        branchId: BRANCH_A,
        loginEmail: 'anita.rehire@acme.test',
        loginPassword: 'StrongRehirePassword#2026!',
        loginRole: 'EMPLOYEE' as Role,
      };

      const noUserCreateToken = stubAuthActor(
        { id: USER_ADMIN, role: 'ADMIN', email: 'admin@acme.test' },
        { EMPLOYEE: ['VIEW', 'CREATE', 'EDIT'], USER: ['VIEW'] }
      );
      const resNoUserCreate = await request(app)
        .post(`/api/employees/${EMP_OLD_ID}/rehire`)
        .set('Authorization', `Bearer ${noUserCreateToken}`)
        .send(payload);
      expect(resNoUserCreate.status).toBe(403);
      expect(resNoUserCreate.body.error.code).toBe('FORBIDDEN_PERMISSION_DENIED');

      const baToken = stubAuthActor(
        { id: USER_BRANCH_ADMIN, role: 'BRANCH_ADMIN', email: 'ba@acme.test' },
        { EMPLOYEE: ['VIEW', 'CREATE', 'EDIT'] },
        [BRANCH_A]
      );
      const resBa = await request(app)
        .post(`/api/employees/${EMP_OLD_ID}/rehire`)
        .set('Authorization', `Bearer ${baToken}`)
        .send(payload);
      expect(resBa.status).toBe(403);

      const adminToken = stubAuthActor(
        { id: USER_ADMIN, role: 'ADMIN', email: 'admin@acme.test' },
        { EMPLOYEE: ['VIEW', 'CREATE', 'EDIT'], USER: ['VIEW', 'CREATE'] }
      );
      const resEscalation = await request(app)
        .post(`/api/employees/${EMP_OLD_ID}/rehire`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ ...payload, loginRole: 'SUPER_ADMIN' });
      expect(resEscalation.status).toBe(403);
      expect(resEscalation.body.error.code).toBe('FORBIDDEN');

      const rehireSpy = vi.spyOn(EmployeeService, 'rehireEmployee').mockResolvedValue({
        employee: { id: EMP_NEW_ID, employeeCode: 'EMP-201', status: 'ACTIVE', previousEmployeeId: EMP_OLD_ID } as any,
        previousEmployee: {
          id: EMP_OLD_ID,
          employeeCode: 'EMP-101',
          fullName: 'Anita Rao',
          status: 'EXITED',
          resignationDate: '2026-06-01',
          lastWorkingDate: '2026-06-30',
          userId: USER_OLD_EMP,
        },
        user: { id: USER_NEW_EMP, email: 'anita.rehire@acme.test', role: 'EMPLOYEE', isActive: true },
        ledger: { id: LEDGER_NEW_ID, code: 'EMP-EMP-201', name: 'Anita Rao (EMP-201)' },
      });

      const resOk = await request(app)
        .post(`/api/employees/${EMP_OLD_ID}/rehire`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send(payload);
      expect(resOk.status).toBe(201);
      expect(resOk.body.employee.id).toBe(EMP_NEW_ID);
      expect(resOk.body.user.id).toBe(USER_NEW_EMP);
      expect(rehireSpy).toHaveBeenCalledTimes(1);
    });

    it('blocks VICE_ADMIN from executing POST /api/employees/:id/rehire both without USER:CREATE and even with elevated permissions', async () => {
      const app = createApp();
      const USER_VICE_ADMIN = '10000000-0000-4000-8000-000000000003';
      const payload = {
        employeeCode: 'EMP-205',
        dateOfJoining: '2026-08-01',
        branchId: BRANCH_A,
        loginEmail: 'anita.va.attempt@acme.test',
        loginPassword: 'StrongRehirePassword#2026!',
        loginRole: 'EMPLOYEE' as Role,
      };

      // 1. Default VICE_ADMIN lacks USER:CREATE -> blocked at permission middleware (403 FORBIDDEN_PERMISSION_DENIED)
      const defaultViceToken = stubAuthActor(
        { id: USER_VICE_ADMIN, role: 'VICE_ADMIN', email: 'vice@acme.test' },
        { EMPLOYEE: ['VIEW', 'CREATE', 'EDIT'], USER: ['VIEW'] }
      );
      const resDefaultVice = await request(app)
        .post(`/api/employees/${EMP_OLD_ID}/rehire`)
        .set('Authorization', `Bearer ${defaultViceToken}`)
        .send(payload);
      expect(resDefaultVice.status).toBe(403);
      expect(resDefaultVice.body.error.code).toBe('FORBIDDEN_PERMISSION_DENIED');

      // 2. Even if granted EMPLOYEE:CREATE + USER:CREATE, VICE_ADMIN is blocked by role-assignment ceiling (403 FORBIDDEN)
      const elevatedViceToken = stubAuthActor(
        { id: USER_VICE_ADMIN, role: 'VICE_ADMIN', email: 'vice@acme.test' },
        { EMPLOYEE: ['VIEW', 'CREATE', 'EDIT'], USER: ['VIEW', 'CREATE'] }
      );
      const resElevatedVice = await request(app)
        .post(`/api/employees/${EMP_OLD_ID}/rehire`)
        .set('Authorization', `Bearer ${elevatedViceToken}`)
        .send(payload);
      expect(resElevatedVice.status).toBe(403);
      expect(resElevatedVice.body.error.code).toBe('FORBIDDEN');
    });

    it('blocks an EMPLOYEE from accessing another employee employment history while allowing access to own employment history', async () => {
      const app = createApp();
      const EMP_OTHER_ID = '30000000-0000-4000-8000-000000000099';
      const empToken = stubAuthActor(
        { id: USER_NEW_EMP, role: 'EMPLOYEE', email: 'anita.rehire@acme.test' },
        { EMPLOYEE: ['VIEW'] },
        [BRANCH_A]
      );

      vi.spyOn(EmployeeService, 'getEmployeeForSelf').mockResolvedValue({
        id: EMP_NEW_ID,
        employeeCode: 'EMP-201',
        fullName: 'Anita Rao',
        branchId: BRANCH_A,
      } as any);
      const historySpy = vi.spyOn(EmployeeService, 'getEmploymentHistory').mockResolvedValue([
        {
          employeeId: EMP_OLD_ID,
          employeeCode: 'EMP-101',
          fullName: 'Anita Rao',
          status: 'EXITED',
          dateOfJoining: '2024-01-15',
          resignationDate: '2026-06-01',
          lastWorkingDate: '2026-06-30',
          branchId: BRANCH_A,
          branchName: 'HQ',
          userId: USER_OLD_EMP,
          userEmail: 'anita.old@acme.test',
          userActive: false,
          previousEmployeeId: null,
          rehireApprovedAt: null,
          rehireReason: null,
          isCurrentRecord: false,
        },
        {
          employeeId: EMP_NEW_ID,
          employeeCode: 'EMP-201',
          fullName: 'Anita Rao',
          status: 'ACTIVE',
          dateOfJoining: '2026-08-01',
          resignationDate: null,
          lastWorkingDate: null,
          branchId: BRANCH_A,
          branchName: 'HQ',
          userId: USER_NEW_EMP,
          userEmail: 'anita.rehire@acme.test',
          userActive: true,
          previousEmployeeId: EMP_OLD_ID,
          rehireApprovedAt: '2026-08-01T00:00:00.000Z',
          rehireReason: 'Returned as Senior Lead',
          isCurrentRecord: true,
        },
      ]);

      // Requesting another employee's employment history -> 403 FORBIDDEN, service never invoked
      const resOther = await request(app)
        .get(`/api/employees/${EMP_OTHER_ID}/employment-history`)
        .set('Authorization', `Bearer ${empToken}`);
      expect(resOther.status).toBe(403);
      expect(resOther.body.error.code).toBe('FORBIDDEN');
      expect(historySpy).not.toHaveBeenCalled();

      // Requesting own employment history -> 200 OK
      const resSelf = await request(app)
        .get(`/api/employees/${EMP_NEW_ID}/employment-history`)
        .set('Authorization', `Bearer ${empToken}`);
      expect(resSelf.status).toBe(200);
      expect(resSelf.body).toHaveLength(2);
      expect(historySpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('5. Biometric Soft Deactivation & Legacy Collision Exclusion', () => {
    it('soft-deactivates active mappings preserving historical rows and excludes EXITED employees from legacy biometricDeviceId collisions', async () => {
      const store = new Map<string, string>();
      const initialRecords = [
        {
          id: 'map-old-1',
          companyId: COMPANY_A,
          employeeId: EMP_OLD_ID,
          terminalId: TERMINAL_A,
          enrollmentId: '101',
          source: 'EXPLICIT',
          isActive: true,
          createdAt: '2025-01-01T00:00:00.000Z',
          updatedAt: '2025-01-01T00:00:00.000Z',
        },
      ];
      store.set(`${COMPANY_A}::${BIOMETRIC_MAPPINGS_SETTING_KEY}`, JSON.stringify(initialRecords));

      const mockClient: any = {
        companySetting: {
          findUnique: vi.fn(async ({ where }: any) => {
            const val = store.get(`${where.companyId_key.companyId}::${where.companyId_key.key}`);
            return val ? { value: val } : null;
          }),
          upsert: vi.fn(async ({ where, update }: any) => {
            store.set(`${where.companyId_key.companyId}::${where.companyId_key.key}`, update.value);
            return { value: update.value };
          }),
        },
      };

      const deactivatedCount = await BiometricMappingService.deactivateMappingsForEmployee(
        COMPANY_A,
        EMP_OLD_ID,
        mockClient
      );
      expect(deactivatedCount).toBe(1);

      const savedAfterDeactivate = JSON.parse(
        store.get(`${COMPANY_A}::${BIOMETRIC_MAPPINGS_SETTING_KEY}`)!
      );
      expect(savedAfterDeactivate).toHaveLength(1);
      expect(savedAfterDeactivate[0]).toMatchObject({
        id: 'map-old-1',
        employeeId: EMP_OLD_ID,
        enrollmentId: '101',
        isActive: false,
      });

      // Verify legacy biometricDeviceId fallback ignores EXITED employees when resolving terminal punches
      vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue({
        value: JSON.stringify(savedAfterDeactivate),
      } as any);
      vi.spyOn(prisma.employee, 'findMany').mockResolvedValue([
        { id: EMP_OLD_ID, biometricDeviceId: '101', employeeCode: 'EMP-101', status: 'EXITED' },
        { id: EMP_NEW_ID, biometricDeviceId: '101', employeeCode: 'EMP-201', status: 'ACTIVE' },
      ] as any);

      const resolved = await BiometricMappingService.resolveEmployeeForPunch(
        COMPANY_A,
        TERMINAL_A,
        '101'
      );
      expect(resolved.employee?.id).toBe(EMP_NEW_ID);
      expect(resolved.matchedVia).toBe('LEGACY');
      expect(resolved.ambiguous).toBeFalsy();
    });
  });

  describe('6. Employment History Lineage Traversal & Backup/Restore Validation', () => {
    it('traverses multi-rehire chain E1 -> E2 -> E3 in chronological order from any node', async () => {
      const superActor = makeActor({ id: USER_SUPER, role: 'SUPER_ADMIN' });
      const e1 = {
        id: EMP_OLD_ID,
        companyId: COMPANY_A,
        employeeCode: 'EMP-101',
        fullName: 'Anita Rao',
        status: 'EXITED',
        dateOfJoining: new Date('2023-01-01T00:00:00.000Z'),
        resignationDate: new Date('2024-06-01T00:00:00.000Z'),
        lastWorkingDate: new Date('2024-06-30T00:00:00.000Z'),
        branchId: BRANCH_A,
        branch: { name: 'HQ' },
        userId: USER_OLD_EMP,
        user: { email: 'anita1@acme.test', isActive: false },
        previousEmployeeId: null,
        rehireApprovedAt: null,
        rehireReason: null,
      };
      const e2 = {
        id: EMP_NEW_ID,
        companyId: COMPANY_A,
        employeeCode: 'EMP-201',
        fullName: 'Anita Rao',
        status: 'EXITED',
        dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
        resignationDate: new Date('2025-11-01T00:00:00.000Z'),
        lastWorkingDate: new Date('2025-11-30T00:00:00.000Z'),
        branchId: BRANCH_A,
        branch: { name: 'HQ' },
        userId: USER_NEW_EMP,
        user: { email: 'anita2@acme.test', isActive: false },
        previousEmployeeId: EMP_OLD_ID,
        rehireApprovedAt: new Date('2025-01-01T00:00:00.000Z'),
        rehireReason: 'Rehire 1',
      };
      const e3 = {
        id: EMP_THIRD_ID,
        companyId: COMPANY_A,
        employeeCode: 'EMP-301',
        fullName: 'Anita Rao',
        status: 'ACTIVE',
        dateOfJoining: new Date('2026-08-01T00:00:00.000Z'),
        resignationDate: null,
        lastWorkingDate: null,
        branchId: BRANCH_B,
        branch: { name: 'West' },
        userId: '10000000-0000-4000-8000-000000000030',
        user: { email: 'anita3@acme.test', isActive: true },
        previousEmployeeId: EMP_NEW_ID,
        rehireApprovedAt: new Date('2026-08-01T00:00:00.000Z'),
        rehireReason: 'Rehire 2',
      };
      const rows = [e1, e2, e3];

      vi.spyOn(prisma.employee, 'findFirst').mockImplementation((async (args: any) => {
        if (args?.where?.id) return rows.find((r) => r.id === args.where.id) ?? null;
        if (args?.where?.previousEmployeeId) {
          return rows.find((r) => r.previousEmployeeId === args.where.previousEmployeeId) ?? null;
        }
        return null;
      }) as any);

      const history = await EmployeeService.getEmploymentHistory(superActor, EMP_NEW_ID);
      expect(history.map((h) => h.employeeCode)).toEqual(['EMP-101', 'EMP-201', 'EMP-301']);
      expect(history.map((h) => h.employeeId)).toEqual([EMP_OLD_ID, EMP_NEW_ID, EMP_THIRD_ID]);
      expect(history.map((h) => h.isCurrentRecord)).toEqual([false, true, false]);
    });

    it('validates Employee rehire lineage in RestoreValidatorService: topological sort, cycle rejection, duplicate successor rejection, and CHECK consistency', async () => {
      const originalKey = process.env.BANK_ENCRYPTION_KEY;
      process.env.BANK_ENCRYPTION_KEY = 'a'.repeat(64);
      EncryptionService.resetKeyRingForTesting();
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coreerp-phase5b-val-'));

      const makeBackupEmployee = (overrides: Record<string, unknown>) => ({
        id: EMP_OLD_ID,
        companyId: COMPANY_A,
        employeeCode: 'Z-EMP-1',
        fullName: 'Anita Rao',
        email: null,
        phone: null,
        address: null,
        dateOfBirth: null,
        dateOfJoining: '2024-01-15T00:00:00.000Z',
        departmentId: null,
        designationId: null,
        branchId: BRANCH_A,
        shiftId: null,
        dailyWorkingHours: '8',
        monthlyLeaveAllowance: '4',
        employmentType: 'FULL_TIME',
        status: 'EXITED',
        biometricDeviceId: null,
        photoUrl: null,
        notes: null,
        userId: null,
        ledgerId: null,
        resignationDate: '2025-06-01T00:00:00.000Z',
        lastWorkingDate: '2025-06-30T00:00:00.000Z',
        resignationReason: null,
        approvedById: USER_SUPER,
        approvedAt: '2025-06-01T00:00:00.000Z',
        previousEmployeeId: null,
        rehireReason: null,
        rehireApprovedById: null,
        rehireApprovedAt: null,
        createdAt: '2024-01-15T00:00:00.000Z',
        updatedAt: '2025-06-30T00:00:00.000Z',
        ...overrides,
      });

      try {
        // 1. Valid multi-rehire chain in reverse input order -> sorted parent-before-child
        const validArchive = await buildArchiveWithEmployees(tempDir, [
          makeBackupEmployee({
            id: EMP_NEW_ID,
            employeeCode: 'A-EMP-2',
            status: 'ACTIVE',
            dateOfJoining: '2026-08-01T00:00:00.000Z',
            resignationDate: null,
            lastWorkingDate: null,
            approvedById: null,
            approvedAt: null,
            previousEmployeeId: EMP_OLD_ID,
            rehireReason: 'Returned',
            rehireApprovedById: USER_SUPER,
            rehireApprovedAt: '2026-08-01T00:00:00.000Z',
          }),
          makeBackupEmployee({ id: EMP_OLD_ID, employeeCode: 'Z-EMP-1' }),
        ]);
        const validated = await RestoreValidatorService.validateAndParseArchive({
          archivePath: validArchive,
          passphrase: BACKUP_PASSPHRASE,
          expectedCompanyId: COMPANY_A,
        });
        const sortedIds = (validated.hydratedRowsByModel.get('Employee') || []).map((r) => r.id);
        expect(sortedIds).toEqual([EMP_OLD_ID, EMP_NEW_ID]);
        validated.dispose();

        // 2. Self-cycle (previousEmployeeId === id) -> rejected
        const selfCycleArchive = await buildArchiveWithEmployees(tempDir, [
          makeBackupEmployee({
            id: EMP_OLD_ID,
            previousEmployeeId: EMP_OLD_ID,
            rehireApprovedAt: '2026-08-01T00:00:00.000Z',
          }),
        ]);
        await expect(
          RestoreValidatorService.validateAndParseArchive({
            archivePath: selfCycleArchive,
            passphrase: BACKUP_PASSPHRASE,
            expectedCompanyId: COMPANY_A,
          })
        ).rejects.toBeInstanceOf(RestoreValidationError);

        // 3. 2-node cycle (A -> B -> A) -> rejected with CYCLE_DETECTED
        const cycleArchive = await buildArchiveWithEmployees(tempDir, [
          makeBackupEmployee({
            id: EMP_OLD_ID,
            employeeCode: 'EMP-A',
            previousEmployeeId: EMP_NEW_ID,
            rehireApprovedAt: '2026-08-01T00:00:00.000Z',
          }),
          makeBackupEmployee({
            id: EMP_NEW_ID,
            employeeCode: 'EMP-B',
            previousEmployeeId: EMP_OLD_ID,
            rehireApprovedAt: '2026-08-02T00:00:00.000Z',
          }),
        ]);
        await expect(
          RestoreValidatorService.validateAndParseArchive({
            archivePath: cycleArchive,
            passphrase: BACKUP_PASSPHRASE,
            expectedCompanyId: COMPANY_A,
          })
        ).rejects.toMatchObject({ code: 'CYCLE_DETECTED' });

        // 4. Duplicate immediate successor -> rejected with UNIQUE_CONSTRAINT_VIOLATION
        const dupSuccessorArchive = await buildArchiveWithEmployees(tempDir, [
          makeBackupEmployee({ id: EMP_OLD_ID, employeeCode: 'EMP-1' }),
          makeBackupEmployee({
            id: EMP_NEW_ID,
            employeeCode: 'EMP-2',
            status: 'ACTIVE',
            resignationDate: null,
            lastWorkingDate: null,
            approvedById: null,
            approvedAt: null,
            previousEmployeeId: EMP_OLD_ID,
            rehireApprovedAt: '2026-08-01T00:00:00.000Z',
          }),
          makeBackupEmployee({
            id: EMP_THIRD_ID,
            employeeCode: 'EMP-3',
            status: 'ACTIVE',
            resignationDate: null,
            lastWorkingDate: null,
            approvedById: null,
            approvedAt: null,
            previousEmployeeId: EMP_OLD_ID,
            rehireApprovedAt: '2026-08-02T00:00:00.000Z',
          }),
        ]);
        await expect(
          RestoreValidatorService.validateAndParseArchive({
            archivePath: dupSuccessorArchive,
            passphrase: BACKUP_PASSPHRASE,
            expectedCompanyId: COMPANY_A,
          })
        ).rejects.toMatchObject({ code: 'UNIQUE_CONSTRAINT_VIOLATION' });

        // 5. Orphaned rehire metadata without previousEmployeeId -> rejected with INVALID_FIELD_VALUE
        const badMetaArchive = await buildArchiveWithEmployees(tempDir, [
          makeBackupEmployee({
            id: EMP_OLD_ID,
            previousEmployeeId: null,
            rehireReason: 'Orphaned reason',
          }),
        ]);
        await expect(
          RestoreValidatorService.validateAndParseArchive({
            archivePath: badMetaArchive,
            passphrase: BACKUP_PASSPHRASE,
            expectedCompanyId: COMPANY_A,
          })
        ).rejects.toMatchObject({ code: 'INVALID_FIELD_VALUE' });

        expect(
          sortSelfReferencingRows(
            [
              { id: EMP_THIRD_ID, previousEmployeeId: EMP_NEW_ID },
              { id: EMP_OLD_ID, previousEmployeeId: null },
              { id: EMP_NEW_ID, previousEmployeeId: EMP_OLD_ID },
            ],
            'id',
            'previousEmployeeId'
          ).map((r) => r.id)
        ).toEqual([EMP_OLD_ID, EMP_NEW_ID, EMP_THIRD_ID]);
      } finally {
        process.env.BANK_ENCRYPTION_KEY = originalKey;
        EncryptionService.resetKeyRingForTesting();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe('7. Phase 5 Security Remediations (FIND-02 to FIND-06)', () => {
    it('FIND-02: prevents TOCTOU EXITED mutations and enforces canonical Company -> Employee -> User lock order in UserService & EmployeeService', async () => {
      const superActor = makeActor({ id: USER_SUPER, role: 'SUPER_ADMIN' });
      const activeEmpRow = makeExitedEmployee({
        id: EMP_NEW_ID,
        status: 'ACTIVE',
        resignationDate: null,
        lastWorkingDate: null,
        approvedAt: null,
        userId: USER_NEW_EMP,
        user: { id: USER_NEW_EMP, email: 'anita.new@acme.test', isActive: true, role: 'EMPLOYEE' as Role },
      });
      const exitedEmpRow = makeExitedEmployee({
        id: EMP_NEW_ID,
        userId: USER_NEW_EMP,
        user: { id: USER_NEW_EMP, email: 'anita.new@acme.test', isActive: false, role: 'EMPLOYEE' as Role },
      });
      const activeUserRow = {
        id: USER_NEW_EMP,
        companyId: COMPANY_A,
        email: 'anita.new@acme.test',
        fullName: 'Anita Rao',
        role: 'EMPLOYEE' as Role,
        isActive: true,
        tokenVersion: 1,
        employee: activeEmpRow,
      };
      const exitedUserRow = {
        ...activeUserRow,
        isActive: false,
        employee: exitedEmpRow,
      };

      const makeTrackingTx = (mode: 'USER' | 'EMP') => {
        const sqlCalls: string[] = [];
        const userUpdateSpy = vi.fn();
        const empUpdateSpy = vi.fn();
        const tx: any = {
          $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
            sqlCalls.push(strings.join('?'));
            return [{ id: 'locked' }];
          }),
          $queryRawUnsafe: vi.fn(async (sql: string) => {
            sqlCalls.push(sql);
            return [{ id: 'locked' }];
          }),
          user: {
            findFirst: vi.fn(async () => exitedUserRow),
            findUnique: vi.fn(async () => (mode === 'USER' ? exitedUserRow : null)),
            count: vi.fn(async () => 2),
            update: userUpdateSpy,
          },
          employee: {
            findUnique: vi.fn(async () => exitedEmpRow),
            findFirst: vi.fn(async () => exitedEmpRow),
            update: empUpdateSpy,
          },
          salaryRevision: {
            create: vi.fn(),
          },
          employeeWorkPolicyRevision: {
            findMany: vi.fn(async () => []),
            create: vi.fn(),
          },
          pushSubscription: {
            findMany: vi.fn(async () => []),
            updateMany: vi.fn(async () => ({ count: 0 })),
          },
        };
        return { tx, sqlCalls, userUpdateSpy, empUpdateSpy };
      };

      // Pre-tx reads see ACTIVE before concurrent resign commits EXITED
      vi.spyOn(prisma.user, 'findFirst').mockResolvedValue(activeUserRow as any);
      vi.spyOn(prisma.user, 'findUnique').mockImplementation((async (args: any) => {
        if (args?.where?.id === USER_NEW_EMP) return activeUserRow as any;
        return null;
      }) as any);
      vi.spyOn(prisma.employee, 'findFirst').mockResolvedValue(null);
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValue(activeEmpRow as any);
      vi.spyOn(prisma.shift, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.salaryRevision, 'findFirst').mockResolvedValue(null);

      // 1. UserService.updateUserStatus(true)
      {
        const { tx, sqlCalls, userUpdateSpy } = makeTrackingTx('USER');
        vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(tx));
        await expect(
          UserService.updateUserStatus(superActor, USER_NEW_EMP, true)
        ).rejects.toMatchObject({ statusCode: 409, code: 'USER_PERMANENTLY_DEACTIVATED_RESIGNED' });
        expect(userUpdateSpy).not.toHaveBeenCalled();
        const companyIdx = sqlCalls.findIndex((s) => s.includes('"Company"'));
        const empIdx = sqlCalls.findIndex((s) => s.includes('"Employee"') && s.includes('FOR SHARE'));
        const userIdx = sqlCalls.findIndex((s) => s.includes('"User"') && s.includes('FOR UPDATE'));
        expect(companyIdx).toBe(0);
        expect(empIdx).toBeGreaterThan(companyIdx);
        expect(userIdx).toBeGreaterThan(empIdx);
      }

      // 2. UserService.updateUserRole
      {
        const { tx, sqlCalls, userUpdateSpy } = makeTrackingTx('USER');
        vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(tx));
        await expect(
          UserService.updateUserRole(superActor, USER_NEW_EMP, 'BRANCH_ADMIN')
        ).rejects.toMatchObject({ statusCode: 409, code: 'USER_PERMANENTLY_DEACTIVATED_RESIGNED' });
        expect(userUpdateSpy).not.toHaveBeenCalled();
        expect(sqlCalls.findIndex((s) => s.includes('"Company"'))).toBe(0);
      }

      // 3. UserService.resetUserPassword
      {
        const { tx, sqlCalls, userUpdateSpy } = makeTrackingTx('USER');
        vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(tx));
        await expect(
          UserService.resetUserPassword(superActor, USER_NEW_EMP, 'StrongPass!23')
        ).rejects.toMatchObject({ statusCode: 409, code: 'USER_PERMANENTLY_DEACTIVATED_RESIGNED' });
        expect(userUpdateSpy).not.toHaveBeenCalled();
        expect(sqlCalls.findIndex((s) => s.includes('"Company"'))).toBe(0);
      }

      // 4. EmployeeService.toggleEmployeeLoginStatus
      {
        const { tx, sqlCalls, userUpdateSpy } = makeTrackingTx('EMP');
        vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(tx));
        await expect(
          EmployeeService.toggleEmployeeLoginStatus(superActor, EMP_NEW_ID, true)
        ).rejects.toMatchObject({ statusCode: 409, code: 'USER_PERMANENTLY_DEACTIVATED_RESIGNED' });
        expect(userUpdateSpy).not.toHaveBeenCalled();
        const companyIdx = sqlCalls.findIndex((s) => s.includes('"Company"'));
        const empIdx = sqlCalls.findIndex((s) => s.includes('"Employee"') && s.includes('FOR SHARE'));
        const userIdx = sqlCalls.findIndex((s) => s.includes('"User"') && s.includes('FOR UPDATE'));
        expect(companyIdx).toBe(0);
        expect(empIdx).toBeGreaterThan(companyIdx);
        if (userIdx !== -1) {
          expect(userIdx).toBeGreaterThan(empIdx);
        }
      }

      // 5. EmployeeService.createEmployeeLogin
      {
        const activeNoUser = { ...activeEmpRow, userId: null, user: null };
        const exitedNoUser = { ...exitedEmpRow, userId: null, user: null };
        vi.spyOn(prisma.employee, 'findUnique').mockResolvedValueOnce(activeNoUser as any);
        const { tx, userUpdateSpy, empUpdateSpy } = makeTrackingTx('EMP');
        tx.employee.findUnique = vi.fn(async () => exitedNoUser);
        vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(tx));
        await expect(
          EmployeeService.createEmployeeLogin(superActor, EMP_NEW_ID, {
            email: 'anita.new@acme.test',
            password: 'StrongPass!23',
            role: 'EMPLOYEE',
          })
        ).rejects.toMatchObject({ statusCode: 409, code: 'EMPLOYEE_EXITED_IMMUTABLE' });
        expect(userUpdateSpy).not.toHaveBeenCalled();
        expect(empUpdateSpy).not.toHaveBeenCalled();
      }

      // 6. EmployeeService.updateEmployee (scalar edit)
      {
        vi.spyOn(prisma.employee, 'findUnique').mockResolvedValueOnce(activeEmpRow as any);
        const { tx, empUpdateSpy } = makeTrackingTx('EMP');
        vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(tx));
        await expect(
          EmployeeService.updateEmployee(superActor, EMP_NEW_ID, { fullName: 'Race Edit' })
        ).rejects.toMatchObject({ statusCode: 409, code: 'EMPLOYEE_EXITED_IMMUTABLE' });
        expect(empUpdateSpy).not.toHaveBeenCalled();
      }

      // 7. EmployeeService.createSalaryRevision
      {
        vi.spyOn(prisma.employee, 'findUnique').mockResolvedValueOnce(activeEmpRow as any);
        const { tx } = makeTrackingTx('EMP');
        vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(tx));
        await expect(
          EmployeeService.createSalaryRevision(superActor, EMP_NEW_ID, {
            fixedSalary: 60000,
            effectiveFrom: '2026-08-01',
            revisionReason: 'Race hike',
          })
        ).rejects.toMatchObject({ statusCode: 409, code: 'EMPLOYEE_EXITED_IMMUTABLE' });
        expect(tx.salaryRevision.create).not.toHaveBeenCalled();
      }

      // 8. EmployeeService.createWorkPolicyRevision
      {
        vi.spyOn(prisma.employee, 'findUnique').mockResolvedValueOnce(activeEmpRow as any);
        const { tx } = makeTrackingTx('EMP');
        vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(tx));
        await expect(
          EmployeeService.createWorkPolicyRevision(superActor, EMP_NEW_ID, {
            dailyWorkingHours: 9,
            effectiveFrom: '2026-08-01',
            revisionReason: 'Race policy',
          })
        ).rejects.toMatchObject({ statusCode: 409, code: 'EMPLOYEE_EXITED_IMMUTABLE' });
        expect(tx.employeeWorkPolicyRevision.create).not.toHaveBeenCalled();
      }
    });

    it('FIND-03: redacts financial fields for BRANCH_ADMIN and returns full financials for ADMIN in EmployeeService.createWorkPolicyRevision', async () => {
      const branchAdmin = makeActor({
        id: USER_BRANCH_ADMIN,
        role: 'BRANCH_ADMIN',
        allowedBranchIds: [BRANCH_A],
        isCompanyWide: false,
      });
      const adminActor = makeActor({ id: USER_ADMIN, role: 'ADMIN' });

      const activeEmpRow = makeExitedEmployee({
        id: EMP_NEW_ID,
        status: 'ACTIVE',
        resignationDate: null,
        lastWorkingDate: null,
        approvedAt: null,
        branchId: BRANCH_A,
        dailyWorkingHours: 8,
        monthlyLeaveAllowance: 4,
      });

      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValue(activeEmpRow as any);
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) =>
        cb({
          $queryRaw: vi.fn(async () => [{ id: EMP_NEW_ID }]),
          employee: { findUnique: vi.fn(async () => activeEmpRow), update: vi.fn() },
        })
      );
      vi.spyOn(WorkPolicyService, 'applyWorkPolicyUpdateTx').mockResolvedValue({
        applied: true,
        workPolicyEffectiveFrom: '2026-08-01',
        allowanceEffectiveFrom: null,
      } as any);
      vi.spyOn(WorkPolicyService, 'listRevisionsForEmployee').mockResolvedValue([]);
      vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
      vi.spyOn(EmployeeService, 'getEmployeeById').mockImplementation((async (
        _companyId: string,
        _id: string,
        opts?: any
      ) => ({
        id: EMP_NEW_ID,
        companyId: COMPANY_A,
        employeeCode: 'EMP-201',
        fullName: 'Anita Rao',
        status: 'ACTIVE',
        ledgerId: opts?.redactFinancials ? null : LEDGER_NEW_ID,
        ledgerCode: opts?.redactFinancials ? null : 'EMP-201',
        ledgerName: opts?.redactFinancials ? null : 'Anita Rao (EMP-201)',
        currentSalary: opts?.redactFinancials ? null : 75000,
        salaryRevisionsCount: opts?.redactFinancials ? 0 : 2,
      })) as any);

      const branchRes = await EmployeeService.createWorkPolicyRevision(branchAdmin, EMP_NEW_ID, {
        dailyWorkingHours: 9,
        effectiveFrom: '2026-08-01',
      });
      expect(branchRes.employee.ledgerId).toBeNull();
      expect(branchRes.employee.ledgerCode).toBeNull();
      expect(branchRes.employee.ledgerName).toBeNull();
      expect(branchRes.employee.currentSalary).toBeNull();
      expect(branchRes.employee.salaryRevisionsCount).toBe(0);

      const adminRes = await EmployeeService.createWorkPolicyRevision(adminActor, EMP_NEW_ID, {
        dailyWorkingHours: 9,
        effectiveFrom: '2026-08-01',
      });
      expect(adminRes.employee.ledgerId).toBe(LEDGER_NEW_ID);
      expect(adminRes.employee.ledgerCode).toBe('EMP-201');
      expect(adminRes.employee.currentSalary).toBe(75000);
      expect(adminRes.employee.salaryRevisionsCount).toBe(2);
    });

    it('FIND-04: blocks ADMIN from activating or deactivating SUPER_ADMIN even when multiple SUPER_ADMINs exist, while preserving SUPER_ADMIN control and sole-active protection', async () => {
      const adminActor = makeActor({ id: USER_ADMIN, role: 'ADMIN' });
      const superActor = makeActor({ id: USER_SUPER, role: 'SUPER_ADMIN' });
      const targetSuperId = '10000000-0000-4000-8000-000000000099';

      const targetSuperUser = {
        id: targetSuperId,
        companyId: COMPANY_A,
        email: 'super2@acme.test',
        fullName: 'Second Super Admin',
        role: 'SUPER_ADMIN' as Role,
        isActive: true,
        tokenVersion: 1,
        employee: null,
      };

      let txUpdateCount = 0;
      const mockTx: any = {
        $queryRaw: vi.fn(async () => [{ id: targetSuperId }]),
        $queryRawUnsafe: vi.fn(async () => [{ id: targetSuperId }]),
        user: {
          findFirst: vi.fn(async () => targetSuperUser),
          count: vi.fn(async () => 2),
          update: vi.fn(async (args: any) => {
            txUpdateCount++;
            return { ...targetSuperUser, ...args.data };
          }),
        },
        employee: {
          findFirst: vi.fn(async () => null),
        },
        pushSubscription: {
          findMany: vi.fn(async () => []),
          updateMany: vi.fn(async () => ({ count: 0 })),
        },
      };

      vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
      vi.spyOn(prisma.employee, 'findFirst').mockResolvedValue(null);
      vi.spyOn(prisma.user, 'findFirst').mockResolvedValue(targetSuperUser as any);
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(targetSuperUser as any);
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));

      // ADMIN cannot deactivate a SUPER_ADMIN
      await expect(
        UserService.updateUserStatus(adminActor, targetSuperId, false)
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
      expect(txUpdateCount).toBe(0);

      // ADMIN cannot activate an inactive SUPER_ADMIN
      targetSuperUser.isActive = false;
      await expect(
        UserService.updateUserStatus(adminActor, targetSuperId, true)
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
      expect(txUpdateCount).toBe(0);

      // SUPER_ADMIN can deactivate one of two active SUPER_ADMINs
      targetSuperUser.isActive = true;
      await expect(
        UserService.updateUserStatus(superActor, targetSuperId, false)
      ).resolves.toBeUndefined();
      expect(txUpdateCount).toBe(1);

      // Sole active SUPER_ADMIN remains protected even for SUPER_ADMIN
      mockTx.user.count = vi.fn(async () => 1);
      await expect(
        UserService.updateUserStatus(superActor, targetSuperId, false)
      ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('FIND-05: redacts cross-branch periods in getEmploymentHistory for BRANCH_ADMIN while preserving full history for authorized branches and ADMIN', async () => {
      const branchBAdmin = makeActor({
        id: USER_BRANCH_ADMIN,
        role: 'BRANCH_ADMIN',
        allowedBranchIds: [BRANCH_B],
        defaultBranchId: BRANCH_B,
        isCompanyWide: false,
      });
      const adminActor = makeActor({ id: USER_ADMIN, role: 'ADMIN' });

      const e1 = {
        id: EMP_OLD_ID,
        companyId: COMPANY_A,
        employeeCode: 'EMP-101',
        fullName: 'Anita Rao',
        status: 'EXITED',
        dateOfJoining: new Date('2023-01-01T00:00:00.000Z'),
        resignationDate: new Date('2024-06-01T00:00:00.000Z'),
        lastWorkingDate: new Date('2024-06-30T00:00:00.000Z'),
        branchId: BRANCH_A,
        branch: { name: 'Branch A' },
        userId: USER_OLD_EMP,
        user: { email: 'anita1@acme.test', isActive: false },
        previousEmployeeId: null,
        rehireApprovedAt: null,
        rehireReason: null,
      };
      const e2 = {
        id: EMP_NEW_ID,
        companyId: COMPANY_A,
        employeeCode: 'EMP-201',
        fullName: 'Anita Rao',
        status: 'EXITED',
        dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
        resignationDate: new Date('2025-11-01T00:00:00.000Z'),
        lastWorkingDate: new Date('2025-11-30T00:00:00.000Z'),
        branchId: BRANCH_B,
        branch: { name: 'Branch B' },
        userId: USER_NEW_EMP,
        user: { email: 'anita2@acme.test', isActive: false },
        previousEmployeeId: EMP_OLD_ID,
        rehireApprovedAt: new Date('2025-01-01T00:00:00.000Z'),
        rehireReason: 'Branch B period',
      };
      const e3 = {
        id: EMP_THIRD_ID,
        companyId: COMPANY_A,
        employeeCode: 'EMP-301',
        fullName: 'Anita Rao',
        status: 'ACTIVE',
        dateOfJoining: new Date('2026-08-01T00:00:00.000Z'),
        resignationDate: null,
        lastWorkingDate: null,
        branchId: BRANCH_A,
        branch: { name: 'Branch A' },
        userId: '10000000-0000-4000-8000-000000000030',
        user: { email: 'anita3@acme.test', isActive: true },
        previousEmployeeId: EMP_NEW_ID,
        rehireApprovedAt: new Date('2026-08-01T00:00:00.000Z'),
        rehireReason: 'Branch A period',
      };
      const rows = [e1, e2, e3];

      vi.spyOn(prisma.employee, 'findFirst').mockImplementation((async (args: any) => {
        if (args?.where?.id) return rows.find((r) => r.id === args.where.id) ?? null;
        if (args?.where?.previousEmployeeId) {
          return rows.find((r) => r.previousEmployeeId === args.where.previousEmployeeId) ?? null;
        }
        return null;
      }) as any);

      const branchHistory = await EmployeeService.getEmploymentHistory(branchBAdmin, EMP_NEW_ID);
      expect(branchHistory).toHaveLength(3);
      // Cross-branch E1 & E3 have sensitive account & exit/rehire metadata redacted
      expect(branchHistory[0].userId).toBeNull();
      expect(branchHistory[0].userEmail).toBeNull();
      expect(branchHistory[0].resignationDate).toBeNull();
      expect(branchHistory[0].lastWorkingDate).toBeNull();
      // Authorized E2 remains intact
      expect(branchHistory[1].userId).toBe(USER_NEW_EMP);
      expect(branchHistory[1].userEmail).toBe('anita2@acme.test');
      expect(branchHistory[1].rehireReason).toBe('Branch B period');
      expect(branchHistory[1].resignationDate).toBe('2025-11-01');
      expect(branchHistory[1].lastWorkingDate).toBe('2025-11-30');
      // Cross-branch E3 redacted
      expect(branchHistory[2].userId).toBeNull();
      expect(branchHistory[2].userEmail).toBeNull();
      expect(branchHistory[2].rehireReason).toBeNull();
      expect(branchHistory[2].rehireApprovedAt).toBeNull();

      // Company-wide ADMIN sees complete unredacted history
      const adminHistory = await EmployeeService.getEmploymentHistory(adminActor, EMP_NEW_ID);
      expect(adminHistory[0].userEmail).toBe('anita1@acme.test');
      expect(adminHistory[1].userEmail).toBe('anita2@acme.test');
      expect(adminHistory[2].userEmail).toBe('anita3@acme.test');
      expect(adminHistory[2].rehireReason).toBe('Branch A period');
    });

    it('FIND-06: BranchScopePolicy.assignUserBranchAccess and reassignPrimaryBranch acquire Company -> Employee FOR SHARE -> User FOR UPDATE in canonical order', async () => {
      for (const method of ['assign', 'reassign'] as const) {
        const sqlOrder: string[] = [];
        const mockTx: any = {
          $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
            sqlOrder.push(strings.join('?'));
            return [{ id: 'locked' }];
          }),
          $queryRawUnsafe: vi.fn(async (sql: string) => {
            sqlOrder.push(sql);
            return [{ id: 'locked' }];
          }),
          user: {
            findFirst: vi.fn(async () => ({ id: USER_NEW_EMP, companyId: COMPANY_A })),
          },
          branch: {
            findFirst: vi.fn(async () => ({ id: BRANCH_B, companyId: COMPANY_A, isActive: true })),
          },
          userBranchAccess: {
            findFirst: vi.fn(async () =>
              method === 'reassign'
                ? {
                    id: 'uba-1',
                    companyId: COMPANY_A,
                    userId: USER_NEW_EMP,
                    branchId: BRANCH_B,
                    isPrimary: false,
                    isActive: true,
                  }
                : null
            ),
            updateMany: vi.fn(async () => ({ count: 0 })),
            update: vi.fn(async () => ({
              id: 'uba-1',
              companyId: COMPANY_A,
              userId: USER_NEW_EMP,
              branchId: BRANCH_B,
              isPrimary: true,
            })),
            create: vi.fn(async () => ({
              id: 'uba-1',
              companyId: COMPANY_A,
              userId: USER_NEW_EMP,
              branchId: BRANCH_B,
              isPrimary: true,
            })),
            upsert: vi.fn(async () => ({
              id: 'uba-1',
              companyId: COMPANY_A,
              userId: USER_NEW_EMP,
              branchId: BRANCH_B,
              isPrimary: true,
            })),
          },
        };

        if (method === 'assign') {
          await BranchScopePolicy.assignUserBranchAccess(
            {
              companyId: COMPANY_A,
              userId: USER_NEW_EMP,
              branchId: BRANCH_B,
              isPrimary: true,
            },
            mockTx
          );
        } else {
          await BranchScopePolicy.reassignPrimaryBranch(
            {
              companyId: COMPANY_A,
              userId: USER_NEW_EMP,
              newPrimaryBranchId: BRANCH_B,
            },
            mockTx
          );
        }

        const companyIdx = sqlOrder.findIndex((s) => s.includes('"Company"'));
        const empShareIdx = sqlOrder.findIndex((s) => s.includes('"Employee"') && s.includes('FOR SHARE'));
        const userUpdateIdx = sqlOrder.findIndex((s) => s.includes('"User"') && s.includes('FOR UPDATE'));
        expect(companyIdx).toBe(0);
        expect(empShareIdx).toBeGreaterThan(companyIdx);
        expect(userUpdateIdx).toBeGreaterThan(empShareIdx);
      }
    });
  });
});
