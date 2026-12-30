/**
 * CoreERP Phase 5C: Central Attendance & Employment-Window Eligibility Policy
 *
 * Single authoritative evaluator governing attendance creation, manual editing,
 * biometric punch reconciliation, auto-checkout, and leave operations across
 * active, inactive, exited, and rehired employment lifecycles.
 *
 * Enforces all approved Phase 5C business rules:
 * 1. Once an employee becomes EXITED, immediately block all new ordinary
 *    attendance creation and editing (HTTP 409 `EMPLOYEE_EXITED_IMMUTABLE`).
 * 2. No normal manual attendance corrections for EXITED employees, including
 *    historical records.
 * 3. Delayed biometric punches may be reconciled ONLY when the original punch
 *    event belongs to a valid employment date on or before `lastWorkingDate`
 *    (and on or after `dateOfJoining`), occurred on or before resignation
 *    approval (`approvedAt` when recorded), and attaches exclusively to the
 *    correct historical Employee ID.
 * 4. A night shift beginning on `lastWorkingDate` may have its legitimate
 *    overnight checkout accepted using the existing night-shift `workDate`
 *    attribution rules.
 * 5. Auto-checkout may close an already valid open attendance interval on or
 *    before `lastWorkingDate`, even if resignation was subsequently approved,
 *    and must never create attendance outside the valid employment window.
 * 6. Physical terminal punches received after resignation are persisted as
 *    `RawPunchLog` with deterministic `IGNORED` status and structured reason
 *    code `[POST_RESIGNATION_PUNCH_IGNORED]`.
 * 7. Rehire isolation: reused terminal enrollment IDs must never match punches
 *    predating the new employment's `dateOfJoining`, `rehireApprovedAt` /
 *    mapping effective timestamp, or prior deactivated slot timestamp.
 */

import {
  EMPLOYEE_EXITED_IMMUTABLE_CODE,
  PolicyError,
  createExitedEmployeeImmutableError,
} from './exited-employee.policy.js';

export type AttendanceOperationType =
  | 'MANUAL_CREATE'
  | 'MANUAL_UPDATE'
  | 'BIOMETRIC_RECONCILE'
  | 'AUTO_CHECKOUT'
  | 'LEAVE_SUBMIT'
  | 'LEAVE_APPROVE';

export type AttendanceEligibilityReasonCode =
  | 'ALLOWED'
  | typeof EMPLOYEE_EXITED_IMMUTABLE_CODE
  | 'INACTIVE_EMPLOYEE_POLICY'
  | 'PRE_JOINING_DATE'
  | 'POST_LAST_WORKING_DATE'
  | 'POST_RESIGNATION_PUNCH_IGNORED'
  | 'PRE_REHIRE_EFFECTIVE_TIMESTAMP'
  | 'AUTO_CHECKOUT_OUTSIDE_EMPLOYMENT_WINDOW';

export const ATTENDANCE_OUTSIDE_EMPLOYMENT_WINDOW_CODE =
  'ATTENDANCE_OUTSIDE_EMPLOYMENT_WINDOW' as const;
export const INVALID_ATTENDANCE_SOURCE_CODE = 'INVALID_ATTENDANCE_SOURCE' as const;

export interface AttendanceEligibilityEmployeeSnapshot {
  id?: string;
  employeeCode?: string | null;
  fullName?: string | null;
  status?: string | null;
  dateOfJoining?: Date | string | null;
  resignationDate?: Date | string | null;
  lastWorkingDate?: Date | string | null;
  approvedAt?: Date | string | null;
  previousEmployeeId?: string | null;
  rehireApprovedAt?: Date | string | null;
  createdAt?: Date | string | null;
}

export interface AttendanceEligibilityInput {
  employee: AttendanceEligibilityEmployeeSnapshot;
  /** Target attendance work date (or leave startDate) in YYYY-MM-DD or Date */
  workDate: Date | string;
  /** Optional leave endDate in YYYY-MM-DD or Date (for LEAVE_SUBMIT / LEAVE_APPROVE) */
  endDate?: Date | string | null;
  /** Original biometric punch timestamp (for BIOMETRIC_RECONCILE timestamp boundaries) */
  punchTime?: Date | string | null;
  operation: AttendanceOperationType;
  /** Whether the resolved shift for workDate is an overnight shift */
  isOvernightShift?: boolean;
  /** Local calendar date (YYYY-MM-DD) of punchTime in company timezone */
  punchLocalDate?: string | null;
  /** Local hour (0–23) of punchTime in company timezone */
  punchLocalHour?: number | null;
  /** Whether an open attendance record already exists for workDate (Rule 4 helper) */
  hasExistingOpenAttendanceOnWorkDate?: boolean;
  /** Active biometric mapping activation timestamp (createdAt/updatedAt) */
  mappingActivatedAt?: Date | string | null;
  /** Latest deactivation timestamp of any prior inactive mapping for another employee on the same (terminalId, enrollmentId) */
  priorSlotDeactivatedAt?: Date | string | null;
}

export interface AttendanceEligibilityDecision {
  allowed: boolean;
  reasonCode: AttendanceEligibilityReasonCode;
  message: string;
  httpStatus?: number;
  /** Recommended skip reason string for AutoCheckoutService outcomes */
  autoCheckoutSkipReason?: string;
  /** True when the punch was accepted solely as a delayed pre-resignation or overnight checkout for an EXITED employee */
  isHistoricalExitedException?: boolean;
  /** True when the punch was accepted solely as a Rule 4 overnight checkout completing an open lastWorkingDate interval */
  isOvernightCheckoutException?: boolean;
}

const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export function normalizePolicyDateOnly(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return value.toISOString().split('T')[0];
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (DATE_ONLY_REGEX.test(trimmed)) return trimmed;
    const prefix = trimmed.slice(0, 10);
    if (DATE_ONLY_REGEX.test(prefix) && (trimmed[10] === 'T' || trimmed[10] === ' ')) {
      const parsed = new Date(trimmed);
      if (!Number.isNaN(parsed.getTime())) {
        return parsed.toISOString().split('T')[0];
      }
    }
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString().split('T')[0];
    }
  }
  return null;
}

function addDaysToDateOnly(dateOnly: string, days: number): string | null {
  if (!DATE_ONLY_REGEX.test(dateOnly)) return null;
  const parsed = new Date(`${dateOnly}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return null;
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().split('T')[0];
}

export function normalizePolicyTimestampMs(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

function formatEmployeeLabel(employee: AttendanceEligibilityEmployeeSnapshot): string {
  if (employee.fullName && employee.employeeCode) {
    return `${employee.fullName} (${employee.employeeCode})`;
  }
  return employee.fullName || employee.employeeCode || employee.id || 'employee';
}

/**
 * Resolves the authoritative effective start timestamp for a rehired employee
 * (used for same-day resignation/rehire and reused enrollment slot isolation).
 *
 * Priority:
 * 1. `rehireApprovedAt` (authoritative Phase 5B rehire approval timestamp)
 * 2. `createdAt` (DB creation timestamp of the rehired Employee record)
 * 3. `mappingActivatedAt` (biometric mapping activation timestamp)
 */
export function resolveRehireEffectiveBoundaryMs(
  employee: AttendanceEligibilityEmployeeSnapshot,
  mappingActivatedAt?: Date | string | null
): number | null {
  if (!employee.previousEmployeeId) {
    return null;
  }
  return (
    normalizePolicyTimestampMs(employee.rehireApprovedAt) ??
    normalizePolicyTimestampMs(employee.createdAt) ??
    normalizePolicyTimestampMs(mappingActivatedAt)
  );
}

/**
 * Checks whether a punch timestamp & workDate fall before an active employee's
 * effective employment start or before a reused enrollment slot was released by a
 * previously deactivated employee.
 */
export function isPunchBeforeEmployeeEffectiveStart(params: {
  employee: AttendanceEligibilityEmployeeSnapshot;
  workDate: Date | string;
  punchTime?: Date | string | null;
  mappingActivatedAt?: Date | string | null;
  priorSlotDeactivatedAt?: Date | string | null;
}): { beforeStart: boolean; reasonCode?: 'PRE_JOINING_DATE' | 'PRE_REHIRE_EFFECTIVE_TIMESTAMP'; boundaryIso?: string } {
  const workDateStr = normalizePolicyDateOnly(params.workDate);
  const dateOfJoiningStr = normalizePolicyDateOnly(params.employee.dateOfJoining);

  if (workDateStr && dateOfJoiningStr && workDateStr < dateOfJoiningStr) {
    return {
      beforeStart: true,
      reasonCode: 'PRE_JOINING_DATE',
      boundaryIso: dateOfJoiningStr,
    };
  }

  const punchMs = normalizePolicyTimestampMs(params.punchTime);
  if (punchMs === null) {
    return { beforeStart: false };
  }

  const priorDeactivatedMs = normalizePolicyTimestampMs(params.priorSlotDeactivatedAt);
  if (priorDeactivatedMs !== null && punchMs < priorDeactivatedMs) {
    return {
      beforeStart: true,
      reasonCode: 'PRE_REHIRE_EFFECTIVE_TIMESTAMP',
      boundaryIso: new Date(priorDeactivatedMs).toISOString(),
    };
  }

  const rehireBoundaryMs = resolveRehireEffectiveBoundaryMs(
    params.employee,
    params.mappingActivatedAt
  );
  if (rehireBoundaryMs !== null && punchMs < rehireBoundaryMs) {
    return {
      beforeStart: true,
      reasonCode: 'PRE_REHIRE_EFFECTIVE_TIMESTAMP',
      boundaryIso: new Date(rehireBoundaryMs).toISOString(),
    };
  }

  return { beforeStart: false };
}

/**
 * Central deterministic attendance & leave eligibility policy evaluator.
 */
export function evaluateAttendanceEligibility(
  input: AttendanceEligibilityInput
): AttendanceEligibilityDecision {
  const { employee, operation } = input;
  const label = formatEmployeeLabel(employee);
  const status = employee.status ?? undefined;
  const workDateStr = normalizePolicyDateOnly(input.workDate);
  const endDateStr = normalizePolicyDateOnly(input.endDate) ?? workDateStr;
  const dateOfJoiningStr = normalizePolicyDateOnly(employee.dateOfJoining);
  const lastWorkingDateStr = normalizePolicyDateOnly(employee.lastWorkingDate);

  // ---------------------------------------------------------------------------
  // 1. MANUAL ATTENDANCE OPERATIONS (Rules 1 & 2)
  // ---------------------------------------------------------------------------
  if (operation === 'MANUAL_CREATE' || operation === 'MANUAL_UPDATE') {
    if (status === 'EXITED') {
      const actionVerb =
        operation === 'MANUAL_CREATE'
          ? 'create attendance records for an exited employee'
          : 'modify attendance records for an exited employee';
      const empLabel = employee.employeeCode
        ? `Employee '${employee.employeeCode}'`
        : 'This employee record';
      return {
        allowed: false,
        reasonCode: EMPLOYEE_EXITED_IMMUTABLE_CODE,
        httpStatus: 409,
        message: `${empLabel} has status EXITED and is permanently immutable. Cannot ${actionVerb}. Use the Rehire workflow to create a new employment period.`,
      };
    }

    if (workDateStr && dateOfJoiningStr && workDateStr < dateOfJoiningStr) {
      return {
        allowed: false,
        reasonCode: 'PRE_JOINING_DATE',
        httpStatus: 400,
        message: `Attendance date ${workDateStr} precedes employee '${label}' date of joining (${dateOfJoiningStr}).`,
      };
    }

    if (workDateStr && lastWorkingDateStr && workDateStr > lastWorkingDateStr) {
      return {
        allowed: false,
        reasonCode: 'POST_LAST_WORKING_DATE',
        httpStatus: 400,
        message: `Attendance date ${workDateStr} is beyond employee '${label}' last working date (${lastWorkingDateStr}).`,
      };
    }

    return { allowed: true, reasonCode: 'ALLOWED', message: 'Eligible for manual attendance.' };
  }

  // ---------------------------------------------------------------------------
  // 2. LEAVE REQUEST OPERATIONS (Requirement F)
  // ---------------------------------------------------------------------------
  if (operation === 'LEAVE_SUBMIT' || operation === 'LEAVE_APPROVE') {
    if (status === 'EXITED') {
      const actionVerb =
        operation === 'LEAVE_SUBMIT'
          ? 'submit a leave request for an exited employee'
          : 'approve a leave request for an exited employee';
      const empLabel = employee.employeeCode
        ? `Employee '${employee.employeeCode}'`
        : 'This employee record';
      return {
        allowed: false,
        reasonCode: EMPLOYEE_EXITED_IMMUTABLE_CODE,
        httpStatus: 409,
        message: `${empLabel} has status EXITED and is permanently immutable. Cannot ${actionVerb}. Use the Rehire workflow to create a new employment period.`,
      };
    }

    if (workDateStr && dateOfJoiningStr && workDateStr < dateOfJoiningStr) {
      return {
        allowed: false,
        reasonCode: 'PRE_JOINING_DATE',
        httpStatus: 400,
        message: `Leave start date ${workDateStr} precedes employee '${label}' date of joining (${dateOfJoiningStr}).`,
      };
    }

    if (endDateStr && lastWorkingDateStr && endDateStr > lastWorkingDateStr) {
      return {
        allowed: false,
        reasonCode: 'POST_LAST_WORKING_DATE',
        httpStatus: 400,
        message: `Leave end date ${endDateStr} is beyond employee '${label}' last working date (${lastWorkingDateStr}).`,
      };
    }

    return { allowed: true, reasonCode: 'ALLOWED', message: 'Eligible for leave operation.' };
  }

  // ---------------------------------------------------------------------------
  // 3. AUTO-CHECKOUT OPERATIONS (Rule 5)
  // ---------------------------------------------------------------------------
  if (operation === 'AUTO_CHECKOUT') {
    if (status === 'INACTIVE') {
      return {
        allowed: false,
        reasonCode: 'INACTIVE_EMPLOYEE_POLICY',
        autoCheckoutSkipReason: 'INACTIVE_EMPLOYEE',
        message: `Employee '${label}' has status INACTIVE and is ineligible for auto-checkout.`,
      };
    }

    if (workDateStr && dateOfJoiningStr && workDateStr < dateOfJoiningStr) {
      return {
        allowed: false,
        reasonCode: 'PRE_JOINING_DATE',
        autoCheckoutSkipReason: 'OUTSIDE_EMPLOYMENT_WINDOW',
        message: `Attendance date ${workDateStr} precedes employee '${label}' date of joining (${dateOfJoiningStr}).`,
      };
    }

    if (status === 'EXITED') {
      if (!lastWorkingDateStr || !workDateStr || workDateStr > lastWorkingDateStr) {
        return {
          allowed: false,
          reasonCode: 'AUTO_CHECKOUT_OUTSIDE_EMPLOYMENT_WINDOW',
          autoCheckoutSkipReason: 'EXITED_OUTSIDE_EMPLOYMENT_WINDOW',
          message: lastWorkingDateStr
            ? `Employee '${label}' is EXITED (last working date ${lastWorkingDateStr}); attendance for ${workDateStr || 'unknown date'} is outside the valid employment window.`
            : `Employee '${label}' is EXITED with no recorded last working date and is ineligible for auto-checkout.`,
        };
      }

      // Rule 5: Valid existing open interval on or before lastWorkingDate may be closed
      return {
        allowed: true,
        reasonCode: 'ALLOWED',
        isHistoricalExitedException: true,
        message: `Eligible to close valid open attendance interval on or before last working date (${lastWorkingDateStr}).`,
      };
    }

    if (workDateStr && lastWorkingDateStr && workDateStr > lastWorkingDateStr) {
      return {
        allowed: false,
        reasonCode: 'POST_LAST_WORKING_DATE',
        autoCheckoutSkipReason: 'OUTSIDE_EMPLOYMENT_WINDOW',
        message: `Attendance date ${workDateStr} exceeds employee '${label}' last working date (${lastWorkingDateStr}).`,
      };
    }

    return { allowed: true, reasonCode: 'ALLOWED', message: 'Eligible for auto-checkout.' };
  }

  // ---------------------------------------------------------------------------
  // 4. BIOMETRIC PUNCH RECONCILIATION (Rules 1, 3, 4, 6 & Rehire Isolation)
  // ---------------------------------------------------------------------------
  if (status === 'INACTIVE') {
    return {
      allowed: false,
      reasonCode: 'INACTIVE_EMPLOYEE_POLICY',
      message: `[INACTIVE_EMPLOYEE_POLICY] Inactive employee policy: Employee '${label}' has status 'INACTIVE'. Attendance records are only generated for ACTIVE employees.`,
    };
  }

  if (workDateStr && dateOfJoiningStr && workDateStr < dateOfJoiningStr) {
    return {
      allowed: false,
      reasonCode: 'PRE_JOINING_DATE',
      message: `[PRE_JOINING_DATE] Punch work date ${workDateStr} precedes employee '${label}' date of joining (${dateOfJoiningStr}). Biometric punch ignored.`,
    };
  }

  if (status === 'EXITED') {
    if (!lastWorkingDateStr) {
      return {
        allowed: false,
        reasonCode: 'POST_RESIGNATION_PUNCH_IGNORED',
        message: `[POST_RESIGNATION_PUNCH_IGNORED] Employee '${label}' has status 'EXITED' with no recorded lastWorkingDate. Post-resignation biometric punch ignored.`,
      };
    }

    if (!workDateStr || workDateStr > lastWorkingDateStr) {
      return {
        allowed: false,
        reasonCode: 'POST_RESIGNATION_PUNCH_IGNORED',
        message: `[POST_RESIGNATION_PUNCH_IGNORED] Employee '${label}' has status 'EXITED' (last working date ${lastWorkingDateStr}). Punch for ${workDateStr || 'unknown date'} is beyond lastWorkingDate and ignored.`,
      };
    }

    // workDateStr <= lastWorkingDateStr (and >= dateOfJoiningStr when recorded)
    const punchMs = normalizePolicyTimestampMs(input.punchTime);
    const resignationApprovedMs = normalizePolicyTimestampMs(employee.approvedAt);
    const punchLocalDateStr =
      typeof input.punchLocalDate === 'string' && DATE_ONLY_REGEX.test(input.punchLocalDate.trim())
        ? input.punchLocalDate.trim()
        : null;
    const isPunchOnCalendarDayAfterLastWorkingDate =
      punchLocalDateStr !== null && punchLocalDateStr > lastWorkingDateStr;

    // Rule 4 (FIND-01 hardened): Legitimate overnight checkout for a night shift beginning on
    // lastWorkingDate MUST satisfy ALL conditions simultaneously:
    // 1. The resolved shift for lastWorkingDate is an overnight shift.
    // 2. workDateStr equals lastWorkingDateStr.
    // 3. An open attendance record already exists on lastWorkingDate (never create a brand-new row).
    // 4. The punch occurred on the exact next calendar day (lastWorkingDate + 1).
    // 5. The punch local hour is within the valid morning checkout window [0, 12).
    const nextCalendarDayAfterLwd = addDaysToDateOnly(lastWorkingDateStr, 1);
    const isOvernightCheckoutOnLastWorkingDate =
      input.isOvernightShift === true &&
      workDateStr === lastWorkingDateStr &&
      input.hasExistingOpenAttendanceOnWorkDate === true &&
      punchLocalDateStr !== null &&
      nextCalendarDayAfterLwd !== null &&
      punchLocalDateStr === nextCalendarDayAfterLwd &&
      typeof input.punchLocalHour === 'number' &&
      Number.isFinite(input.punchLocalHour) &&
      input.punchLocalHour >= 0 &&
      input.punchLocalHour < 12;

    if (isOvernightCheckoutOnLastWorkingDate) {
      return {
        allowed: true,
        reasonCode: 'ALLOWED',
        isHistoricalExitedException: true,
        isOvernightCheckoutException: true,
        message: `Legitimate overnight shift checkout attributed to lastWorkingDate (${lastWorkingDateStr}) accepted to close existing open attendance.`,
      };
    }

    // Rule 3: Delayed biometric punch whose original timestamp occurred on or before
    // resignation approval and whose local calendar date is on or before lastWorkingDate.
    // Punches occurring on a calendar day strictly after lastWorkingDate (e.g. lastWorkingDate + 1
    // morning without an existing open overnight interval) MUST NOT slip through Rule 3.
    if (
      !isPunchOnCalendarDayAfterLastWorkingDate &&
      (resignationApprovedMs === null || punchMs === null || punchMs <= resignationApprovedMs)
    ) {
      return {
        allowed: true,
        reasonCode: 'ALLOWED',
        isHistoricalExitedException: true,
        message: `Delayed biometric punch within valid employment period (<= lastWorkingDate ${lastWorkingDateStr}) accepted for historical employee.`,
      };
    }

    // Rule 1, Rule 4 & Rule 6: Post-resignation physical punch without an eligible open overnight
    // checkout on lastWorkingDate must be ignored and must never create or modify attendance.
    const approvedDetail =
      resignationApprovedMs !== null
        ? `resignation approved at ${new Date(resignationApprovedMs).toISOString()}`
        : `last working date ${lastWorkingDateStr}`;
    const punchDetail = punchMs !== null ? ` at ${new Date(punchMs).toISOString()}` : '';
    return {
      allowed: false,
      reasonCode: 'POST_RESIGNATION_PUNCH_IGNORED',
      message: `[POST_RESIGNATION_PUNCH_IGNORED] Employee '${label}' has status 'EXITED' (${approvedDetail}). Post-resignation punch${punchDetail} ignored.`,
    };
  }

  // ACTIVE (or legacy undefined status) employee: enforce rehire / reused-slot timestamp boundary
  const preStartCheck = isPunchBeforeEmployeeEffectiveStart({
    employee,
    workDate: input.workDate,
    punchTime: input.punchTime,
    mappingActivatedAt: input.mappingActivatedAt,
    priorSlotDeactivatedAt: input.priorSlotDeactivatedAt,
  });

  if (preStartCheck.beforeStart) {
    const code = preStartCheck.reasonCode || 'PRE_REHIRE_EFFECTIVE_TIMESTAMP';
    return {
      allowed: false,
      reasonCode: code,
      message:
        code === 'PRE_JOINING_DATE'
          ? `[PRE_JOINING_DATE] Punch work date ${workDateStr} precedes employee '${label}' date of joining (${dateOfJoiningStr}). Biometric punch ignored.`
          : `[PRE_REHIRE_EFFECTIVE_TIMESTAMP] Punch timestamp precedes the effective rehire / biometric slot activation boundary (${preStartCheck.boundaryIso || 'unknown'}) for employee '${label}' and cannot be attributed to this employment period.`,
    };
  }

  if (workDateStr && lastWorkingDateStr && workDateStr > lastWorkingDateStr) {
    return {
      allowed: false,
      reasonCode: 'POST_LAST_WORKING_DATE',
      message: `[POST_LAST_WORKING_DATE] Punch work date ${workDateStr} exceeds employee '${label}' last working date (${lastWorkingDateStr}). Biometric punch ignored.`,
    };
  }

  return { allowed: true, reasonCode: 'ALLOWED', message: 'Eligible for biometric reconciliation.' };
}

/**
 * Throws a standardized HTTP PolicyError when an evaluated manual attendance or leave
 * operation is disallowed by the central attendance eligibility policy.
 */
export function assertAttendanceEligibility(input: AttendanceEligibilityInput): void {
  const decision = evaluateAttendanceEligibility(input);
  if (decision.allowed) {
    return;
  }

  if (decision.reasonCode === EMPLOYEE_EXITED_IMMUTABLE_CODE) {
    throw createExitedEmployeeImmutableError(decision.message);
  }

  const err = new Error(decision.message) as PolicyError;
  err.statusCode = decision.httpStatus ?? 400;
  err.code =
    decision.reasonCode === 'PRE_JOINING_DATE' || decision.reasonCode === 'POST_LAST_WORKING_DATE'
      ? ATTENDANCE_OUTSIDE_EMPLOYMENT_WINDOW_CODE
      : decision.reasonCode;
  throw err;
}

/**
 * Rule 7 guard: Manual attendance creation endpoint must only accept source 'MANUAL'.
 */
export function assertManualAttendanceSourceOnly(source: string | null | undefined): 'MANUAL' {
  if (source === undefined || source === null || source === '') {
    return 'MANUAL';
  }
  if (source !== 'MANUAL') {
    const err = new Error(
      `Manual attendance endpoint only permits source 'MANUAL'. Source '${source}' cannot be spoofed through manual attendance.`
    ) as PolicyError;
    err.statusCode = 400;
    err.code = INVALID_ATTENDANCE_SOURCE_CODE;
    throw err;
  }
  return 'MANUAL';
}
