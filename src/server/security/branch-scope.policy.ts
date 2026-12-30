import { prisma } from '../db/client.js';
import { AuthUser, Role, UserBranchContext } from '../../shared/types.js';
import {
  acquireCompanyUpdateLockSafely,
  acquireEmployeeShareLockByUserIdSafely,
  isCanonicalUuid,
  isPgUniqueViolation,
  runWithPgTransactionRetry,
} from '../db/tx-safety.js';
import { assertUserNotPermanentlyDeactivatedByExit } from './exited-employee.policy.js';

export type BranchScopeErrorCode =
  | 'AUTH_REQUIRED'
  | 'BRANCH_ACCESS_MISSING'
  | 'CROSS_BRANCH_ACCESS_FORBIDDEN'
  | 'COMPANY_WIDE_ROLE_REQUIRED'
  | 'INVALID_BRANCH_ID'
  | 'BRANCH_ID_REQUIRED'
  | 'BRANCH_ID_CONFLICT'
  | 'PRIMARY_BRANCH_CONFLICT';

export class BranchScopeError extends Error {
  readonly statusCode: number;
  readonly code: BranchScopeErrorCode;

  constructor(message: string, statusCode: number, code: BranchScopeErrorCode) {
    super(message);
    this.name = 'BranchScopeError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface ResolvedBranchScope {
  /** True only for company-wide roles (SUPER_ADMIN, ADMIN, VICE_ADMIN) */
  readonly isCompanyWide: boolean;
  /** Server-derived active branch IDs assigned to the actor */
  readonly allowedBranchIds: readonly string[];
  /** Server-derived default branch ID (primary branch or first active assigned branch) */
  readonly defaultBranchId: string | null;
  /**
   * Effective branch IDs that queries/operations are allowed to touch:
   * - `null` means unrestricted across the company (ONLY possible when `isCompanyWide === true` and no specific filter was requested)
   * - non-empty string[] means restricted strictly to those canonical branch UUIDs
   */
  readonly scopedBranchIds: readonly string[] | null;
  /** Single effective branch ID when exactly one branch is targeted or assigned */
  readonly effectiveBranchId: string | null;
  /** Explicit validated branch filter requested by caller (null if omitted or 'ALL') */
  readonly requestedBranchId: string | null;
}

/**
 * Roles that retain full company-wide access (backward-compatible with pre-Phase 1A behavior).
 * BRANCH_ADMIN and EMPLOYEE are NEVER company-wide.
 */
export const COMPANY_WIDE_ROLES: ReadonlySet<Role> = new Set<Role>([
  'SUPER_ADMIN',
  'ADMIN',
  'VICE_ADMIN',
]);

/**
 * Module-private WeakMap binding frozen AuthUser instances minted by AuthService.validateSessionUser()
 * to their immutable server-verified branch context from PostgreSQL.
 * Prevents tampering or spoofing of branch scope properties on session-authenticated actors.
 */
const verifiedActorBranchContextRegistry = new WeakMap<AuthUser, UserBranchContext>();

const EMPTY_BRANCH_IDS: readonly string[] = Object.freeze([]);
const COMPANY_WIDE_CONTEXT: UserBranchContext = Object.freeze({
  allowedBranchIds: EMPTY_BRANCH_IDS,
  defaultBranchId: null,
  isCompanyWide: true,
});
const FAIL_CLOSED_EMPTY_CONTEXT: UserBranchContext = Object.freeze({
  allowedBranchIds: EMPTY_BRANCH_IDS,
  defaultBranchId: null,
  isCompanyWide: false,
});

function isDatabaseConnectivityOrSchemaError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const errObj = error as { code?: string; name?: string; message?: string };
  const code = typeof errObj.code === 'string' ? errObj.code : '';
  const name = typeof errObj.name === 'string' ? errObj.name : '';
  const message = typeof errObj.message === 'string' ? errObj.message : '';

  if (
    code === 'P1000' ||
    code === 'P1001' ||
    code === 'P1002' ||
    code === 'P1003' ||
    code === 'P1008' ||
    code === 'P1017' ||
    code === 'P2021' ||
    code === 'P2022'
  ) {
    return true;
  }

  if (
    name === 'PrismaClientInitializationError' ||
    name === 'PrismaClientRustPanicError'
  ) {
    return true;
  }

  return /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|Can't reach database server|Connection terminated|DATABASE_URL is not set/i.test(
    message
  );
}

function normalizeCanonicalBranchIds(rawIds: unknown): readonly string[] {
  if (!Array.isArray(rawIds)) {
    return EMPTY_BRANCH_IDS;
  }

  const seen = new Set<string>();
  const normalized: string[] = [];

  for (const item of rawIds) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || !isCanonicalUuid(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }

  return Object.freeze(normalized);
}

export class BranchScopePolicy {
  /**
   * Returns true if the given role is permitted company-wide access.
   * BRANCH_ADMIN and EMPLOYEE always return false.
   */
  static isCompanyWideRole(role: unknown): boolean {
    return typeof role === 'string' && COMPANY_WIDE_ROLES.has(role as Role);
  }

  /**
   * Registers an immutable DB-resolved branch context for a frozen AuthUser object
   * minted by AuthService.validateSessionUser().
   */
  static registerVerifiedActorBranchContext(
    actor: AuthUser,
    context: UserBranchContext
  ): void {
    if (!actor || typeof actor !== 'object' || !Object.isFrozen(actor)) {
      return;
    }

    if (this.isCompanyWideRole(actor.role)) {
      verifiedActorBranchContextRegistry.set(actor, COMPANY_WIDE_CONTEXT);
      return;
    }

    const allowedBranchIds = normalizeCanonicalBranchIds(context.allowedBranchIds);
    const defaultBranchId =
      context.defaultBranchId && allowedBranchIds.includes(context.defaultBranchId)
        ? context.defaultBranchId
        : (allowedBranchIds[0] ?? null);

    verifiedActorBranchContextRegistry.set(
      actor,
      Object.freeze({
        allowedBranchIds,
        defaultBranchId,
        isCompanyWide: false,
      })
    );
  }

  /**
   * Resolves a user's authoritative branch access context directly from PostgreSQL.
   * Never accepts or trusts client-supplied branch lists or permission flags.
   *
   * Security guarantees:
   * - SUPER_ADMIN, ADMIN, VICE_ADMIN preserve existing company-wide behavior (`isCompanyWide: true`).
   * - BRANCH_ADMIN is NEVER company-wide (`isCompanyWide: false`) and resolves strictly active branches
   *   assigned in `UserBranchAccess` for the user's company.
   * - Deactivated branches (`branch.isActive === false`) and cross-company rows are excluded.
   * - Primary branch (`isPrimary: true`) deterministically becomes `defaultBranchId`, falling back
   *   to the earliest created / lexically first active assigned branch.
   * - Fails closed on missing assignments or unexpected errors; re-throws connectivity errors for BRANCH_ADMIN.
   */
  static async resolveUserBranchContextFromDb(
    companyId: string,
    userId: string,
    role: Role
  ): Promise<UserBranchContext> {
    if (this.isCompanyWideRole(role)) {
      return COMPANY_WIDE_CONTEXT;
    }

    if (!companyId || !userId || role !== 'BRANCH_ADMIN') {
      return FAIL_CLOSED_EMPTY_CONTEXT;
    }

    const delegate = (prisma as unknown as {
      userBranchAccess?: {
        findMany?: (args: unknown) => Promise<
          Array<{
            branchId?: unknown;
            isPrimary?: unknown;
            isActive?: unknown;
            createdAt?: unknown;
            companyId?: unknown;
            branch?: { id?: unknown; companyId?: unknown; isActive?: unknown } | null;
          }>
        >;
      };
    }).userBranchAccess;

    if (!delegate || typeof delegate.findMany !== 'function') {
      return FAIL_CLOSED_EMPTY_CONTEXT;
    }

    try {
      const rows = await delegate.findMany({
        where: {
          companyId,
          userId,
          isActive: true,
          branch: {
            companyId,
            isActive: true,
          },
        },
        select: {
          branchId: true,
          isPrimary: true,
          isActive: true,
          createdAt: true,
          branch: {
            select: {
              id: true,
              companyId: true,
              isActive: true,
            },
          },
        },
        orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }, { branchId: 'asc' }],
      });

      if (!Array.isArray(rows) || rows.length === 0) {
        return FAIL_CLOSED_EMPTY_CONTEXT;
      }

      // Defense-in-depth sorting & filtering in case rows come from non-ordered sources/mocks
      const validRows = rows
        .filter((row) => {
          if (!row || typeof row.branchId !== 'string') return false;
          if (row.isActive === false) return false;
          const branchId = row.branchId.trim();
          if (!isCanonicalUuid(branchId)) return false;
          if (typeof row.companyId === 'string' && row.companyId !== companyId) return false;
          if (row.branch) {
            if (row.branch.isActive === false) return false;
            if (typeof row.branch.companyId === 'string' && row.branch.companyId !== companyId) {
              return false;
            }
          }
          return true;
        })
        .sort((a, b) => {
          const aPrimary = a.isPrimary === true ? 1 : 0;
          const bPrimary = b.isPrimary === true ? 1 : 0;
          if (aPrimary !== bPrimary) return bPrimary - aPrimary;

          const aTime =
            a.createdAt instanceof Date
              ? a.createdAt.getTime()
              : typeof a.createdAt === 'string'
                ? Date.parse(a.createdAt)
                : 0;
          const bTime =
            b.createdAt instanceof Date
              ? b.createdAt.getTime()
              : typeof b.createdAt === 'string'
                ? Date.parse(b.createdAt)
                : 0;
          const safeATime = Number.isFinite(aTime) ? aTime : 0;
          const safeBTime = Number.isFinite(bTime) ? bTime : 0;
          if (safeATime !== safeBTime) return safeATime - safeBTime;

          return String(a.branchId).localeCompare(String(b.branchId));
        });

      const allowedBranchIds = normalizeCanonicalBranchIds(
        validRows.map((row) => (typeof row.branchId === 'string' ? row.branchId.trim() : ''))
      );

      if (allowedBranchIds.length === 0) {
        return FAIL_CLOSED_EMPTY_CONTEXT;
      }

      return Object.freeze({
        allowedBranchIds,
        defaultBranchId: allowedBranchIds[0],
        isCompanyWide: false,
      });
    } catch (err: unknown) {
      if (role === 'BRANCH_ADMIN' && isDatabaseConnectivityOrSchemaError(err)) {
        throw err;
      }
      // Fail closed on unexpected query errors
      return FAIL_CLOSED_EMPTY_CONTEXT;
    }
  }

  /**
   * Derives the trusted branch context for an authenticated actor.
   * - If the actor was minted by AuthService.validateSessionUser(), reads exclusively from
   *   the module-private WeakMap registry.
   * - Never honors `isCompanyWide: true` on non-company-wide roles (BRANCH_ADMIN, EMPLOYEE).
   * - Fails closed when branch assignments are absent or malformed.
   */
  static getActorBranchContext(actor: AuthUser | null | undefined): UserBranchContext {
    if (!actor || typeof actor !== 'object' || !actor.role) {
      throw new BranchScopeError(
        'Authentication is required to resolve branch access scope.',
        401,
        'AUTH_REQUIRED'
      );
    }

    const registered = verifiedActorBranchContextRegistry.get(actor);
    if (registered) {
      return registered;
    }

    // Company-wide roles preserve backward-compatible company-wide behavior
    if (this.isCompanyWideRole(actor.role)) {
      return COMPANY_WIDE_CONTEXT;
    }

    // Non-company-wide roles (BRANCH_ADMIN, EMPLOYEE, or unrecognized):
    // NEVER honor actor.isCompanyWide === true!
    const allowedBranchIds = normalizeCanonicalBranchIds(actor.allowedBranchIds);
    const defaultBranchId =
      typeof actor.defaultBranchId === 'string' &&
      allowedBranchIds.includes(actor.defaultBranchId)
        ? actor.defaultBranchId
        : (allowedBranchIds[0] ?? null);

    return Object.freeze({
      allowedBranchIds,
      defaultBranchId,
      isCompanyWide: false,
    });
  }

  /**
   * Validates an untrusted client-supplied branchId parameter.
   * Rejects non-string types (including query array pollution) and malformed UUIDs with HTTP 400.
   */
  static parseRequestedBranchId(
    raw: unknown,
    options?: { allowAllKeyword?: boolean; fieldName?: string }
  ): string | 'ALL' | null {
    const fieldName = options?.fieldName || 'branchId';

    if (raw === undefined || raw === null) {
      return null;
    }

    if (typeof raw !== 'string') {
      throw new BranchScopeError(
        `Invalid '${fieldName}': must be a valid canonical UUID string.`,
        400,
        'INVALID_BRANCH_ID'
      );
    }

    const trimmed = raw.trim();
    if (!trimmed) {
      return null;
    }

    if (trimmed.toUpperCase() === 'ALL') {
      if (options?.allowAllKeyword) {
        return 'ALL';
      }
      throw new BranchScopeError(
        `Invalid '${fieldName}': 'ALL' is not permitted for this operation.`,
        400,
        'INVALID_BRANCH_ID'
      );
    }

    if (!isCanonicalUuid(trimmed)) {
      throw new BranchScopeError(
        `Invalid '${fieldName}': must be a valid canonical UUID.`,
        400,
        'INVALID_BRANCH_ID'
      );
    }

    return trimmed;
  }

  /**
   * Resolves the authoritative read scope for an actor and optional client-supplied branchId filter.
   * Fails closed (403) when a branch-scoped user has no active assigned branches, requests 'ALL',
   * or tampers with a branchId outside their assigned branches.
   */
  static resolveReadScope(
    actor: AuthUser | null | undefined,
    requestedBranchIdRaw?: unknown
  ): ResolvedBranchScope {
    const ctx = this.getActorBranchContext(actor);
    const parsed = this.parseRequestedBranchId(requestedBranchIdRaw, { allowAllKeyword: true });

    if (ctx.isCompanyWide) {
      if (parsed === null || parsed === 'ALL') {
        return Object.freeze({
          isCompanyWide: true,
          allowedBranchIds: EMPTY_BRANCH_IDS,
          defaultBranchId: null,
          scopedBranchIds: null,
          effectiveBranchId: null,
          requestedBranchId: null,
        });
      }

      return Object.freeze({
        isCompanyWide: true,
        allowedBranchIds: EMPTY_BRANCH_IDS,
        defaultBranchId: null,
        scopedBranchIds: Object.freeze([parsed]),
        effectiveBranchId: parsed,
        requestedBranchId: parsed,
      });
    }

    // Fail closed if non-company-wide actor has zero active branch assignments
    if (ctx.allowedBranchIds.length === 0) {
      throw new BranchScopeError(
        'Access denied: no active branch access is assigned to your account.',
        403,
        'BRANCH_ACCESS_MISSING'
      );
    }

    if (parsed === 'ALL') {
      throw new BranchScopeError(
        'Access denied: company-wide branch queries are not permitted for your role.',
        403,
        'CROSS_BRANCH_ACCESS_FORBIDDEN'
      );
    }

    if (parsed !== null) {
      if (!ctx.allowedBranchIds.includes(parsed)) {
        throw new BranchScopeError(
          'Access denied: requested branch is outside your assigned branch scope.',
          403,
          'CROSS_BRANCH_ACCESS_FORBIDDEN'
        );
      }

      return Object.freeze({
        isCompanyWide: false,
        allowedBranchIds: ctx.allowedBranchIds,
        defaultBranchId: ctx.defaultBranchId,
        scopedBranchIds: Object.freeze([parsed]),
        effectiveBranchId: parsed,
        requestedBranchId: parsed,
      });
    }

    return Object.freeze({
      isCompanyWide: false,
      allowedBranchIds: ctx.allowedBranchIds,
      defaultBranchId: ctx.defaultBranchId,
      scopedBranchIds: ctx.allowedBranchIds,
      effectiveBranchId: ctx.allowedBranchIds.length === 1 ? ctx.allowedBranchIds[0] : null,
      requestedBranchId: null,
    });
  }

  /**
   * Resolves and validates the target `branchId` for a write operation (create or update).
   *
   * - Company-wide actors may assign any valid canonical branch UUID, or `null` when allowed.
   * - Branch-scoped actors:
   *   - Fail closed (403) if they have no active assigned branches.
   *   - Cannot clear branchId to `null`/empty or specify `'ALL'` (403).
   *   - Cannot write to a branchId outside `allowedBranchIds` (403).
   *   - When `requestedBranchId` is omitted:
   *     - Single-branch users automatically bind to their sole assigned branch.
   *     - Multi-branch users bind to `defaultBranchId` only when `defaultToPrimaryForMultiBranch` is true,
   *       otherwise receive HTTP 400 `BRANCH_ID_REQUIRED` so target branch is explicit.
   */
  static resolveWriteBranchId(
    actor: AuthUser | null | undefined,
    requestedBranchIdRaw?: unknown,
    options?: {
      allowNullForCompanyWide?: boolean;
      defaultToPrimaryForMultiBranch?: boolean;
      allowUndefinedOnPatch?: boolean;
    }
  ): string | null | undefined {
    const ctx = this.getActorBranchContext(actor);

    if (ctx.isCompanyWide) {
      if (requestedBranchIdRaw === undefined) {
        return options?.allowUndefinedOnPatch ? undefined : null;
      }
      if (
        requestedBranchIdRaw === null ||
        (typeof requestedBranchIdRaw === 'string' && requestedBranchIdRaw.trim() === '')
      ) {
        if (options?.allowNullForCompanyWide === false) {
          throw new BranchScopeError(
            "Field 'branchId' is required for this operation.",
            400,
            'BRANCH_ID_REQUIRED'
          );
        }
        return null;
      }
      const parsed = this.parseRequestedBranchId(requestedBranchIdRaw, { allowAllKeyword: false });
      return parsed;
    }

    // Fail closed if non-company-wide actor has zero active branch assignments
    if (ctx.allowedBranchIds.length === 0) {
      throw new BranchScopeError(
        'Access denied: no active branch access is assigned to your account.',
        403,
        'BRANCH_ACCESS_MISSING'
      );
    }

    if (requestedBranchIdRaw === undefined) {
      if (options?.allowUndefinedOnPatch) {
        return undefined;
      }
      if (ctx.allowedBranchIds.length === 1) {
        return ctx.allowedBranchIds[0];
      }
      if (options?.defaultToPrimaryForMultiBranch && ctx.defaultBranchId) {
        return ctx.defaultBranchId;
      }
      throw new BranchScopeError(
        "Field 'branchId' is required when multiple branches are assigned to your account.",
        400,
        'BRANCH_ID_REQUIRED'
      );
    }

    if (
      requestedBranchIdRaw === null ||
      (typeof requestedBranchIdRaw === 'string' && requestedBranchIdRaw.trim() === '')
    ) {
      throw new BranchScopeError(
        'Access denied: branch-scoped users must assign records to an authorized branch and cannot clear branch assignment.',
        403,
        'CROSS_BRANCH_ACCESS_FORBIDDEN'
      );
    }

    if (typeof requestedBranchIdRaw === 'string' && requestedBranchIdRaw.trim().toUpperCase() === 'ALL') {
      throw new BranchScopeError(
        "Access denied: 'ALL' is not a valid target branch for branch-scoped writes.",
        403,
        'CROSS_BRANCH_ACCESS_FORBIDDEN'
      );
    }

    const parsed = this.parseRequestedBranchId(requestedBranchIdRaw, { allowAllKeyword: false });
    if (!parsed || !ctx.allowedBranchIds.includes(parsed)) {
      throw new BranchScopeError(
        'Access denied: target branchId is outside your assigned branch scope.',
        403,
        'CROSS_BRANCH_ACCESS_FORBIDDEN'
      );
    }

    return parsed;
  }

  /**
   * Verifies that an actor is authorized to read or mutate a specific persisted record
   * based on its `branchId`.
   * Branch-scoped actors fail closed if their assignments are empty, if the record has no
   * `branchId` (unassigned/company-level record), or if `recordBranchId` is not in `allowedBranchIds`.
   */
  static assertCanAccessRecordBranch(
    actor: AuthUser | null | undefined,
    recordBranchId: string | null | undefined,
    options?: { action?: 'READ' | 'WRITE'; resourceName?: string }
  ): void {
    const ctx = this.getActorBranchContext(actor);
    if (ctx.isCompanyWide) {
      return;
    }

    if (ctx.allowedBranchIds.length === 0) {
      throw new BranchScopeError(
        'Access denied: no active branch access is assigned to your account.',
        403,
        'BRANCH_ACCESS_MISSING'
      );
    }

    const resource = options?.resourceName || 'record';
    const verb = options?.action === 'WRITE' ? 'modify' : 'access';

    if (!recordBranchId || !ctx.allowedBranchIds.includes(recordBranchId)) {
      throw new BranchScopeError(
        `Access denied: you are not authorized to ${verb} this ${resource} outside your assigned branch scope.`,
        403,
        'CROSS_BRANCH_ACCESS_FORBIDDEN'
      );
    }
  }

  /**
   * Enforces that only company-wide roles (SUPER_ADMIN, ADMIN, VICE_ADMIN) can execute
   * company-level administrative operations (such as branch master mutations).
   */
  static assertCompanyWideOnly(
    actor: AuthUser | null | undefined,
    actionDescription = 'perform this company-wide operation'
  ): void {
    const ctx = this.getActorBranchContext(actor);
    if (!ctx.isCompanyWide) {
      throw new BranchScopeError(
        `Access denied: company-wide administrative access is required to ${actionDescription}.`,
        403,
        'COMPANY_WIDE_ROLE_REQUIRED'
      );
    }
  }

  /**
   * Builds a safe Prisma `where` clause fragment for `branchId` filtering from a ResolvedBranchScope.
   */
  static buildPrismaBranchWhere(
    scope: ResolvedBranchScope
  ): { branchId?: string | { in: string[] } } {
    if (scope.isCompanyWide && scope.scopedBranchIds === null) {
      return {};
    }

    if (!scope.scopedBranchIds || scope.scopedBranchIds.length === 0) {
      return { branchId: { in: [] } };
    }

    if (scope.scopedBranchIds.length === 1) {
      return { branchId: scope.scopedBranchIds[0] };
    }

    return { branchId: { in: [...scope.scopedBranchIds] } };
  }

  /**
   * Builds a safe Prisma `where` clause fragment for filtering a relation's `branchId`
   * (e.g. `where.employee = { ...where.employee, ...BranchScopePolicy.buildPrismaBranchWhere(scope) }`).
   */
  static buildBranchIdFilterValue(
    scope: ResolvedBranchScope
  ): string | { in: string[] } | undefined {
    if (scope.isCompanyWide && scope.scopedBranchIds === null) {
      return undefined;
    }
    if (!scope.scopedBranchIds || scope.scopedBranchIds.length === 0) {
      return { in: [] };
    }
    if (scope.scopedBranchIds.length === 1) {
      return scope.scopedBranchIds[0];
    }
    return { in: [...scope.scopedBranchIds] };
  }

  /**
   * Atomically assigns or updates a user's branch access within a company while preserving
   * single-primary-branch integrity (`UserBranchAccess_companyId_userId_single_primary_key`).
   *
   * - Validates canonical UUIDs and strict same-company membership of both user and active branch.
   * - Locks the target `"User"` row (`FOR UPDATE`) when running inside PostgreSQL to serialize
   *   concurrent primary-branch mutations.
   * - When `isPrimary: true`, demotes any existing primary row for `(companyId, userId)` first
   *   inside the same transaction before promoting the target branch.
   * - Maps any database unique constraint violation on the partial unique index to HTTP 409 `PRIMARY_BRANCH_CONFLICT`.
   */
  static async assignUserBranchAccess(
    params: {
      companyId: string;
      userId: string;
      branchId: string;
      isPrimary?: boolean;
    },
    txClient?: any
  ): Promise<{
    id: string;
    companyId: string;
    userId: string;
    branchId: string;
    isPrimary: boolean;
  }> {
    const companyId = typeof params.companyId === 'string' ? params.companyId.trim() : '';
    const userId = typeof params.userId === 'string' ? params.userId.trim() : '';
    const branchId = typeof params.branchId === 'string' ? params.branchId.trim() : '';
    const isPrimary = Boolean(params.isPrimary);

    if (!isCanonicalUuid(companyId) || !isCanonicalUuid(userId) || !isCanonicalUuid(branchId)) {
      throw new BranchScopeError(
        'Invalid companyId, userId, or branchId: canonical UUIDs are required.',
        400,
        'INVALID_BRANCH_ID'
      );
    }

    const execute = async (tx: any) => {
      // Canonical lock order across CoreERP: Company FOR NO KEY UPDATE -> Employee FOR SHARE -> User FOR UPDATE.
      // Company FOR NO KEY UPDATE serializes safely with EmployeeService.resignEmployee & rehireEmployee;
      // Employee FOR SHARE serializes cleanly against Employee FOR UPDATE in resignEmployee without
      // acquiring Employee locks after User locks.
      await acquireCompanyUpdateLockSafely(tx, prisma, companyId);
      await acquireEmployeeShareLockByUserIdSafely(tx, prisma, companyId, userId);

      if (typeof tx.$queryRawUnsafe === 'function') {
        await tx.$queryRawUnsafe(
          'SELECT id FROM "User" WHERE id = $1::uuid AND "companyId" = $2::uuid FOR UPDATE',
          userId,
          companyId
        );
      }

      const [user, branch] = await Promise.all([
        tx.user.findFirst({
          where: { id: userId, companyId },
          select: { id: true, companyId: true },
        }),
        tx.branch.findFirst({
          where: { id: branchId, companyId, isActive: true },
          select: { id: true, companyId: true, isActive: true },
        }),
      ]);

      if (!user) {
        const err = new Error('Target user not found in this company.');
        (err as { statusCode?: number; code?: string }).statusCode = 404;
        (err as { statusCode?: number; code?: string }).code = 'USER_NOT_FOUND';
        throw err;
      }

      // Phase 5B: Permanently deactivated resigned employee accounts must never receive new active branch access
      await assertUserNotPermanentlyDeactivatedByExit(
        tx,
        companyId,
        userId,
        'assign active branch access to a permanently deactivated resigned employee account'
      );

      if (!branch) {
        const err = new Error('Target active branch not found in this company.');
        (err as { statusCode?: number; code?: string }).statusCode = 404;
        (err as { statusCode?: number; code?: string }).code = 'BRANCH_NOT_FOUND';
        throw err;
      }

      if (isPrimary) {
        await tx.userBranchAccess.updateMany({
          where: {
            companyId,
            userId,
            isActive: true,
            isPrimary: true,
            branchId: { not: branchId },
          },
          data: { isPrimary: false },
        });
      }

      const existing = await tx.userBranchAccess.findFirst({
        where: {
          companyId,
          userId,
          branchId,
          isActive: true,
        },
        select: { id: true, isPrimary: true },
      });

      if (existing) {
        const updated = await tx.userBranchAccess.update({
          where: { id: existing.id },
          data: { isPrimary },
          select: {
            id: true,
            companyId: true,
            userId: true,
            branchId: true,
            isPrimary: true,
          },
        });
        return updated;
      }

      const created = await tx.userBranchAccess.create({
        data: {
          companyId,
          userId,
          branchId,
          isPrimary,
          isActive: true,
        },
        select: {
          id: true,
          companyId: true,
          userId: true,
          branchId: true,
          isPrimary: true,
        },
      });
      return created;
    };

    try {
      if (txClient) {
        return await execute(txClient);
      }
      return await runWithPgTransactionRetry(() => prisma.$transaction(async (tx) => execute(tx)));
    } catch (err: unknown) {
      if (isPgUniqueViolation(err)) {
        throw new BranchScopeError(
          'A user can only have one primary branch per company. Concurrent primary branch update conflicted.',
          409,
          'PRIMARY_BRANCH_CONFLICT'
        );
      }
      throw err;
    }
  }

  /**
   * Atomically reassigns a user's primary branch within the same company to an already-assigned
   * active branch, demoting any previous primary branch inside the same database transaction.
   */
  static async reassignPrimaryBranch(
    params: {
      companyId: string;
      userId: string;
      newPrimaryBranchId: string;
    },
    txClient?: any
  ): Promise<{
    id: string;
    companyId: string;
    userId: string;
    branchId: string;
    isPrimary: boolean;
  }> {
    const companyId = typeof params.companyId === 'string' ? params.companyId.trim() : '';
    const userId = typeof params.userId === 'string' ? params.userId.trim() : '';
    const newPrimaryBranchId =
      typeof params.newPrimaryBranchId === 'string' ? params.newPrimaryBranchId.trim() : '';

    if (
      !isCanonicalUuid(companyId) ||
      !isCanonicalUuid(userId) ||
      !isCanonicalUuid(newPrimaryBranchId)
    ) {
      throw new BranchScopeError(
        'Invalid companyId, userId, or newPrimaryBranchId: canonical UUIDs are required.',
        400,
        'INVALID_BRANCH_ID'
      );
    }

    const execute = async (tx: any) => {
      // Canonical lock order across CoreERP: Company FOR NO KEY UPDATE -> Employee FOR SHARE -> User FOR UPDATE.
      await acquireCompanyUpdateLockSafely(tx, prisma, companyId);
      await acquireEmployeeShareLockByUserIdSafely(tx, prisma, companyId, userId);

      if (typeof tx.$queryRawUnsafe === 'function') {
        await tx.$queryRawUnsafe(
          'SELECT id FROM "User" WHERE id = $1::uuid AND "companyId" = $2::uuid FOR UPDATE',
          userId,
          companyId
        );
      }

      // Phase 5B: A User linked to an EXITED Employee is permanently deactivated
      // and must never have primary branch access reassigned or reactivated.
      await assertUserNotPermanentlyDeactivatedByExit(
        tx,
        companyId,
        userId,
        'reassign primary branch for a permanently deactivated resigned employee account'
      );

      const targetAccess = await tx.userBranchAccess.findFirst({
        where: {
          companyId,
          userId,
          branchId: newPrimaryBranchId,
          isActive: true,
          branch: {
            companyId,
            isActive: true,
          },
        },
        select: {
          id: true,
          companyId: true,
          userId: true,
          branchId: true,
          isPrimary: true,
        },
      });

      if (!targetAccess) {
        throw new BranchScopeError(
          'Cannot reassign primary branch: target branch is not an active branch assigned to this user in this company.',
          404,
          'BRANCH_ACCESS_MISSING'
        );
      }

      await tx.userBranchAccess.updateMany({
        where: {
          companyId,
          userId,
          isActive: true,
          isPrimary: true,
          branchId: { not: newPrimaryBranchId },
        },
        data: { isPrimary: false },
      });

      return tx.userBranchAccess.update({
        where: { id: targetAccess.id },
        data: { isPrimary: true },
        select: {
          id: true,
          companyId: true,
          userId: true,
          branchId: true,
          isPrimary: true,
        },
      });
    };

    try {
      if (txClient) {
        return await execute(txClient);
      }
      return await runWithPgTransactionRetry(() => prisma.$transaction(async (tx) => execute(tx)));
    } catch (err: unknown) {
      if (isPgUniqueViolation(err)) {
        throw new BranchScopeError(
          'A user can only have one primary branch per company. Concurrent primary branch reassignment conflicted.',
          409,
          'PRIMARY_BRANCH_CONFLICT'
        );
      }
      throw err;
    }
  }
}
