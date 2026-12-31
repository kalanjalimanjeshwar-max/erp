import { Role, AppModule, AppAction } from '../../shared/types.js';
import { prisma } from '../db/client.js';

export interface PermissionRule {
  module: AppModule;
  action: AppAction;
}

/**
 * Baseline permission matrix defining default boundaries for all roles
 */
const DEFAULT_ROLE_PERMISSIONS: Record<Role, Record<AppModule, AppAction[]>> = {
  SUPER_ADMIN: {
    COMPANY: ['VIEW', 'CREATE', 'EDIT', 'APPROVE', 'DEACTIVATE', 'DELETE'],
    USER: ['VIEW', 'CREATE', 'EDIT', 'APPROVE', 'DEACTIVATE', 'DELETE'],
    ROLE_PERMISSION: ['VIEW', 'CREATE', 'EDIT', 'APPROVE', 'DEACTIVATE', 'DELETE'],
    AUDIT_LOG: ['VIEW'],
    FISCAL_PERIOD: ['VIEW', 'CREATE', 'EDIT', 'APPROVE', 'DEACTIVATE', 'DELETE'],
    CURRENCY: ['VIEW', 'CREATE', 'EDIT', 'APPROVE', 'DEACTIVATE', 'DELETE'],
    ACCOUNTING: ['VIEW', 'CREATE', 'EDIT', 'APPROVE', 'DEACTIVATE', 'DELETE'],
    QUOTATION: ['VIEW', 'CREATE', 'EDIT', 'APPROVE', 'DEACTIVATE', 'DELETE'],
    CUSTOMER: ['VIEW', 'CREATE', 'EDIT', 'APPROVE', 'DEACTIVATE', 'DELETE'],
    INVOICE: ['VIEW', 'CREATE', 'EDIT', 'APPROVE', 'DEACTIVATE', 'DELETE'],
    RECEIPT: ['VIEW', 'CREATE', 'EDIT', 'APPROVE', 'DEACTIVATE', 'DELETE'],
    PAYMENT_VOUCHER: ['VIEW', 'CREATE', 'EDIT', 'APPROVE', 'DEACTIVATE', 'DELETE'],
    EMPLOYEE: ['VIEW', 'CREATE', 'EDIT', 'APPROVE', 'DEACTIVATE', 'DELETE'],
    DEPARTMENT: ['VIEW', 'CREATE', 'EDIT', 'APPROVE', 'DEACTIVATE', 'DELETE'],
    DESIGNATION: ['VIEW', 'CREATE', 'EDIT', 'APPROVE', 'DEACTIVATE', 'DELETE'],
    PAYROLL: ['VIEW', 'CREATE', 'EDIT', 'APPROVE', 'DEACTIVATE', 'DELETE'],
    FINAL_SETTLEMENT: ['VIEW', 'CREATE', 'EDIT', 'APPROVE', 'DEACTIVATE', 'DELETE'],
    ATTENDANCE: ['VIEW', 'CREATE', 'EDIT', 'APPROVE', 'DEACTIVATE', 'DELETE'],
    BIOMETRIC: ['VIEW', 'CREATE', 'EDIT', 'APPROVE', 'DEACTIVATE', 'DELETE'],
    EXPENSE: ['VIEW', 'CREATE', 'EDIT', 'APPROVE', 'DEACTIVATE', 'DELETE'],
  },
  ADMIN: {
    COMPANY: ['VIEW', 'EDIT'],
    USER: ['VIEW', 'CREATE', 'EDIT', 'DEACTIVATE'],
    ROLE_PERMISSION: ['VIEW'],
    AUDIT_LOG: ['VIEW'],
    FISCAL_PERIOD: ['VIEW', 'CREATE', 'EDIT', 'APPROVE'],
    CURRENCY: ['VIEW', 'CREATE', 'EDIT'],
    ACCOUNTING: ['VIEW', 'CREATE', 'EDIT', 'APPROVE'],
    QUOTATION: ['VIEW', 'CREATE', 'EDIT', 'APPROVE'],
    CUSTOMER: ['VIEW', 'CREATE', 'EDIT'],
    INVOICE: ['VIEW', 'CREATE', 'EDIT', 'APPROVE'],
    RECEIPT: ['VIEW', 'CREATE', 'APPROVE'],
    PAYMENT_VOUCHER: ['VIEW', 'CREATE', 'EDIT', 'APPROVE'],
    EMPLOYEE: ['VIEW', 'CREATE', 'EDIT', 'DEACTIVATE'],
    DEPARTMENT: ['VIEW', 'CREATE', 'EDIT', 'DEACTIVATE'],
    DESIGNATION: ['VIEW', 'CREATE', 'EDIT', 'DEACTIVATE'],
    PAYROLL: ['VIEW', 'CREATE', 'EDIT', 'APPROVE'],
    FINAL_SETTLEMENT: ['VIEW', 'CREATE', 'EDIT', 'APPROVE'],
    ATTENDANCE: ['VIEW', 'CREATE', 'EDIT', 'APPROVE', 'DEACTIVATE'],
    BIOMETRIC: ['VIEW', 'CREATE', 'EDIT'],
    EXPENSE: ['VIEW', 'CREATE', 'EDIT', 'APPROVE'],
  },
  BRANCH_ADMIN: {
    COMPANY: ['VIEW'], // Read-only company profile/branding; admin settings routes require company-wide role
    USER: [], // Cannot view or administer company users or assign roles
    ROLE_PERMISSION: [], // Cannot view or modify permission matrix
    AUDIT_LOG: [], // Company-wide audit logs remain restricted in Phase 1A
    FISCAL_PERIOD: [], // Company-wide accounting fiscal periods deferred to Phase 1C (fail closed)
    CURRENCY: [], // Company-wide currency settings deferred to Phase 1C (fail closed)
    ACCOUNTING: ['VIEW', 'CREATE', 'EDIT'], // Branch-scoped chart of accounts and bank accounts
    QUOTATION: [], // Deferred to Phase 1B (branch-scoped CRM/sales)
    CUSTOMER: [], // Deferred to Phase 1B
    INVOICE: [], // Deferred to Phase 1B
    RECEIPT: [], // Deferred to Phase 1B
    PAYMENT_VOUCHER: [], // Deferred to Phase 1B
    EMPLOYEE: ['VIEW', 'CREATE', 'EDIT', 'DEACTIVATE'], // Branch-scoped via BranchScopePolicy
    DEPARTMENT: ['VIEW'],
    DESIGNATION: ['VIEW'],
    PAYROLL: [], // Deferred to Phase 1B/1C
    FINAL_SETTLEMENT: [], // Fail-closed default; explicit VIEW override is strictly branch-scoped & financially redacted; mutations are hard-blocked
    ATTENDANCE: ['VIEW', 'CREATE', 'EDIT', 'APPROVE', 'DEACTIVATE'], // Branch-scoped
    BIOMETRIC: ['VIEW', 'CREATE', 'EDIT'], // Branch-scoped device registration/edit/sync; deactivation is SUPER_ADMIN only
    EXPENSE: [], // Deferred to Phase 1B
  },
  VICE_ADMIN: {
    COMPANY: ['VIEW'],
    USER: ['VIEW'],
    ROLE_PERMISSION: ['VIEW'],
    AUDIT_LOG: ['VIEW'],
    FISCAL_PERIOD: ['VIEW'],
    CURRENCY: ['VIEW'],
    ACCOUNTING: ['VIEW'],
    QUOTATION: ['VIEW'],
    CUSTOMER: ['VIEW'],
    INVOICE: ['VIEW'],
    RECEIPT: ['VIEW'],
    PAYMENT_VOUCHER: ['VIEW'],
    EMPLOYEE: ['VIEW'],
    DEPARTMENT: ['VIEW'],
    DESIGNATION: ['VIEW'],
    PAYROLL: ['VIEW'],
    FINAL_SETTLEMENT: ['VIEW'],
    ATTENDANCE: ['VIEW'],
    BIOMETRIC: ['VIEW'],
    EXPENSE: ['VIEW'],
  },
  EMPLOYEE: {
    COMPANY: ['VIEW'],
    USER: [], // Cannot view or administer other users
    ROLE_PERMISSION: [],
    AUDIT_LOG: [],
    FISCAL_PERIOD: [],
    CURRENCY: ['VIEW'],
    ACCOUNTING: [],
    QUOTATION: [],
    CUSTOMER: [],
    INVOICE: [],
    RECEIPT: [],
    PAYMENT_VOUCHER: [],
    EMPLOYEE: ['VIEW'], // Access own profile only via resource-level check
    DEPARTMENT: ['VIEW'],
    DESIGNATION: ['VIEW'],
    PAYROLL: ['VIEW'], // View own payslip (controlled at resource level)
    FINAL_SETTLEMENT: [],
    ATTENDANCE: ['VIEW', 'CREATE'], // View own attendance / clock in
    BIOMETRIC: [],
    EXPENSE: ['VIEW', 'CREATE', 'EDIT', 'DELETE'], // Manage own draft claims, view own claims
  },
};

export class PermissionService {
  /**
   * Hard server-side privilege-escalation ceiling for non-SUPER_ADMIN roles and BRANCH_ADMIN.
   * Even if a misconfigured database override row exists, non-SUPER_ADMIN roles can NEVER be
   * granted BIOMETRIC:DEACTIVATE, and BRANCH_ADMIN can NEVER be granted user/role administration,
   * permission matrix administration, audit logs, or un-scoped financial/company mutations.
   */
  static isPrivilegeEscalationForbiddenForRole(
    role: Role,
    module: AppModule,
    action: AppAction
  ): boolean {
    if (module === 'BIOMETRIC' && action === 'DEACTIVATE' && role !== 'SUPER_ADMIN') {
      return true;
    }

    // Phase 5E-C1: Employees can never be granted Final Settlement module permissions via DB override
    if (role === 'EMPLOYEE' && module === 'FINAL_SETTLEMENT') {
      return true;
    }

    if (role !== 'BRANCH_ADMIN') {
      return false;
    }

    if (
      module === 'USER' ||
      module === 'ROLE_PERMISSION' ||
      module === 'AUDIT_LOG' ||
      // Phase 1A fail-closed ceiling: modules not yet branch-scoped cannot be granted via DB override
      module === 'FISCAL_PERIOD' ||
      module === 'CURRENCY' ||
      module === 'PAYROLL' ||
      module === 'CUSTOMER' ||
      module === 'QUOTATION' ||
      module === 'INVOICE' ||
      module === 'RECEIPT' ||
      module === 'PAYMENT_VOUCHER' ||
      module === 'EXPENSE'
    ) {
      return true;
    }

    if (
      (module === 'COMPANY' ||
        module === 'DEPARTMENT' ||
        module === 'DESIGNATION' ||
        module === 'FINAL_SETTLEMENT') &&
      action !== 'VIEW'
    ) {
      return true;
    }

    return false;
  }

  /**
   * Checks whether a role has permission for a specific module and action
   * Combines baseline rules with company-specific RolePermission overrides
   */
  static async hasPermission(
    companyId: string,
    role: Role,
    module: AppModule,
    action: AppAction
  ): Promise<boolean> {
    // SUPER_ADMIN has full access to all granted operations
    if (role === 'SUPER_ADMIN') {
      return true;
    }

    // Hard server-side privilege-escalation ceiling (cannot be bypassed by DB overrides)
    if (this.isPrivilegeEscalationForbiddenForRole(role, module, action)) {
      return false;
    }

    // Check company-specific database override if available
    let override: { isGranted: boolean } | null = null;
    try {
      override = await prisma.rolePermission.findUnique({
        where: {
          companyId_role_module_action: {
            companyId,
            role,
            module,
            action,
          },
        },
      });
    } catch (error) {
      // SEC-11-01 FAIL-CLOSED SECURITY FIX:
      // An infrastructure error (connection failure, timeout, pool exhaustion, or database unavailable)
      // must securely fail closed and deny access. Falling back to static defaults after a DB error
      // would bypass explicit company DENY overrides (isGranted: false).
      const safeErrorMessage = error instanceof Error ? error.message : 'Unknown database error';
      console.error(
        `[SECURITY ERROR] Database error evaluating permission for companyId=${companyId}, role=${role}, module=${module}, action=${action}: ${safeErrorMessage}. Failing closed (DENY).`
      );
      return false;
    }

    if (override !== null) {
      return override.isGranted;
    }

    // Default permission lookup when no override exists and database query succeeded
    const roleModuleActions = DEFAULT_ROLE_PERMISSIONS[role]?.[module] || [];
    return roleModuleActions.includes(action);
  }

  /**
   * Evaluates if actor is authorized to assign targetRole to a user
   * Strictly prevents self-escalation, BRANCH_ADMIN role escalation, and unauthorized SUPER_ADMIN granting
   */
  static canAssignRole(actorRole: Role, targetRole: Role): boolean {
    if (actorRole === 'SUPER_ADMIN') {
      return true;
    }

    if (actorRole === 'ADMIN') {
      // ADMIN can manage ADMIN, BRANCH_ADMIN, VICE_ADMIN, EMPLOYEE - NEVER SUPER_ADMIN
      return targetRole !== 'SUPER_ADMIN';
    }

    // BRANCH_ADMIN, VICE_ADMIN, and EMPLOYEE cannot assign or change roles
    return false;
  }

  /**
   * Resolves a deeply frozen effective permissions map for a single role within a company,
   * combining baseline defaults with company-specific RolePermission database overrides.
   * Fails closed (all permissions false) on database lookup errors for non-SUPER_ADMIN roles.
   */
  static async getEffectivePermissionsForRole(
    companyId: string,
    role: Role
  ): Promise<Record<AppModule, Record<AppAction, boolean>>> {
    const modules: AppModule[] = [
      'COMPANY',
      'USER',
      'ROLE_PERMISSION',
      'AUDIT_LOG',
      'FISCAL_PERIOD',
      'CURRENCY',
      'ACCOUNTING',
      'QUOTATION',
      'CUSTOMER',
      'INVOICE',
      'RECEIPT',
      'PAYMENT_VOUCHER',
      'EMPLOYEE',
      'DEPARTMENT',
      'DESIGNATION',
      'PAYROLL',
      'FINAL_SETTLEMENT',
      'ATTENDANCE',
      'BIOMETRIC',
      'EXPENSE',
    ];
    const actions: AppAction[] = ['VIEW', 'CREATE', 'EDIT', 'APPROVE', 'DEACTIVATE', 'DELETE'];

    const buildFrozenMap = (
      resolver: (mod: AppModule, act: AppAction) => boolean
    ): Record<AppModule, Record<AppAction, boolean>> => {
      const result = {} as Record<AppModule, Record<AppAction, boolean>>;
      for (const mod of modules) {
        const modPerms = {} as Record<AppAction, boolean>;
        for (const act of actions) {
          modPerms[act] = resolver(mod, act);
        }
        result[mod] = Object.freeze(modPerms);
      }
      return Object.freeze(result);
    };

    if (role === 'SUPER_ADMIN') {
      return buildFrozenMap(() => true);
    }

    const isTestEnv =
      process.env.VITEST === 'true' && process.env.COREERP_INTEGRATION_TEST_MODE !== 'true';
    const hasFindMany = typeof prisma?.rolePermission?.findMany === 'function';

    if (!hasFindMany) {
      // Partial Prisma mocks in legacy unit tests may omit rolePermission.findMany.
      // Only allow baseline defaults in unit-test mode; production always fails closed.
      if (isTestEnv) {
        return buildFrozenMap((mod, act) => (DEFAULT_ROLE_PERMISSIONS[role]?.[mod] || []).includes(act));
      }
      console.error(
        `[SECURITY ERROR] rolePermission.findMany unavailable for companyId=${companyId}, role=${role}. Failing closed (DENY).`
      );
      return buildFrozenMap(() => false);
    }

    let overrides: Array<{ module: AppModule; action: AppAction; isGranted: boolean }> = [];
    try {
      const rows = await prisma.rolePermission.findMany({
        where: { companyId, role },
      });
      if (Array.isArray(rows)) {
        overrides = rows as Array<{ module: AppModule; action: AppAction; isGranted: boolean }>;
      }
    } catch (error) {
      const safeErrorMessage = error instanceof Error ? error.message : 'Unknown database error';
      console.error(
        `[SECURITY ERROR] Database error resolving effective permissions for companyId=${companyId}, role=${role}: ${safeErrorMessage}. Failing closed (DENY).`
      );
      return buildFrozenMap(() => false);
    }

    const overrideLookup = new Map<string, boolean>();
    for (const o of overrides) {
      overrideLookup.set(`${o.module}:${o.action}`, Boolean(o.isGranted));
    }

    return buildFrozenMap((mod, act) => {
      if (this.isPrivilegeEscalationForbiddenForRole(role, mod, act)) {
        return false;
      }
      const key = `${mod}:${act}`;
      if (overrideLookup.has(key)) {
        return overrideLookup.get(key)!;
      }
      const defaults = DEFAULT_ROLE_PERMISSIONS[role]?.[mod] || [];
      return defaults.includes(act);
    });
  }

  /**
   * Returns complete permission matrix for a company across all roles
   */
  static async getCompanyPermissionMatrix(companyId: string) {
    const roles: Role[] = ['SUPER_ADMIN', 'ADMIN', 'BRANCH_ADMIN', 'VICE_ADMIN', 'EMPLOYEE'];
    const modules: AppModule[] = [
      'COMPANY',
      'USER',
      'ROLE_PERMISSION',
      'AUDIT_LOG',
      'FISCAL_PERIOD',
      'CURRENCY',
      'ACCOUNTING',
      'QUOTATION',
      'CUSTOMER',
      'INVOICE',
      'RECEIPT',
      'PAYMENT_VOUCHER',
      'EMPLOYEE',
      'DEPARTMENT',
      'DESIGNATION',
      'PAYROLL',
      'FINAL_SETTLEMENT',
      'ATTENDANCE',
      'BIOMETRIC',
      'EXPENSE',
    ];
    const actions: AppAction[] = ['VIEW', 'CREATE', 'EDIT', 'APPROVE', 'DEACTIVATE', 'DELETE'];

    // Fetch any customized database overrides
    const overrides = await prisma.rolePermission.findMany({
      where: { companyId },
    }).catch(() => []);

    const matrix: Record<Role, Record<AppModule, Record<AppAction, boolean>>> = {
      SUPER_ADMIN: {} as Record<AppModule, Record<AppAction, boolean>>,
      ADMIN: {} as Record<AppModule, Record<AppAction, boolean>>,
      BRANCH_ADMIN: {} as Record<AppModule, Record<AppAction, boolean>>,
      VICE_ADMIN: {} as Record<AppModule, Record<AppAction, boolean>>,
      EMPLOYEE: {} as Record<AppModule, Record<AppAction, boolean>>,
    };

    for (const role of roles) {
      matrix[role] = {} as Record<AppModule, Record<AppAction, boolean>>;
      for (const mod of modules) {
        matrix[role][mod] = {} as Record<AppAction, boolean>;
        for (const act of actions) {
          if (this.isPrivilegeEscalationForbiddenForRole(role, mod, act)) {
            matrix[role][mod][act] = false;
            continue;
          }

          const custom = overrides.find(
            (o) => o.role === role && o.module === mod && o.action === act
          );

          if (custom !== undefined) {
            matrix[role][mod][act] = custom.isGranted;
          } else {
            const defaults = DEFAULT_ROLE_PERMISSIONS[role]?.[mod] || [];
            matrix[role][mod][act] = defaults.includes(act);
          }
        }
      }
    }

    return matrix;
  }
}
