import Decimal from 'decimal.js';
import {
  AuthUser,
  ExpenseCategory,
  ExpenseClaimItem,
  ExpenseClaimStatus,
  ExpensePaymentMethod,
  CreateExpenseClaimRequest,
  UpdateExpenseClaimRequest,
  ReviewExpenseClaimRequest,
  PayExpenseClaimRequest,
  ExpenseSummaryReport,
  ExpenseCapabilitiesResponse,
} from '../../shared/types.js';
import { prisma } from '../db/client.js';
import { AccountingMath } from '../accounting/decimal-math.js';
import { AuditService } from './audit.service.js';
import { NotificationService } from './notification.service.js';
import { DocumentSequenceService } from './document-sequence.service.js';
import {
  JournalService,
  createTrustedInternalJournalContext,
} from './journal.service.js';
import { PermissionService } from './permission.service.js';
import { CompanyService } from './company.service.js';
import { CoaService } from './coa.service.js';
import { getDefaultAccountNature } from '../../shared/account-nature.js';
import {
  executeInPgSavepoint,
  isPgUniqueViolation,
  isRetryablePgTransactionError,
  lockAccountingRowForUpdate,
  runWithPgTransactionRetry,
  SavepointOutcome,
} from '../db/tx-safety.js';
import { CompanyBankAccountService } from './company-bank-account.service.js';
import {
  checkLedgerProtectedAsPayrollExpense,
  evaluatePayrollExpenseProtectionFromContext,
  loadPayrollExpenseProtectionContext,
  matchesPayrollExpenseAutoDiscoveryName,
} from '../accounting/payroll-ledger-guard.js';

export const formatIsoDate = (d: any): string => {
  if (!d) return new Date().toISOString().slice(0, 10);
  if (typeof d === 'string') return d.slice(0, 10);
  if (d instanceof Date) return d.toISOString().slice(0, 10);
  return new Date(d).toISOString().slice(0, 10);
};

export const formatIsoDateTime = (d: any): string => {
  if (!d) return new Date().toISOString();
  if (typeof d === 'string') return d;
  if (d instanceof Date) return d.toISOString();
  return new Date(d).toISOString();
};

export class ExpenseClaimService {
  /**
   * Returns true only for ADMIN or SUPER_ADMIN roles.
   * Batch 5B Decision 4: Expense Claim Accounts Review (APPROVE, REJECT, RETURN) is Admin-only.
   */
  private static isAdminRole(role: AuthUser['role']): boolean {
    return role === 'ADMIN' || role === 'SUPER_ADMIN';
  }

  /**
   * Validates that a fetched AccountLedger is a valid active Employee Main Ledger
   * for the specified claimant using Batch 5B null-tolerant ownership:
   * - Same company, active, LIABILITY rootType, paymentClassification === 'EMPLOYEE_PAYABLE'
   * - Not the pooled company-level PAYROLL_PAYABLE_LEDGER_ID
   * - AccountLedger.employeeId is NULL or equals the claimant's employeeId
   */
  private static async validateEmployeeMainLedgerRecord(params: {
    companyId: string;
    employeeId: string;
    expectedLedgerId: string;
    ledger: any;
    db?: any;
  }): Promise<void> {
    const { companyId, employeeId, expectedLedgerId, ledger, db = prisma } = params;

    if (!ledger || ledger.companyId !== companyId || ledger.id !== expectedLedgerId) {
      const err = new Error(
        'Claimant Employee Main Ledger was not found in this company. Link an active EMPLOYEE_PAYABLE Liability ledger to the employee before approving expense claims.'
      );
      (err as { statusCode?: number; code?: string }).statusCode = 422;
      (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_LEDGER_NOT_LINKED';
      throw err;
    }

    if (!ledger.isActive) {
      const err = new Error(
        `Employee Main Ledger "${ledger.name}" is inactive. Reactivate the employee's Main Ledger before approving expense claims.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 422;
      (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_LEDGER_INACTIVE';
      throw err;
    }

    const rootType = ledger.group?.rootType;
    if (rootType !== 'LIABILITY') {
      const err = new Error(
        `Employee Main Ledger "${ledger.name}" must belong to a LIABILITY account group (found ${rootType || 'UNKNOWN'}).`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 422;
      (err as { statusCode?: number; code?: string }).code = 'INVALID_EMPLOYEE_PAYABLE_LEDGER';
      throw err;
    }

    if (ledger.paymentClassification !== 'EMPLOYEE_PAYABLE') {
      const err = new Error(
        `Employee Main Ledger "${ledger.name}" must be classified as EMPLOYEE_PAYABLE in Chart of Accounts.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 422;
      (err as { statusCode?: number; code?: string }).code = 'INVALID_EMPLOYEE_PAYABLE_LEDGER';
      throw err;
    }

    // Null-tolerant ownership (Decision 5):
    // Employee.ledgerId already matches ledger.id; AccountLedger.employeeId may be NULL or must equal employeeId.
    if (ledger.employeeId && ledger.employeeId !== employeeId) {
      const err = new Error(
        `Account ledger "${ledger.name}" belongs to a different employee and cannot be credited for this expense claim.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'PAYABLE_LEDGER_EMPLOYEE_MISMATCH';
      throw err;
    }

    // Never allow crediting the pooled company-level Payroll Payable control ledger as an individual Employee Main Ledger
    if (typeof db?.companySetting?.findUnique === 'function') {
      const pooledPayrollSetting = await db.companySetting
        .findUnique({
          where: {
            companyId_key: {
              companyId,
              key: 'PAYROLL_PAYABLE_LEDGER_ID',
            },
          },
          select: { value: true },
        })
        .catch(() => null);

      const pooledPayrollLedgerId = pooledPayrollSetting?.value?.trim() || null;
      if (pooledPayrollLedgerId && pooledPayrollLedgerId === ledger.id) {
        const err = new Error(
          `Pooled company-level Payroll Payable ledger "${ledger.name}" cannot be used as an individual Employee Main Ledger.`
        );
        (err as { statusCode?: number; code?: string }).statusCode = 400;
        (err as { statusCode?: number; code?: string }).code = 'PAYABLE_LEDGER_EMPLOYEE_MISMATCH';
        throw err;
      }
    }
  }

  /**
   * Resolves effective RBAC capabilities and employee identity for the Expenses UI
   */
  static async getCapabilities(actor: AuthUser): Promise<ExpenseCapabilitiesResponse> {
    const [
      canManagerApprove,
      hasAccountingApprove,
      canViewAccounting,
      canViewCompanyBankAccounts,
      canViewEmployeesPerm,
      currentEmployee,
    ] = await Promise.all([
      PermissionService.hasPermission(actor.companyId, actor.role, 'EXPENSE', 'APPROVE'),
      PermissionService.hasPermission(actor.companyId, actor.role, 'ACCOUNTING', 'APPROVE'),
      PermissionService.hasPermission(actor.companyId, actor.role, 'ACCOUNTING', 'VIEW'),
      PermissionService.hasPermission(actor.companyId, actor.role, 'COMPANY', 'VIEW'),
      PermissionService.hasPermission(actor.companyId, actor.role, 'EMPLOYEE', 'VIEW'),
      this.getEmployeeForUser(actor.companyId, actor.userId || actor.id),
    ]);

    const canAccountsApprove = this.isAdminRole(actor.role) && hasAccountingApprove;
    const canRecordLegacyPayment = hasAccountingApprove;

    return {
      canManagerApprove,
      canAccountsApprove,
      canRecordLegacyPayment,
      canViewAccounting,
      canViewCompanyBankAccounts,
      canViewEmployees: canViewEmployeesPerm && actor.role !== 'EMPLOYEE',
      currentEmployeeId: currentEmployee?.id || null,
    };
  }

  /**
   * Helper to resolve the employee record associated with an AuthUser
   */
  static async getEmployeeForUser(companyId: string, userId: string) {
    return prisma.employee.findFirst({
      where: { companyId, userId },
      include: { department: true },
    });
  }

  /**
   * Validates that an explicit AccountLedger belongs to the company, is active, and matches expected rootType
   */
  private static async requireValidLedger(
    companyId: string,
    ledgerId: string,
    expectedRootType: 'ASSET' | 'LIABILITY' | 'EXPENSE',
    fieldName: string
  ) {
    const ledger = await prisma.accountLedger.findFirst({
      where: { id: ledgerId, companyId },
      include: { group: true },
    });

    if (!ledger) {
      const err = new Error(`Invalid ${fieldName}: ledger was not found in this company.`);
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (!ledger.isActive) {
      const err = new Error(`Invalid ${fieldName}: ledger "${ledger.name}" is inactive.`);
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (ledger.group?.rootType !== expectedRootType) {
      const err = new Error(
        `Invalid ${fieldName}: ledger "${ledger.name}" must belong to a ${expectedRootType} account group.`
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    return ledger;
  }

  /**
   * Selects a genuinely unused ledger code across all existing company codes (active, inactive,
   * and all AccountGroup root types), avoiding silent fallback to an already-occupied code.
   */
  private static selectUnusedLedgerCode(
    usedCodes: Set<string>,
    preferredCodes: readonly string[],
    numericRangeStart: number,
    numericRangeEnd: number,
    fallbackPrefix: string
  ): string {
    const normalizedUsed = new Set<string>();
    for (const code of usedCodes) {
      const normalized = code.trim().toUpperCase();
      if (normalized) {
        normalizedUsed.add(normalized);
      }
    }

    for (const candidate of preferredCodes) {
      if (!normalizedUsed.has(candidate.toUpperCase())) {
        return candidate;
      }
    }

    for (let num = numericRangeStart; num <= numericRangeEnd; num += 1) {
      const candidate = String(num);
      if (!normalizedUsed.has(candidate)) {
        return candidate;
      }
    }

    let suffix = 1;
    while (normalizedUsed.has(`${fallbackPrefix}-${suffix}`.toUpperCase())) {
      suffix += 1;
    }
    return `${fallbackPrefix}-${suffix}`;
  }

  /**
   * Loads all AccountLedger codes for a company (including inactive and all root types)
   * merged with any already-fetched candidate rows.
   */
  private static async loadAllCompanyLedgerCodes(
    companyId: string,
    seedRows: Array<{ code?: string | null }> = [],
    txClient: any = prisma
  ): Promise<Set<string>> {
    const db = txClient || prisma;
    const usedCodes = new Set<string>();
    for (const row of seedRows) {
      if (typeof row?.code === 'string' && row.code.trim()) {
        usedCodes.add(row.code.trim().toUpperCase());
      }
    }

    if (typeof db?.accountLedger?.findMany === 'function') {
      const allLedgers = await db.accountLedger.findMany({
        where: { companyId },
        select: { code: true },
      });
      if (Array.isArray(allLedgers)) {
        for (const row of allLedgers) {
          if (typeof row?.code === 'string' && row.code.trim()) {
            usedCodes.add(row.code.trim().toUpperCase());
          }
        }
      }
    }

    return usedCodes;
  }

  /**
   * Deterministically selects a valid default reimbursement payable LIABILITY ledger
   * while excluding Payroll Payable, Supplier/Purchase/Employee control payables,
   * Tax/Statutory/Loan/Deferred/Deposit liabilities, individual employee subledgers,
   * and inactive or cross-tenant rows (RE-AUDIT-4A).
   */
  private static selectDefaultPayableLedger(
    candidates: any[],
    companyId: string,
    configuredPayrollPayableLedgerId: string | null
  ): any | null {
    const payrollLiabilityPattern = /\b(?:payroll|salar(?:y|ies)|wages?)\b/i;
    const supplierOrPurchaseNamePattern = /\b(?:supplier|vendor|purchase|trade|creditors?)\b/i;
    const excludedControlLiabilityPattern =
      /\b(?:tax(?:es)?|gst|vat|tds|tcs|igst|cgst|sgst|withholding|statutory|social\s+security|provident\s+fund|pf|esi|loan(?:s)?|borrowing(?:s)?|mortgage|credit\s+line|overdraft|deferred\s+revenue|unearned|customer\s+(?:deposit|advance)s?|security\s+deposit|notes?\s+payable|bonds?\s+payable|debentures?|dividends?\s+payable|lease\s+liabilit(?:y|ies)|pension|gratuity)\b/i;

    const validActiveLiabilities = (candidates || [])
      .filter((c) => {
        if (!c || !c.isActive) return false;
        if (c.companyId !== undefined && c.companyId !== companyId) return false;
        if (c.group?.rootType !== 'LIABILITY') return false;
        if (c.employeeId) return false;
        if (configuredPayrollPayableLedgerId && c.id === configuredPayrollPayableLedgerId) {
          return false;
        }
        const name = typeof c.name === 'string' ? c.name.trim() : '';
        if (excludedControlLiabilityPattern.test(name)) return false;
        // Never select supplier, purchase, advance, or expense-classified ledgers as reimbursement payable
        if (
          c.paymentClassification === 'SUPPLIER_PAYABLE' ||
          c.paymentClassification === 'PURCHASE_PAYABLE' ||
          c.paymentClassification === 'EMPLOYEE_ADVANCE' ||
          c.paymentClassification === 'VENDOR_ADVANCE' ||
          c.paymentClassification === 'PURCHASE_DIRECT' ||
          c.paymentClassification === 'OPERATING_EXPENSE'
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        const codeCmp = String(a.code || '').localeCompare(String(b.code || ''));
        if (codeCmp !== 0) return codeCmp;
        return String(a.name || '').localeCompare(String(b.name || ''));
      });

    if (validActiveLiabilities.length === 0) {
      return null;
    }

    // Priority 1: Exact "Employee Reimbursements Payable" or reimbursement-named LIABILITY
    const exactReimbursement = validActiveLiabilities.find(
      (c) =>
        typeof c.name === 'string' &&
        c.name.trim().toLowerCase() === 'employee reimbursements payable'
    );
    if (exactReimbursement) return exactReimbursement;

    const namedReimbursement = validActiveLiabilities.find(
      (c) =>
        typeof c.name === 'string' &&
        /reimbursement/i.test(c.name) &&
        !supplierOrPurchaseNamePattern.test(c.name) &&
        c.paymentClassification !== 'SUPPLIER_PAYABLE' &&
        c.paymentClassification !== 'PURCHASE_PAYABLE'
    );
    if (namedReimbursement) return namedReimbursement;

    // Exclude payroll/salary-named liabilities for lower priorities
    const nonPayrollLiabilities = validActiveLiabilities.filter((c) => {
      const name = typeof c.name === 'string' ? c.name.trim() : '';
      return !payrollLiabilityPattern.test(name);
    });

    // Priority 2: Generic Accounts Payable — strictly excluding SUPPLIER_PAYABLE,
    // PURCHASE_PAYABLE, EMPLOYEE_PAYABLE, and supplier/vendor/purchase/trade-named controls.
    const accountsPayable = nonPayrollLiabilities.find(
      (c) =>
        typeof c.name === 'string' &&
        /\baccounts?\s+payable\b/i.test(c.name) &&
        !supplierOrPurchaseNamePattern.test(c.name) &&
        c.paymentClassification !== 'SUPPLIER_PAYABLE' &&
        c.paymentClassification !== 'PURCHASE_PAYABLE' &&
        c.paymentClassification !== 'EMPLOYEE_PAYABLE'
    );
    if (accountsPayable) return accountsPayable;

    // Priority 3: Deterministic non-excluded, non-supplier/non-purchase/non-employee LIABILITY fallback
    const generalFallback = nonPayrollLiabilities.find(
      (c) =>
        c.paymentClassification !== 'SUPPLIER_PAYABLE' &&
        c.paymentClassification !== 'PURCHASE_PAYABLE' &&
        c.paymentClassification !== 'EMPLOYEE_PAYABLE' &&
        !supplierOrPurchaseNamePattern.test(typeof c.name === 'string' ? c.name : '')
    );
    return generalFallback || null;
  }

  /**
   * Loads AccountGroup candidates for a given rootType with deterministic code/name ordering.
   */
  private static async loadAccountGroupCandidates(
    db: any,
    companyId: string,
    rootType: 'LIABILITY' | 'EXPENSE'
  ): Promise<any[]> {
    if (typeof db?.accountGroup?.findMany === 'function') {
      const rows = await db.accountGroup.findMany({
        where: { companyId, rootType },
        orderBy: [{ code: 'asc' }, { name: 'asc' }],
      });
      if (Array.isArray(rows)) {
        return rows;
      }
    }
    if (typeof db?.accountGroup?.findFirst === 'function') {
      const single = await db.accountGroup.findFirst({
        where: { companyId, rootType },
        orderBy: [{ code: 'asc' }, { name: 'asc' }],
      });
      if (single) {
        return [single];
      }
    }
    return [];
  }

  /**
   * Loads all existing AccountGroup codes for a company so default group creation
   * never collides with already-occupied group codes.
   */
  private static async loadAllCompanyGroupCodes(
    companyId: string,
    seedRows: Array<{ code?: string | null }> = [],
    txClient: any = prisma
  ): Promise<Set<string>> {
    const db = txClient || prisma;
    const usedCodes = new Set<string>();
    for (const row of seedRows) {
      if (typeof row?.code === 'string' && row.code.trim()) {
        usedCodes.add(row.code.trim().toUpperCase());
      }
    }

    if (typeof db?.accountGroup?.findMany === 'function') {
      const allGroups = await db.accountGroup.findMany({
        where: { companyId },
        select: { code: true },
      });
      if (Array.isArray(allGroups)) {
        for (const row of allGroups) {
          if (typeof row?.code === 'string' && row.code.trim()) {
            usedCodes.add(row.code.trim().toUpperCase());
          }
        }
      }
    }

    return usedCodes;
  }

  /**
   * Deterministically selects a suitable LIABILITY AccountGroup for the default
   * Employee Reimbursements Payable ledger, consistent with EmployeeService principles:
   * - Deterministic sort by code asc, name asc
   * - Excludes Tax, Statutory, Loan, Borrowing, Deferred, Deposit, Supplier/Trade, and Payroll groups
   */
  private static selectDefaultReimbursementLiabilityGroup(
    candidates: any[],
    companyId: string
  ): any | null {
    const excludedLiabilityGroupPattern =
      /\b(?:tax(?:es)?|gst|vat|tds|tcs|igst|cgst|sgst|withholding|statutory|social\s+security|provident\s+fund|pf|esi|loan(?:s)?|borrowing(?:s)?|mortgage|credit\s+line|overdraft|deferred|unearned|deposit(?:s)?|customer|supplier|vendor|purchase|trade|creditors?|long[- ]term|non[- ]current|lease|pension|payroll|salar(?:y|ies)|wages?)\b/i;
    const preferredReimbursementGroupPattern =
      /\b(?:reimbursement(?:s)?|current\s+liabilit(?:y|ies)|short[- ]term\s+liabilit(?:y|ies)|accrued|employee(?:s)?|other\s+liabilit(?:y|ies)|payables?)\b/i;

    const sortedValid = (candidates || [])
      .filter((g) => {
        if (!g || g.rootType !== 'LIABILITY') return false;
        if (g.companyId !== undefined && g.companyId !== companyId) return false;
        const name = typeof g.name === 'string' ? g.name.trim() : '';
        if (name && excludedLiabilityGroupPattern.test(name)) return false;
        return true;
      })
      .sort((a, b) => {
        const codeCmp = String(a.code || '').localeCompare(String(b.code || ''));
        if (codeCmp !== 0) return codeCmp;
        return String(a.name || '').localeCompare(String(b.name || ''));
      });

    if (sortedValid.length === 0) return null;

    const preferred = sortedValid.find((g) => {
      const name = typeof g.name === 'string' ? g.name.trim() : '';
      return Boolean(name) && preferredReimbursementGroupPattern.test(name);
    });
    return preferred || sortedValid[0];
  }

  /**
   * Deterministically selects a suitable general operating EXPENSE AccountGroup,
   * excluding Payroll-specific expense groups as well as COGS, Tax, and Depreciation groups.
   */
  private static selectDefaultOperatingExpenseGroup(
    candidates: any[],
    companyId: string
  ): any | null {
    const excludedExpenseGroupPattern =
      /\b(?:payroll|salar(?:y|ies)|wages?|staff\s+cost|employee\s+(?:benefit|compensation)s?|cost\s+of\s+(?:goods|sales|revenue)|cogs|direct\s+cost|depreciation|amortization|income\s+tax|tax\s+expense|finance\s+cost|interest\s+expense)\b/i;
    const preferredOperatingGroupPattern =
      /\b(?:operating\s+expenses?|general\s+(?:&|and)?\s*(?:admin(?:istrative)?|operating)|travel|indirect\s+expenses?|office\s+expenses?|administrative\s+expenses?)\b/i;

    const sortedValid = (candidates || [])
      .filter((g) => {
        if (!g || g.rootType !== 'EXPENSE') return false;
        if (g.companyId !== undefined && g.companyId !== companyId) return false;
        const name = typeof g.name === 'string' ? g.name.trim() : '';
        if (
          name &&
          (excludedExpenseGroupPattern.test(name) || matchesPayrollExpenseAutoDiscoveryName(name))
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        const codeCmp = String(a.code || '').localeCompare(String(b.code || ''));
        if (codeCmp !== 0) return codeCmp;
        return String(a.name || '').localeCompare(String(b.name || ''));
      });

    if (sortedValid.length === 0) return null;

    const preferred = sortedValid.find((g) => {
      const name = typeof g.name === 'string' ? g.name.trim() : '';
      return Boolean(name) && preferredOperatingGroupPattern.test(name);
    });
    return preferred || sortedValid[0];
  }

  /**
   * Executes a single write inside a PostgreSQL SAVEPOINT when running inside a real
   * transaction so a recoverable unique violation (P2002 / 23505) never aborts the
   * enclosing transaction (25P02).
   */
  private static async runWithOptionalSavepoint<T>(
    db: any,
    isInTransaction: boolean,
    useSavepoint: boolean,
    savepointName: string,
    work: () => Promise<T>
  ): Promise<SavepointOutcome<T>> {
    if (useSavepoint) {
      return executeInPgSavepoint(db, savepointName, work);
    }
    try {
      const value = await work();
      return { ok: true, value, rolledBack: false };
    } catch (error) {
      if (isInTransaction) {
        // Inside an active transaction without SAVEPOINT support, a failed write leaves
        // PostgreSQL in an aborted-transaction (25P02) state; never claim rolledBack: true.
        return { ok: false, error, rolledBack: false };
      }
      return { ok: false, error, rolledBack: !isRetryablePgTransactionError(error) };
    }
  }

  /**
   * Helper to ensure active default liability and expense ledgers exist (NEW-6 & RE-AUDIT-4).
   * - Payable lookup deterministically prioritizes reimbursement/AP LIABILITY ledgers and
   *   excludes Payroll Payable, Tax/Statutory/Loan liabilities, and employee subledgers.
   * - Fails closed with HTTP 409 if an inactive or conflicting default-named ledger exists
   *   rather than retrying blindly or silently creating a suffixed replacement.
   * - Supports running inside an active Prisma transaction (`txClient`) using PostgreSQL
   *   SAVEPOINTs around `create()` calls so P2002 recovery never leaves the tx aborted (25P02).
   * - Optional `options` allows callers supplying explicit ledger IDs to skip unnecessary lookups/creation.
   */
  static async getOrCreateDefaultLedgers(
    companyId: string,
    actor: AuthUser,
    options?: { needPayable?: boolean; needExpense?: boolean },
    txClient: any = prisma
  ) {
    const db = txClient || prisma;
    const isInTransaction = Boolean(txClient) && txClient !== prisma;
    const useSavepoint =
      isInTransaction && typeof txClient.$executeRawUnsafe === 'function';
    const needPayable = options?.needPayable ?? true;
    const needExpense = options?.needExpense ?? true;

    let payrollCtxLoaded = false;
    let payrollCtx: Awaited<ReturnType<typeof loadPayrollExpenseProtectionContext>> | null = null;
    const getPayrollContext = async () => {
      if (payrollCtxLoaded) return payrollCtx;
      payrollCtxLoaded = true;
      if (typeof db?.companySetting?.findMany === 'function') {
        payrollCtx = await loadPayrollExpenseProtectionContext(companyId, db);
      }
      return payrollCtx;
    };

    // 1. Find or create Accounts Payable / Reimbursements Payable LIABILITY ledger
    let payableLedger: any = null;
    if (needPayable) {
      let payableCandidates: any[] = [];
      let usedPayableFindMany = false;
      if (typeof db?.accountLedger?.findMany === 'function') {
        const rows = await db.accountLedger.findMany({
          where: {
            companyId,
            isActive: true,
            group: { rootType: 'LIABILITY' },
          },
          include: { group: true },
          orderBy: [{ code: 'asc' }, { name: 'asc' }],
        });
        if (Array.isArray(rows)) {
          payableCandidates = rows;
          usedPayableFindMany = true;
        }
      }
      if (!usedPayableFindMany && typeof db?.accountLedger?.findFirst === 'function') {
        const firstPayable = await db.accountLedger.findFirst({
          where: {
            companyId,
            isActive: true,
            group: { rootType: 'LIABILITY' },
          },
          include: { group: true },
        });
        if (firstPayable) {
          payableCandidates = [firstPayable];
        }
      }

      if (payableCandidates.length > 0) {
        const ctx = await getPayrollContext();
        payableLedger = this.selectDefaultPayableLedger(
          payableCandidates,
          companyId,
          ctx?.configuredPayrollPayableLedgerId ?? null
        );
      }

      if (!payableLedger) {
        const defaultPayableName = 'Employee Reimbursements Payable';

        // Fail closed immediately if a ledger with the default name already exists in this company
        // (inactive or with an incompatible rootType) rather than hitting blind P2002 retries (RE-AUDIT-4C).
        if (typeof db?.accountLedger?.findFirst === 'function') {
          const existingByName = await db.accountLedger.findFirst({
            where: {
              companyId,
              name: defaultPayableName,
            },
            include: { group: true },
          });
          if (
            existingByName &&
            (existingByName.companyId === undefined || existingByName.companyId === companyId)
          ) {
            if (!existingByName.isActive) {
              const err = new Error(
                `Default reimbursement payable ledger "${defaultPayableName}" exists in this company but is inactive. Reactivate it in Chart of Accounts or explicitly specify a payableLedgerId when approving.`
              );
              (err as { statusCode?: number; code?: string }).statusCode = 409;
              (err as { statusCode?: number; code?: string }).code =
                'DEFAULT_PAYABLE_LEDGER_INACTIVE';
              throw err;
            }
            const err = new Error(
              `Default reimbursement payable ledger name "${defaultPayableName}" is already occupied by an incompatible ledger (${existingByName.group?.rootType || 'UNKNOWN'}). Explicitly specify a valid LIABILITY payableLedgerId when approving.`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 409;
            (err as { statusCode?: number; code?: string }).code =
              'DEFAULT_PAYABLE_LEDGER_NAME_CONFLICT';
            throw err;
          }
        }

        const liabilityGroupCandidates = await this.loadAccountGroupCandidates(
          db,
          companyId,
          'LIABILITY'
        );
        let liabilityGroup = this.selectDefaultReimbursementLiabilityGroup(
          liabilityGroupCandidates,
          companyId
        );

        if (!liabilityGroup) {
          const usedGroupCodes = await this.loadAllCompanyGroupCodes(
            companyId,
            liabilityGroupCandidates,
            db
          );
          const groupCode = this.selectUnusedLedgerCode(
            usedGroupCodes,
            ['2100', '2110', '2120', '2150', '2190'],
            2200,
            2999,
            'LIAB'
          );
          const groupOutcome = await this.runWithOptionalSavepoint(
            db,
            isInTransaction,
            useSavepoint,
            'sp_exp_default_liab_group',
            () =>
              db.accountGroup.create({
                data: {
                  companyId,
                  code: groupCode,
                  name: 'Current Liabilities',
                  rootType: 'LIABILITY',
                  isSystem: true,
                },
              })
          );
          if (groupOutcome.ok) {
            liabilityGroup = groupOutcome.value;
          } else {
            if (
              isRetryablePgTransactionError(groupOutcome.error) ||
              !isPgUniqueViolation(groupOutcome.error) ||
              !groupOutcome.rolledBack
            ) {
              throw groupOutcome.error;
            }
            const refreshedLiabilityGroups = await this.loadAccountGroupCandidates(
              db,
              companyId,
              'LIABILITY'
            );
            liabilityGroup = this.selectDefaultReimbursementLiabilityGroup(
              refreshedLiabilityGroups,
              companyId
            );
            if (!liabilityGroup) {
              throw groupOutcome.error;
            }
          }
        }

        const usedCodes = await this.loadAllCompanyLedgerCodes(companyId, payableCandidates, db);
        const currencyClient = typeof db?.company?.findUnique === 'function' ? db : prisma;
        const baseCurrency = await CompanyService.getBaseCurrency(companyId, currencyClient);
        const maxCreateAttempts = 6;

        for (let attempt = 0; attempt < maxCreateAttempts && !payableLedger; attempt += 1) {
          const payableCode = this.selectUnusedLedgerCode(
            usedCodes,
            ['2110', '2115', '2120', '2150', '2190', '2199'],
            2200,
            2999,
            'AP'
          );
          const createOutcome = await this.runWithOptionalSavepoint(
            db,
            isInTransaction,
            useSavepoint,
            `sp_exp_default_payable_${attempt}`,
            () =>
              db.accountLedger.create({
                data: {
                  companyId,
                  groupId: liabilityGroup.id,
                  code: payableCode,
                  name: defaultPayableName,
                  description: 'Liabilities for approved employee expense claims awaiting payout',
                  isActive: true,
                  currency: baseCurrency,
                  openingBalanceType: getDefaultAccountNature(liabilityGroup),
                },
                include: { group: true },
              })
          );

          if (createOutcome.ok) {
            payableLedger = createOutcome.value;
            break;
          }

          if (
            isRetryablePgTransactionError(createOutcome.error) ||
            !isPgUniqueViolation(createOutcome.error) ||
            !createOutcome.rolledBack
          ) {
            throw createOutcome.error;
          }

          // Re-query WITHOUT isActive filter to distinguish concurrent active creation
          // vs inactive/incompatible name collision vs genuine code collision (RE-AUDIT-4C).
          const concurrentPayable =
            typeof db?.accountLedger?.findFirst === 'function'
              ? await db.accountLedger.findFirst({
                  where: {
                    companyId,
                    name: defaultPayableName,
                  },
                  include: { group: true },
                })
              : null;

          if (
            concurrentPayable &&
            (concurrentPayable.companyId === undefined || concurrentPayable.companyId === companyId)
          ) {
            if (!concurrentPayable.isActive) {
              const err = new Error(
                `Default reimbursement payable ledger "${defaultPayableName}" exists in this company but is inactive. Reactivate it in Chart of Accounts or explicitly specify a payableLedgerId when approving.`
              );
              (err as { statusCode?: number; code?: string }).statusCode = 409;
              (err as { statusCode?: number; code?: string }).code =
                'DEFAULT_PAYABLE_LEDGER_INACTIVE';
              throw err;
            }
            const ctx = await getPayrollContext();
            const adopted = this.selectDefaultPayableLedger(
              [concurrentPayable],
              companyId,
              ctx?.configuredPayrollPayableLedgerId ?? null
            );
            if (adopted) {
              payableLedger = adopted;
              break;
            }
            const err = new Error(
              `Default reimbursement payable ledger name "${defaultPayableName}" is occupied by an incompatible ledger (${concurrentPayable.group?.rootType || 'UNKNOWN'}). Explicitly specify a valid LIABILITY payableLedgerId when approving.`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 409;
            (err as { statusCode?: number; code?: string }).code =
              'DEFAULT_PAYABLE_LEDGER_NAME_CONFLICT';
            throw err;
          }

          usedCodes.add(payableCode.toUpperCase());
          if (attempt === maxCreateAttempts - 1) {
            throw createOutcome.error;
          }
        }
      }
    }

    // 2. Find or create default non-payroll Expense ledger (AUDIT-LOW-1, NEW-6 & RE-AUDIT-4)
    let expenseLedger: any = null;
    if (needExpense) {
      let expenseCandidates: any[] = [];
      let usedFindMany = false;
      if (typeof db?.accountLedger?.findMany === 'function') {
        const rows = await db.accountLedger.findMany({
          where: {
            companyId,
            isActive: true,
            group: { rootType: 'EXPENSE' },
          },
          include: { group: true },
          orderBy: [{ code: 'asc' }, { name: 'asc' }],
        });
        if (Array.isArray(rows)) {
          expenseCandidates = rows;
          usedFindMany = true;
        }
      }
      if (!usedFindMany && typeof db?.accountLedger?.findFirst === 'function') {
        const firstExpense = await db.accountLedger.findFirst({
          where: {
            companyId,
            isActive: true,
            group: { rootType: 'EXPENSE' },
          },
          include: { group: true },
        });
        if (firstExpense) {
          expenseCandidates = [firstExpense];
        }
      }

      const nonPayrollExpenseCandidates: any[] = [];
      if (expenseCandidates.length > 0) {
        const ctx = await getPayrollContext();

        for (const candidate of expenseCandidates) {
          if (
            !candidate ||
            !candidate.isActive ||
            (candidate.companyId !== undefined && candidate.companyId !== companyId) ||
            candidate.group?.rootType !== 'EXPENSE'
          ) {
            continue;
          }
          const protection = ctx
            ? evaluatePayrollExpenseProtectionFromContext({
                ledgerId: candidate.id,
                ledgerName: candidate.name,
                rootType: candidate.group?.rootType || 'EXPENSE',
                context: ctx,
              })
            : await checkLedgerProtectedAsPayrollExpense({
                companyId,
                ledgerId: candidate.id,
                ledgerName: candidate.name,
                rootType: candidate.group?.rootType || 'EXPENSE',
                txClient: db,
              });
          if (!protection.protected) {
            nonPayrollExpenseCandidates.push(candidate);
          }
        }
      }

      expenseLedger =
        nonPayrollExpenseCandidates.find(
          (c) => c.name === 'General Operating & Travel Expenses'
        ) ||
        nonPayrollExpenseCandidates.find(
          (c) => (c as any).paymentClassification === 'OPERATING_EXPENSE'
        ) ||
        nonPayrollExpenseCandidates[0] ||
        null;

      if (!expenseLedger) {
        const defaultExpenseName = 'General Operating & Travel Expenses';

        // Fail closed immediately if the default expense ledger name exists but is inactive
        // or occupied by an incompatible/protected ledger (RE-AUDIT-4C).
        if (typeof db?.accountLedger?.findFirst === 'function') {
          const existingByName = await db.accountLedger.findFirst({
            where: {
              companyId,
              name: defaultExpenseName,
            },
            include: { group: true },
          });
          if (
            existingByName &&
            (existingByName.companyId === undefined || existingByName.companyId === companyId)
          ) {
            if (!existingByName.isActive) {
              const err = new Error(
                `Default expense ledger "${defaultExpenseName}" exists in this company but is inactive. Reactivate it in Chart of Accounts or explicitly specify an expenseLedgerId when approving.`
              );
              (err as { statusCode?: number; code?: string }).statusCode = 409;
              (err as { statusCode?: number; code?: string }).code =
                'DEFAULT_EXPENSE_LEDGER_INACTIVE';
              throw err;
            }
            const err = new Error(
              `Default expense ledger name "${defaultExpenseName}" is already occupied by an incompatible or protected ledger (${existingByName.group?.rootType || 'UNKNOWN'}). Explicitly specify a valid EXPENSE ledger when approving.`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 409;
            (err as { statusCode?: number; code?: string }).code =
              'DEFAULT_EXPENSE_LEDGER_NAME_CONFLICT';
            throw err;
          }
        }

        const expenseGroupCandidates = await this.loadAccountGroupCandidates(
          db,
          companyId,
          'EXPENSE'
        );
        let expenseGroup = this.selectDefaultOperatingExpenseGroup(
          expenseGroupCandidates,
          companyId
        );

        if (!expenseGroup) {
          const usedGroupCodes = await this.loadAllCompanyGroupCodes(
            companyId,
            expenseGroupCandidates,
            db
          );
          const groupCode = this.selectUnusedLedgerCode(
            usedGroupCodes,
            ['5000', '5010', '5020', '5050', '5090'],
            5200,
            5999,
            'EXPGRP'
          );
          const groupOutcome = await this.runWithOptionalSavepoint(
            db,
            isInTransaction,
            useSavepoint,
            'sp_exp_default_exp_group',
            () =>
              db.accountGroup.create({
                data: {
                  companyId,
                  code: groupCode,
                  name: 'Operating Expenses',
                  rootType: 'EXPENSE',
                  isSystem: true,
                },
              })
          );
          if (groupOutcome.ok) {
            expenseGroup = groupOutcome.value;
          } else {
            if (
              isRetryablePgTransactionError(groupOutcome.error) ||
              !isPgUniqueViolation(groupOutcome.error) ||
              !groupOutcome.rolledBack
            ) {
              throw groupOutcome.error;
            }
            const refreshedExpenseGroups = await this.loadAccountGroupCandidates(
              db,
              companyId,
              'EXPENSE'
            );
            expenseGroup = this.selectDefaultOperatingExpenseGroup(
              refreshedExpenseGroups,
              companyId
            );
            if (!expenseGroup) {
              throw groupOutcome.error;
            }
          }
        }

        const usedCodes = await this.loadAllCompanyLedgerCodes(companyId, expenseCandidates, db);
        const currencyClient = typeof db?.company?.findUnique === 'function' ? db : prisma;
        const baseCurrency = await CompanyService.getBaseCurrency(companyId, currencyClient);
        const maxCreateAttempts = 6;

        for (let attempt = 0; attempt < maxCreateAttempts && !expenseLedger; attempt += 1) {
          const defaultCode = this.selectUnusedLedgerCode(
            usedCodes,
            ['5100', '5110', '5120', '5150', '5190', '5199'],
            5200,
            5999,
            'EXP'
          );
          const createOutcome = await this.runWithOptionalSavepoint(
            db,
            isInTransaction,
            useSavepoint,
            `sp_exp_default_expense_${attempt}`,
            () =>
              db.accountLedger.create({
                data: {
                  companyId,
                  groupId: expenseGroup.id,
                  code: defaultCode,
                  name: defaultExpenseName,
                  description: 'General employee business expenses',
                  isActive: true,
                  currency: baseCurrency,
                  openingBalanceType: getDefaultAccountNature(expenseGroup),
                },
                include: { group: true },
              })
          );

          if (createOutcome.ok) {
            expenseLedger = createOutcome.value;
            break;
          }

          if (
            isRetryablePgTransactionError(createOutcome.error) ||
            !isPgUniqueViolation(createOutcome.error) ||
            !createOutcome.rolledBack
          ) {
            throw createOutcome.error;
          }

          // Re-query WITHOUT isActive filter to fail fast on inactive/incompatible default names (RE-AUDIT-4C)
          const concurrentExpense =
            typeof db?.accountLedger?.findFirst === 'function'
              ? await db.accountLedger.findFirst({
                  where: {
                    companyId,
                    name: defaultExpenseName,
                  },
                  include: { group: true },
                })
              : null;

          if (
            concurrentExpense &&
            (concurrentExpense.companyId === undefined || concurrentExpense.companyId === companyId)
          ) {
            if (!concurrentExpense.isActive) {
              const err = new Error(
                `Default expense ledger "${defaultExpenseName}" exists in this company but is inactive. Reactivate it in Chart of Accounts or explicitly specify an expenseLedgerId when approving.`
              );
              (err as { statusCode?: number; code?: string }).statusCode = 409;
              (err as { statusCode?: number; code?: string }).code =
                'DEFAULT_EXPENSE_LEDGER_INACTIVE';
              throw err;
            }
            if (concurrentExpense.group?.rootType === 'EXPENSE') {
              const protection = await checkLedgerProtectedAsPayrollExpense({
                companyId,
                ledgerId: concurrentExpense.id,
                ledgerName: concurrentExpense.name,
                rootType: concurrentExpense.group?.rootType || 'EXPENSE',
                txClient: db,
              });
              if (!protection.protected) {
                expenseLedger = concurrentExpense;
                break;
              }
            }
            const err = new Error(
              `Default expense ledger name "${defaultExpenseName}" is occupied by an incompatible or protected ledger (${concurrentExpense.group?.rootType || 'UNKNOWN'}). Explicitly specify a valid EXPENSE ledger when approving.`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 409;
            (err as { statusCode?: number; code?: string }).code =
              'DEFAULT_EXPENSE_LEDGER_NAME_CONFLICT';
            throw err;
          }

          usedCodes.add(defaultCode.toUpperCase());
          if (attempt === maxCreateAttempts - 1) {
            throw createOutcome.error;
          }
        }
      }
    }

    return { payableLedger, expenseLedger };
  }

  /**
   * Helper to verify if the accounting period covering the original expense date is open.
   * Batch 9 BR-3: Delegates directly to JournalService.validateFiscalPeriodForDate so
   * Expense Claims obey the exact same FiscalPeriod open/closed/locked and FOR SHARE lock
   * enforcement as all journal postings (including the legacy zero-period fallback).
   */
  static async verifyFiscalPeriodOpen(
    companyId: string,
    expenseDate: Date | string,
    dbClient: any = prisma
  ): Promise<{ id: string } | null> {
    const dateObj = new Date(expenseDate);
    if (isNaN(dateObj.getTime())) {
      const err = new Error('Invalid original expense date format.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (typeof JournalService?.validateFiscalPeriodForDate === 'function') {
      const resolvedPeriodId = await JournalService.validateFiscalPeriodForDate(
        companyId,
        dateObj,
        null,
        dbClient
      );

      return resolvedPeriodId ? { id: resolvedPeriodId } : null;
    }

    // Legacy unit-test fallback only when a test mocks JournalService without validateFiscalPeriodForDate
    const coveringPeriod = await dbClient.fiscalPeriod.findFirst({
      where: {
        companyId,
        startDate: { lte: dateObj },
        endDate: { gte: dateObj },
      },
    });
    if (coveringPeriod && (coveringPeriod.status !== 'OPEN' || coveringPeriod.isLocked)) {
      const err = new Error(
        `Cannot process expense claim for date ${dateObj.toISOString().split('T')[0]}: Linked fiscal period "${coveringPeriod.periodName}" is closed and locked.`
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }
    return coveringPeriod ? { id: coveringPeriod.id } : null;
  }

  /**
   * Allocates the next concurrency-safe claim number (e.g. EXP-2026-00001).
   * HIGH-C: Never swallows sequence allocation errors or falls back to `count + 1`,
   * so any sequence failure cleanly aborts the caller transaction (and retryable PG
   * conflicts propagate to the outer transaction retry boundary).
   */
  static async allocateClaimNumber(companyId: string, date: Date | string, tx?: any): Promise<string> {
    const result = await DocumentSequenceService.allocateNextNumber(companyId, 'EXPENSE_CLAIM', {
      tx,
      date,
    });
    return result.formattedNumber;
  }

  /**
   * Strict canonical UUID validator compatible with Prisma @db.Uuid / PostgreSQL uuid columns.
   */
  private static readonly ATTACHMENT_UUID_REGEX =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  /**
   * Validates all referenced attachment IDs inside an active transaction BEFORE inserting or updating claim lines.
   * Returns deduplicated list of currently unattached attachment IDs that must be conditionally bound to the claim.
   */
  private static async validateAttachmentsForClaimTx(
    tx: any,
    actor: AuthUser,
    attachmentIds: Array<string | null | undefined>,
    options: { existingClaimId?: string | null } = {}
  ): Promise<string[]> {
    const uniqueIds = Array.from(
      new Set(
        attachmentIds
          .map((id) => (typeof id === 'string' ? id.trim() : ''))
          .filter((id): id is string => Boolean(id))
      )
    );

    if (uniqueIds.length === 0) {
      return [];
    }

    const malformedId = uniqueIds.find((id) => !this.ATTACHMENT_UUID_REGEX.test(id));
    if (malformedId) {
      const err = new Error('One or more referenced receipt attachment IDs have an invalid UUID format.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const found = await tx.expenseClaimAttachment.findMany({
      where: {
        id: { in: uniqueIds },
        companyId: actor.companyId,
      },
      select: {
        id: true,
        companyId: true,
        claimId: true,
        uploadedByUserId: true,
      },
    });

    if (found.length !== uniqueIds.length) {
      const err = new Error('One or more referenced receipt attachments were not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    const actorUserId = actor.userId || actor.id;
    const existingClaimId = options.existingClaimId ?? null;
    const unattachedIdsToBind: string[] = [];

    for (const att of found) {
      if (att.claimId !== null) {
        if (existingClaimId && att.claimId === existingClaimId) {
          // Retaining an attachment already linked to this editable DRAFT claim
          continue;
        }
        const err = new Error('One or more receipt attachments are already linked to another expense claim.');
        (err as { statusCode?: number }).statusCode = 409;
        throw err;
      }

      // EMPLOYEE actors may only bind unattached receipts they uploaded themselves.
      // Administrative roles (e.g. ADMIN / SUPER_ADMIN) retain supported company-scoped draft management
      // while remaining strictly blocked from cross-company or already-linked attachments above.
      if (actor.role === 'EMPLOYEE' && att.uploadedByUserId !== actorUserId) {
        const err = new Error('You do not have permission to attach a receipt uploaded by another user.');
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }

      unattachedIdsToBind.push(att.id);
    }

    return unattachedIdsToBind;
  }

  /**
   * Conditionally binds verified unattached attachments to the target claim within the active transaction.
   * Fails with HTTP 409 if any attachment was concurrently claimed by another transaction.
   */
  private static async bindUnattachedAttachmentsTx(
    tx: any,
    companyId: string,
    claimId: string,
    unattachedIds: string[]
  ): Promise<void> {
    if (unattachedIds.length === 0) {
      return;
    }

    const bindResult = await tx.expenseClaimAttachment.updateMany({
      where: {
        id: { in: unattachedIds },
        companyId,
        claimId: null,
      },
      data: { claimId },
    });

    if (bindResult.count !== unattachedIds.length) {
      const err = new Error('One or more receipt attachments were concurrently linked to another expense claim.');
      (err as { statusCode?: number }).statusCode = 409;
      throw err;
    }
  }

  /**
   * Creates a new Expense Claim (in DRAFT or SUBMITTED status)
   */
  static async createClaim(
    actor: AuthUser,
    input: CreateExpenseClaimRequest,
    correlationId?: string
  ): Promise<ExpenseClaimItem> {
    // 1. Strictly resolve employee linked to the authenticated actor (never attribute to arbitrary employees)
    const employee = await this.getEmployeeForUser(actor.companyId, actor.userId || actor.id);
    if (!employee) {
      const err = new Error(
        'No employee record found for your user account in this company. Link your user account to an employee profile before creating an expense claim.'
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }
    const employeeId = employee.id;

    if (!input.title || !input.title.trim()) {
      const err = new Error('Expense claim title is required.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Validate optional designated manager belongs to the same company and is not the submitter
    if (input.managerId) {
      if (input.managerId === employeeId) {
        const err = new Error('Separation of Duties violation: You cannot assign yourself as approving manager.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      const managerRecord = await prisma.employee.findFirst({
        where: { id: input.managerId, companyId: actor.companyId },
        select: { id: true },
      });
      if (!managerRecord) {
        const err = new Error('Selected approving manager was not found in this company.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
    }

    // 2. Validate input lines
    if (!input.lines || input.lines.length === 0) {
      const err = new Error('Expense claim must contain at least one line item.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const originalExpenseDate = new Date(input.originalExpenseDate);
    if (isNaN(originalExpenseDate.getTime())) {
      const err = new Error('Invalid original expense date.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Validate period is not locked if submitting immediately
    if (input.submitImmediately) {
      await this.verifyFiscalPeriodOpen(actor.companyId, originalExpenseDate);
    }

    let totalAmount = new Decimal(0);
    const validatedLines = input.lines.map((line, idx) => {
      const amt = AccountingMath.from(line.amount || 0);
      if (AccountingMath.lte(amt, 0)) {
        const err = new Error(`Line ${idx + 1} amount must be greater than zero.`);
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      totalAmount = totalAmount.plus(amt);

      const lineDate = new Date(line.expenseDate || input.originalExpenseDate);
      if (isNaN(lineDate.getTime())) {
        const err = new Error(`Line ${idx + 1} has an invalid expense date.`);
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      return {
        category: (line.category || 'OTHER') as ExpenseCategory,
        description: line.description?.trim() || 'Expense Item',
        expenseDate: lineDate,
        amount: amt,
        merchant: line.merchant?.trim() || null,
        expenseLedgerId: line.expenseLedgerId || null,
        attachmentId: line.attachmentId?.trim() || null,
      };
    });

    // Validate any explicitly provided line expense ledgers
    for (let i = 0; i < validatedLines.length; i++) {
      const ledId = validatedLines[i].expenseLedgerId;
      if (ledId) {
        await this.requireValidLedger(actor.companyId, ledId, 'EXPENSE', `lines[${i}].expenseLedgerId`);
      }
    }

    const status: ExpenseClaimStatus = input.submitImmediately ? 'SUBMITTED' : 'DRAFT';

    const claimCurrency =
      input.currency?.trim().toUpperCase() ||
      (await CompanyService.getBaseCurrency(actor.companyId));

    const claim = await runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        // Strictly validate all referenced attachments inside the transaction BEFORE creating claim lines
      const unattachedAttachmentIds = await this.validateAttachmentsForClaimTx(
        tx,
        actor,
        validatedLines.map((l) => l.attachmentId)
      );

      const claimNumber = await this.allocateClaimNumber(actor.companyId, originalExpenseDate, tx);

      const created = await tx.expenseClaim.create({
        data: {
          companyId: actor.companyId,
          claimNumber,
          employeeId,
          title: input.title.trim(),
          description: input.description?.trim() || null,
          originalExpenseDate,
          currency: claimCurrency,
          totalAmount,
          status,
          managerId: input.managerId || null,
          lines: {
            create: validatedLines.map((l) => ({
              companyId: actor.companyId,
              category: l.category,
              description: l.description,
              expenseDate: l.expenseDate,
              amount: l.amount,
              merchant: l.merchant,
              expenseLedgerId: l.expenseLedgerId,
              attachmentId: l.attachmentId,
            })),
          },
        },
        include: {
          lines: true,
          attachments: true,
          events: true,
          employee: { select: { id: true, fullName: true, employeeCode: true, department: true } },
          manager: { select: { id: true, fullName: true } },
        },
      });

      // Conditionally bind only verified unattached attachments to this claim
      await this.bindUnattachedAttachmentsTx(tx, actor.companyId, created.id, unattachedAttachmentIds);

      // Record lifecycle event
      await tx.expenseClaimEvent.create({
        data: {
          companyId: actor.companyId,
          claimId: created.id,
          action: input.submitImmediately ? 'SUBMITTED' : 'CREATED_DRAFT',
          fromStatus: null,
          toStatus: status,
          actorUserId: actor.userId || actor.id,
          notes: input.submitImmediately ? 'Claim submitted for manager review' : 'Draft claim created',
        },
      });

      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: actor.userId || actor.id,
          action: status === 'SUBMITTED' ? 'EXPENSE_CLAIM_SUBMIT' : 'EXPENSE_CLAIM_CREATE_DRAFT',
          entity: 'ExpenseClaim',
          entityId: created.id,
          correlationId,
          details: {
            claimNumber: created.claimNumber,
            totalAmount: totalAmount.toNumber(),
            status,
            itemCount: validatedLines.length,
          },
        },
        tx
      );

      return created;
      })
    );

    return this.getClaimById(actor, claim.id);
  }

  /**
   * Updates an existing claim (allowed ONLY in DRAFT status)
   */
  static async updateClaim(
    actor: AuthUser,
    claimId: string,
    input: UpdateExpenseClaimRequest,
    correlationId?: string
  ): Promise<ExpenseClaimItem> {
    const existing = await prisma.expenseClaim.findUnique({
      where: { id: claimId },
      include: { employee: true },
    });

    if (!existing || existing.companyId !== actor.companyId) {
      const err = new Error('Expense claim not found.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    if (existing.status !== 'DRAFT') {
      const err = new Error(`Only claims in DRAFT status can be modified. Current status is ${existing.status}.`);
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Check ownership: EMPLOYEE can only update their own claims
    if (actor.role === 'EMPLOYEE') {
      const emp = await this.getEmployeeForUser(actor.companyId, actor.userId || actor.id);
      if (!emp || emp.id !== existing.employeeId) {
        const err = new Error('You can only modify your own expense claims.');
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }
    }

    if (input.managerId !== undefined && input.managerId !== null) {
      if (input.managerId === existing.employeeId) {
        const err = new Error('Separation of Duties violation: Submitter cannot be assigned as approving manager.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      const managerRecord = await prisma.employee.findFirst({
        where: { id: input.managerId, companyId: actor.companyId },
        select: { id: true },
      });
      if (!managerRecord) {
        const err = new Error('Selected approving manager was not found in this company.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
    }

    let originalExpenseDate = existing.originalExpenseDate;
    if (input.originalExpenseDate) {
      const parsed = new Date(input.originalExpenseDate);
      if (isNaN(parsed.getTime())) {
        const err = new Error('Invalid original expense date.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      originalExpenseDate = parsed;
    }

    let computedLines:
      | Array<{
          claimId: string;
          companyId: string;
          category: ExpenseCategory;
          description: string;
          expenseDate: Date;
          amount: Decimal;
          merchant: string | null;
          expenseLedgerId: string | null;
          attachmentId: string | null;
        }>
      | undefined;
    let totalAmount = existing.totalAmount;

    if (input.lines && input.lines.length > 0) {
      let sum = new Decimal(0);
      computedLines = input.lines.map((line, idx) => {
        const amt = AccountingMath.from(line.amount || 0);
        if (AccountingMath.lte(amt, 0)) {
          const err = new Error(`Line ${idx + 1} amount must be greater than zero.`);
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        sum = sum.plus(amt);

        return {
          claimId,
          companyId: actor.companyId,
          category: (line.category || 'OTHER') as ExpenseCategory,
          description: line.description?.trim() || 'Expense Item',
          expenseDate: new Date(line.expenseDate || originalExpenseDate),
          amount: amt,
          merchant: line.merchant?.trim() || null,
          expenseLedgerId: line.expenseLedgerId || null,
          attachmentId: line.attachmentId?.trim() || null,
        };
      });
      totalAmount = sum;

      for (let i = 0; i < computedLines.length; i++) {
        const ledId = computedLines[i].expenseLedgerId;
        if (ledId) {
          await this.requireValidLedger(actor.companyId, ledId, 'EXPENSE', `lines[${i}].expenseLedgerId`);
        }
      }
    }

    await prisma.$transaction(async (tx) => {
      const transition = await tx.expenseClaim.updateMany({
        where: { id: claimId, companyId: actor.companyId, status: 'DRAFT' },
        data: {
          title: input.title !== undefined ? input.title.trim() : existing.title,
          description: input.description !== undefined ? input.description?.trim() : existing.description,
          originalExpenseDate,
          managerId: input.managerId !== undefined ? input.managerId : existing.managerId,
          totalAmount,
        },
      });

      if (transition.count !== 1) {
        const err = new Error('Expense claim was concurrently modified or is no longer in DRAFT status.');
        (err as { statusCode?: number }).statusCode = 409;
        throw err;
      }

      if (computedLines) {
        // Strictly validate all referenced attachments inside the transaction BEFORE modifying claim lines
        const unattachedAttachmentIds = await this.validateAttachmentsForClaimTx(
          tx,
          actor,
          computedLines.map((l) => l.attachmentId),
          { existingClaimId: claimId }
        );

        await tx.expenseClaimLine.deleteMany({ where: { claimId } });
        await tx.expenseClaimLine.createMany({ data: computedLines });

        // Conditionally bind only newly linked verified unattached attachments
        await this.bindUnattachedAttachmentsTx(tx, actor.companyId, claimId, unattachedAttachmentIds);
      }

      await tx.expenseClaimEvent.create({
        data: {
          companyId: actor.companyId,
          claimId,
          action: 'UPDATED_DRAFT',
          fromStatus: 'DRAFT',
          toStatus: 'DRAFT',
          actorUserId: actor.userId || actor.id,
          notes: 'Claim draft modified',
        },
      });

      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: actor.userId || actor.id,
          action: 'EXPENSE_CLAIM_UPDATE',
          entity: 'ExpenseClaim',
          entityId: claimId,
          correlationId,
          details: { claimNumber: existing.claimNumber },
        },
        tx
      );
    });

    return this.getClaimById(actor, claimId);
  }

  /**
   * Submits a DRAFT claim for manager review
   */
  static async submitClaim(actor: AuthUser, claimId: string, correlationId?: string): Promise<ExpenseClaimItem> {
    const existing = await prisma.expenseClaim.findUnique({
      where: { id: claimId },
      include: { employee: true, lines: true },
    });

    if (!existing || existing.companyId !== actor.companyId) {
      const err = new Error('Expense claim not found.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    if (existing.status !== 'DRAFT') {
      const err = new Error(`Only DRAFT claims can be submitted. Current status is ${existing.status}.`);
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (!existing.lines || existing.lines.length === 0) {
      const err = new Error('Cannot submit an expense claim without any itemized lines.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Check ownership
    if (actor.role === 'EMPLOYEE') {
      const emp = await this.getEmployeeForUser(actor.companyId, actor.userId || actor.id);
      if (!emp || emp.id !== existing.employeeId) {
        const err = new Error('You can only submit your own expense claims.');
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }
    }

    // Verify fiscal period
    await this.verifyFiscalPeriodOpen(actor.companyId, existing.originalExpenseDate);

    await prisma.$transaction(async (tx) => {
      const transition = await tx.expenseClaim.updateMany({
        where: { id: claimId, companyId: actor.companyId, status: 'DRAFT' },
        data: { status: 'SUBMITTED', returnReason: null, rejectionReason: null },
      });

      if (transition.count !== 1) {
        const err = new Error('Expense claim was concurrently submitted or modified.');
        (err as { statusCode?: number }).statusCode = 409;
        throw err;
      }

      await tx.expenseClaimEvent.create({
        data: {
          companyId: actor.companyId,
          claimId,
          action: 'SUBMITTED',
          fromStatus: 'DRAFT',
          toStatus: 'SUBMITTED',
          actorUserId: actor.userId || actor.id,
          notes: 'Claim submitted for manager review',
        },
      });

      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: actor.userId || actor.id,
          action: 'EXPENSE_CLAIM_SUBMIT',
          entity: 'ExpenseClaim',
          entityId: claimId,
          correlationId,
          details: { claimNumber: existing.claimNumber },
        },
        tx
      );
    });

    return this.getClaimById(actor, claimId);
  }

  /**
   * Cancels a DRAFT or SUBMITTED claim
   */
  static async cancelClaim(actor: AuthUser, claimId: string, reason?: string, correlationId?: string): Promise<ExpenseClaimItem> {
    const existing = await prisma.expenseClaim.findUnique({
      where: { id: claimId },
      include: { employee: true },
    });

    if (!existing || existing.companyId !== actor.companyId) {
      const err = new Error('Expense claim not found.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    if (existing.status !== 'DRAFT' && existing.status !== 'SUBMITTED') {
      const err = new Error(`Cannot cancel claim with status ${existing.status}. Only DRAFT or SUBMITTED claims can be cancelled.`);
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (actor.role === 'EMPLOYEE') {
      const emp = await this.getEmployeeForUser(actor.companyId, actor.userId || actor.id);
      if (!emp || emp.id !== existing.employeeId) {
        const err = new Error('You can only cancel your own expense claims.');
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }
    }

    await prisma.$transaction(async (tx) => {
      const transition = await tx.expenseClaim.updateMany({
        where: { id: claimId, companyId: actor.companyId, status: existing.status },
        data: { status: 'CANCELLED' },
      });

      if (transition.count !== 1) {
        const err = new Error('Expense claim was concurrently modified and could not be cancelled.');
        (err as { statusCode?: number }).statusCode = 409;
        throw err;
      }

      await tx.expenseClaimEvent.create({
        data: {
          companyId: actor.companyId,
          claimId,
          action: 'CANCELLED',
          fromStatus: existing.status,
          toStatus: 'CANCELLED',
          actorUserId: actor.userId || actor.id,
          notes: reason || 'Claim cancelled by user',
        },
      });

      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: actor.userId || actor.id,
          action: 'EXPENSE_CLAIM_CANCEL',
          entity: 'ExpenseClaim',
          entityId: claimId,
          correlationId,
          details: { claimNumber: existing.claimNumber, reason },
        },
        tx
      );
    });

    return this.getClaimById(actor, claimId);
  }

  /**
   * Manager Review: Approve, Reject, or Return for correction
   * Enforces Separation of Duties & Manager Assignment:
   * - Submitter CANNOT approve their own claim as manager.
   * - If claim has an assigned managerId, non-SUPER_ADMIN actors must match that managerId;
   *   EMPLOYEE actors must ALWAYS be explicitly assigned as managerId.
   */
  static async reviewAsManager(
    actor: AuthUser,
    claimId: string,
    input: ReviewExpenseClaimRequest,
    correlationId?: string
  ): Promise<ExpenseClaimItem> {
    const existing = await prisma.expenseClaim.findUnique({
      where: { id: claimId },
      include: { employee: true },
    });

    if (!existing || existing.companyId !== actor.companyId) {
      const err = new Error('Expense claim not found.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    if (existing.status !== 'SUBMITTED') {
      const err = new Error(`Manager review can only be performed on SUBMITTED claims. Current status: ${existing.status}.`);
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // STRICT SEPARATION OF DUTIES:
    // Submitter cannot approve their own claim as Manager!
    const actorEmployee = await this.getEmployeeForUser(actor.companyId, actor.userId || actor.id);
    const isSubmitter =
      existing.employee.userId === (actor.userId || actor.id) ||
      (actorEmployee && actorEmployee.id === existing.employeeId);

    if (isSubmitter) {
      const err = new Error('Separation of Duties violation: Submitter cannot approve their own expense claim as manager.');
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    // MANAGER ASSIGNMENT AUTHORIZATION:
    if (actor.role === 'EMPLOYEE') {
      if (!actorEmployee || !existing.managerId || existing.managerId !== actorEmployee.id) {
        const err = new Error('Forbidden: Employees may only review claims explicitly assigned to them as manager.');
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }
    } else if (existing.managerId && actor.role !== 'SUPER_ADMIN') {
      if (!actorEmployee || existing.managerId !== actorEmployee.id) {
        const err = new Error('Forbidden: This expense claim is assigned to a different reviewing manager.');
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }
    }

    if (input.decision === 'REJECT') {
      if (!input.reason?.trim()) {
        const err = new Error('A rejection reason is mandatory when rejecting an expense claim.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      await prisma.$transaction(async (tx) => {
        const transition = await tx.expenseClaim.updateMany({
          where: { id: claimId, companyId: actor.companyId, status: 'SUBMITTED' },
          data: { status: 'REJECTED', rejectionReason: input.reason?.trim() },
        });
        if (transition.count !== 1) {
          const err = new Error('Expense claim has already been reviewed or modified concurrently.');
          (err as { statusCode?: number }).statusCode = 409;
          throw err;
        }

        await tx.expenseClaimEvent.create({
          data: {
            companyId: actor.companyId,
            claimId,
            action: 'MANAGER_REJECTED',
            fromStatus: 'SUBMITTED',
            toStatus: 'REJECTED',
            actorUserId: actor.userId || actor.id,
            notes: input.reason?.trim(),
          },
        });

        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actor.userId || actor.id,
            action: `EXPENSE_CLAIM_MANAGER_${input.decision}`,
            entity: 'ExpenseClaim',
            entityId: claimId,
            correlationId,
            details: { claimNumber: existing.claimNumber, decision: input.decision, reason: input.reason },
          },
          tx
        );
      });
    } else if (input.decision === 'RETURN') {
      if (!input.reason?.trim()) {
        const err = new Error('A return reason is mandatory when returning a claim for correction.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      await prisma.$transaction(async (tx) => {
        const transition = await tx.expenseClaim.updateMany({
          where: { id: claimId, companyId: actor.companyId, status: 'SUBMITTED' },
          data: { status: 'DRAFT', returnReason: input.reason?.trim() },
        });
        if (transition.count !== 1) {
          const err = new Error('Expense claim has already been reviewed or modified concurrently.');
          (err as { statusCode?: number }).statusCode = 409;
          throw err;
        }

        await tx.expenseClaimEvent.create({
          data: {
            companyId: actor.companyId,
            claimId,
            action: 'RETURNED_FOR_CORRECTION',
            fromStatus: 'SUBMITTED',
            toStatus: 'DRAFT',
            actorUserId: actor.userId || actor.id,
            notes: input.reason?.trim(),
          },
        });

        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actor.userId || actor.id,
            action: `EXPENSE_CLAIM_MANAGER_${input.decision}`,
            entity: 'ExpenseClaim',
            entityId: claimId,
            correlationId,
            details: { claimNumber: existing.claimNumber, decision: input.decision, reason: input.reason },
          },
          tx
        );
      });
    } else if (input.decision === 'APPROVE') {
      await prisma.$transaction(async (tx) => {
        const transition = await tx.expenseClaim.updateMany({
          where: { id: claimId, companyId: actor.companyId, status: 'SUBMITTED' },
          data: {
            status: 'MANAGER_APPROVED',
            managerApprovedAt: new Date(),
            managerApprovedById: actor.userId || actor.id,
            returnReason: null,
            rejectionReason: null,
          },
        });
        if (transition.count !== 1) {
          const err = new Error('Expense claim has already been reviewed or modified concurrently.');
          (err as { statusCode?: number }).statusCode = 409;
          throw err;
        }

        await tx.expenseClaimEvent.create({
          data: {
            companyId: actor.companyId,
            claimId,
            action: 'MANAGER_APPROVED',
            fromStatus: 'SUBMITTED',
            toStatus: 'MANAGER_APPROVED',
            actorUserId: actor.userId || actor.id,
            notes: input.reason?.trim() || 'Manager approved claim',
          },
        });

        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actor.userId || actor.id,
            action: `EXPENSE_CLAIM_MANAGER_${input.decision}`,
            entity: 'ExpenseClaim',
            entityId: claimId,
            correlationId,
            details: { claimNumber: existing.claimNumber, decision: input.decision, reason: input.reason },
          },
          tx
        );
      });
    } else {
      const err = new Error(`Unsupported review decision "${input.decision}". Must be APPROVE, REJECT, or RETURN.`);
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const managerStageMeta =
      input.decision === 'APPROVE'
        ? {
            stage: 'MANAGER_APPROVED',
            type: 'EXPENSE_CLAIM_MANAGER_APPROVED',
            severity: 'INFO' as const,
            title: 'Expense Claim Manager Approved',
            message: `Your expense claim ${existing.claimNumber} was approved by your manager and forwarded to Accounts for review.`,
          }
        : input.decision === 'REJECT'
          ? {
              stage: 'MANAGER_REJECTED',
              type: 'EXPENSE_CLAIM_MANAGER_REJECTED',
              severity: 'WARN' as const,
              title: 'Expense Claim Rejected',
              message: `Your expense claim ${existing.claimNumber} was rejected during manager review. Open Expense Claims to view details.`,
            }
          : {
              stage: 'MANAGER_RETURNED',
              type: 'EXPENSE_CLAIM_MANAGER_RETURNED',
              severity: 'WARN' as const,
              title: 'Expense Claim Returned for Correction',
              message: `Your expense claim ${existing.claimNumber} was returned during manager review for correction.`,
            };

    await NotificationService.emitEmployeeNotificationSafely({
      companyId: actor.companyId,
      targetUserId: existing.employee?.userId,
      dedupeKey: `EXPENSE_CLAIM:${claimId}:${managerStageMeta.stage}`,
      type: managerStageMeta.type,
      severity: managerStageMeta.severity,
      title: managerStageMeta.title,
      message: managerStageMeta.message,
      actionUrl: '/expenses',
      metadata: {
        claimId,
        claimNumber: existing.claimNumber,
        stage: managerStageMeta.stage,
      },
      contextLabel: 'ExpenseClaimService.reviewAsManager',
    });

    return this.getClaimById(actor, claimId);
  }

  /**
   * Accounts Review: Verify, Approve & Post Double-Entry Journal (or Reject / Return)
   * Enforces Separation of Duties:
   * - Submitter cannot perform accounts approval
   * - Manager approver cannot perform accounts approval on the same claim
   */
  static async reviewAsAccounts(
    actor: AuthUser,
    claimId: string,
    input: ReviewExpenseClaimRequest,
    correlationId?: string
  ): Promise<ExpenseClaimItem> {
    // Batch 5B Decision 4: Accounts Review (APPROVE, REJECT, RETURN) is strictly ADMIN / SUPER_ADMIN only,
    // while preserving explicit DB DENY overrides via PermissionService (ACCOUNTING:APPROVE).
    if (!this.isAdminRole(actor.role)) {
      const err = new Error(
        'Only Admin or Super Admin users may approve, reject, or return expense claims in Accounts Review.'
      );
      (err as { statusCode?: number; code?: string }).statusCode = 403;
      (err as { statusCode?: number; code?: string }).code = 'ADMIN_APPROVAL_REQUIRED';
      throw err;
    }

    const hasAccountingApprove = await PermissionService.hasPermission(
      actor.companyId,
      actor.role,
      'ACCOUNTING',
      'APPROVE'
    );
    if (!hasAccountingApprove) {
      const err = new Error(
        'You do not have ACCOUNTING:APPROVE permission to perform Expense Claim Accounts Review.'
      );
      (err as { statusCode?: number; code?: string }).statusCode = 403;
      (err as { statusCode?: number; code?: string }).code = 'FORBIDDEN';
      throw err;
    }

    const existing = await prisma.expenseClaim.findUnique({
      where: { id: claimId },
      include: {
        employee: true,
        lines: {
          include: { expenseLedger: true },
        },
      },
    });

    if (!existing || existing.companyId !== actor.companyId) {
      const err = new Error('Expense claim not found.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    if (existing.status !== 'MANAGER_APPROVED') {
      const err = new Error(
        `Accounts review can only be performed on MANAGER_APPROVED claims. Current status: ${existing.status}.`
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // STRICT SEPARATION OF DUTIES:
    // 1. Submitter cannot perform accounts approval
    const actorEmployee = await this.getEmployeeForUser(actor.companyId, actor.userId || actor.id);
    const isSubmitter =
      existing.employee.userId === (actor.userId || actor.id) ||
      (actorEmployee && actorEmployee.id === existing.employeeId);

    if (isSubmitter) {
      const err = new Error('Separation of Duties violation: Submitter cannot perform accounts verification on their own expense claim.');
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    // 2. Manager who performed manager approval cannot also perform accounts approval on the same claim!
    if (existing.managerApprovedById && existing.managerApprovedById === (actor.userId || actor.id)) {
      const err = new Error('Separation of Duties violation: The manager who approved this claim cannot also perform Accounts approval.');
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    const assertLockedClaimFreshForAccountsReview = (
      lockedClaim: any,
      conflictMessage: string
    ) => {
      if (!lockedClaim || lockedClaim.companyId !== actor.companyId) {
        const err = new Error('Expense claim not found.');
        (err as { statusCode?: number }).statusCode = 404;
        throw err;
      }

      if (lockedClaim.status !== 'MANAGER_APPROVED') {
        const err = new Error(conflictMessage);
        (err as { statusCode?: number }).statusCode = 409;
        throw err;
      }

      // Re-verify Separation of Duties against locked in-tx record
      const actorUserId = actor.userId || actor.id;
      const lockedIsSubmitter =
        lockedClaim.employee?.userId === actorUserId ||
        (actorEmployee && actorEmployee.id === lockedClaim.employeeId);
      if (lockedIsSubmitter) {
        const err = new Error(
          'Separation of Duties violation: Submitter cannot perform accounts verification on their own expense claim.'
        );
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }
      if (lockedClaim.managerApprovedById && lockedClaim.managerApprovedById === actorUserId) {
        const err = new Error(
          'Separation of Duties violation: The manager who approved this claim cannot also perform Accounts approval.'
        );
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }

      // AUDIT-5A: Null-aware ABA detection across null -> non-null, non-null -> null, and t1 -> t2
      const preManagerApprovedMs = (existing as any).managerApprovedAt
        ? new Date((existing as any).managerApprovedAt).getTime()
        : null;
      const txManagerApprovedMs = (lockedClaim as any).managerApprovedAt
        ? new Date((lockedClaim as any).managerApprovedAt).getTime()
        : null;
      const preUpdatedMs = (existing as any).updatedAt
        ? new Date((existing as any).updatedAt).getTime()
        : null;
      const txUpdatedMs = (lockedClaim as any).updatedAt
        ? new Date((lockedClaim as any).updatedAt).getTime()
        : null;

      const managerApprovedStale =
        'managerApprovedAt' in existing &&
        'managerApprovedAt' in lockedClaim &&
        preManagerApprovedMs !== txManagerApprovedMs;
      const updatedAtStale =
        'updatedAt' in existing &&
        'updatedAt' in lockedClaim &&
        preUpdatedMs !== txUpdatedMs;

      if (managerApprovedStale || updatedAtStale) {
        const err = new Error(
          'Expense claim was modified or re-approved concurrently. Please review the latest claim details and retry.'
        );
        (err as { statusCode?: number; code?: string }).statusCode = 409;
        (err as { statusCode?: number; code?: string }).code = 'EXPENSE_CLAIM_SNAPSHOT_STALE';
        throw err;
      }
    };

    if (input.decision === 'REJECT') {
      if (!input.reason?.trim()) {
        const err = new Error('A rejection reason is mandatory when rejecting an expense claim.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      await runWithPgTransactionRetry(() =>
        prisma.$transaction(async (tx: any) => {
          await lockAccountingRowForUpdate(tx, 'ExpenseClaim', actor.companyId, claimId);

          const lockedClaim =
            typeof tx?.expenseClaim?.findUnique === 'function'
              ? await tx.expenseClaim.findUnique({
                  where: { id: claimId },
                  include: { employee: true },
                })
              : existing;

          assertLockedClaimFreshForAccountsReview(
            lockedClaim,
            'Expense claim has already been reviewed or modified concurrently.'
          );

          const transition = await tx.expenseClaim.updateMany({
            where: { id: claimId, companyId: actor.companyId, status: 'MANAGER_APPROVED' },
            data: { status: 'REJECTED', rejectionReason: input.reason?.trim() },
          });
          if (transition.count !== 1) {
            const err = new Error('Expense claim has already been reviewed or modified concurrently.');
            (err as { statusCode?: number }).statusCode = 409;
            throw err;
          }

          const lockedClaimNumber = lockedClaim.claimNumber || existing.claimNumber;

          await tx.expenseClaimEvent.create({
            data: {
              companyId: actor.companyId,
              claimId,
              action: 'ACCOUNTS_REJECTED',
              fromStatus: 'MANAGER_APPROVED',
              toStatus: 'REJECTED',
              actorUserId: actor.userId || actor.id,
              notes: input.reason?.trim(),
            },
          });

          await AuditService.log(
            {
              companyId: actor.companyId,
              userId: actor.userId || actor.id,
              action: `EXPENSE_CLAIM_ACCOUNTS_${input.decision}`,
              entity: 'ExpenseClaim',
              entityId: claimId,
              correlationId,
              details: { claimNumber: lockedClaimNumber, decision: input.decision },
            },
            tx
          );
        })
      );
    } else if (input.decision === 'RETURN') {
      if (!input.reason?.trim()) {
        const err = new Error('A return reason is mandatory when returning a claim for correction.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      await runWithPgTransactionRetry(() =>
        prisma.$transaction(async (tx: any) => {
          await lockAccountingRowForUpdate(tx, 'ExpenseClaim', actor.companyId, claimId);

          const lockedClaim =
            typeof tx?.expenseClaim?.findUnique === 'function'
              ? await tx.expenseClaim.findUnique({
                  where: { id: claimId },
                  include: { employee: true },
                })
              : existing;

          assertLockedClaimFreshForAccountsReview(
            lockedClaim,
            'Expense claim has already been reviewed or modified concurrently.'
          );

          const transition = await tx.expenseClaim.updateMany({
            where: { id: claimId, companyId: actor.companyId, status: 'MANAGER_APPROVED' },
            data: { status: 'DRAFT', returnReason: input.reason?.trim() },
          });
          if (transition.count !== 1) {
            const err = new Error('Expense claim has already been reviewed or modified concurrently.');
            (err as { statusCode?: number }).statusCode = 409;
            throw err;
          }

          const lockedClaimNumber = lockedClaim.claimNumber || existing.claimNumber;

          await tx.expenseClaimEvent.create({
            data: {
              companyId: actor.companyId,
              claimId,
              action: 'RETURNED_FOR_CORRECTION',
              fromStatus: 'MANAGER_APPROVED',
              toStatus: 'DRAFT',
              actorUserId: actor.userId || actor.id,
              notes: input.reason?.trim(),
            },
          });

          await AuditService.log(
            {
              companyId: actor.companyId,
              userId: actor.userId || actor.id,
              action: `EXPENSE_CLAIM_ACCOUNTS_${input.decision}`,
              entity: 'ExpenseClaim',
              entityId: claimId,
              correlationId,
              details: { claimNumber: lockedClaimNumber, decision: input.decision },
            },
            tx
          );
        })
      );
    } else if (input.decision === 'APPROVE') {
      if (!existing.lines || existing.lines.length === 0) {
        const err = new Error('Cannot approve an expense claim with no itemized lines.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      // 1. Verify fiscal period covering original expense date is open and not locked
      await this.verifyFiscalPeriodOpen(actor.companyId, existing.originalExpenseDate);

      // 2. Batch 5B mandatory Employee Main Ledger routing (NO shared company-level payable fallback)
      const employeeLedgerId = existing.employee?.ledgerId || null;
      if (!employeeLedgerId) {
        const err = new Error(
          `Employee "${existing.employee?.fullName || existing.employeeId}" does not have a linked Employee Main Ledger. Link an active EMPLOYEE_PAYABLE Liability ledger to the employee before approving expense claims.`
        );
        (err as { statusCode?: number; code?: string }).statusCode = 422;
        (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_LEDGER_NOT_LINKED';
        throw err;
      }

      const requestedPayableLedgerId =
        typeof input.payableLedgerId === 'string' && input.payableLedgerId.trim() !== ''
          ? input.payableLedgerId.trim()
          : null;
      if (requestedPayableLedgerId && requestedPayableLedgerId !== employeeLedgerId) {
        const err = new Error(
          'Expense claims must be credited strictly to the claimant\'s own Employee Main Ledger. Shared or alternate payable ledgers are not permitted.'
        );
        (err as { statusCode?: number; code?: string }).statusCode = 400;
        (err as { statusCode?: number; code?: string }).code = 'PAYABLE_LEDGER_EMPLOYEE_MISMATCH';
        throw err;
      }

      // Fast-fail validate claimant's Employee Main Ledger BEFORE opening the transaction (ZERO side effects)
      const preEmployeeLedger =
        typeof (prisma as any)?.accountLedger?.findUnique === 'function'
          ? await prisma.accountLedger.findUnique({
              where: { id: employeeLedgerId },
              include: { group: true },
            })
          : await prisma.accountLedger.findFirst({
              where: { id: employeeLedgerId, companyId: actor.companyId },
              include: { group: true },
            });

      await this.validateEmployeeMainLedgerRecord({
        companyId: actor.companyId,
        employeeId: existing.employeeId,
        expectedLedgerId: employeeLedgerId,
        ledger: preEmployeeLedger,
        db: prisma,
      });

      let explicitExpenseLedgerId: string | null = null;
      if (input.expenseLedgerId) {
        const explicitExpense = await this.requireValidLedger(
          actor.companyId,
          input.expenseLedgerId,
          'EXPENSE',
          'expenseLedgerId'
        );
        explicitExpenseLedgerId = explicitExpense.id;
      }

      for (let i = 0; i < existing.lines.length; i++) {
        const line = existing.lines[i];
        if (line.expenseLedgerId) {
          await this.requireValidLedger(
            actor.companyId,
            line.expenseLedgerId,
            'EXPENSE',
            `lines[${i}].expenseLedgerId`
          );
        }
      }

      // Atomically lock ExpenseClaim (Level 1), re-read authoritative claim + employee + lines under lock
      // to eliminate stale pre-tx ABA snapshots (AUDIT-5), resolve any missing default expense ledger
      // INSIDE the transaction (NEVER creating/falling back to a shared payable ledger), lock ALL
      // referenced AccountLedgers (Level 2, sorted canonical UUID order), re-verify active Employee Main
      // Ledger ownership/classification and Payroll Salary Expense isolation under lock, transition claim
      // to CREDITED_TO_LEDGER, post idempotent double-entry journal, and record audit trail.
      // Note: Approval is permitted even if the employee currently carries a net DEBIT balance.
      await runWithPgTransactionRetry(() =>
        prisma.$transaction(async (tx: any) => {
          // Level 1 canonical lock: ExpenseClaim FOR UPDATE (before AccountLedger)
          await lockAccountingRowForUpdate(tx, 'ExpenseClaim', actor.companyId, claimId);

          // Authoritative in-transaction re-read of claim header, employee, and itemized lines
          const lockedClaim =
            typeof tx?.expenseClaim?.findUnique === 'function'
              ? await tx.expenseClaim.findUnique({
                  where: { id: claimId },
                  include: {
                    employee: true,
                    lines: {
                      include: { expenseLedger: true },
                    },
                  },
                })
              : existing;

          assertLockedClaimFreshForAccountsReview(
            lockedClaim,
            'Expense claim has already been approved or modified concurrently.'
          );

          const lockedEmployeeLedgerId =
            lockedClaim.employee?.ledgerId ?? existing.employee?.ledgerId ?? null;
          if (!lockedEmployeeLedgerId) {
            const err = new Error(
              'Claimant Employee Main Ledger is not linked. Link an active EMPLOYEE_PAYABLE Liability ledger before approving.'
            );
            (err as { statusCode?: number; code?: string }).statusCode = 422;
            (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_LEDGER_NOT_LINKED';
            throw err;
          }
          if (lockedEmployeeLedgerId !== employeeLedgerId) {
            const err = new Error(
              'Claimant Employee Main Ledger mapping changed concurrently. Please review and retry.'
            );
            (err as { statusCode?: number; code?: string }).statusCode = 409;
            (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_LEDGER_CHANGED';
            throw err;
          }

          const txClaimLines = Array.isArray(lockedClaim.lines) ? lockedClaim.lines : existing.lines;
          if (!txClaimLines || txClaimLines.length === 0) {
            const err = new Error('Cannot approve an expense claim with no itemized lines.');
            (err as { statusCode?: number }).statusCode = 400;
            throw err;
          }

          // Re-verify fiscal period inside the transaction against the locked originalExpenseDate
          const txOriginalExpenseDate = lockedClaim.originalExpenseDate || existing.originalExpenseDate;
          const txFiscalPeriod = await this.verifyFiscalPeriodOpen(
            actor.companyId,
            txOriginalExpenseDate,
            tx
          );

          const txNeedsDefaultExpense =
            !explicitExpenseLedgerId && txClaimLines.some((line: any) => !line.expenseLedgerId);

          const defaultLedgerDb =
            typeof tx?.accountLedger?.findMany === 'function' ||
            typeof tx?.accountLedger?.findFirst === 'function'
              ? tx
              : prisma;

          // Batch 5B: NEVER request or fall back to a shared company-level payable ledger (needPayable: false)
          const defaults = txNeedsDefaultExpense
            ? await this.getOrCreateDefaultLedgers(
                actor.companyId,
                actor,
                {
                  needPayable: false,
                  needExpense: true,
                },
                defaultLedgerDb
              )
            : { payableLedger: null, expenseLedger: null };

          const payableLedgerId = lockedEmployeeLedgerId;
          const fallbackExpenseLedgerId =
            explicitExpenseLedgerId || defaults.expenseLedger?.id || '';

          // 3. Prepare double-entry journal lines strictly from the locked in-tx claim lines:
          // - Debit: Specific Expense Ledger(s)
          // - Credit: Claimant's Employee Main Ledger (LIABILITY / EMPLOYEE_PAYABLE)
          const journalLines: Array<{
            ledgerId: string;
            debit: string;
            credit: string;
            description?: string;
          }> = [];

          let totalDebit = new Decimal(0);

          for (let i = 0; i < txClaimLines.length; i++) {
            const line = txClaimLines[i];
            const lineAmount = new Decimal(line.amount);
            totalDebit = totalDebit.plus(lineAmount);

            const targetExpenseLedgerId = line.expenseLedgerId || fallbackExpenseLedgerId;

            journalLines.push({
              ledgerId: targetExpenseLedgerId,
              debit: AccountingMath.format(lineAmount),
              credit: '0.0000',
              description: `${line.category}: ${line.description}`,
            });
          }

          const lockedClaimNumber = lockedClaim.claimNumber || existing.claimNumber;
          const lockedClaimTitle = lockedClaim.title || existing.title;
          const lockedEmployeeFullName =
            lockedClaim.employee?.fullName || existing.employee.fullName;

          // Credit: Claimant's Employee Main Ledger
          journalLines.push({
            ledgerId: payableLedgerId,
            debit: '0.0000',
            credit: AccountingMath.format(totalDebit),
            description: `Employee Main Ledger credit for ${lockedClaimNumber} (${lockedEmployeeFullName})`,
          });

          const expenseLedgerIds = Array.from(
            new Set(
              journalLines
                .filter((line) => line.ledgerId !== payableLedgerId)
                .map((line) => line.ledgerId)
            )
          );
          const allApprovalLedgerIds = Array.from(
            new Set([payableLedgerId, ...expenseLedgerIds])
          ).sort();

          // Level 2 canonical lock hierarchy: AccountLedger (sorted UUID)
          for (const lid of allApprovalLedgerIds) {
            await lockAccountingRowForUpdate(tx, 'AccountLedger', actor.companyId, lid);
          }

          if (typeof tx.accountLedger?.findFirst === 'function') {
            const lockedPayableLedger = await tx.accountLedger.findFirst({
              where: { id: payableLedgerId, companyId: actor.companyId },
              include: { group: true },
            });
            await this.validateEmployeeMainLedgerRecord({
              companyId: actor.companyId,
              employeeId: lockedClaim.employeeId || existing.employeeId,
              expectedLedgerId: payableLedgerId,
              ledger: lockedPayableLedger,
              db: tx,
            });

            // Re-fetch and revalidate every locked expense ledger under AccountLedger FOR UPDATE
            for (const expLedgerId of expenseLedgerIds) {
              const lockedExpenseLedger = await tx.accountLedger.findFirst({
                where: { id: expLedgerId, companyId: actor.companyId },
                include: { group: true },
              });
              if (!lockedExpenseLedger || !lockedExpenseLedger.isActive) {
                const err = new Error(
                  'Selected expense ledger is inactive or no longer exists in this company.'
                );
                (err as { statusCode?: number; code?: string }).statusCode = 400;
                (err as { statusCode?: number; code?: string }).code = 'INACTIVE_EXPENSE_LEDGER';
                throw err;
              }
              if (
                lockedExpenseLedger.group?.rootType &&
                lockedExpenseLedger.group.rootType !== 'EXPENSE'
              ) {
                const err = new Error(
                  `Selected expense ledger "${lockedExpenseLedger.name}" must belong to an EXPENSE account group (found ${lockedExpenseLedger.group.rootType}).`
                );
                (err as { statusCode?: number; code?: string }).statusCode = 400;
                (err as { statusCode?: number; code?: string }).code = 'INVALID_EXPENSE_LEDGER';
                throw err;
              }

              const payrollGuard = await checkLedgerProtectedAsPayrollExpense({
                companyId: actor.companyId,
                ledgerId: lockedExpenseLedger.id,
                ledgerName: lockedExpenseLedger.name,
                rootType: lockedExpenseLedger.group?.rootType || 'EXPENSE',
                txClient: tx,
              });
              if (payrollGuard.protected) {
                const err = new Error(
                  `Expense claim cannot debit protected Payroll Salary Expense ledger "${lockedExpenseLedger.name}". Salary expenses must be booked exclusively through Payroll Posting.`
                );
                (err as { statusCode?: number; code?: string }).statusCode = 400;
                (err as { statusCode?: number; code?: string }).code = 'PAYROLL_EXPENSE_LEDGER_PROTECTED';
                throw err;
              }
            }
          }

          const transition = await tx.expenseClaim.updateMany({
            where: { id: claimId, companyId: actor.companyId, status: 'MANAGER_APPROVED' },
            data: {
              status: 'CREDITED_TO_LEDGER',
              accountsApprovedAt: new Date(),
              accountsApprovedById: actor.userId || actor.id,
              payableLedgerId,
              returnReason: null,
              rejectionReason: null,
            },
          });

          if (transition.count !== 1) {
            const err = new Error('Expense claim has already been approved or modified concurrently.');
            (err as { statusCode?: number }).statusCode = 409;
            throw err;
          }

          const journal = await JournalService.createJournal(
            actor,
            {
              entryDate: new Date(txOriginalExpenseDate).toISOString().slice(0, 10),
              fiscalPeriodId: txFiscalPeriod?.id || null,
              narration: `Approved company expense claim ${lockedClaimNumber} credited to Employee Main Ledger: ${lockedClaimTitle}`,
              reference: lockedClaimNumber,
              idempotencyKey: `EXPENSE_AP:${claimId}`,
              lines: journalLines,
              autoPost: true,
            },
            correlationId,
            tx,
            createTrustedInternalJournalContext('EXPENSE_CLAIM')
          );

          await tx.expenseClaim.update({
            where: { id: claimId },
            data: {
              journalEntryId: journal.id,
            },
          });

          await tx.expenseClaimEvent.create({
            data: {
              companyId: actor.companyId,
              claimId,
              action: 'ACCOUNTS_APPROVED',
              fromStatus: 'MANAGER_APPROVED',
              toStatus: 'CREDITED_TO_LEDGER',
              actorUserId: actor.userId || actor.id,
              notes: `Admin approved and credited to Employee Main Ledger (settled with salary). Posted Journal Voucher: ${journal.voucherNumber}`,
            },
          });

          await AuditService.log(
            {
              companyId: actor.companyId,
              userId: actor.userId || actor.id,
              action: `EXPENSE_CLAIM_ACCOUNTS_${input.decision}`,
              entity: 'ExpenseClaim',
              entityId: claimId,
              correlationId,
              details: {
                claimNumber: lockedClaimNumber,
                decision: input.decision,
                status: 'CREDITED_TO_LEDGER',
                payableLedgerId,
                journalEntryId: journal.id,
                voucherNumber: journal.voucherNumber,
              },
            },
            tx
          );
        })
      );
    } else {
      const err = new Error(`Unsupported review decision "${input.decision}". Must be APPROVE, REJECT, or RETURN.`);
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const accountsStageMeta =
      input.decision === 'APPROVE'
        ? {
            stage: 'ACCOUNTS_APPROVED',
            type: 'EXPENSE_CLAIM_ACCOUNTS_APPROVED',
            severity: 'INFO' as const,
            title: 'Expense Claim Approved & Credited',
            message: `Your expense claim ${existing.claimNumber} was approved by Accounts and credited to your employee ledger for settlement.`,
          }
        : input.decision === 'REJECT'
          ? {
              stage: 'ACCOUNTS_REJECTED',
              type: 'EXPENSE_CLAIM_ACCOUNTS_REJECTED',
              severity: 'WARN' as const,
              title: 'Expense Claim Rejected by Accounts',
              message: `Your expense claim ${existing.claimNumber} was rejected during Accounts review. Open Expense Claims to view details.`,
            }
          : {
              stage: 'ACCOUNTS_RETURNED',
              type: 'EXPENSE_CLAIM_ACCOUNTS_RETURNED',
              severity: 'WARN' as const,
              title: 'Expense Claim Returned by Accounts',
              message: `Your expense claim ${existing.claimNumber} was returned by Accounts for correction.`,
            };

    await NotificationService.emitEmployeeNotificationSafely({
      companyId: actor.companyId,
      targetUserId: existing.employee?.userId,
      dedupeKey: `EXPENSE_CLAIM:${claimId}:${accountsStageMeta.stage}`,
      type: accountsStageMeta.type,
      severity: accountsStageMeta.severity,
      title: accountsStageMeta.title,
      message: accountsStageMeta.message,
      actionUrl: '/expenses',
      metadata: {
        claimId,
        claimNumber: existing.claimNumber,
        stage: accountsStageMeta.stage,
      },
      contextLabel: 'ExpenseClaimService.reviewAsAccounts',
    });

    return this.getClaimById(actor, claimId);
  }

  /**
   * Records payment / disbursement for an ACCOUNTS_APPROVED claim
   * Posts reimbursement journal entry:
   * Debit: Accounts Payable Liability Ledger
   * Credit: Bank / Cash Asset Ledger
   * Status -> PAID
   * Enforces Separation of Duties: Submitter CANNOT disburse/record payment for their own claim.
   */
  static async recordPayment(
    actor: AuthUser,
    claimId: string,
    input: PayExpenseClaimRequest,
    correlationId?: string
  ): Promise<ExpenseClaimItem> {
    const existing = await prisma.expenseClaim.findUnique({
      where: { id: claimId },
      include: { employee: true },
    });

    if (!existing || existing.companyId !== actor.companyId) {
      const err = new Error('Expense claim not found.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    if (existing.status === 'CREDITED_TO_LEDGER') {
      const err = new Error(
        'This expense claim has been credited directly to the employee\'s Main Ledger and is settled together with monthly salary via Payment Vouchers. Separate reimbursement payout is not permitted.'
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'EXPENSE_SETTLED_VIA_EMPLOYEE_LEDGER';
      throw err;
    }

    if (existing.status !== 'ACCOUNTS_APPROVED') {
      const err = new Error(`Only legacy ACCOUNTS_APPROVED claims can be reimbursed separately. Current status: ${existing.status}.`);
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // STRICT SEPARATION OF DUTIES:
    // Submitter cannot disburse/record payment for their own claim!
    const actorEmployee = await this.getEmployeeForUser(actor.companyId, actor.userId || actor.id);
    const isSubmitter =
      existing.employee.userId === (actor.userId || actor.id) ||
      (actorEmployee && actorEmployee.id === existing.employeeId);

    if (isSubmitter) {
      const err = new Error('Separation of Duties violation: Submitter cannot disburse or record payout for their own expense claim.');
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    const paymentDate = input.paymentDate ? new Date(input.paymentDate) : new Date();
    if (isNaN(paymentDate.getTime())) {
      const err = new Error('Invalid payment date format.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Verify fiscal period covering payment date is open (fast-fail pre-check; re-verified inside tx)
    await this.verifyFiscalPeriodOpen(actor.companyId, paymentDate);

    const prePayableLedgerId = existing.payableLedgerId;
    if (!prePayableLedgerId) {
      const err = new Error('Payable ledger reference missing from accounts approved claim.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const preTotalAmount = new Decimal(existing.totalAmount || 0);
    if (preTotalAmount.lte(0)) {
      const err = new Error('Cannot record payout for a zero or negative expense claim amount.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const paymentMethod: ExpensePaymentMethod = input.paymentMethod || 'BANK_TRANSFER';

    // AUDIT-5C: Canonical lock hierarchy:
    // Level 1: ExpenseClaim FOR UPDATE (BEFORE AccountLedger and CompanyBankAccount to prevent deadlocks)
    // Level 2: AccountLedger FOR UPDATE (sorted canonical UUID: txPayableLedgerId + candidateBankLedgerId)
    // Level 3: CompanyBankAccount FOR UPDATE (when bankAccountId is provided)
    // Re-read authoritative ExpenseClaim under lock, revalidate bank account mapping, bank ledger,
    // fiscal period, and live payable balance UNDER LOCK.
    await runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx: any) => {
        // Level 1 canonical lock: ExpenseClaim FOR UPDATE first
        await lockAccountingRowForUpdate(tx, 'ExpenseClaim', actor.companyId, claimId);

        // Authoritative in-transaction re-read of ExpenseClaim under lock
        const lockedClaim =
          typeof tx?.expenseClaim?.findUnique === 'function'
            ? await tx.expenseClaim.findUnique({
                where: { id: claimId },
                include: { employee: true },
              })
            : existing;

        if (!lockedClaim || lockedClaim.companyId !== actor.companyId) {
          const err = new Error('Expense claim not found.');
          (err as { statusCode?: number }).statusCode = 404;
          throw err;
        }

        if (lockedClaim.status === 'CREDITED_TO_LEDGER') {
          const err = new Error(
            'This expense claim has been credited directly to the employee\'s Main Ledger and is settled together with monthly salary via Payment Vouchers. Separate reimbursement payout is not permitted.'
          );
          (err as { statusCode?: number; code?: string }).statusCode = 400;
          (err as { statusCode?: number; code?: string }).code = 'EXPENSE_SETTLED_VIA_EMPLOYEE_LEDGER';
          throw err;
        }

        if (lockedClaim.status !== 'ACCOUNTS_APPROVED') {
          const err = new Error('Expense claim has already been paid or modified concurrently.');
          (err as { statusCode?: number }).statusCode = 409;
          throw err;
        }

        // Re-verify Separation of Duties against locked in-tx record
        const actorUserId = actor.userId || actor.id;
        const lockedIsSubmitter =
          lockedClaim.employee?.userId === actorUserId ||
          (actorEmployee && actorEmployee.id === lockedClaim.employeeId);
        if (lockedIsSubmitter) {
          const err = new Error(
            'Separation of Duties violation: Submitter cannot disburse or record payout for their own expense claim.'
          );
          (err as { statusCode?: number }).statusCode = 403;
          throw err;
        }

        const txPayableLedgerId = lockedClaim.payableLedgerId;
        if (!txPayableLedgerId) {
          const err = new Error('Payable ledger reference missing from accounts approved claim.');
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }

        const txTotalAmount = new Decimal(lockedClaim.totalAmount || 0);
        if (txTotalAmount.lte(0)) {
          const err = new Error('Cannot record payout for a zero or negative expense claim amount.');
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }

        const txFormattedAmount = AccountingMath.format(txTotalAmount);
        const txClaimNumber = lockedClaim.claimNumber || existing.claimNumber;
        const txEmployeeFullName =
          lockedClaim.employee?.fullName || existing.employee.fullName;
        const txPaymentReference = input.paymentReference?.trim() || `REIMB-${txClaimNumber}`;

        const txPaymentFiscalPeriod = await this.verifyFiscalPeriodOpen(
          actor.companyId,
          paymentDate,
          tx
        );

        const bankClient = typeof tx.companyBankAccount?.findFirst === 'function' ? tx : prisma;
        const ledgerClient = typeof tx.accountLedger?.findFirst === 'function' ? tx : prisma;

        // Step 1: Non-locking peek of candidate bank GL ledger ID so ALL AccountLedger rows
        // (payable + bank GL) are locked in sorted canonical UUID order BEFORE CompanyBankAccount.
        let candidateBankLedgerId: string | null = null;
        if (input.bankAccountId) {
          const peekedBank = await bankClient.companyBankAccount.findFirst({
            where: { id: input.bankAccountId, companyId: actor.companyId },
            select: { id: true, ledgerId: true },
          });
          candidateBankLedgerId = peekedBank?.ledgerId || null;
        } else if (input.bankLedgerId) {
          candidateBankLedgerId = input.bankLedgerId;
        } else {
          if (input.paymentMethod === 'CASH') {
            const configuredCashId = await CoaService.getDefaultCashLedgerId(
              actor.companyId,
              ledgerClient
            ).catch(() => null);
            if (configuredCashId) {
              const defaultCashRow = await ledgerClient.accountLedger.findFirst({
                where: {
                  id: configuredCashId,
                  companyId: actor.companyId,
                  isActive: true,
                  group: { rootType: 'ASSET' },
                },
                select: { id: true },
              });
              if (defaultCashRow?.id) {
                candidateBankLedgerId = defaultCashRow.id;
              }
            }
          }
          if (!candidateBankLedgerId) {
            const peekedDefaultAsset = await ledgerClient.accountLedger.findFirst({
              where: {
                companyId: actor.companyId,
                isActive: true,
                group: { rootType: 'ASSET' },
                OR:
                  input.paymentMethod === 'CASH'
                    ? [{ name: { contains: 'Cash', mode: 'insensitive' } }]
                    : [
                        { name: { contains: 'Bank', mode: 'insensitive' } },
                        { name: { contains: 'Cash', mode: 'insensitive' } },
                      ],
              },
              include: { group: true },
            });
            candidateBankLedgerId = peekedDefaultAsset?.id || null;
          }
        }

        // Step 2: Canonical lock hierarchy:
        // Level 2: AccountLedger (sorted UUID: txPayableLedgerId + candidateBankLedgerId)
        // Level 3: CompanyBankAccount (when bankAccountId is provided)
        const ledgerIdsToLock = Array.from(
          new Set(
            candidateBankLedgerId ? [txPayableLedgerId, candidateBankLedgerId] : [txPayableLedgerId]
          )
        ).sort();
        for (const lid of ledgerIdsToLock) {
          await lockAccountingRowForUpdate(tx, 'AccountLedger', actor.companyId, lid);
        }
        if (input.bankAccountId) {
          await lockAccountingRowForUpdate(
            tx,
            'CompanyBankAccount',
            actor.companyId,
            input.bankAccountId
          );
        }

        // Step 3: Re-fetch and revalidate payout GL ledger INSIDE the transaction AFTER acquiring locks.
        let resolvedBankLedgerId: string;

        if (input.bankAccountId) {
          const lockedBankAccount = await bankClient.companyBankAccount.findFirst({
            where: { id: input.bankAccountId, companyId: actor.companyId },
            include: {
              ledger: {
                include: { group: true },
              },
            },
          });
          if (!lockedBankAccount) {
            const err = new Error(
              'Invalid bankAccountId: company bank account was not found in this company.'
            );
            (err as { statusCode?: number; code?: string }).statusCode = 400;
            (err as { statusCode?: number; code?: string }).code = 'BANK_ACCOUNT_NOT_FOUND';
            throw err;
          }
          if (!lockedBankAccount.isActive) {
            const err = new Error(
              `Invalid bankAccountId: bank account "${lockedBankAccount.bankName}" is inactive.`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 400;
            (err as { statusCode?: number; code?: string }).code = 'BANK_ACCOUNT_INACTIVE';
            throw err;
          }
          if (!lockedBankAccount.ledgerId) {
            const err = new Error(
              `Bank account "${lockedBankAccount.bankName}" is not mapped to a General Ledger account. Map it to an active Cash/Bank ASSET ledger in Company Settings before recording payment.`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 400;
            (err as { statusCode?: number; code?: string }).code = 'BANK_ACCOUNT_GL_UNMAPPED';
            throw err;
          }

          if (input.bankLedgerId && input.bankLedgerId !== lockedBankAccount.ledgerId) {
            const err = new Error(
              `Conflicting payment bank configuration: provided bankLedgerId does not match the General Ledger mapped to bank account "${lockedBankAccount.bankName}".`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 400;
            (err as { statusCode?: number; code?: string }).code = 'CONFLICTING_BANK_LEDGER';
            throw err;
          }

          // If a concurrent transaction remapped bankAccount.ledgerId between peek and lock,
          // abort and retry cleanly from the outer boundary so the updated AccountLedger is locked
          // BEFORE CompanyBankAccount (preserving deadlock-free lock order).
          if (lockedBankAccount.ledgerId !== candidateBankLedgerId) {
            const retryErr = new Error(
              'Company bank account GL mapping changed concurrently; retrying payment transaction.'
            );
            (retryErr as { code?: string }).code = 'P2034';
            throw retryErr;
          }

          // Revalidate the freshly locked bankAccount.ledgerId under AccountLedger FOR UPDATE
          const validatedLedgerId = await CompanyBankAccountService.validateBankLedgerMapping(
            actor.companyId,
            lockedBankAccount.ledgerId,
            ledgerClient
          );
          if (!validatedLedgerId) {
            const err = new Error(
              `Bank account "${lockedBankAccount.bankName}" is not mapped to a valid General Ledger account.`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 400;
            (err as { statusCode?: number; code?: string }).code = 'BANK_ACCOUNT_GL_UNMAPPED';
            throw err;
          }

          resolvedBankLedgerId = validatedLedgerId;
        } else if (input.bankLedgerId) {
          const validatedLedgerId = await CompanyBankAccountService.validateBankLedgerMapping(
            actor.companyId,
            input.bankLedgerId,
            ledgerClient
          );
          if (!validatedLedgerId) {
            const err = new Error('Invalid bankLedgerId: General Ledger account is required.');
            (err as { statusCode?: number; code?: string }).statusCode = 400;
            (err as { statusCode?: number; code?: string }).code = 'INVALID_BANK_LEDGER';
            throw err;
          }
          resolvedBankLedgerId = validatedLedgerId;
        } else {
          if (!candidateBankLedgerId) {
            const err = new Error(
              'No active Bank or Cash ASSET ledger is configured for this company. Select a mapped company bank account or configure an active Bank/Cash General Ledger account before recording payment.'
            );
            (err as { statusCode?: number; code?: string }).statusCode = 400;
            (err as { statusCode?: number; code?: string }).code = 'BANK_LEDGER_REQUIRED';
            throw err;
          }
          const validatedLedgerId = await CompanyBankAccountService.validateBankLedgerMapping(
            actor.companyId,
            candidateBankLedgerId,
            ledgerClient
          );
          if (!validatedLedgerId) {
            const err = new Error(
              'No active Bank or Cash ASSET ledger is configured for this company. Select a mapped company bank account or configure an active Bank/Cash General Ledger account before recording payment.'
            );
            (err as { statusCode?: number; code?: string }).statusCode = 400;
            (err as { statusCode?: number; code?: string }).code = 'BANK_LEDGER_REQUIRED';
            throw err;
          }
          resolvedBankLedgerId = validatedLedgerId;
        }

        // Under lock, verify payable ledger is active + LIABILITY and live GL credit payable balance
        // is still sufficient to cover the claim
        if (
          typeof tx.accountLedger?.findFirst === 'function' &&
          typeof tx.journalLine?.aggregate === 'function'
        ) {
          const payableLedger = await tx.accountLedger.findFirst({
            where: { id: txPayableLedgerId, companyId: actor.companyId },
            select: {
              id: true,
              name: true,
              isActive: true,
              openingBalance: true,
              openingBalanceType: true,
              group: { select: { rootType: true } },
            },
          });
          if (payableLedger) {
            if (payableLedger.isActive === false) {
              const err = new Error(
                `Payable ledger "${payableLedger.name}" is inactive and cannot be settled.`
              );
              (err as { statusCode?: number; code?: string }).statusCode = 400;
              (err as { statusCode?: number; code?: string }).code = 'INACTIVE_PAYABLE_LEDGER';
              throw err;
            }
            if (payableLedger.group?.rootType && payableLedger.group.rootType !== 'LIABILITY') {
              const err = new Error(
                `Payable ledger "${payableLedger.name}" must belong to a LIABILITY account group (found ${payableLedger.group.rootType}).`
              );
              (err as { statusCode?: number; code?: string }).statusCode = 400;
              (err as { statusCode?: number; code?: string }).code = 'INVALID_PAYABLE_LEDGER';
              throw err;
            }
            const agg = await tx.journalLine.aggregate({
              where: {
                companyId: actor.companyId,
                ledgerId: txPayableLedgerId,
                journal: {
                  companyId: actor.companyId,
                  status: { in: ['POSTED', 'REVERSED'] },
                },
              },
              _sum: { debit: true, credit: true },
            });
            const opening = AccountingMath.from(payableLedger.openingBalance || 0);
            const openDr = payableLedger.openingBalanceType === 'DEBIT' ? opening : new Decimal(0);
            const openCr = payableLedger.openingBalanceType === 'CREDIT' ? opening : new Decimal(0);
            const sumDr = AccountingMath.from(agg?._sum?.debit || 0);
            const sumCr = AccountingMath.from(agg?._sum?.credit || 0);
            const livePayable = openCr.plus(sumCr).minus(openDr.plus(sumDr)).toDecimalPlaces(4);
            if (livePayable.lt(txTotalAmount.toDecimalPlaces(4))) {
              const err = new Error(
                `Insufficient outstanding payable balance on ledger "${payableLedger.name}" to reimburse expense claim ${txClaimNumber}. Available payable balance: ${AccountingMath.format(livePayable.gt(0) ? livePayable : 0)}, claim amount: ${txFormattedAmount}.`
              );
              (err as { statusCode?: number; code?: string }).statusCode = 409;
              (err as { statusCode?: number; code?: string }).code = 'INSUFFICIENT_PAYABLE_BALANCE';
              throw err;
            }
          }
        }

        const transition = await tx.expenseClaim.updateMany({
          where: { id: claimId, companyId: actor.companyId, status: 'ACCOUNTS_APPROVED' },
          data: {
            status: 'PAID',
            paidAt: paymentDate,
            paidById: actor.userId || actor.id,
            paymentReference: txPaymentReference,
            paymentMethod,
            bankAccountId: input.bankAccountId || null,
            bankLedgerId: resolvedBankLedgerId,
          },
        });

        if (transition.count !== 1) {
          const err = new Error('Expense claim has already been paid or modified concurrently.');
          (err as { statusCode?: number }).statusCode = 409;
          throw err;
        }

        // Debit: Accounts Payable Liability Ledger
        // Credit: Bank / Cash Asset Ledger (using freshly validated ledger under lock)
        const journal = await JournalService.createJournal(
          actor,
          {
            entryDate: paymentDate.toISOString().slice(0, 10),
            fiscalPeriodId: txPaymentFiscalPeriod?.id || null,
            narration: `Disbursement payout for expense claim ${txClaimNumber} (${txEmployeeFullName}) via ${paymentMethod}`,
            reference: txPaymentReference,
            idempotencyKey: `EXPENSE_PAY:${claimId}`,
            lines: [
              {
                ledgerId: txPayableLedgerId,
                debit: txFormattedAmount,
                credit: '0.0000',
                description: `Settle payable for ${txClaimNumber}`,
              },
              {
                ledgerId: resolvedBankLedgerId,
                debit: '0.0000',
                credit: txFormattedAmount,
                description: `Payment to ${txEmployeeFullName} via ${paymentMethod}`,
              },
            ],
            autoPost: true,
          },
          correlationId,
          tx,
          createTrustedInternalJournalContext('EXPENSE_CLAIM')
        );

        await tx.expenseClaim.update({
          where: { id: claimId },
          data: {
            paymentJournalEntryId: journal.id,
          },
        });

        await tx.expenseClaimEvent.create({
          data: {
            companyId: actor.companyId,
            claimId,
            action: 'PAID',
            fromStatus: 'ACCOUNTS_APPROVED',
            toStatus: 'PAID',
            actorUserId: actor.userId || actor.id,
            notes: `Reimbursement disbursed via ${paymentMethod}. Posted Voucher: ${journal.voucherNumber}. Ref: ${txPaymentReference}`,
          },
        });

        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actor.userId || actor.id,
            action: 'EXPENSE_CLAIM_PAID',
            entity: 'ExpenseClaim',
            entityId: claimId,
            correlationId,
            details: {
              claimNumber: txClaimNumber,
              totalAmount: txTotalAmount.toNumber(),
              paymentMethod,
              paymentReference: txPaymentReference,
              voucherNumber: journal.voucherNumber,
            },
          },
          tx
        );
      })
    );

    await NotificationService.emitEmployeeNotificationSafely({
      companyId: actor.companyId,
      targetUserId: existing.employee?.userId,
      dedupeKey: `EXPENSE_CLAIM:${claimId}:PAID`,
      type: 'EXPENSE_CLAIM_PAID',
      severity: 'INFO',
      title: 'Expense Reimbursement Paid',
      message: `Reimbursement payment for your expense claim ${existing.claimNumber} has been completed. Open Expense Claims for details.`,
      actionUrl: '/expenses',
      metadata: {
        claimId,
        claimNumber: existing.claimNumber,
        stage: 'PAID',
      },
      contextLabel: 'ExpenseClaimService.recordPayment',
    });

    return this.getClaimById(actor, claimId);
  }

  /**
   * Retrieves a single claim by ID with lines, attachments, events, and names
   */
  static async getClaimById(actor: AuthUser, claimId: string): Promise<ExpenseClaimItem> {
    const claim = await prisma.expenseClaim.findUnique({
      where: { id: claimId },
      include: {
        lines: {
          include: {
            expenseLedger: true,
            attachment: true,
          },
          orderBy: { expenseDate: 'asc' },
        },
        attachments: {
          orderBy: { createdAt: 'desc' },
        },
        events: {
          include: {
            actorUser: { select: { id: true, fullName: true, email: true } },
          },
          orderBy: { createdAt: 'desc' },
        },
        employee: {
          include: {
            department: true,
            ledger: { select: { id: true, code: true, name: true } },
          },
        },
        manager: true,
        payableLedger: true,
        journalEntry: true,
        paymentJournalEntry: true,
      },
    });

    if (!claim || claim.companyId !== actor.companyId) {
      const err = new Error('Expense claim not found.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    // Role check: If EMPLOYEE, must be submitter, assigned manager, or department manager
    if (actor.role === 'EMPLOYEE') {
      const currentEmployee = await this.getEmployeeForUser(actor.companyId, actor.userId || actor.id);
      const isOwner = currentEmployee && claim.employeeId === currentEmployee.id;
      const isManager = currentEmployee && claim.managerId === currentEmployee.id;

      if (!isOwner && !isManager) {
        const err = new Error('You do not have permission to view this expense claim.');
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }
    }

    return {
      id: claim.id,
      companyId: claim.companyId,
      claimNumber: claim.claimNumber,
      employeeId: claim.employeeId,
      employeeName: claim.employee.fullName,
      employeeCode: claim.employee.employeeCode,
      departmentName: claim.employee.department?.name,
      title: claim.title,
      description: claim.description,
      originalExpenseDate: formatIsoDate(claim.originalExpenseDate),
      currency: claim.currency,
      totalAmount: new Decimal(claim.totalAmount || 0).toNumber(),
      status: claim.status,
      managerId: claim.managerId,
      managerName: claim.manager?.fullName,
      managerApprovedAt: claim.managerApprovedAt ? formatIsoDateTime(claim.managerApprovedAt) : null,
      managerApprovedById: claim.managerApprovedById,
      accountsApprovedAt: claim.accountsApprovedAt ? formatIsoDateTime(claim.accountsApprovedAt) : null,
      accountsApprovedById: claim.accountsApprovedById,
      employeeLedgerId: (claim.employee as any)?.ledger?.id ?? (claim.employee as any)?.ledgerId ?? null,
      employeeLedgerCode: (claim.employee as any)?.ledger?.code ?? null,
      employeeLedgerName: (claim.employee as any)?.ledger?.name ?? null,
      payableLedgerId: claim.payableLedgerId,
      payableLedgerCode: (claim.payableLedger as any)?.code ?? null,
      payableLedgerName: claim.payableLedger?.name,
      isSettledViaEmployeeLedger: claim.status === 'CREDITED_TO_LEDGER',
      canRecordLegacyReimbursement: claim.status === 'ACCOUNTS_APPROVED',
      journalEntryId: claim.journalEntryId,
      journalVoucherNumber: claim.journalEntry?.voucherNumber,
      paidAt: claim.paidAt ? formatIsoDateTime(claim.paidAt) : null,
      paidById: claim.paidById,
      paymentJournalEntryId: claim.paymentJournalEntryId,
      paymentJournalVoucherNumber: claim.paymentJournalEntry?.voucherNumber,
      paymentReference: claim.paymentReference,
      paymentMethod: claim.paymentMethod,
      bankAccountId: claim.bankAccountId,
      rejectionReason: claim.rejectionReason,
      returnReason: claim.returnReason,
      lines: (claim.lines || []).map((l) => ({
        id: l.id,
        claimId: l.claimId,
        companyId: l.companyId,
        category: l.category,
        description: l.description,
        expenseDate: formatIsoDate(l.expenseDate),
        amount: new Decimal(l.amount || 0).toNumber(),
        merchant: l.merchant,
        expenseLedgerId: l.expenseLedgerId,
        expenseLedgerName: l.expenseLedger?.name,
        attachmentId: l.attachmentId,
        attachment: l.attachment
          ? {
              id: l.attachment.id,
              claimId: l.attachment.claimId,
              companyId: l.attachment.companyId,
              fileName: l.attachment.fileName,
              mimeType: l.attachment.mimeType,
              fileSizeBytes: l.attachment.fileSizeBytes,
              sha256Hash: l.attachment.sha256Hash,
              uploadedByUserId: l.attachment.uploadedByUserId,
              createdAt: formatIsoDateTime(l.attachment.createdAt),
            }
          : null,
        createdAt: formatIsoDateTime(l.createdAt),
        updatedAt: formatIsoDateTime(l.updatedAt),
      })),
      attachments: (claim.attachments || []).map((a) => ({
        id: a.id,
        claimId: a.claimId,
        companyId: a.companyId,
        fileName: a.fileName,
        mimeType: a.mimeType,
        fileSizeBytes: a.fileSizeBytes,
        sha256Hash: a.sha256Hash,
        uploadedByUserId: a.uploadedByUserId,
        createdAt: formatIsoDateTime(a.createdAt),
      })),
      events: (claim.events || []).map((e) => ({
        id: e.id,
        claimId: e.claimId,
        companyId: e.companyId,
        action: e.action,
        fromStatus: e.fromStatus,
        toStatus: e.toStatus,
        actorUserId: e.actorUserId,
        actorName: e.actorUser?.fullName,
        notes: e.notes,
        createdAt: formatIsoDateTime(e.createdAt),
      })),
      createdAt: formatIsoDateTime(claim.createdAt),
      updatedAt: formatIsoDateTime(claim.updatedAt),
    };
  }

  /**
   * Lists expense claims with filtering options
   */
  static async listClaims(
    actor: AuthUser,
    filters: {
      status?: ExpenseClaimStatus;
      employeeId?: string;
      departmentId?: string;
      startDate?: string;
      endDate?: string;
      search?: string;
      queue?: 'self' | 'manager' | 'accounts';
    }
  ): Promise<ExpenseClaimItem[]> {
    const where: any = { companyId: actor.companyId };

    // Resolve current employee
    const currentEmployee = await this.getEmployeeForUser(actor.companyId, actor.userId || actor.id);

    // Queue / role scoping with strict server-side authorization
    const andConditions: any[] = [];

    if (filters.queue === 'manager') {
      const canManagerApprove = await PermissionService.hasPermission(
        actor.companyId,
        actor.role,
        'EXPENSE',
        'APPROVE'
      );
      if (!canManagerApprove) {
        const err = new Error('You do not have permission to access the manager approval queue.');
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }

      where.status = 'SUBMITTED';
      if (actor.role === 'EMPLOYEE') {
        if (!currentEmployee) return [];
        where.managerId = currentEmployee.id;
      } else if (actor.role !== 'SUPER_ADMIN') {
        if (currentEmployee) {
          andConditions.push({
            OR: [{ managerId: currentEmployee.id }, { managerId: null }],
          });
        } else {
          where.managerId = null;
        }
      }
      if (filters.employeeId) {
        where.employeeId = filters.employeeId;
      }
    } else if (filters.queue === 'accounts') {
      const hasAccountingApprove = await PermissionService.hasPermission(
        actor.companyId,
        actor.role,
        'ACCOUNTING',
        'APPROVE'
      );
      if (!hasAccountingApprove) {
        const err = new Error('You do not have permission to access the Accounts & Payout queue.');
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }

      const isAdmin = this.isAdminRole(actor.role);
      const allowedAccountsQueueStatuses: ExpenseClaimStatus[] = isAdmin
        ? ['MANAGER_APPROVED', 'ACCOUNTS_APPROVED', 'CREDITED_TO_LEDGER', 'PAID']
        : ['ACCOUNTS_APPROVED', 'PAID'];

      where.status =
        filters.status && allowedAccountsQueueStatuses.includes(filters.status)
          ? filters.status
          : isAdmin
            ? { in: ['MANAGER_APPROVED', 'ACCOUNTS_APPROVED'] }
            : 'ACCOUNTS_APPROVED';
      if (filters.employeeId) {
        where.employeeId = filters.employeeId;
      }
    } else if (actor.role === 'EMPLOYEE' || filters.queue === 'self') {
      if (!currentEmployee) {
        return [];
      }
      // Strictly lock to actor's own employeeId; ignore any filters.employeeId parameter
      where.employeeId = currentEmployee.id;
      if (filters.status) {
        where.status = filters.status;
      }
    } else {
      if (filters.status) {
        where.status = filters.status;
      }
      if (filters.employeeId) {
        where.employeeId = filters.employeeId;
      }
    }

    if (filters.departmentId) {
      where.employee = { departmentId: filters.departmentId };
    }

    if (filters.startDate || filters.endDate) {
      where.originalExpenseDate = {};
      if (filters.startDate) {
        where.originalExpenseDate.gte = new Date(filters.startDate);
      }
      if (filters.endDate) {
        where.originalExpenseDate.lte = new Date(filters.endDate);
      }
    }

    if (filters.search) {
      andConditions.push({
        OR: [
          { claimNumber: { contains: filters.search, mode: 'insensitive' } },
          { title: { contains: filters.search, mode: 'insensitive' } },
          { employee: { fullName: { contains: filters.search, mode: 'insensitive' } } },
          { employee: { employeeCode: { contains: filters.search, mode: 'insensitive' } } },
        ],
      });
    }

    if (andConditions.length > 0) {
      where.AND = andConditions;
    }

    const claims = await prisma.expenseClaim.findMany({
      where,
      include: {
        lines: {
          include: { expenseLedger: true, attachment: true },
        },
        attachments: true,
        events: {
          include: { actorUser: { select: { fullName: true } } },
          orderBy: { createdAt: 'desc' },
          take: 3,
        },
        employee: {
          include: {
            department: true,
            ledger: { select: { id: true, code: true, name: true } },
          },
        },
        manager: true,
        payableLedger: true,
        journalEntry: true,
        paymentJournalEntry: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    return claims.map((claim) => ({
      id: claim.id,
      companyId: claim.companyId,
      claimNumber: claim.claimNumber,
      employeeId: claim.employeeId,
      employeeName: claim.employee.fullName,
      employeeCode: claim.employee.employeeCode,
      departmentName: claim.employee.department?.name,
      title: claim.title,
      description: claim.description,
      originalExpenseDate: formatIsoDate(claim.originalExpenseDate),
      currency: claim.currency,
      totalAmount: new Decimal(claim.totalAmount || 0).toNumber(),
      status: claim.status,
      managerId: claim.managerId,
      managerName: claim.manager?.fullName,
      managerApprovedAt: claim.managerApprovedAt ? formatIsoDateTime(claim.managerApprovedAt) : null,
      managerApprovedById: claim.managerApprovedById,
      accountsApprovedAt: claim.accountsApprovedAt ? formatIsoDateTime(claim.accountsApprovedAt) : null,
      accountsApprovedById: claim.accountsApprovedById,
      employeeLedgerId: (claim.employee as any)?.ledger?.id ?? (claim.employee as any)?.ledgerId ?? null,
      employeeLedgerCode: (claim.employee as any)?.ledger?.code ?? null,
      employeeLedgerName: (claim.employee as any)?.ledger?.name ?? null,
      payableLedgerId: claim.payableLedgerId,
      payableLedgerCode: (claim.payableLedger as any)?.code ?? null,
      payableLedgerName: claim.payableLedger?.name,
      isSettledViaEmployeeLedger: claim.status === 'CREDITED_TO_LEDGER',
      canRecordLegacyReimbursement: claim.status === 'ACCOUNTS_APPROVED',
      journalEntryId: claim.journalEntryId,
      journalVoucherNumber: claim.journalEntry?.voucherNumber,
      paidAt: claim.paidAt ? formatIsoDateTime(claim.paidAt) : null,
      paidById: claim.paidById,
      paymentJournalEntryId: claim.paymentJournalEntryId,
      paymentJournalVoucherNumber: claim.paymentJournalEntry?.voucherNumber,
      paymentReference: claim.paymentReference,
      paymentMethod: claim.paymentMethod,
      bankAccountId: claim.bankAccountId,
      rejectionReason: claim.rejectionReason,
      returnReason: claim.returnReason,
      lines: (claim.lines || []).map((l) => ({
        id: l.id,
        claimId: l.claimId,
        companyId: l.companyId,
        category: l.category,
        description: l.description,
        expenseDate: formatIsoDate(l.expenseDate),
        amount: new Decimal(l.amount || 0).toNumber(),
        merchant: l.merchant,
        expenseLedgerId: l.expenseLedgerId,
        expenseLedgerName: l.expenseLedger?.name,
        attachmentId: l.attachmentId,
        attachment: l.attachment
          ? {
              id: l.attachment.id,
              claimId: l.attachment.claimId,
              companyId: l.attachment.companyId,
              fileName: l.attachment.fileName,
              mimeType: l.attachment.mimeType,
              fileSizeBytes: l.attachment.fileSizeBytes,
              sha256Hash: l.attachment.sha256Hash,
              uploadedByUserId: l.attachment.uploadedByUserId,
              createdAt: formatIsoDateTime(l.attachment.createdAt),
            }
          : null,
        createdAt: formatIsoDateTime(l.createdAt),
        updatedAt: formatIsoDateTime(l.updatedAt),
      })),
      attachments: (claim.attachments || []).map((a) => ({
        id: a.id,
        claimId: a.claimId,
        companyId: a.companyId,
        fileName: a.fileName,
        mimeType: a.mimeType,
        fileSizeBytes: a.fileSizeBytes,
        sha256Hash: a.sha256Hash,
        uploadedByUserId: a.uploadedByUserId,
        createdAt: formatIsoDateTime(a.createdAt),
      })),
      events: (claim.events || []).map((e) => ({
        id: e.id,
        claimId: e.claimId,
        companyId: e.companyId,
        action: e.action,
        fromStatus: e.fromStatus,
        toStatus: e.toStatus,
        actorUserId: e.actorUserId,
        actorName: e.actorUser?.fullName,
        notes: e.notes,
        createdAt: formatIsoDateTime(e.createdAt),
      })),
      createdAt: formatIsoDateTime(claim.createdAt),
      updatedAt: formatIsoDateTime(claim.updatedAt),
    }));
  }

  /**
   * Aggregates reporting summaries by status, category, and department.
   * Batch 9 BR-8:
   * - Actual Spend includes ONLY: ACCOUNTS_APPROVED, CREDITED_TO_LEDGER, PAID.
   * - Pending Spend includes ONLY: SUBMITTED, MANAGER_APPROVED.
   * - DRAFT, REJECTED, and CANCELLED claims are excluded from Actual Spend and Pending Spend.
   * - Strictly scoped to actor's own claims when actor is an EMPLOYEE.
   */
  static async getSummaryReport(actor: AuthUser): Promise<ExpenseSummaryReport> {
    const where: any = { companyId: actor.companyId };

    if (actor.role === 'EMPLOYEE') {
      const currentEmployee = await this.getEmployeeForUser(actor.companyId, actor.userId || actor.id);
      if (!currentEmployee) {
        return {
          totalClaimsCount: 0,
          draftCount: 0,
          submittedCount: 0,
          managerApprovedCount: 0,
          accountsApprovedCount: 0,
          creditedToLedgerCount: 0,
          paidCount: 0,
          rejectedCount: 0,
          cancelledCount: 0,
          totalPendingAmount: 0,
          totalApprovedUnpaidAmount: 0,
          totalCreditedToLedgerAmount: 0,
          totalReimbursedAmount: 0,
          actualSpend: 0,
          pendingSpend: 0,
          actualSpendFormatted: '0.0000',
          pendingSpendFormatted: '0.0000',
          byCategory: [],
          byDepartment: [],
        };
      }
      where.employeeId = currentEmployee.id;
    }

    const claims = await prisma.expenseClaim.findMany({
      where,
      include: {
        lines: true,
        employee: { include: { department: true } },
      },
    });

    let draftCount = 0;
    let submittedCount = 0;
    let managerApprovedCount = 0;
    let accountsApprovedCount = 0;
    let creditedToLedgerCount = 0;
    let paidCount = 0;
    let rejectedCount = 0;
    let cancelledCount = 0;

    let totalPendingAmount = new Decimal(0);
    let totalApprovedUnpaidAmount = new Decimal(0);
    let totalCreditedToLedgerAmount = new Decimal(0);
    let totalReimbursedAmount = new Decimal(0);

    const categoryMap = new Map<
      ExpenseCategory,
      { actualAmount: Decimal; actualCount: number; pendingAmount: Decimal; pendingCount: number }
    >();
    const departmentMap = new Map<
      string,
      {
        departmentName: string;
        actualAmount: Decimal;
        actualCount: number;
        pendingAmount: Decimal;
        pendingCount: number;
      }
    >();

    for (const c of claims) {
      const amt = AccountingMath.from(c.totalAmount);
      let spendBucket: 'ACTUAL' | 'PENDING' | 'EXCLUDED' = 'EXCLUDED';

      switch (c.status) {
        case 'DRAFT':
          draftCount++;
          break;
        case 'SUBMITTED':
          submittedCount++;
          totalPendingAmount = totalPendingAmount.plus(amt);
          spendBucket = 'PENDING';
          break;
        case 'MANAGER_APPROVED':
          managerApprovedCount++;
          totalPendingAmount = totalPendingAmount.plus(amt);
          spendBucket = 'PENDING';
          break;
        case 'ACCOUNTS_APPROVED':
          accountsApprovedCount++;
          totalApprovedUnpaidAmount = totalApprovedUnpaidAmount.plus(amt);
          spendBucket = 'ACTUAL';
          break;
        case 'CREDITED_TO_LEDGER':
          creditedToLedgerCount++;
          totalCreditedToLedgerAmount = totalCreditedToLedgerAmount.plus(amt);
          spendBucket = 'ACTUAL';
          break;
        case 'PAID':
          paidCount++;
          totalReimbursedAmount = totalReimbursedAmount.plus(amt);
          spendBucket = 'ACTUAL';
          break;
        case 'REJECTED':
          rejectedCount++;
          break;
        case 'CANCELLED':
          cancelledCount++;
          break;
      }

      if (spendBucket === 'EXCLUDED') {
        continue;
      }

      // Department aggregation (strictly separated into Actual Spend vs Pending Spend)
      const deptId = c.employee?.departmentId || 'unassigned';
      const deptName = c.employee?.department?.name || 'Unassigned';
      const deptStat = departmentMap.get(deptId) || {
        departmentName: deptName,
        actualAmount: new Decimal(0),
        actualCount: 0,
        pendingAmount: new Decimal(0),
        pendingCount: 0,
      };
      if (spendBucket === 'ACTUAL') {
        deptStat.actualAmount = deptStat.actualAmount.plus(amt);
        deptStat.actualCount += 1;
      } else {
        deptStat.pendingAmount = deptStat.pendingAmount.plus(amt);
        deptStat.pendingCount += 1;
      }
      departmentMap.set(deptId, deptStat);

      // Category aggregation from lines (strictly separated into Actual Spend vs Pending Spend)
      for (const line of c.lines || []) {
        const lineAmt = AccountingMath.from(line.amount);
        const catStat = categoryMap.get(line.category) || {
          actualAmount: new Decimal(0),
          actualCount: 0,
          pendingAmount: new Decimal(0),
          pendingCount: 0,
        };
        if (spendBucket === 'ACTUAL') {
          catStat.actualAmount = catStat.actualAmount.plus(lineAmt);
          catStat.actualCount += 1;
        } else {
          catStat.pendingAmount = catStat.pendingAmount.plus(lineAmt);
          catStat.pendingCount += 1;
        }
        categoryMap.set(line.category, catStat);
      }
    }

    const actualSpendDec = totalApprovedUnpaidAmount
      .plus(totalCreditedToLedgerAmount)
      .plus(totalReimbursedAmount);
    const pendingSpendDec = totalPendingAmount;

    return {
      totalClaimsCount: claims.length,
      draftCount,
      submittedCount,
      managerApprovedCount,
      accountsApprovedCount,
      creditedToLedgerCount,
      paidCount,
      rejectedCount,
      cancelledCount,
      totalPendingAmount: Number(pendingSpendDec.toFixed(4)),
      totalApprovedUnpaidAmount: Number(totalApprovedUnpaidAmount.toFixed(4)),
      totalCreditedToLedgerAmount: Number(totalCreditedToLedgerAmount.toFixed(4)),
      totalReimbursedAmount: Number(totalReimbursedAmount.toFixed(4)),
      actualSpend: Number(actualSpendDec.toFixed(4)),
      pendingSpend: Number(pendingSpendDec.toFixed(4)),
      actualSpendFormatted: AccountingMath.format(actualSpendDec),
      pendingSpendFormatted: AccountingMath.format(pendingSpendDec),
      byCategory: Array.from(categoryMap.entries()).map(([cat, stat]) => ({
        category: cat,
        amount: Number(stat.actualAmount.toFixed(4)),
        count: stat.actualCount,
        actualAmount: Number(stat.actualAmount.toFixed(4)),
        actualCount: stat.actualCount,
        pendingAmount: Number(stat.pendingAmount.toFixed(4)),
        pendingCount: stat.pendingCount,
      })),
      byDepartment: Array.from(departmentMap.entries()).map(([deptId, stat]) => ({
        departmentId: deptId,
        departmentName: stat.departmentName,
        amount: Number(stat.actualAmount.toFixed(4)),
        count: stat.actualCount,
        actualAmount: Number(stat.actualAmount.toFixed(4)),
        actualCount: stat.actualCount,
        pendingAmount: Number(stat.pendingAmount.toFixed(4)),
        pendingCount: stat.pendingCount,
      })),
    };
  }
}
