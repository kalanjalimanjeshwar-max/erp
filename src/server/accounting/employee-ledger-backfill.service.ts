/**
 * Legacy Employee Main Ledger Backfill & Inventory Maintenance Service (Batch 2)
 *
 * Guarantees for existing/legacy employee records:
 * 1. Strictly company/tenant-scoped (requires explicit companyId).
 * 2. Read-only inventory and dry-run modes execute ZERO database writes.
 * 3. Deterministic employee ordering (createdAt ASC, id ASC) with bounded batches.
 * 4. Handles all four legacy states explicitly:
 *    - Case A: Already linked & consistent -> SKIPPED_ALREADY_LINKED
 *    - Case B: Repairable one-sided employee-owned ledger -> WOULD_REPAIR_LINK / REPAIRED_LINK
 *    - Case C: Missing Employee Main Ledger -> WOULD_CREATE / CREATED
 *    - Case D: Conflicting, cross-company, non-LIABILITY, shared control, or split-brain -> SKIPPED_ANOMALY
 * 5. Idempotent & repeatable: re-running creates zero duplicate ledgers.
 * 6. Non-destructive: NEVER modifies, deletes, or reassigns historical JournalEntry or JournalLine records.
 * 7. Transactional audit trail via AuditService.log(..., tx) inside each confirmed mutation.
 */

import { prisma } from '../db/client.js';
import { AuditService } from '../services/audit.service.js';
import {
  DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY,
  selectDefaultEmployeeLiabilityGroup,
} from '../services/company.service.js';
import { EmployeeService } from '../services/employee.service.js';
import {
  lockAccountingRowForUpdate,
  runWithPgTransactionRetry,
} from '../db/tx-safety.js';

export type EmployeeLedgerBackfillAction =
  | 'SKIPPED_ALREADY_LINKED'
  | 'WOULD_REPAIR_LINK'
  | 'REPAIRED_LINK'
  | 'WOULD_CREATE'
  | 'CREATED'
  | 'SKIPPED_ANOMALY'
  | 'ERROR';

export interface EmployeeLedgerBackfillItemResult {
  employeeId: string;
  employeeCode: string;
  fullName: string;
  action: EmployeeLedgerBackfillAction;
  ledgerId: string | null;
  ledgerCode: string | null;
  ledgerName: string | null;
  anomalyCode?: string;
  reason: string;
}

export interface EmployeeLedgerBackfillOptions {
  companyId: string;
  dryRun?: boolean;
  batchSize?: number;
  actorUserId?: string | null;
  correlationId?: string;
}

export interface EmployeeLedgerBackfillSummary {
  companyId: string;
  dryRun: boolean;
  batchSize: number;
  defaultGroupId: string | null;
  defaultGroupCode: string | null;
  defaultGroupName: string | null;
  defaultGroupSource:
    | 'EXPLICIT_SETTING'
    | 'DEFAULT_FALLBACK'
    | 'WOULD_INITIALIZE_DEFAULTS'
    | 'UNRESOLVED';
  configurationError: string | null;
  totalScanned: number;
  skippedAlreadyLinkedCount: number;
  wouldCreateCount: number;
  createdCount: number;
  wouldRepairLinkCount: number;
  repairedLinkCount: number;
  anomalyCount: number;
  errorCount: number;
  items: EmployeeLedgerBackfillItemResult[];
}

const SHARED_CONTROL_PAYABLE_LEDGER_NAME_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:accounts?\s+payable|trade\s+payables?|supplier\s+payables?|vendor\s+payables?|purchase\s+payables?)\b/i,
  /\b(?:employee\s+)?(?:expense\s+)?reimbursements?\s+payable\b/i,
  /\b(?:payroll|salaries|wages)\s+payables?\b/i,
  /^(?:company\s+|general\s+|accrued\s+|net\s+)?(?:payroll|salar(?:y|ies)|wages?)\s+payables?(?:\s+(?:control|account|ledger))?$/i,
  /\b(?:employee|payroll|staff)\s+payables?\s+control\b/i,
  /\b(?:tax(?:es)?|gst|vat|tds|tcs|igst|cgst|sgst|withholding|statutory|social\s+security|provident\s+fund|pf|esi|loan(?:s)?|borrowing(?:s)?|mortgage|deferred\s+revenue|unearned|customer\s+(?:deposit|advance)s?|security\s+deposit)\b/i,
];

function isSharedControlPayableLedgerName(name: string | null | undefined): boolean {
  if (!name) return false;
  const trimmed = name.trim();
  if (!trimmed) return false;
  return SHARED_CONTROL_PAYABLE_LEDGER_NAME_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function clampBatchSize(raw?: number): number {
  if (raw === undefined || raw === null || !Number.isFinite(raw)) {
    return 50;
  }
  const intVal = Math.floor(raw);
  if (intVal < 1) return 1;
  if (intVal > 200) return 200;
  return intVal;
}

export class EmployeeLedgerBackfillService {
  /**
   * Pure read-only inspection of a company's employee ledger group configuration.
   * Performs ZERO database writes (never initializes default COA groups during inventory/dry-run).
   */
  private static async inspectDefaultEmployeeGroupReadOnly(companyId: string): Promise<{
    groupId: string | null;
    groupCode: string | null;
    groupName: string | null;
    source:
      | 'EXPLICIT_SETTING'
      | 'DEFAULT_FALLBACK'
      | 'WOULD_INITIALIZE_DEFAULTS'
      | 'UNRESOLVED';
    configurationError: string | null;
  }> {
    const setting =
      typeof prisma.companySetting?.findUnique === 'function'
        ? await prisma.companySetting.findUnique({
            where: {
              companyId_key: {
                companyId,
                key: DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY,
              },
            },
            select: { value: true },
          })
        : null;

    const configuredGroupId = setting?.value ? String(setting.value).trim() : null;

    if (configuredGroupId) {
      const configuredGroup =
        typeof prisma.accountGroup?.findFirst === 'function'
          ? await prisma.accountGroup.findFirst({
              where: { id: configuredGroupId, companyId },
              select: { id: true, companyId: true, code: true, name: true, rootType: true },
            })
          : null;

      if (!configuredGroup || configuredGroup.companyId !== companyId) {
        return {
          groupId: null,
          groupCode: null,
          groupName: null,
          source: 'UNRESOLVED',
          configurationError: `Configured DEFAULT_EMPLOYEE_LEDGER_GROUP_ID (${configuredGroupId}) was not found in company ${companyId}.`,
        };
      }
      if (configuredGroup.rootType !== 'LIABILITY') {
        return {
          groupId: null,
          groupCode: null,
          groupName: null,
          source: 'UNRESOLVED',
          configurationError: `Configured DEFAULT_EMPLOYEE_LEDGER_GROUP_ID "${configuredGroup.name}" has rootType ${configuredGroup.rootType}, but must be LIABILITY.`,
        };
      }

      return {
        groupId: configuredGroup.id,
        groupCode: configuredGroup.code,
        groupName: configuredGroup.name,
        source: 'EXPLICIT_SETTING',
        configurationError: null,
      };
    }

    const totalGroups =
      typeof prisma.accountGroup?.count === 'function'
        ? await prisma.accountGroup.count({ where: { companyId } })
        : -1;

    if (totalGroups === 0) {
      return {
        groupId: null,
        groupCode: '2100',
        groupName: 'Employees & Payroll',
        source: 'WOULD_INITIALIZE_DEFAULTS',
        configurationError: null,
      };
    }

    const liabilityGroups =
      typeof prisma.accountGroup?.findMany === 'function'
        ? await prisma.accountGroup.findMany({
            where: { companyId, rootType: 'LIABILITY' },
            orderBy: [{ code: 'asc' }, { name: 'asc' }],
          })
        : [];

    const fallback = selectDefaultEmployeeLiabilityGroup(liabilityGroups || [], companyId);
    if (!fallback) {
      return {
        groupId: null,
        groupCode: null,
        groupName: null,
        source: 'UNRESOLVED',
        configurationError:
          'No eligible Employee/Payroll LIABILITY Account Group was found for this company.',
      };
    }

    return {
      groupId: fallback.id,
      groupCode: fallback.code,
      groupName: fallback.name,
      source: 'DEFAULT_FALLBACK',
      configurationError: null,
    };
  }

  /**
   * Loads the company's configured PAYROLL_PAYABLE_LEDGER_ID (if any) so shared
   * payroll payable control ledgers are never assigned or treated as valid employee subledgers.
   */
  private static async loadConfiguredPayrollPayableLedgerId(
    client: any,
    companyId: string
  ): Promise<string | null> {
    if (typeof client?.companySetting?.findUnique === 'function') {
      const setting = await client.companySetting.findUnique({
        where: {
          companyId_key: {
            companyId,
            key: 'PAYROLL_PAYABLE_LEDGER_ID',
          },
        },
        select: { value: true },
      });
      return setting?.value ? String(setting.value).trim() : null;
    }
    return null;
  }

  /**
   * Checks whether a candidate ledger is referenced by any OTHER employee in the same company
   * (via Employee.ledgerId, active ExpenseClaim, or non-cancelled Payslip).
   */
  private static async findOtherEmployeeReference(
    client: any,
    companyId: string,
    employeeId: string,
    ledgerId: string
  ): Promise<string | null> {
    if (typeof client?.employee?.findFirst === 'function') {
      const otherEmp = await client.employee.findFirst({
        where: {
          companyId,
          ledgerId,
          id: { not: employeeId },
        },
        select: { id: true, employeeCode: true },
      });
      if (otherEmp) {
        return `Referenced by another employee's ledgerId (${otherEmp.employeeCode || otherEmp.id})`;
      }
    }

    if (typeof client?.expenseClaim?.findFirst === 'function') {
      const otherClaim = await client.expenseClaim.findFirst({
        where: {
          companyId,
          payableLedgerId: ledgerId,
          employeeId: { not: employeeId },
          status: { notIn: ['REJECTED', 'CANCELLED'] },
        },
        select: { id: true, claimNumber: true },
      });
      if (otherClaim) {
        return `Referenced by another employee's expense claim (${otherClaim.claimNumber || otherClaim.id})`;
      }
    }

    if (typeof client?.payslip?.findFirst === 'function') {
      const otherPayslip = await client.payslip.findFirst({
        where: {
          companyId,
          ledgerId,
          employeeId: { not: employeeId },
          status: { not: 'CANCELLED' },
        },
        select: { id: true },
      });
      if (otherPayslip) {
        return `Referenced by another employee's payslip (${otherPayslip.id})`;
      }
    }

    return null;
  }

  /**
   * Evaluates an employee's current ledger relationship against all Batch 2 invariants
   * using a read-only client (or transaction client under lock).
   */
  private static async classifyEmployeeState(
    client: any,
    companyId: string,
    employee: {
      id: string;
      companyId: string;
      employeeCode: string;
      fullName: string;
      status?: string | null;
      ledgerId: string | null;
      ledger?: any | null;
    },
    configuredPayrollPayableLedgerId: string | null
  ): Promise<
    | {
        caseType: 'A_CONSISTENT';
        ledger: any;
      }
    | {
        caseType: 'B_REPAIRABLE_ONE_SIDED';
        ledger: any;
      }
    | {
        caseType: 'C_MISSING';
        plannedCode: string;
        plannedName: string;
      }
    | {
        caseType: 'D_ANOMALY';
        anomalyCode: string;
        reason: string;
        ledgerId: string | null;
        ledgerCode: string | null;
        ledgerName: string | null;
      }
  > {
    if (employee.companyId !== companyId) {
      return {
        caseType: 'D_ANOMALY',
        anomalyCode: 'CROSS_COMPANY_EMPLOYEE',
        reason: 'Employee record belongs to a different company.',
        ledgerId: employee.ledgerId,
        ledgerCode: null,
        ledgerName: null,
      };
    }

    const ownedLedgers =
      typeof client?.accountLedger?.findMany === 'function'
        ? await client.accountLedger.findMany({
            where: {
              companyId,
              employeeId: employee.id,
            },
            include: {
              group: { select: { id: true, code: true, name: true, rootType: true } },
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          })
        : [];

    if (ownedLedgers.length > 1) {
      return {
        caseType: 'D_ANOMALY',
        anomalyCode: 'MULTIPLE_OWNED_LEDGERS',
        reason: `Employee owns ${ownedLedgers.length} ledgers (${ownedLedgers.map((l: any) => l.id).join(', ')}). Manual accounting review required.`,
        ledgerId: employee.ledgerId || ownedLedgers[0]?.id || null,
        ledgerCode: ownedLedgers[0]?.code ?? null,
        ledgerName: ownedLedgers[0]?.name ?? null,
      };
    }

    const validateLedgerIntegrity = async (
      ledger: any,
      requireMatchingEmployeeId: boolean
    ): Promise<{ ok: true } | { ok: false; anomalyCode: string; reason: string }> => {
      if (!ledger) {
        return {
          ok: false,
          anomalyCode: 'MISSING_LINKED_LEDGER',
          reason: 'Employee.ledgerId points to a ledger record that does not exist.',
        };
      }
      if (ledger.companyId !== companyId) {
        return {
          ok: false,
          anomalyCode: 'CROSS_COMPANY_LEDGER',
          reason: `Ledger "${ledger.name || ledger.id}" belongs to another company (${ledger.companyId}).`,
        };
      }
      if (!ledger.isActive) {
        return {
          ok: false,
          anomalyCode: 'INACTIVE_LEDGER',
          reason: `Ledger "${ledger.name}" is inactive.`,
        };
      }
      if (ledger.group?.rootType !== 'LIABILITY') {
        return {
          ok: false,
          anomalyCode: 'NON_LIABILITY_LEDGER',
          reason: `Ledger "${ledger.name}" belongs to rootType "${ledger.group?.rootType || 'UNKNOWN'}" instead of LIABILITY.`,
        };
      }
      if (ledger.paymentClassification !== 'EMPLOYEE_PAYABLE') {
        return {
          ok: false,
          anomalyCode: 'INVALID_PAYMENT_CLASSIFICATION',
          reason: `Ledger "${ledger.name}" has paymentClassification "${ledger.paymentClassification ?? 'NONE'}" instead of EMPLOYEE_PAYABLE.`,
        };
      }
      if (configuredPayrollPayableLedgerId && ledger.id === configuredPayrollPayableLedgerId) {
        return {
          ok: false,
          anomalyCode: 'SHARED_CONTROL_LEDGER',
          reason: `Ledger "${ledger.name}" is configured as PAYROLL_PAYABLE_LEDGER_ID and cannot be exclusively bound to an employee.`,
        };
      }
      if (isSharedControlPayableLedgerName(ledger.name)) {
        return {
          ok: false,
          anomalyCode: 'SHARED_CONTROL_LEDGER',
          reason: `Ledger "${ledger.name}" is a shared control payable ledger and cannot be bound exclusively to an employee.`,
        };
      }
      if (requireMatchingEmployeeId && ledger.employeeId !== employee.id) {
        return {
          ok: false,
          anomalyCode: 'SPLIT_BRAIN_LEDGER_OWNERSHIP',
          reason: `Employee.ledgerId points to ledger "${ledger.name}" whose AccountLedger.employeeId is "${ledger.employeeId ?? 'NULL'}" instead of "${employee.id}".`,
        };
      }
      if (ledger.employeeId && ledger.employeeId !== employee.id) {
        return {
          ok: false,
          anomalyCode: 'LEDGER_OWNED_BY_OTHER_EMPLOYEE',
          reason: `Ledger "${ledger.name}" is owned by another employee (${ledger.employeeId}).`,
        };
      }

      const otherRef = await this.findOtherEmployeeReference(
        client,
        companyId,
        employee.id,
        ledger.id
      );
      if (otherRef) {
        return {
          ok: false,
          anomalyCode: 'SHARED_WITH_OTHER_EMPLOYEES',
          reason: `Ledger "${ledger.name}" cannot be bound exclusively: ${otherRef}.`,
        };
      }

      return { ok: true };
    };

    // Employee already has ledgerId set
    if (employee.ledgerId) {
      let linkedLedger = employee.ledger ?? null;
      if (!linkedLedger && typeof client?.accountLedger?.findUnique === 'function') {
        linkedLedger = await client.accountLedger.findUnique({
          where: { id: employee.ledgerId },
          include: {
            group: { select: { id: true, code: true, name: true, rootType: true } },
          },
        });
      }

      // Detect split-brain where employee owns a different AccountLedger than employee.ledgerId
      if (ownedLedgers.length === 1 && ownedLedgers[0].id !== employee.ledgerId) {
        return {
          caseType: 'D_ANOMALY',
          anomalyCode: 'SPLIT_BRAIN_LINK',
          reason: `Employee.ledgerId (${employee.ledgerId}) differs from AccountLedger.employeeId ledger (${ownedLedgers[0].id}).`,
          ledgerId: employee.ledgerId,
          ledgerCode: linkedLedger?.code ?? null,
          ledgerName: linkedLedger?.name ?? null,
        };
      }

      const check = await validateLedgerIntegrity(linkedLedger, true);
      if ('anomalyCode' in check) {
        return {
          caseType: 'D_ANOMALY',
          anomalyCode: check.anomalyCode,
          reason: check.reason,
          ledgerId: employee.ledgerId,
          ledgerCode: linkedLedger?.code ?? null,
          ledgerName: linkedLedger?.name ?? null,
        };
      }

      return {
        caseType: 'A_CONSISTENT',
        ledger: linkedLedger,
      };
    }

    // Phase 5C FIND-06: EXITED employees are permanently immutable historical records.
    // Preserve already-consistent historical links (Case A above), but NEVER repair one-sided
    // links or provision/link new Employee Main Ledgers for EXITED employees.
    if (employee.status === 'EXITED') {
      const candidate = ownedLedgers.length === 1 ? ownedLedgers[0] : null;
      return {
        caseType: 'D_ANOMALY',
        anomalyCode: 'EMPLOYEE_EXITED_IMMUTABLE',
        reason: `Employee '${employee.employeeCode}' has status EXITED and is immutable. Skipping ledger provisioning or link repair without altering accounting history.`,
        ledgerId: candidate?.id ?? null,
        ledgerCode: candidate?.code ?? null,
        ledgerName: candidate?.name ?? null,
      };
    }

    // Employee.ledgerId is null, check for one-sided owned ledger (Case B)
    if (ownedLedgers.length === 1) {
      const candidate = ownedLedgers[0];
      const check = await validateLedgerIntegrity(candidate, true);
      if ('anomalyCode' in check) {
        return {
          caseType: 'D_ANOMALY',
          anomalyCode: check.anomalyCode,
          reason: `One-sided employee ledger failed validation: ${check.reason}`,
          ledgerId: candidate.id,
          ledgerCode: candidate.code ?? null,
          ledgerName: candidate.name ?? null,
        };
      }

      return {
        caseType: 'B_REPAIRABLE_ONE_SIDED',
        ledger: candidate,
      };
    }

    // Both Employee.ledgerId and AccountLedger.employeeId linkage are absent (Case C candidate)
    const plannedCode = `EMP-${employee.employeeCode}`;
    const plannedName = `${employee.fullName} (${employee.employeeCode})`;

    if (plannedCode.length > 32) {
      return {
        caseType: 'D_ANOMALY',
        anomalyCode: 'EMPLOYEE_LEDGER_CODE_TOO_LONG',
        reason: `Planned ledger code "${plannedCode}" exceeds 32-character limit.`,
        ledgerId: null,
        ledgerCode: plannedCode,
        ledgerName: plannedName,
      };
    }
    if (plannedName.length > 128) {
      return {
        caseType: 'D_ANOMALY',
        anomalyCode: 'EMPLOYEE_LEDGER_NAME_TOO_LONG',
        reason: `Planned ledger name exceeds 128-character limit.`,
        ledgerId: null,
        ledgerCode: plannedCode,
        ledgerName: plannedName,
      };
    }

    // Check for conflicting unrelated ledger with the same code or name (FAIL CLOSED)
    const colliding =
      typeof client?.accountLedger?.findFirst === 'function'
        ? await client.accountLedger.findFirst({
            where: {
              companyId,
              OR: [{ code: plannedCode }, { name: plannedName }],
            },
            select: { id: true, code: true, name: true, employeeId: true },
          })
        : null;

    if (colliding) {
      const isCodeCollision =
        colliding.code && String(colliding.code).toUpperCase() === plannedCode.toUpperCase();
      return {
        caseType: 'D_ANOMALY',
        anomalyCode: isCodeCollision
          ? 'EMPLOYEE_LEDGER_CODE_CONFLICT'
          : 'EMPLOYEE_LEDGER_NAME_CONFLICT',
        reason: isCodeCollision
          ? `Unrelated ledger "${colliding.name}" (${colliding.id}) already uses code "${plannedCode}".`
          : `Unrelated ledger (${colliding.id}) already uses name "${plannedName}".`,
        ledgerId: colliding.id,
        ledgerCode: colliding.code ?? null,
        ledgerName: colliding.name ?? null,
      };
    }

    return {
      caseType: 'C_MISSING',
      plannedCode,
      plannedName,
    };
  }

  /**
   * Pure read-only inventory of all employees in a company (zero DB writes).
   */
  static async inspectCompanyEmployees(options: {
    companyId: string;
    batchSize?: number;
  }): Promise<EmployeeLedgerBackfillSummary> {
    return this.backfillCompanyEmployeeLedgers({
      companyId: options.companyId,
      dryRun: true,
      batchSize: options.batchSize,
    });
  }

  /**
   * Executes company-scoped Employee Main Ledger backfill.
   * Defaults to `dryRun: true` (ZERO database writes).
   * Writes occur ONLY when `dryRun: false` is explicitly supplied.
   */
  static async backfillCompanyEmployeeLedgers(
    options: EmployeeLedgerBackfillOptions
  ): Promise<EmployeeLedgerBackfillSummary> {
    const companyId = typeof options?.companyId === 'string' ? options.companyId.trim() : '';
    if (!companyId) {
      const err = new Error('companyId is required for employee ledger backfill.');
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'COMPANY_ID_REQUIRED';
      throw err;
    }

    const dryRun = options.dryRun !== false;
    const batchSize = clampBatchSize(options.batchSize);
    const correlationId =
      options.correlationId || `emp-ledger-backfill-${Date.now()}`;
    const actorUserId = options.actorUserId ?? null;

    // Confirm target company exists
    if (typeof prisma.company?.findUnique === 'function') {
      const company = await prisma.company.findUnique({
        where: { id: companyId },
        select: { id: true, code: true, name: true },
      });
      if (!company) {
        const err = new Error(`Company '${companyId}' not found.`);
        (err as { statusCode?: number; code?: string }).statusCode = 404;
        (err as { statusCode?: number; code?: string }).code = 'COMPANY_NOT_FOUND';
        throw err;
      }
    }

    const groupPreview = await this.inspectDefaultEmployeeGroupReadOnly(companyId);
    const configuredPayrollPayableLedgerId = await this.loadConfiguredPayrollPayableLedgerId(
      prisma,
      companyId
    );

    const summary: EmployeeLedgerBackfillSummary = {
      companyId,
      dryRun,
      batchSize,
      defaultGroupId: groupPreview.groupId,
      defaultGroupCode: groupPreview.groupCode,
      defaultGroupName: groupPreview.groupName,
      defaultGroupSource: groupPreview.source,
      configurationError: groupPreview.configurationError,
      totalScanned: 0,
      skippedAlreadyLinkedCount: 0,
      wouldCreateCount: 0,
      createdCount: 0,
      wouldRepairLinkCount: 0,
      repairedLinkCount: 0,
      anomalyCount: 0,
      errorCount: 0,
      items: [],
    };

    // Deterministic batched keyset scan ordered by (createdAt ASC, id ASC)
    // Immune to concurrent deletions shifting offset boundaries and handles equal timestamps safely.
    let cursor: { createdAt: Date; id: string } | null = null;
    let hasMore = true;

    while (hasMore) {
      const whereClause: any = cursor
        ? {
            companyId,
            OR: [
              { createdAt: { gt: cursor.createdAt } },
              {
                createdAt: cursor.createdAt,
                id: { gt: cursor.id },
              },
            ],
          }
        : { companyId };

      const batch = await prisma.employee.findMany({
        where: whereClause,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: batchSize,
        include: {
          ledger: {
            include: {
              group: { select: { id: true, code: true, name: true, rootType: true } },
            },
          },
        },
      });

      if (!Array.isArray(batch) || batch.length === 0) {
        break;
      }

      for (const employee of batch) {
        summary.totalScanned += 1;

        try {
          const classification = await this.classifyEmployeeState(
            prisma,
            companyId,
            employee,
            configuredPayrollPayableLedgerId
          );

          if (classification.caseType === 'A_CONSISTENT') {
            summary.skippedAlreadyLinkedCount += 1;
            summary.items.push({
              employeeId: employee.id,
              employeeCode: employee.employeeCode,
              fullName: employee.fullName,
              action: 'SKIPPED_ALREADY_LINKED',
              ledgerId: classification.ledger.id,
              ledgerCode: classification.ledger.code ?? null,
              ledgerName: classification.ledger.name ?? null,
              reason: 'Employee already has a consistent LIABILITY / EMPLOYEE_PAYABLE Main Ledger.',
            });
            continue;
          }

          if (classification.caseType === 'D_ANOMALY') {
            summary.anomalyCount += 1;
            summary.items.push({
              employeeId: employee.id,
              employeeCode: employee.employeeCode,
              fullName: employee.fullName,
              action: 'SKIPPED_ANOMALY',
              ledgerId: classification.ledgerId,
              ledgerCode: classification.ledgerCode,
              ledgerName: classification.ledgerName,
              anomalyCode: classification.anomalyCode,
              reason: classification.reason,
            });
            continue;
          }

          if (classification.caseType === 'B_REPAIRABLE_ONE_SIDED') {
            if (dryRun) {
              summary.wouldRepairLinkCount += 1;
              summary.items.push({
                employeeId: employee.id,
                employeeCode: employee.employeeCode,
                fullName: employee.fullName,
                action: 'WOULD_REPAIR_LINK',
                ledgerId: classification.ledger.id,
                ledgerCode: classification.ledger.code ?? null,
                ledgerName: classification.ledger.name ?? null,
                reason:
                  'Valid employee-owned LIABILITY / EMPLOYEE_PAYABLE ledger exists with Employee.ledgerId = null; would repair link.',
              });
              continue;
            }

            // Confirmed execution: repair one-sided link atomically under canonical locks
            const repairOutcome = await runWithPgTransactionRetry(() =>
              prisma.$transaction(async (tx: any) => {
                await lockAccountingRowForUpdate(tx, 'Employee', companyId, employee.id);

                const freshEmp = await tx.employee.findUnique({
                  where: { id: employee.id },
                  include: {
                    ledger: {
                      include: {
                        group: { select: { id: true, code: true, name: true, rootType: true } },
                      },
                    },
                  },
                });
                if (!freshEmp || freshEmp.companyId !== companyId) {
                  return {
                    action: 'SKIPPED_ANOMALY' as const,
                    anomalyCode: 'EMPLOYEE_NOT_FOUND_OR_CROSS_TENANT',
                    ledgerId: null,
                    ledgerCode: null,
                    ledgerName: null,
                    reason: 'Employee disappeared or belongs to another company.',
                  };
                }

                if (freshEmp.status === 'EXITED') {
                  return {
                    action: 'SKIPPED_ANOMALY' as const,
                    anomalyCode: 'EMPLOYEE_EXITED_IMMUTABLE',
                    ledgerId: freshEmp.ledgerId ?? null,
                    ledgerCode: null,
                    ledgerName: null,
                    reason: `Employee '${freshEmp.employeeCode}' has status EXITED and is immutable. Skipping one-sided ledger link repair.`,
                  };
                }

                const txPayrollLedgerId = await this.loadConfiguredPayrollPayableLedgerId(
                  tx,
                  companyId
                );
                const rechecked = await this.classifyEmployeeState(
                  tx,
                  companyId,
                  freshEmp,
                  txPayrollLedgerId
                );

                if (rechecked.caseType === 'A_CONSISTENT') {
                  return {
                    action: 'SKIPPED_ALREADY_LINKED' as const,
                    ledgerId: rechecked.ledger.id,
                    ledgerCode: rechecked.ledger.code ?? null,
                    ledgerName: rechecked.ledger.name ?? null,
                    reason: 'Employee was already consistently linked when rechecked under lock.',
                  };
                }
                if (rechecked.caseType !== 'B_REPAIRABLE_ONE_SIDED') {
                  return {
                    action: 'SKIPPED_ANOMALY' as const,
                    anomalyCode:
                      rechecked.caseType === 'D_ANOMALY'
                        ? rechecked.anomalyCode
                        : 'STATE_CHANGED_UNDER_LOCK',
                    ledgerId: rechecked.caseType === 'D_ANOMALY' ? rechecked.ledgerId : null,
                    ledgerCode: rechecked.caseType === 'D_ANOMALY' ? rechecked.ledgerCode : null,
                    ledgerName: rechecked.caseType === 'D_ANOMALY' ? rechecked.ledgerName : null,
                    reason:
                      rechecked.caseType === 'D_ANOMALY'
                        ? rechecked.reason
                        : 'Employee ledger state changed concurrently before repair.',
                  };
                }

                const targetLedger = rechecked.ledger;
                await lockAccountingRowForUpdate(tx, 'AccountLedger', companyId, targetLedger.id);

                // Re-verify under AccountLedger FOR UPDATE lock
                const otherRefUnderLock = await this.findOtherEmployeeReference(
                  tx,
                  companyId,
                  freshEmp.id,
                  targetLedger.id
                );
                if (otherRefUnderLock) {
                  return {
                    action: 'SKIPPED_ANOMALY' as const,
                    anomalyCode: 'SHARED_WITH_OTHER_EMPLOYEES',
                    ledgerId: targetLedger.id,
                    ledgerCode: targetLedger.code ?? null,
                    ledgerName: targetLedger.name ?? null,
                    reason: otherRefUnderLock,
                  };
                }

                if (typeof tx?.employee?.updateMany === 'function') {
                  const updated = await tx.employee.updateMany({
                    where: {
                      id: freshEmp.id,
                      companyId,
                      ledgerId: null,
                    },
                    data: { ledgerId: targetLedger.id },
                  });
                  if (updated.count !== 1) {
                    return {
                      action: 'SKIPPED_ANOMALY' as const,
                      anomalyCode: 'CONCURRENT_LINK_CONFLICT',
                      ledgerId: targetLedger.id,
                      ledgerCode: targetLedger.code ?? null,
                      ledgerName: targetLedger.name ?? null,
                      reason: 'Employee row was modified concurrently during link repair.',
                    };
                  }
                } else {
                  await tx.employee.update({
                    where: { id: freshEmp.id },
                    data: { ledgerId: targetLedger.id },
                  });
                }

                await AuditService.log(
                  {
                    companyId,
                    userId: actorUserId,
                    action: 'EMPLOYEE_MAIN_LEDGER_BACKFILLED',
                    entity: 'Employee',
                    entityId: freshEmp.id,
                    severity: 'INFO',
                    correlationId,
                    details: {
                      operation: 'BACKFILL_REPAIR_ONE_SIDED_LINK',
                      employeeId: freshEmp.id,
                      employeeCode: freshEmp.employeeCode,
                      fullName: freshEmp.fullName,
                      ledgerId: targetLedger.id,
                      ledgerCode: targetLedger.code ?? null,
                      ledgerName: targetLedger.name ?? null,
                      ledgerGroupId: targetLedger.groupId ?? targetLedger.group?.id ?? null,
                      ledgerGroupName: targetLedger.group?.name ?? null,
                      rootType: targetLedger.group?.rootType ?? 'LIABILITY',
                      paymentClassification: targetLedger.paymentClassification ?? 'EMPLOYEE_PAYABLE',
                    },
                  },
                  tx
                );

                return {
                  action: 'REPAIRED_LINK' as const,
                  ledgerId: targetLedger.id,
                  ledgerCode: targetLedger.code ?? null,
                  ledgerName: targetLedger.name ?? null,
                  reason: 'Repaired missing Employee.ledgerId pointer to existing valid employee-owned ledger.',
                };
              })
            );

            if (repairOutcome.action === 'REPAIRED_LINK') {
              summary.repairedLinkCount += 1;
            } else if (repairOutcome.action === 'SKIPPED_ALREADY_LINKED') {
              summary.skippedAlreadyLinkedCount += 1;
            } else {
              summary.anomalyCount += 1;
            }

            summary.items.push({
              employeeId: employee.id,
              employeeCode: employee.employeeCode,
              fullName: employee.fullName,
              ...repairOutcome,
            });
            continue;
          }

          // Case C: Missing Ledger
          if (groupPreview.configurationError) {
            summary.anomalyCount += 1;
            summary.items.push({
              employeeId: employee.id,
              employeeCode: employee.employeeCode,
              fullName: employee.fullName,
              action: 'SKIPPED_ANOMALY',
              ledgerId: null,
              ledgerCode: classification.plannedCode,
              ledgerName: classification.plannedName,
              anomalyCode: 'INVALID_DEFAULT_EMPLOYEE_LEDGER_GROUP',
              reason: groupPreview.configurationError,
            });
            continue;
          }

          if (dryRun) {
            summary.wouldCreateCount += 1;
            summary.items.push({
              employeeId: employee.id,
              employeeCode: employee.employeeCode,
              fullName: employee.fullName,
              action: 'WOULD_CREATE',
              ledgerId: null,
              ledgerCode: classification.plannedCode,
              ledgerName: classification.plannedName,
              reason: `Would create Employee Main Ledger (${classification.plannedCode}) under ${groupPreview.groupCode || ''} ${groupPreview.groupName || 'Default Employee Liability Group'}.`,
            });
            continue;
          }

          // Confirmed execution: create exactly one valid Employee Main Ledger atomically
          const createOutcome = await runWithPgTransactionRetry(() =>
            prisma.$transaction(async (tx: any) => {
              await lockAccountingRowForUpdate(tx, 'Employee', companyId, employee.id);

              const freshEmp = await tx.employee.findUnique({
                where: { id: employee.id },
                include: {
                  ledger: {
                    include: {
                      group: { select: { id: true, code: true, name: true, rootType: true } },
                    },
                  },
                },
              });

              if (!freshEmp || freshEmp.companyId !== companyId) {
                return {
                  action: 'SKIPPED_ANOMALY' as const,
                  anomalyCode: 'EMPLOYEE_NOT_FOUND_OR_CROSS_TENANT',
                  ledgerId: null,
                  ledgerCode: null,
                  ledgerName: null,
                  reason: 'Employee disappeared or belongs to another company.',
                };
              }

              if (freshEmp.status === 'EXITED') {
                return {
                  action: 'SKIPPED_ANOMALY' as const,
                  anomalyCode: 'EMPLOYEE_EXITED_IMMUTABLE',
                  ledgerId: freshEmp.ledgerId ?? null,
                  ledgerCode: null,
                  ledgerName: null,
                  reason: `Employee '${freshEmp.employeeCode}' has status EXITED and is immutable. Skipping ledger creation.`,
                };
              }

              // Re-check under lock for strict idempotency
              const txPayrollLedgerId = await this.loadConfiguredPayrollPayableLedgerId(
                tx,
                companyId
              );
              const rechecked = await this.classifyEmployeeState(
                tx,
                companyId,
                freshEmp,
                txPayrollLedgerId
              );

              if (rechecked.caseType === 'A_CONSISTENT') {
                return {
                  action: 'SKIPPED_ALREADY_LINKED' as const,
                  ledgerId: rechecked.ledger.id,
                  ledgerCode: rechecked.ledger.code ?? null,
                  ledgerName: rechecked.ledger.name ?? null,
                  reason: 'Employee was already consistently linked when rechecked under lock.',
                };
              }

              if (rechecked.caseType === 'D_ANOMALY') {
                return {
                  action: 'SKIPPED_ANOMALY' as const,
                  anomalyCode: rechecked.anomalyCode,
                  ledgerId: rechecked.ledgerId,
                  ledgerCode: rechecked.ledgerCode,
                  ledgerName: rechecked.ledgerName,
                  reason: rechecked.reason,
                };
              }

              const provisioned = await EmployeeService.provisionEmployeeMainLedgerTx(tx, {
                companyId,
                employee: {
                  id: freshEmp.id,
                  employeeCode: freshEmp.employeeCode,
                  fullName: freshEmp.fullName,
                  ledgerId: freshEmp.ledgerId ?? null,
                },
                actorUserId,
                correlationId,
                operation: 'BACKFILL',
              });

              const resolvedGroup =
                provisioned.groupSource !== 'EXISTING_LEDGER' && provisioned.group?.id
                  ? {
                      id: provisioned.group.id,
                      code: provisioned.group.code,
                      name: provisioned.group.name,
                      source:
                        provisioned.groupSource === 'EXPLICIT_SETTING'
                          ? ('EXPLICIT_SETTING' as const)
                          : ('DEFAULT_FALLBACK' as const),
                    }
                  : null;

              await AuditService.log(
                {
                  companyId,
                  userId: actorUserId,
                  action: 'EMPLOYEE_MAIN_LEDGER_BACKFILLED',
                  entity: 'AccountLedger',
                  entityId: provisioned.ledger.id,
                  severity: 'INFO',
                  correlationId,
                  details: {
                    operation: provisioned.createdLedger
                      ? 'BACKFILL_CREATE_MAIN_LEDGER'
                      : 'BACKFILL_REPAIR_ONE_SIDED_LINK',
                    employeeId: freshEmp.id,
                    employeeCode: freshEmp.employeeCode,
                    fullName: freshEmp.fullName,
                    ledgerId: provisioned.ledger.id,
                    ledgerCode: provisioned.ledger.code,
                    ledgerName: provisioned.ledger.name,
                    ledgerGroupId: provisioned.group.id,
                    ledgerGroupCode: provisioned.group.code,
                    ledgerGroupName: provisioned.group.name,
                    ledgerGroupSource: provisioned.groupSource,
                    rootType: provisioned.group.rootType,
                    paymentClassification: 'EMPLOYEE_PAYABLE',
                    openingBalance: '0.0000',
                    openingBalanceType: provisioned.ledger.openingBalanceType,
                  },
                },
                tx
              );

              return {
                action: provisioned.createdLedger
                  ? ('CREATED' as const)
                  : ('REPAIRED_LINK' as const),
                ledgerId: provisioned.ledger.id,
                ledgerCode: provisioned.ledger.code ?? null,
                ledgerName: provisioned.ledger.name ?? null,
                reason: provisioned.createdLedger
                  ? 'Created Employee Main Ledger (LIABILITY / EMPLOYEE_PAYABLE / 0.0000) and bound Employee.ledgerId.'
                  : 'Bound existing valid employee-owned ledger to Employee.ledgerId.',
                resolvedGroup,
              };
            })
          );

          // Apply resolved default-group metadata ONLY after the transaction has committed (M-5)
          if (
            !summary.defaultGroupId &&
            'resolvedGroup' in createOutcome &&
            createOutcome.resolvedGroup
          ) {
            summary.defaultGroupId = createOutcome.resolvedGroup.id;
            summary.defaultGroupCode = createOutcome.resolvedGroup.code;
            summary.defaultGroupName = createOutcome.resolvedGroup.name;
            summary.defaultGroupSource = createOutcome.resolvedGroup.source;
          }

          if (createOutcome.action === 'CREATED') {
            summary.createdCount += 1;
          } else if (createOutcome.action === 'REPAIRED_LINK') {
            summary.repairedLinkCount += 1;
          } else if (createOutcome.action === 'SKIPPED_ALREADY_LINKED') {
            summary.skippedAlreadyLinkedCount += 1;
          } else {
            summary.anomalyCount += 1;
          }

          const { resolvedGroup: _committedGroup, ...itemOutcome } =
            createOutcome as typeof createOutcome & { resolvedGroup?: unknown };
          void _committedGroup;

          summary.items.push({
            employeeId: employee.id,
            employeeCode: employee.employeeCode,
            fullName: employee.fullName,
            ...itemOutcome,
          });
        } catch (err: any) {
          summary.errorCount += 1;
          summary.items.push({
            employeeId: employee.id,
            employeeCode: employee.employeeCode,
            fullName: employee.fullName,
            action: 'ERROR',
            ledgerId: employee.ledgerId ?? null,
            ledgerCode: null,
            ledgerName: null,
            anomalyCode: err?.code || 'BACKFILL_ERROR',
            reason: err?.message || 'Unexpected error during employee ledger backfill.',
          });
        }
      }

      const lastEmployee = batch[batch.length - 1];
      cursor = {
        createdAt:
          lastEmployee.createdAt instanceof Date
            ? lastEmployee.createdAt
            : new Date(lastEmployee.createdAt),
        id: lastEmployee.id,
      };
      if (batch.length < batchSize) {
        hasMore = false;
      }
    }

    return summary;
  }
}
