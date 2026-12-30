import { Decimal, AccountingMath } from '../accounting/decimal-math.js';
import { prisma } from '../db/client.js';

export interface UnpaidDateEntry {
  date: string;
  units: Decimal;
  source: 'LEAVE' | 'ATTENDANCE_ABSENT' | 'ATTENDANCE_HALF_DAY';
  notes?: string;
}

export interface UnpaidAbsenceResult {
  totalUnpaidDays: Decimal;
  calendarDaysInPeriod: number;
  breakdown: UnpaidDateEntry[];
  clippedLeaveCount: number;
}

function toValidatedUtcDateOnlyStr(
  value: unknown,
  fieldLabel: string,
  errorCode: string
): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const datePart = trimmed.slice(0, 10);
    if (
      /^\d{4}-\d{2}-\d{2}$/.test(datePart) &&
      (trimmed.length === 10 || /^[T\s]/.test(trimmed.slice(10)))
    ) {
      const candidate = new Date(`${datePart}T00:00:00.000Z`);
      if (!isNaN(candidate.getTime()) && candidate.toISOString().slice(0, 10) === datePart) {
        return datePart;
      }
    } else if (trimmed.length > 0) {
      const parsed = new Date(trimmed);
      if (!isNaN(parsed.getTime())) {
        return parsed.toISOString().split('T')[0];
      }
    }
  } else if (value instanceof Date && !isNaN(value.getTime())) {
    return value.toISOString().split('T')[0];
  }

  const err = new Error(`Invalid ${fieldLabel} provided for unpaid absence calculation.`);
  (err as { statusCode?: number; errorCode?: string; code?: string }).statusCode = 400;
  (err as { statusCode?: number; errorCode?: string; code?: string }).errorCode = errorCode;
  (err as { statusCode?: number; errorCode?: string; code?: string }).code = errorCode;
  throw err;
}

export class UnpaidAbsenceService {
  /**
   * Calculates total unpaid absence days for an employee in a given payroll period.
   *
   * Core Guarantees:
   * 1. Strictly clips multi-period leave requests to [startDate, endDate] boundary.
   * 2. De-duplicates overlapping approved unpaid leave and ABSENT attendance on the same calendar date.
   * 3. Explicitly supports HALF_DAY attendance (0.5 unpaid days) where applicable.
   * 4. Decimal-safe arithmetic for fractional absence days.
   * 5. No date is counted more than once.
   */
  static async calculateEmployeeUnpaidDays(params: {
    companyId: string;
    employeeId: string;
    startDate: Date;
    endDate: Date;
    dateOfJoining?: Date | null;
    lastWorkingDate?: Date | null;
    tx?: any;
  }): Promise<UnpaidAbsenceResult> {
    const { companyId, employeeId, startDate, endDate, tx } = params;
    const client = tx || prisma;

    // Normalizing period boundaries to UTC midnight for date arithmetic
    const periodStartStr = toValidatedUtcDateOnlyStr(startDate, 'startDate', 'INVALID_DATE');
    const periodEndStr = toValidatedUtcDateOnlyStr(endDate, 'endDate', 'INVALID_DATE');
    const periodStart = new Date(`${periodStartStr}T00:00:00.000Z`);
    const periodEnd = new Date(`${periodEndStr}T23:59:59.999Z`);

    const diffMs = periodEnd.getTime() - periodStart.getTime();
    const calendarDaysInPeriod = Math.max(1, Math.round(diffMs / (1000 * 60 * 60 * 24)));

    // Resolve optional employment-window boundaries independently (Phase 5D)
    const hasExplicitJoinDate =
      params.dateOfJoining !== undefined && params.dateOfJoining !== null;
    const hasExplicitExitDate = params.lastWorkingDate !== undefined;
    let resolvedJoinDate: Date | null = hasExplicitJoinDate ? params.dateOfJoining! : null;
    let resolvedExitDate: Date | null = hasExplicitExitDate
      ? params.lastWorkingDate ?? null
      : null;

    if (!hasExplicitJoinDate || !hasExplicitExitDate) {
      const empFindUnique = client?.employee?.findUnique;
      const canLookupEmployee =
        typeof empFindUnique === 'function' &&
        (process.env.NODE_ENV !== 'test' ||
          process.env.COREERP_INTEGRATION_TEST_MODE === 'true' ||
          client !== prisma ||
          typeof (empFindUnique as { mock?: unknown }).mock === 'object');
      if (canLookupEmployee) {
        const empRecord = await client.employee.findUnique({
          where: { id: employeeId },
          select: { companyId: true, dateOfJoining: true, lastWorkingDate: true },
        });
        if (empRecord && (!empRecord.companyId || empRecord.companyId === companyId)) {
          if (!hasExplicitJoinDate) {
            resolvedJoinDate = empRecord.dateOfJoining ?? null;
          }
          if (!hasExplicitExitDate) {
            resolvedExitDate = empRecord.lastWorkingDate ?? null;
          }
        }
      }
    }

    const employmentStart =
      resolvedJoinDate !== null
        ? new Date(
            `${toValidatedUtcDateOnlyStr(
              resolvedJoinDate,
              'dateOfJoining',
              'INVALID_EMPLOYMENT_BOUNDARY'
            )}T00:00:00.000Z`
          )
        : periodStart;
    const employmentEnd =
      resolvedExitDate !== null
        ? new Date(
            `${toValidatedUtcDateOnlyStr(
              resolvedExitDate,
              'lastWorkingDate',
              'INVALID_LAST_WORKING_DATE'
            )}T23:59:59.999Z`
          )
        : periodEnd;

    const windowStart = employmentStart > periodStart ? employmentStart : periodStart;
    const windowEnd = employmentEnd < periodEnd ? employmentEnd : periodEnd;

    if (windowStart > windowEnd) {
      return {
        totalUnpaidDays: new Decimal(0),
        calendarDaysInPeriod,
        breakdown: [],
        clippedLeaveCount: 0,
      };
    }

    // Map: date string (YYYY-MM-DD) -> UnpaidDateEntry
    const dateMap = new Map<string, UnpaidDateEntry>();
    let clippedLeaveCount = 0;

    // 1. Fetch approved unpaid leave requests overlapping this employment window
    const unpaidLeaveRequests = await client.leaveRequest.findMany({
      where: {
        companyId,
        employeeId,
        status: 'APPROVED',
        startDate: { lte: windowEnd },
        endDate: { gte: windowStart },
        leaveType: { isPaid: false },
      },
      include: {
        leaveType: { select: { code: true, name: true } },
      },
      orderBy: { startDate: 'asc' },
    });

    for (const lr of unpaidLeaveRequests) {
      clippedLeaveCount++;
      const lrStart = new Date(
        `${toValidatedUtcDateOnlyStr(lr.startDate, 'leaveRequest.startDate', 'INVALID_DATE')}T00:00:00.000Z`
      );
      const lrEnd = new Date(
        `${toValidatedUtcDateOnlyStr(lr.endDate, 'leaveRequest.endDate', 'INVALID_DATE')}T23:59:59.999Z`
      );

      // Clip leave dates strictly to active employment window within the period
      const effectiveStart = lrStart < windowStart ? windowStart : lrStart;
      const effectiveEnd = lrEnd > windowEnd ? windowEnd : lrEnd;
      if (effectiveStart > effectiveEnd) {
        continue;
      }

      // Determine daily rate for leave
      // If totalDays is specified and fractional (< 1.0 for single day), respect fraction
      const totalDaysDecimal = AccountingMath.from(lr.totalDays);
      const isFractionalSingleDay = AccountingMath.lt(totalDaysDecimal, 1) && AccountingMath.gt(totalDaysDecimal, 0);
      const dailyUnits = isFractionalSingleDay ? totalDaysDecimal : new Decimal(1.0);

      const cursor = new Date(effectiveStart);
      while (cursor <= effectiveEnd) {
        const dateKey = cursor.toISOString().split('T')[0];
        dateMap.set(dateKey, {
          date: dateKey,
          units: dailyUnits,
          source: 'LEAVE',
          notes: `Approved unpaid leave: ${lr.leaveType.name}`,
        });
        cursor.setUTCDate(cursor.getUTCDate() + 1);
      }
    }

    // 2. Fetch attendance records within the active employment window
    const attendances = await client.attendance.findMany({
      where: {
        companyId,
        employeeId,
        workDate: { gte: windowStart, lte: windowEnd },
      },
      orderBy: { workDate: 'asc' },
    });

    const windowStartKey = windowStart.toISOString().split('T')[0];
    const windowEndKey = windowEnd.toISOString().split('T')[0];

    for (const att of attendances) {
      const dateKey = toValidatedUtcDateOnlyStr(att.workDate, 'attendance.workDate', 'INVALID_DATE');
      if (dateKey < windowStartKey || dateKey > windowEndKey) {
        continue;
      }

      if (att.status === 'ABSENT') {
        const existing = dateMap.get(dateKey);
        if (existing) {
          // Date already has unpaid deduction (e.g. from approved unpaid leave).
          // Do NOT add another full day of deduction!
          if (AccountingMath.lt(existing.units, 1.0)) {
            // Escalate partial deduction to full day if attendance was marked ABSENT
            existing.units = new Decimal(1.0);
            existing.source = 'ATTENDANCE_ABSENT';
            existing.notes = 'Absent attendance (escalated from partial leave)';
          }
        } else {
          dateMap.set(dateKey, {
            date: dateKey,
            units: new Decimal(1.0),
            source: 'ATTENDANCE_ABSENT',
            notes: 'Marked ABSENT in daily attendance',
          });
        }
      } else if (att.status === 'HALF_DAY') {
        const existing = dateMap.get(dateKey);
        if (!existing) {
          // Half day counts as 0.5 unpaid day
          dateMap.set(dateKey, {
            date: dateKey,
            units: new Decimal(0.5),
            source: 'ATTENDANCE_HALF_DAY',
            notes: 'Half-day attendance (0.5 unpaid day)',
          });
        }
        // If already marked as 1.0 (from full-day unpaid leave or absent), leave remains 1.0
      }
    }

    // 3. Sum deduplicated unpaid days with Decimal precision
    let totalUnpaidDays = new Decimal(0);
    const breakdown: UnpaidDateEntry[] = [];

    for (const entry of dateMap.values()) {
      totalUnpaidDays = totalUnpaidDays.plus(entry.units);
      breakdown.push(entry);
    }

    // Sort breakdown chronologically
    breakdown.sort((a, b) => a.date.localeCompare(b.date));

    return {
      totalUnpaidDays,
      calendarDaysInPeriod,
      breakdown,
      clippedLeaveCount,
    };
  }
}
