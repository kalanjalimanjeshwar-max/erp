import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/server/app.js';
import { prisma } from '../../src/server/db/client.js';
import {
  BackupCryptoService,
  BackupScryptParams,
} from '../../src/server/security/backup-crypto.service.js';
import { BranchScopeError } from '../../src/server/security/branch-scope.policy.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import {
  BACKUP_COMPANY_MODELS,
  CURRENT_BACKUP_MIGRATION_COUNT,
  CURRENT_BACKUP_SCHEMA_VERSION,
} from '../../src/server/services/backup-schema-registry.js';
import { BackupStorageService } from '../../src/server/services/backup-storage.service.js';
import {
  BackupService,
  BackupServiceError,
} from '../../src/server/services/backup.service.js';
import { BiometricService } from '../../src/server/services/biometric.service.js';
import { RestoreAccountingVerifier } from '../../src/server/services/restore-accounting-verifier.service.js';
import {
  RestoreValidationError,
  RestoreValidatorService,
} from '../../src/server/services/restore-validator.service.js';
import { RestoreService } from '../../src/server/services/restore.service.js';
import type { AuthUser, Role } from '../../src/shared/types.js';

const FAST_KDF: BackupScryptParams = { N: 1024, r: 8, p: 1, keyLen: 32 };
const PASSPHRASE = 'Stage20C-Backup-Passphrase-2026!#';
const NOW_ISO = '2026-12-28T12:00:00.000Z';

const COMPANY_A_ID = '11111111-1111-4111-8111-111111111111';
const COMPANY_B_ID = '22222222-2222-4222-8222-222222222222';
const SUPER_ADMIN_ID = '33333333-3333-4333-8333-333333333333';
const ADMIN_ID = '44444444-4444-4444-8444-444444444444';
const BRANCH_ADMIN_1_ID = '55555555-5555-4555-8555-555555555555';
const BRANCH_ADMIN_2_ID = '66666666-6666-4666-8666-666666666666';
const EMPLOYEE_USER_ID = '77777777-7777-4777-8777-777777777777';
const BRANCH_1_ID = '88888888-8888-4888-8888-888888888888';
const BRANCH_2_ID = '99999999-9999-4999-8999-999999999999';
const BRANCH_3_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const EMP_1_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SHIFT_1_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TERMINAL_1_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function makeAuthUser(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    id: SUPER_ADMIN_ID,
    userId: SUPER_ADMIN_ID,
    companyId: COMPANY_A_ID,
    email: 'super@acme.test',
    fullName: 'Super Admin',
    role: 'SUPER_ADMIN',
    isActive: true,
    tokenVersion: 1,
    allowedBranchIds: [],
    defaultBranchId: null,
    isCompanyWide: true,
    ...overrides,
  };
}

async function buildArchiveWithOverrides(params: {
  outputPath: string;
  companyId?: string;
  extraUsers?: Record<string, unknown>[];
  extraBranches?: Record<string, unknown>[];
  extraUserBranchAccesses?: Record<string, unknown>[];
  extraRolePermissions?: Record<string, unknown>[];
  extraEmployees?: Record<string, unknown>[];
  extraShifts?: Record<string, unknown>[];
  extraAttendances?: Record<string, unknown>[];
  extraLeaveTypes?: Record<string, unknown>[];
  extraLeaveRequests?: Record<string, unknown>[];
  extraBiometricTerminals?: Record<string, unknown>[];
}): Promise<{ backupId: string }> {
  const companyId = params.companyId ?? COMPANY_A_ID;
  const backupId = crypto.randomUUID();
  const extraUsers = params.extraUsers ?? [];
  const extraBranches = params.extraBranches ?? [];
  const extraUserBranchAccesses = params.extraUserBranchAccesses ?? [];
  const extraRolePermissions = params.extraRolePermissions ?? [];
  const extraEmployees = params.extraEmployees ?? [];
  const extraShifts = params.extraShifts ?? [];
  const extraAttendances = params.extraAttendances ?? [];
  const extraLeaveTypes = params.extraLeaveTypes ?? [];
  const extraLeaveRequests = params.extraLeaveRequests ?? [];
  const extraBiometricTerminals = params.extraBiometricTerminals ?? [];

  await BackupCryptoService.writeEncryptedArchive({
    outputPath: params.outputPath,
    passphrase: PASSPHRASE,
    metadata: {
      backupId,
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
            ...extraUsers,
          ];
        } else if (desc.modelName === 'Branch') {
          rows = extraBranches;
        } else if (desc.modelName === 'UserBranchAccess') {
          rows = extraUserBranchAccesses;
        } else if (desc.modelName === 'RolePermission') {
          rows = extraRolePermissions;
        } else if (desc.modelName === 'Employee') {
          rows = extraEmployees;
        } else if (desc.modelName === 'Shift') {
          rows = extraShifts;
        } else if (desc.modelName === 'Attendance') {
          rows = extraAttendances;
        } else if (desc.modelName === 'LeaveType') {
          rows = extraLeaveTypes;
        } else if (desc.modelName === 'LeaveRequest') {
          rows = extraLeaveRequests;
        } else if (desc.modelName === 'BiometricTerminal') {
          rows = extraBiometricTerminals;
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
        content: Buffer.from(JSON.stringify({ version: 1, companyId, secretCount: 0, secrets: {} }), 'utf8'),
      });
    },
  });

  return { backupId };
}

function makeBranchRow(id: string, code: string, name: string, isActive = true) {
  return {
    id,
    companyId: COMPANY_A_ID,
    code,
    name,
    timezone: 'UTC',
    isHeadquarters: code === 'HQ',
    isActive,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  };
}

function makeUserRow(id: string, role: Role, email: string, isActive = true) {
  return {
    id,
    companyId: COMPANY_A_ID,
    email,
    fullName: `${role} User`,
    passwordHash: '$2b$10$dummyhashfortestingonly1234567890123456789012345678901',
    role,
    isActive,
    tokenVersion: 1,
    failedLoginAttempts: 0,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  };
}

function makeAccessRow(id: string, userId: string, branchId: string, isPrimary: boolean) {
  return {
    id,
    companyId: COMPANY_A_ID,
    userId,
    branchId,
    isPrimary,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  };
}

function makeMockPrismaWithUser(liveUser: {
  id: string;
  companyId: string;
  role: Role;
  isActive: boolean;
} | null) {
  return {
    company: {
      count: vi.fn().mockResolvedValue(1),
      findUnique: vi.fn().mockResolvedValue({ id: COMPANY_A_ID, code: 'ACME', name: 'Acme Corp' }),
    },
    user: {
      count: vi.fn().mockResolvedValue(1),
      findUnique: vi.fn().mockResolvedValue(liveUser),
    },
    companySetting: {
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue({}),
    },
    auditLog: {
      create: vi.fn().mockResolvedValue({ id: crypto.randomUUID() }),
    },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      return await fn({});
    }),
  } as unknown as PrismaClient;
}

describe('Stage 2.0C: Service-Level Authorization & Restore Validation Hardening', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'coreerp-stage20c-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  });

  it('Scenario 1: rejects restore archive with two isPrimary: true UserBranchAccess rows for same (companyId, userId) with 409 UNIQUE_CONSTRAINT_VIOLATION', async () => {
    const archivePath = path.join(tempDir, 'dup-primary.coreerp-backup');
    await buildArchiveWithOverrides({
      outputPath: archivePath,
      extraUsers: [makeUserRow(BRANCH_ADMIN_1_ID, 'BRANCH_ADMIN', 'ba1@acme.test')],
      extraBranches: [
        makeBranchRow(BRANCH_1_ID, 'BR-1', 'Branch One'),
        makeBranchRow(BRANCH_2_ID, 'BR-2', 'Branch Two'),
      ],
      extraUserBranchAccesses: [
        makeAccessRow('10000000-0000-4000-8000-000000000001', BRANCH_ADMIN_1_ID, BRANCH_1_ID, true),
        makeAccessRow('10000000-0000-4000-8000-000000000002', BRANCH_ADMIN_1_ID, BRANCH_2_ID, true),
      ],
    });

    await expect(
      RestoreValidatorService.validateArchiveSummaryOnly({
        archivePath,
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A_ID,
      })
    ).rejects.toMatchObject({
      code: 'UNIQUE_CONSTRAINT_VIOLATION',
      statusCode: 409,
    });
  });

  it('Scenario 2: allows one isPrimary: true plus multiple isPrimary: false UserBranchAccess rows for the same user', async () => {
    const archivePath = path.join(tempDir, 'one-primary-multi-secondary.coreerp-backup');
    await buildArchiveWithOverrides({
      outputPath: archivePath,
      extraUsers: [makeUserRow(BRANCH_ADMIN_1_ID, 'BRANCH_ADMIN', 'ba1@acme.test')],
      extraBranches: [
        makeBranchRow(BRANCH_1_ID, 'BR-1', 'Branch One'),
        makeBranchRow(BRANCH_2_ID, 'BR-2', 'Branch Two'),
        makeBranchRow(BRANCH_3_ID, 'BR-3', 'Branch Three'),
      ],
      extraUserBranchAccesses: [
        makeAccessRow('10000000-0000-4000-8000-000000000001', BRANCH_ADMIN_1_ID, BRANCH_1_ID, true),
        makeAccessRow('10000000-0000-4000-8000-000000000002', BRANCH_ADMIN_1_ID, BRANCH_2_ID, false),
        makeAccessRow('10000000-0000-4000-8000-000000000003', BRANCH_ADMIN_1_ID, BRANCH_3_ID, false),
      ],
    });

    const summary = await RestoreValidatorService.validateArchiveSummaryOnly({
      archivePath,
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A_ID,
    });
    expect(summary.valid).toBe(true);
    expect(summary.tableCounts.UserBranchAccess).toBe(3);
    expect(summary.warnings).toEqual([]);
  });

  it('Scenario 3: allows one isPrimary: true per user across distinct users without false collision', async () => {
    const archivePath = path.join(tempDir, 'distinct-users-primary.coreerp-backup');
    await buildArchiveWithOverrides({
      outputPath: archivePath,
      extraUsers: [
        makeUserRow(BRANCH_ADMIN_1_ID, 'BRANCH_ADMIN', 'ba1@acme.test'),
        makeUserRow(BRANCH_ADMIN_2_ID, 'BRANCH_ADMIN', 'ba2@acme.test'),
      ],
      extraBranches: [
        makeBranchRow(BRANCH_1_ID, 'BR-1', 'Branch One'),
        makeBranchRow(BRANCH_2_ID, 'BR-2', 'Branch Two'),
      ],
      extraUserBranchAccesses: [
        makeAccessRow('10000000-0000-4000-8000-000000000001', BRANCH_ADMIN_1_ID, BRANCH_1_ID, true),
        makeAccessRow('10000000-0000-4000-8000-000000000002', BRANCH_ADMIN_2_ID, BRANCH_1_ID, true),
        makeAccessRow('10000000-0000-4000-8000-000000000003', BRANCH_ADMIN_2_ID, BRANCH_2_ID, false),
      ],
    });

    const summary = await RestoreValidatorService.validateArchiveSummaryOnly({
      archivePath,
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A_ID,
    });
    expect(summary.valid).toBe(true);
    expect(summary.warnings).toEqual([]);
  });

  it('Scenario 4: rejects RolePermission rows granting forbidden privilege escalation overrides with 422 FORBIDDEN_PRIVILEGE_ESCALATION', async () => {
    const forbiddenCases: Array<{ role: Role; module: string; action: string }> = [
      { role: 'BRANCH_ADMIN', module: 'FISCAL_PERIOD', action: 'CREATE' },
      { role: 'BRANCH_ADMIN', module: 'USER', action: 'CREATE' },
      { role: 'BRANCH_ADMIN', module: 'BIOMETRIC', action: 'DEACTIVATE' },
      { role: 'ADMIN', module: 'BIOMETRIC', action: 'DEACTIVATE' },
    ];

    for (let i = 0; i < forbiddenCases.length; i++) {
      const c = forbiddenCases[i];
      const archivePath = path.join(tempDir, `forbidden-rp-${i}.coreerp-backup`);
      await buildArchiveWithOverrides({
        outputPath: archivePath,
        extraRolePermissions: [
          {
            id: crypto.randomUUID(),
            companyId: COMPANY_A_ID,
            role: c.role,
            module: c.module,
            action: c.action,
            isGranted: true,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
      });

      await expect(
        RestoreValidatorService.validateArchiveSummaryOnly({
          archivePath,
          passphrase: PASSPHRASE,
          expectedCompanyId: COMPANY_A_ID,
        })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN_PRIVILEGE_ESCALATION',
        statusCode: 422,
      });
    }
  });

  it('Scenario 5: accepts legitimate allowed RolePermission grants and explicit isGranted: false deny overrides', async () => {
    const archivePath = path.join(tempDir, 'allowed-rp.coreerp-backup');
    await buildArchiveWithOverrides({
      outputPath: archivePath,
      extraRolePermissions: [
        {
          id: crypto.randomUUID(),
          companyId: COMPANY_A_ID,
          role: 'BRANCH_ADMIN',
          module: 'ATTENDANCE',
          action: 'APPROVE',
          isGranted: true,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
        {
          id: crypto.randomUUID(),
          companyId: COMPANY_A_ID,
          role: 'BRANCH_ADMIN',
          module: 'ACCOUNTING',
          action: 'VIEW',
          isGranted: false,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
        {
          id: crypto.randomUUID(),
          companyId: COMPANY_A_ID,
          role: 'ADMIN',
          module: 'BIOMETRIC',
          action: 'DEACTIVATE',
          isGranted: false,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
      ],
    });

    const summary = await RestoreValidatorService.validateArchiveSummaryOnly({
      archivePath,
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A_ID,
    });
    expect(summary.valid).toBe(true);
    expect(summary.tableCounts.RolePermission).toBe(3);
  });

  it('Scenario 6: emits non-mutating warning when an active BRANCH_ADMIN has zero active UserBranchAccess assignments', async () => {
    const archivePath = path.join(tempDir, 'unassigned-branch-admin.coreerp-backup');
    await buildArchiveWithOverrides({
      outputPath: archivePath,
      extraUsers: [makeUserRow(BRANCH_ADMIN_1_ID, 'BRANCH_ADMIN', 'orphan-ba@acme.test', true)],
      extraBranches: [makeBranchRow(BRANCH_1_ID, 'BR-1', 'Branch One', false)],
      extraUserBranchAccesses: [
        makeAccessRow('10000000-0000-4000-8000-000000000001', BRANCH_ADMIN_1_ID, BRANCH_1_ID, false),
      ],
    });

    const bundle = await RestoreValidatorService.validateAndParseArchive({
      archivePath,
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A_ID,
    });
    try {
      expect(bundle.summary.valid).toBe(true);
      expect(
        bundle.summary.warnings.some(
          (w) =>
            w.includes('BRANCH_ADMIN') &&
            w.includes(BRANCH_ADMIN_1_ID) &&
            w.includes('zero active UserBranchAccess') &&
            !w.includes('orphan-ba@acme.test')
        )
      ).toBe(true);
      // Strictly non-mutating: did not auto-create UserBranchAccess or activate Branch
      expect(bundle.hydratedRowsByModel.get('UserBranchAccess')).toHaveLength(1);
      expect(bundle.hydratedRowsByModel.get('Branch')?.[0]?.isActive).toBe(false);
    } finally {
      bundle.dispose();
    }
  });

  it('Scenario 7: emits non-mutating warning when primary UserBranchAccess points to an inactive Branch', async () => {
    const archivePath = path.join(tempDir, 'inactive-primary-branch.coreerp-backup');
    await buildArchiveWithOverrides({
      outputPath: archivePath,
      extraUsers: [makeUserRow(BRANCH_ADMIN_1_ID, 'BRANCH_ADMIN', 'ba-inactive@acme.test', true)],
      extraBranches: [
        makeBranchRow(BRANCH_1_ID, 'BR-INACTIVE', 'Closed Branch', false),
        makeBranchRow(BRANCH_2_ID, 'BR-OPEN', 'Open Branch', true),
      ],
      extraUserBranchAccesses: [
        makeAccessRow('10000000-0000-4000-8000-000000000001', BRANCH_ADMIN_1_ID, BRANCH_1_ID, true),
        makeAccessRow('10000000-0000-4000-8000-000000000002', BRANCH_ADMIN_1_ID, BRANCH_2_ID, false),
      ],
    });

    const bundle = await RestoreValidatorService.validateAndParseArchive({
      archivePath,
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A_ID,
    });
    try {
      expect(bundle.summary.valid).toBe(true);
      expect(
        bundle.summary.warnings.some(
          (w) => w.includes('BR-INACTIVE') && w.includes('inactive Branch') && w.includes('primary')
        )
      ).toBe(true);
      // Strictly non-mutating
      expect(bundle.hydratedRowsByModel.get('Branch')?.find((b) => b.id === BRANCH_1_ID)?.isActive).toBe(false);
      expect(
        bundle.hydratedRowsByModel.get('UserBranchAccess')?.find((a) => a.branchId === BRANCH_1_ID)?.isPrimary
      ).toBe(true);
    } finally {
      bundle.dispose();
    }
  });

  it('Scenario 8: BiometricService.getBiometricHealthDiagnostics rejects omitted actor, BRANCH_ADMIN, and cross-company SUPER_ADMIN while allowing same-company company-wide roles', async () => {
    // 1. Omitted / null actor fails closed with 403
    await expect(
      (BiometricService.getBiometricHealthDiagnostics as (companyId: string, actor?: AuthUser) => Promise<unknown>)(
        COMPANY_A_ID,
        undefined
      )
    ).rejects.toMatchObject({ statusCode: 403 });

    // 2. BRANCH_ADMIN rejected with 403 BranchScopeError
    await expect(
      BiometricService.getBiometricHealthDiagnostics(
        COMPANY_A_ID,
        makeAuthUser({
          id: BRANCH_ADMIN_1_ID,
          userId: BRANCH_ADMIN_1_ID,
          role: 'BRANCH_ADMIN',
          allowedBranchIds: [BRANCH_1_ID],
          isCompanyWide: false,
        })
      )
    ).rejects.toBeInstanceOf(BranchScopeError);

    // 3. Cross-company SUPER_ADMIN rejected with 403
    await expect(
      BiometricService.getBiometricHealthDiagnostics(
        COMPANY_A_ID,
        makeAuthUser({ companyId: COMPANY_B_ID, role: 'SUPER_ADMIN', isCompanyWide: true })
      )
    ).rejects.toMatchObject({ statusCode: 403 });

    // 4. Same-company SUPER_ADMIN, ADMIN, VICE_ADMIN succeed
    vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({ timezone: 'UTC' } as never);
    vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.biometricTerminal, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.rawPunchLog, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.rawPunchLog, 'count').mockResolvedValue(0);

    for (const role of ['SUPER_ADMIN', 'ADMIN', 'VICE_ADMIN'] as const) {
      const report = await BiometricService.getBiometricHealthDiagnostics(
        COMPANY_A_ID,
        makeAuthUser({ companyId: COMPANY_A_ID, role, isCompanyWide: true })
      );
      expect(report.summary.totalTerminals).toBe(0);
    }
  });

  it('Scenario 9: all 7 BackupService operations reject missing actor, non-SUPER_ADMIN roles, cross-company SUPER_ADMIN, and deactivated/stale DB SUPER_ADMIN with 403', async () => {
    const fakeBackupId = crypto.randomUUID();
    const superAdminA = { companyId: COMPANY_A_ID, userId: SUPER_ADMIN_ID, role: 'SUPER_ADMIN' as const };
    const nonSuperRoles: Role[] = ['ADMIN', 'BRANCH_ADMIN', 'VICE_ADMIN', 'EMPLOYEE'];

    const invokeAll7 = async (actor: unknown, db: PrismaClient) => {
      const calls: Array<{ name: string; fn: () => Promise<unknown> }> = [
        {
          name: 'createBackup',
          fn: () =>
            BackupService.createBackup({
              companyId: COMPANY_A_ID,
              passphrase: PASSPHRASE,
              actor: actor as never,
              storageConfig: { storageRoot: tempDir },
              kdfParamsOverride: FAST_KDF,
              prismaClient: db,
            }),
        },
        {
          name: 'listBackups',
          fn: () =>
            BackupService.listBackups(COMPANY_A_ID, {
              actor: actor as never,
              storageConfig: { storageRoot: tempDir },
              prismaClient: db,
            }),
        },
        {
          name: 'getBackupDownloadMetadata',
          fn: () =>
            BackupService.getBackupDownloadMetadata({
              companyId: COMPANY_A_ID,
              backupId: fakeBackupId,
              actor: actor as never,
              storageConfig: { storageRoot: tempDir },
              prismaClient: db,
            }),
        },
        {
          name: 'getBackupStream',
          fn: () =>
            BackupService.getBackupStream({
              companyId: COMPANY_A_ID,
              backupId: fakeBackupId,
              actor: actor as never,
              storageConfig: { storageRoot: tempDir },
              prismaClient: db,
            }),
        },
        {
          name: 'verifyBackup',
          fn: () =>
            BackupService.verifyBackup({
              companyId: COMPANY_A_ID,
              backupId: fakeBackupId,
              passphrase: PASSPHRASE,
              actor: actor as never,
              storageConfig: { storageRoot: tempDir },
              prismaClient: db,
            }),
        },
        {
          name: 'deleteBackup',
          fn: () =>
            BackupService.deleteBackup({
              companyId: COMPANY_A_ID,
              backupId: fakeBackupId,
              actor: actor as never,
              storageConfig: { storageRoot: tempDir },
              prismaClient: db,
            }),
        },
        {
          name: 'pruneRetention',
          fn: () =>
            BackupService.pruneRetention({
              companyId: COMPANY_A_ID,
              policy: { maxCount: 1, minKeepCount: 1 },
              actor: actor as never,
              storageConfig: { storageRoot: tempDir },
              prismaClient: db,
            }),
        },
      ];
      return calls;
    };

    const validDb = makeMockPrismaWithUser({
      id: SUPER_ADMIN_ID,
      companyId: COMPANY_A_ID,
      role: 'SUPER_ADMIN',
      isActive: true,
    });

    // A. Missing actor
    for (const c of await invokeAll7(undefined, validDb)) {
      await expect(c.fn(), `missing actor for ${c.name}`).rejects.toBeInstanceOf(BackupServiceError);
      await expect(c.fn(), `missing actor status for ${c.name}`).rejects.toMatchObject({ statusCode: 403 });
    }

    // B. Non-SUPER_ADMIN roles
    for (const role of nonSuperRoles) {
      const db = makeMockPrismaWithUser({
        id: ADMIN_ID,
        companyId: COMPANY_A_ID,
        role,
        isActive: true,
      });
      for (const c of await invokeAll7({ companyId: COMPANY_A_ID, userId: ADMIN_ID, role }, db)) {
        await expect(c.fn(), `${role} for ${c.name}`).rejects.toMatchObject({
          code: 'UNAUTHORIZED_BACKUP_ACCESS',
          statusCode: 403,
        });
      }
    }

    // C. Cross-company SUPER_ADMIN
    for (const c of await invokeAll7({ companyId: COMPANY_B_ID, userId: SUPER_ADMIN_ID, role: 'SUPER_ADMIN' }, validDb)) {
      await expect(c.fn(), `cross-company for ${c.name}`).rejects.toMatchObject({
        code: 'CROSS_COMPANY_ACCESS_DENIED',
        statusCode: 403,
      });
    }

    // D. Deactivated or demoted live DB user even when token actor claims SUPER_ADMIN
    const deactivatedDb = makeMockPrismaWithUser({
      id: SUPER_ADMIN_ID,
      companyId: COMPANY_A_ID,
      role: 'SUPER_ADMIN',
      isActive: false,
    });
    for (const c of await invokeAll7(superAdminA, deactivatedDb)) {
      await expect(c.fn(), `deactivated DB user for ${c.name}`).rejects.toMatchObject({
        code: 'UNAUTHORIZED_BACKUP_ACCESS',
        statusCode: 403,
      });
    }

    const demotedDb = makeMockPrismaWithUser({
      id: SUPER_ADMIN_ID,
      companyId: COMPANY_A_ID,
      role: 'ADMIN',
      isActive: true,
    });
    for (const c of await invokeAll7(superAdminA, demotedDb)) {
      await expect(c.fn(), `demoted DB user for ${c.name}`).rejects.toMatchObject({
        code: 'UNAUTHORIZED_BACKUP_ACCESS',
        statusCode: 403,
      });
    }
  });

  it('Scenario 10: BackupController GET /api/backups and HEAD /api/backups/:id/download propagate actor & prismaClient so deactivated DB SUPER_ADMIN fails closed at service layer', async () => {
    const backupId = crypto.randomUUID();
    const companyDir = await BackupStorageService.ensureCompanyBackupDir(COMPANY_A_ID, {
      storageRoot: tempDir,
    });
    const fileName = BackupStorageService.buildArchiveFileName('ACME', backupId, NOW_ISO);
    const archivePath = path.join(companyDir, fileName);
    await buildArchiveWithOverrides({ outputPath: archivePath });
    const stat = await fs.promises.stat(archivePath);
    await BackupStorageService.writeBackupMetadata(
      {
        version: 1,
        backupId,
        companyId: COMPANY_A_ID,
        companyCode: 'ACME',
        companyName: 'Acme Corp',
        fileName,
        archiveSizeBytes: stat.size,
        archiveSha256: 'a'.repeat(64),
        createdAt: NOW_ISO,
        createdByUserId: SUPER_ADMIN_ID,
        triggerType: 'MANUAL',
        status: 'COMPLETED',
        encryptionMode: 'PASSPHRASE',
        schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
        migrationCount: CURRENT_BACKUP_MIGRATION_COUNT,
        totalRows: 2,
        tableCounts: { Company: 1, User: 1 },
        fileCount: 0,
        totalFileBytes: 0,
        bankSecretCount: 0,
        pinned: false,
      },
      { config: { storageRoot: tempDir } }
    );

    vi.spyOn(AuthService, 'verifySessionToken').mockReturnValue({
      userId: SUPER_ADMIN_ID,
      companyId: COMPANY_A_ID,
      role: 'SUPER_ADMIN',
      email: 'super@acme.test',
      tokenVersion: 1,
    } as never);
    vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(
      makeAuthUser({ id: SUPER_ADMIN_ID, userId: SUPER_ADMIN_ID, companyId: COMPANY_A_ID, role: 'SUPER_ADMIN' })
    );

    // 1. Simulate TOCTOU deactivation between requireLiveSuperAdmin (call #1) and BackupService (call #2):
    //    proves BackupController propagates actor & prismaClient on BOTH GET /api/backups and HEAD /api/backups/:id/download
    const userFindUniqueMock = vi
      .fn()
      // GET /api/backups: middleware check #1 passes, service check #2 fails closed 403
      .mockResolvedValueOnce({ id: SUPER_ADMIN_ID, companyId: COMPANY_A_ID, role: 'SUPER_ADMIN', isActive: true })
      .mockResolvedValueOnce({ id: SUPER_ADMIN_ID, companyId: COMPANY_A_ID, role: 'SUPER_ADMIN', isActive: false })
      // HEAD /api/backups/:id/download: middleware check #1 passes, service check #2 fails closed 403
      .mockResolvedValueOnce({ id: SUPER_ADMIN_ID, companyId: COMPANY_A_ID, role: 'SUPER_ADMIN', isActive: true })
      .mockResolvedValueOnce({ id: SUPER_ADMIN_ID, companyId: COMPANY_A_ID, role: 'SUPER_ADMIN', isActive: false })
      // Active path for GET + HEAD
      .mockResolvedValue({ id: SUPER_ADMIN_ID, companyId: COMPANY_A_ID, role: 'SUPER_ADMIN', isActive: true });

    const app = createApp();
    const dynamicDb = makeMockPrismaWithUser({
      id: SUPER_ADMIN_ID,
      companyId: COMPANY_A_ID,
      role: 'SUPER_ADMIN',
      isActive: true,
    });
    (dynamicDb.user as unknown as { findUnique: typeof userFindUniqueMock }).findUnique = userFindUniqueMock;
    app.locals.prismaClient = dynamicDb;
    app.locals.backupStorageConfig = { storageRoot: tempDir };

    const listDenied = await request(app).get('/api/backups').set('Authorization', 'Bearer token');
    expect(listDenied.status).toBe(403);
    expect(listDenied.body.error.code).toBe('UNAUTHORIZED_BACKUP_ACCESS');

    const headDenied = await request(app)
      .head(`/api/backups/${backupId}/download`)
      .set('Authorization', 'Bearer token');
    expect(headDenied.status).toBe(403);

    // 2. Active live DB SUPER_ADMIN -> both GET and HEAD return 200
    const listOk = await request(app).get('/api/backups').set('Authorization', 'Bearer token');
    expect(listOk.status).toBe(200);
    expect(listOk.body.backups).toHaveLength(1);

    const headOk = await request(app)
      .head(`/api/backups/${backupId}/download`)
      .set('Authorization', 'Bearer token');
    expect(headOk.status).toBe(200);
  });

  it('Scenario 11: RestoreService.validateBackupForRestore in EXISTING_COMPANY mode rejects non-SUPER_ADMIN, cross-company, and deactivated DB SUPER_ADMIN while allowing valid SUPER_ADMIN', async () => {
    const archivePath = path.join(tempDir, 'validate-existing.coreerp-backup');
    await buildArchiveWithOverrides({ outputPath: archivePath });

    const validDb = makeMockPrismaWithUser({
      id: SUPER_ADMIN_ID,
      companyId: COMPANY_A_ID,
      role: 'SUPER_ADMIN',
      isActive: true,
    });

    // Non-SUPER_ADMIN
    await expect(
      RestoreService.validateBackupForRestore({
        mode: 'EXISTING_COMPANY',
        archivePath,
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A_ID,
        actor: { companyId: COMPANY_A_ID, userId: ADMIN_ID, role: 'ADMIN' },
        prismaClient: validDb,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED_RESTORE', statusCode: 403 });

    // Cross-company SUPER_ADMIN
    await expect(
      RestoreService.validateBackupForRestore({
        mode: 'EXISTING_COMPANY',
        archivePath,
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A_ID,
        actor: { companyId: COMPANY_B_ID, userId: SUPER_ADMIN_ID, role: 'SUPER_ADMIN' },
        prismaClient: validDb,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED_RESTORE', statusCode: 403 });

    // Deactivated DB SUPER_ADMIN
    await expect(
      RestoreService.validateBackupForRestore({
        mode: 'EXISTING_COMPANY',
        archivePath,
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A_ID,
        actor: { companyId: COMPANY_A_ID, userId: SUPER_ADMIN_ID, role: 'SUPER_ADMIN' },
        prismaClient: makeMockPrismaWithUser({
          id: SUPER_ADMIN_ID,
          companyId: COMPANY_A_ID,
          role: 'SUPER_ADMIN',
          isActive: false,
        }),
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED_RESTORE', statusCode: 403 });

    // Valid active SUPER_ADMIN
    const summary = await RestoreService.validateBackupForRestore({
      mode: 'EXISTING_COMPANY',
      archivePath,
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A_ID,
      actor: { companyId: COMPANY_A_ID, userId: SUPER_ADMIN_ID, role: 'SUPER_ADMIN' },
      prismaClient: validDb,
    });
    expect(summary.valid).toBe(true);
    expect(summary.companyId).toBe(COMPANY_A_ID);
  });

  it('Scenario 12: RestoreService.validateBackupForRestore in FRESH_INSTALL mode rejects initialized DB and missing/unknown mode while allowing empty DB', async () => {
    const archivePath = path.join(tempDir, 'validate-fresh.coreerp-backup');
    await buildArchiveWithOverrides({ outputPath: archivePath });

    // 1. Missing/unknown mode fails closed 403 UNAUTHORIZED_RESTORE
    await expect(
      RestoreService.validateBackupForRestore({
        archivePath,
        passphrase: PASSPHRASE,
      } as never)
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED_RESTORE', statusCode: 403 });

    // 2. Initialized DB (companyCount > 0 or superAdminCount > 0) fails closed 409 FRESH_INSTALL_NOT_ELIGIBLE
    const initializedDb = {
      company: { count: vi.fn().mockResolvedValue(1) },
      user: { count: vi.fn().mockResolvedValue(1) },
    } as unknown as PrismaClient;

    await expect(
      RestoreService.validateBackupForRestore({
        mode: 'FRESH_INSTALL',
        archivePath,
        passphrase: PASSPHRASE,
        prismaClient: initializedDb,
      })
    ).rejects.toMatchObject({ code: 'FRESH_INSTALL_NOT_ELIGIBLE', statusCode: 409 });

    // 3. Empty DB (0 companies and 0 superAdmins) succeeds
    const emptyDb = {
      company: { count: vi.fn().mockResolvedValue(0) },
      user: { count: vi.fn().mockResolvedValue(0) },
    } as unknown as PrismaClient;

    const summary = await RestoreService.validateBackupForRestore({
      mode: 'FRESH_INSTALL',
      archivePath,
      passphrase: PASSPHRASE,
      prismaClient: emptyDb,
    });
    expect(summary.valid).toBe(true);
  });

  it('Scenario 13: verifyDatabaseConstraintParity aborts both restoreExistingCompany and restoreFreshInstallation pre-mutation when partial unique index is missing or malformed', async () => {
    const archivePath = path.join(tempDir, 'parity-check.coreerp-backup');
    const { backupId } = await buildArchiveWithOverrides({ outputPath: archivePath });

    const parityCases = [
      { label: 'missing both indexes', rows: [] },
      {
        label: 'non-unique index',
        rows: [
          {
            indexname: 'UserBranchAccess_companyId_userId_single_primary_key',
            indexdef:
              'CREATE INDEX "UserBranchAccess_companyId_userId_single_primary_key" ON "UserBranchAccess" ("companyId", "userId") WHERE (("isPrimary" = true) AND ("isActive" = true))',
          },
          {
            indexname: 'UserBranchAccess_companyId_userId_branchId_active_key',
            indexdef:
              'CREATE UNIQUE INDEX "UserBranchAccess_companyId_userId_branchId_active_key" ON "UserBranchAccess" ("companyId", "userId", "branchId") WHERE ("isActive" = true)',
          },
        ],
      },
      {
        label: 'non-partial unique index',
        rows: [
          {
            indexname: 'UserBranchAccess_companyId_userId_single_primary_key',
            indexdef:
              'CREATE UNIQUE INDEX "UserBranchAccess_companyId_userId_single_primary_key" ON "UserBranchAccess" ("companyId", "userId")',
          },
          {
            indexname: 'UserBranchAccess_companyId_userId_branchId_active_key',
            indexdef:
              'CREATE UNIQUE INDEX "UserBranchAccess_companyId_userId_branchId_active_key" ON "UserBranchAccess" ("companyId", "userId", "branchId") WHERE ("isActive" = true)',
          },
        ],
      },
      {
        label: 'stale single_primary_key missing isActive = true conjunct',
        rows: [
          {
            indexname: 'UserBranchAccess_companyId_userId_single_primary_key',
            indexdef:
              'CREATE UNIQUE INDEX "UserBranchAccess_companyId_userId_single_primary_key" ON public."UserBranchAccess" USING btree ("companyId", "userId") WHERE ("isPrimary" = true)',
          },
          {
            indexname: 'UserBranchAccess_companyId_userId_branchId_active_key',
            indexdef:
              'CREATE UNIQUE INDEX "UserBranchAccess_companyId_userId_branchId_active_key" ON public."UserBranchAccess" USING btree ("companyId", "userId", "branchId") WHERE ("isActive" = true)',
          },
        ],
      },
      {
        label: 'missing branchId_active_key while single_primary_key is valid',
        rows: [
          {
            indexname: 'UserBranchAccess_companyId_userId_single_primary_key',
            indexdef:
              'CREATE UNIQUE INDEX "UserBranchAccess_companyId_userId_single_primary_key" ON public."UserBranchAccess" USING btree ("companyId", "userId") WHERE (("isPrimary" = true) AND ("isActive" = true))',
          },
        ],
      },
      {
        label: 'missing Employee_companyId_previousEmployeeId_not_null_key while UserBranchAccess indexes are valid',
        rows: [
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
        ],
      },
      {
        label: 'Employee_companyId_previousEmployeeId_not_null_key missing WHERE previousEmployeeId IS NOT NULL predicate',
        rows: [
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
              'CREATE UNIQUE INDEX "Employee_companyId_previousEmployeeId_not_null_key" ON public."Employee" USING btree ("companyId", "previousEmployeeId")',
          },
        ],
      },
    ];

    vi.spyOn(BackupService, 'createBackup').mockResolvedValue({
      backup: {
        version: 1,
        backupId,
        companyId: COMPANY_A_ID,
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
      archivePath: path.join(tempDir, 'safety.coreerp-backup'),
      companyWatermark: undefined as never,
    });
    vi.spyOn(BackupService, 'verifyBackup').mockResolvedValue({ valid: true } as never);
    vi.spyOn(RestoreAccountingVerifier, 'verifyCompanyInTransaction').mockResolvedValue({ verified: true } as never);

    for (let idx = 0; idx < parityCases.length; idx++) {
      const pc = parityCases[idx];
      const caseStorageRoot = path.join(tempDir, `parity-case-${idx}`);
      const deleteSpy = vi.fn();
      const createSpy = vi.fn();

      const buildParityTx = () => {
        const tx: Record<string, unknown> = {
          $queryRaw: vi.fn(async (query: unknown) => {
            const sqlText =
              typeof query === 'object' && query !== null && 'strings' in query
                ? (query as { strings: string[] }).strings.join(' ')
                : String(query);
            if (sqlText.includes('pg_indexes')) {
              return pc.rows;
            }
            return [{ acquired: true, id: COMPANY_A_ID, code: 'ACME', name: 'Acme Corp' }];
          }),
          pushSubscription: { deleteMany: deleteSpy },
        };
        for (const desc of BACKUP_COMPANY_MODELS) {
          tx[desc.delegateName] = {
            deleteMany: deleteSpy,
            create: createSpy,
            createMany: createSpy,
            findMany: vi.fn().mockResolvedValue([]),
            findFirst: vi.fn().mockResolvedValue(null),
            findUnique: vi.fn().mockResolvedValue(null),
            updateMany: vi.fn().mockResolvedValue({ count: 0 }),
          };
        }
        (tx.company as Record<string, unknown>).findUnique = vi.fn().mockResolvedValue({
          id: COMPANY_A_ID,
          code: 'ACME',
          name: 'Acme Corp',
        });
        (tx.company as Record<string, unknown>).count = vi.fn().mockResolvedValue(0);
        (tx.user as Record<string, unknown>).findUnique = vi.fn().mockResolvedValue({
          id: SUPER_ADMIN_ID,
          companyId: COMPANY_A_ID,
          role: 'SUPER_ADMIN',
          isActive: true,
        });
        (tx.user as Record<string, unknown>).count = vi.fn().mockResolvedValue(0);
        return tx;
      };

      const existingDb = {
        company: { findUnique: vi.fn().mockResolvedValue({ id: COMPANY_A_ID, code: 'ACME', name: 'Acme Corp' }) },
        user: {
          findUnique: vi.fn().mockResolvedValue({
            id: SUPER_ADMIN_ID,
            companyId: COMPANY_A_ID,
            role: 'SUPER_ADMIN',
            isActive: true,
          }),
        },
        auditLog: {
          create: vi.fn().mockResolvedValue({ id: crypto.randomUUID() }),
          findFirst: vi.fn().mockResolvedValue(null),
        },
        $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => await fn(buildParityTx())),
      } as unknown as PrismaClient;

      await expect(
        RestoreService.restoreExistingCompany({
          targetCompanyId: COMPANY_A_ID,
          archivePath,
          passphrase: PASSPHRASE,
          confirmReplaceExisting: true,
          confirmCompanyCode: 'ACME',
          actor: { companyId: COMPANY_A_ID, userId: SUPER_ADMIN_ID, role: 'SUPER_ADMIN' },
          storageConfig: { storageRoot: caseStorageRoot },
          prismaClient: existingDb,
        }),
        `existing company (${pc.label})`
      ).rejects.toMatchObject({ code: 'RESTORE_CONSTRAINT_PARITY_FAILED', statusCode: 409 });
      expect(deleteSpy).not.toHaveBeenCalled();

      const freshDb = {
        company: { count: vi.fn().mockResolvedValue(0) },
        user: { count: vi.fn().mockResolvedValue(0) },
        auditLog: {
          findFirst: vi.fn().mockResolvedValue(null),
        },
        $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => await fn(buildParityTx())),
      } as unknown as PrismaClient;

      await expect(
        RestoreService.restoreFreshInstallation({
          archivePath,
          passphrase: PASSPHRASE,
          confirmFreshInstallRecovery: true,
          storageConfig: { storageRoot: path.join(caseStorageRoot, 'fresh') },
          prismaClient: freshDb,
        }),
        `fresh install (${pc.label})`
      ).rejects.toMatchObject({ code: 'RESTORE_CONSTRAINT_PARITY_FAILED', statusCode: 409 });
      expect(createSpy).not.toHaveBeenCalled();
    }
  });

  it('Scenario 14: preserves historical branchId: null records in backup validation without mutating or auto-assigning branchId', async () => {
    const archivePath = path.join(tempDir, 'null-branch-history.coreerp-backup');
    const leaveTypeId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const leaveReqId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const attendanceId = '12121212-1212-4121-8121-121212121212';

    await buildArchiveWithOverrides({
      outputPath: archivePath,
      extraUsers: [makeUserRow(EMPLOYEE_USER_ID, 'EMPLOYEE', 'emp@acme.test')],
      extraShifts: [
        {
          id: SHIFT_1_ID,
          companyId: COMPANY_A_ID,
          code: 'GENERAL',
          name: 'General Shift',
          startTime: '09:00',
          endTime: '18:00',
          graceMinutes: 15,
          halfDayMinutes: 240,
          isActive: true,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
      ],
      extraEmployees: [
        {
          id: EMP_1_ID,
          companyId: COMPANY_A_ID,
          employeeCode: 'EMP-001',
          fullName: 'Legacy Employee',
          email: 'emp@acme.test',
          dateOfJoining: '2026-01-01',
          branchId: null,
          employmentType: 'FULL_TIME',
          status: 'ACTIVE',
          userId: EMPLOYEE_USER_ID,
          shiftId: SHIFT_1_ID,
          dailyWorkingHours: '8.00',
          monthlyLeaveAllowance: '2.00',
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
      ],
      extraAttendances: [
        {
          id: attendanceId,
          companyId: COMPANY_A_ID,
          employeeId: EMP_1_ID,
          shiftId: SHIFT_1_ID,
          workDate: '2026-12-10',
          status: 'PRESENT',
          lateMinutes: 0,
          overtimeMinutes: 0,
          actualWorkedMinutes: 480,
          hasIncompletePunch: false,
          punchPairsCount: 1,
          source: 'MANUAL',
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
      ],
      extraLeaveTypes: [
        {
          id: leaveTypeId,
          companyId: COMPANY_A_ID,
          code: 'CL',
          name: 'Casual Leave',
          isPaid: true,
          defaultAllowance: 12,
          isActive: true,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
      ],
      extraLeaveRequests: [
        {
          id: leaveReqId,
          companyId: COMPANY_A_ID,
          employeeId: EMP_1_ID,
          leaveTypeId,
          startDate: '2026-12-15',
          endDate: '2026-12-15',
          totalDays: '1.00',
          reason: 'Personal work',
          status: 'APPROVED',
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
      ],
      extraBiometricTerminals: [
        {
          id: TERMINAL_1_ID,
          companyId: COMPANY_A_ID,
          branchId: null,
          deviceSerialNumber: 'ESSL-LEGACY-01',
          name: 'Legacy Entrance',
          terminalModel: 'ESSL-X2008',
          port: 4370,
          apiKeyHash: 'h'.repeat(64),
          apiKeyPrefix: 'bio_live_leg',
          status: 'ONLINE',
          registeredByUserId: SUPER_ADMIN_ID,
          isActive: true,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
      ],
    });

    const bundle = await RestoreValidatorService.validateAndParseArchive({
      archivePath,
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A_ID,
    });
    try {
      expect(bundle.summary.valid).toBe(true);
      expect(bundle.hydratedRowsByModel.get('Employee')?.[0]?.branchId).toBeNull();
      expect(bundle.hydratedRowsByModel.get('BiometricTerminal')?.[0]?.branchId).toBeNull();
      expect(bundle.hydratedRowsByModel.get('Attendance')).toHaveLength(1);
      expect(bundle.hydratedRowsByModel.get('LeaveRequest')).toHaveLength(1);
    } finally {
      bundle.dispose();
    }
  });

  it('Scenario 15 (Phase 4A): RestoreAccountingVerifier allows consolidated JournalEntry (branchId: null) with branch lines, and rejects cross-branch mismatches', async () => {
    const { RestoreAccountingVerifier, RestoreAccountingVerificationError } = await import(
      '../../src/server/services/restore-accounting-verifier.service.js'
    );

    const buildTx = (overrides?: Partial<Record<string, unknown[]>>) => {
      const defaults: Record<string, unknown[]> = {
        branch: [
          { id: BRANCH_1_ID },
          { id: BRANCH_2_ID },
        ],
        accountGroup: [{ id: 'g1', code: '1000', parentGroupId: null }],
        accountLedger: [
          { id: 'l-hq', name: 'Payroll Clearing HQ', branchId: null, groupId: 'g1', employeeId: null },
          { id: 'l-a', name: 'Branch A Expense', branchId: BRANCH_1_ID, groupId: 'g1', employeeId: null },
          { id: 'l-b', name: 'Branch B Expense', branchId: BRANCH_2_ID, groupId: 'g1', employeeId: null },
        ],
        companyBankAccount: [
          { id: 'b-a', branchId: BRANCH_1_ID, ledgerId: 'l-a' },
        ],
        journalEntry: [
          {
            id: 'je-payroll',
            branchId: null, // D5-B: Consolidated company-wide payroll journal
            voucherNumber: 'JV-PAY-001',
            status: 'POSTED',
            totalDebit: '200.0000',
            totalCredit: '200.0000',
            reversalOfId: null,
          },
        ],
        journalLine: [
          { id: 'jl-1', branchId: BRANCH_1_ID, journalId: 'je-payroll', ledgerId: 'l-a', debit: '120.0000', credit: '0' },
          { id: 'jl-2', branchId: BRANCH_2_ID, journalId: 'je-payroll', ledgerId: 'l-b', debit: '80.0000', credit: '0' },
          { id: 'jl-3', branchId: null, journalId: 'je-payroll', ledgerId: 'l-hq', debit: '0', credit: '200.0000' },
        ],
        customer: [{ id: 'cust-a', branchId: BRANCH_1_ID, code: 'CUST-A', receivableLedgerId: null }],
        quotation: [],
        quotationLine: [],
        invoice: [],
        invoiceLine: [],
        customerReceipt: [],
        customerReceiptLine: [],
        receiptAllocation: [],
        employee: [],
        payslip: [],
        expenseClaim: [],
        expenseClaimLine: [],
        paymentVoucher: [],
        paymentVoucherLine: [],
        documentNumberSequence: [
          { id: 'seq-1', branchId: null, documentType: 'INVOICE', prefix: 'INV', fiscalYear: '2026', currentNumber: 1, paddingZeros: 5 },
        ],
        ...overrides,
      };
      const tx: Record<string, unknown> = {};
      for (const [k, rows] of Object.entries(defaults)) {
        tx[k] = { findMany: vi.fn().mockResolvedValue(rows) };
      }
      return tx as unknown as Parameters<typeof RestoreAccountingVerifier.verifyCompanyInTransaction>[0];
    };

    // Valid: Consolidated JournalEntry (branchId: null) posting to Branch A + Branch B + HQ lines
    const okReport = await RestoreAccountingVerifier.verifyCompanyInTransaction(buildTx(), COMPANY_A_ID);
    expect(okReport.verified).toBe(true);

    // Invalid: JournalLine on Branch A posting to Branch B ledger
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        buildTx({
          journalLine: [
            { id: 'jl-bad', branchId: BRANCH_1_ID, journalId: 'je-payroll', ledgerId: 'l-b', debit: '200.0000', credit: '0' },
            { id: 'jl-3', branchId: null, journalId: 'je-payroll', ledgerId: 'l-hq', debit: '0', credit: '200.0000' },
          ],
        }),
        COMPANY_A_ID
      )
    ).rejects.toBeInstanceOf(RestoreAccountingVerificationError);

    // Invalid: Missing Branch referenced by Invoice
    await expect(
      RestoreAccountingVerifier.verifyCompanyInTransaction(
        buildTx({
          invoice: [
            {
              id: 'inv-orphan-branch',
              branchId: '99999999-9999-4999-8999-999999999999',
              invoiceNumber: 'INV-999',
              status: 'DRAFT',
              customerId: 'cust-a',
              subtotal: '100',
              discountTotal: '0',
              taxTotal: '0',
              total: '100',
              amountPaid: '0',
              balanceDue: '100',
              journalEntryId: null,
            },
          ],
        }),
        COMPANY_A_ID
      )
    ).rejects.toMatchObject({ code: 'ACCOUNTING_INTEGRITY_VIOLATION' });
  });

  it('Scenario 16 (Phase 5A): RestoreValidatorService allows historical inactive UserBranchAccess rows alongside active rows, rejects duplicate active pairs/primaries, and excludes inactive rows from BRANCH_ADMIN warnings', async () => {
    const baUserId = '55555555-5555-4555-8555-555555555551';
    const branch1 = {
      id: BRANCH_1_ID,
      companyId: COMPANY_A_ID,
      code: 'BR-1',
      name: 'Branch 1',
      isHeadquarters: true,
      isActive: true,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    };
    const baUser = {
      id: baUserId,
      companyId: COMPANY_A_ID,
      email: 'ba-phase5a@acme.test',
      fullName: 'Branch Admin Phase5A',
      passwordHash: '$2a$10$abcdefghijklmnopqrstuu',
      role: 'BRANCH_ADMIN',
      isActive: true,
      tokenVersion: 1,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    };

    // 1. Valid: historical inactive primary + new active primary on the SAME branch
    const historyValidPath = path.join(tempDir, 'phase5a-history-valid.coreerp-backup');
    await buildArchiveWithOverrides({
      outputPath: historyValidPath,
      extraBranches: [branch1],
      extraUsers: [baUser],
      extraUserBranchAccesses: [
        {
          id: '66666666-6666-4666-8666-666666666661',
          companyId: COMPANY_A_ID,
          userId: baUserId,
          branchId: BRANCH_1_ID,
          isPrimary: true,
          isActive: false,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
        {
          id: '66666666-6666-4666-8666-666666666662',
          companyId: COMPANY_A_ID,
          userId: baUserId,
          branchId: BRANCH_1_ID,
          isPrimary: true,
          isActive: true,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
      ],
    });
    const historySummary = await RestoreValidatorService.validateArchiveSummaryOnly({
      archivePath: historyValidPath,
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A_ID,
    });
    expect(historySummary.valid).toBe(true);
    expect(historySummary.warnings.some((w) => w.includes('has no active Branch assignment'))).toBe(false);

    // 2. Invalid: duplicate ACTIVE (companyId, userId, branchId) rows
    const dupActiveBranchPath = path.join(tempDir, 'phase5a-dup-active-branch.coreerp-backup');
    await buildArchiveWithOverrides({
      outputPath: dupActiveBranchPath,
      extraBranches: [branch1],
      extraUsers: [baUser],
      extraUserBranchAccesses: [
        {
          id: '66666666-6666-4666-8666-666666666663',
          companyId: COMPANY_A_ID,
          userId: baUserId,
          branchId: BRANCH_1_ID,
          isPrimary: true,
          isActive: true,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
        {
          id: '66666666-6666-4666-8666-666666666664',
          companyId: COMPANY_A_ID,
          userId: baUserId,
          branchId: BRANCH_1_ID,
          isPrimary: false,
          isActive: true,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
      ],
    });
    await expect(
      RestoreValidatorService.validateArchiveSummaryOnly({
        archivePath: dupActiveBranchPath,
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A_ID,
      })
    ).rejects.toMatchObject({ code: 'UNIQUE_CONSTRAINT_VIOLATION', statusCode: 409 });

    // 3. Active BRANCH_ADMIN with ONLY inactive UserBranchAccess triggers "no active Branch assignment" warning
    const onlyRevokedPath = path.join(tempDir, 'phase5a-only-revoked.coreerp-backup');
    await buildArchiveWithOverrides({
      outputPath: onlyRevokedPath,
      extraBranches: [branch1],
      extraUsers: [baUser],
      extraUserBranchAccesses: [
        {
          id: '66666666-6666-4666-8666-666666666665',
          companyId: COMPANY_A_ID,
          userId: baUserId,
          branchId: BRANCH_1_ID,
          isPrimary: true,
          isActive: false,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
      ],
    });
    const onlyRevokedSummary = await RestoreValidatorService.validateArchiveSummaryOnly({
      archivePath: onlyRevokedPath,
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A_ID,
    });
    expect(onlyRevokedSummary.valid).toBe(true);
    expect(
      onlyRevokedSummary.warnings.some(
        (w) => w.includes(baUserId) && w.includes('zero active UserBranchAccess assignments')
      )
    ).toBe(true);
  });
});
