import { prisma } from '../db/client.js';
import {
  AuthUser,
  AttendanceItem,
  CreateAttendanceRequest,
  UpdateAttendanceRequest,
  AttendanceStatus,
  AttendanceSource,
  WorkingHoursSummary,
  WorkingHoursStatus,
  AdminNotificationItem,
  AdminNotificationType,
  CompanyBranchItem,
  OnlineEmployeeItem,
  OnlineEmployeesResponse,
  PunchInOutMode,
} from '../../shared/types.js';
import { AuditService } from './audit.service.js';
import { PermissionService } from './permission.service.js';
import {
  WorkPolicyService,
  canUsePrismaDelegate,
  ShiftDurationShape,
} from './work-policy.service.js';
import {
  localDateTimeToUtcIso,
  formatTimeInTimezone,
  formatDateInTimezone,
  getEffectiveTimeZone,
  addCalendarDaysToDateStr,
} from '../../shared/timezone.js';
import {
  computeLocalDateEndUtc,
  computeLocalDateStartUtc,
  resolveStrictCompanyTimezone,
} from './biometric-safety.js';
import { BranchScopePolicy, ResolvedBranchScope } from '../security/branch-scope.policy.js';
import {
  assertAttendanceEligibility,
  assertManualAttendanceSourceOnly,
  normalizePolicyDateOnly,
} from '../security/attendance-eligibility.policy.js';
import { assertEmployeeNotExited } from '../security/exited-employee.policy.js';
import {
  acquireEmployeeShareLockSafely,
  shouldReloadInTx,
} from '../db/tx-safety.js';

const VALID_STATUSES: AttendanceStatus[] = ['PRESENT', 'ABSENT', 'HALF_DAY', 'ON_LEAVE'];

export class AttendanceService {
  /**
   * Helper: Resolves employee record for self-service employee queries
   */
  private static async getEmployeeForUser(
    companyId: string,
    userId: string,
    options?: { forWrite?: boolean }
  ): Promise<{
    id: string;
    employeeCode?: string | null;
    fullName?: string | null;
    status?: string | null;
    dateOfJoining?: Date | null;
    resignationDate?: Date | null;
    lastWorkingDate?: Date | null;
    approvedAt?: Date | null;
  }> {
    if (options?.forWrite) {
      const employee = await prisma.employee.findFirst({
        where: {
          companyId,
          userId,
        },
        select: {
          id: true,
          employeeCode: true,
          fullName: true,
          status: true,
          dateOfJoining: true,
          resignationDate: true,
          lastWorkingDate: true,
          approvedAt: true,
        },
      });

      if (!employee) {
        const err = new Error('No employee record found for your user account.');
        (err as { statusCode?: number }).statusCode = 404;
        throw err;
      }

      assertEmployeeNotExited(employee, 'create or modify attendance records for an exited employee');
      return employee;
    }

    const employee = await prisma.employee.findFirst({
      where: {
        companyId,
        userId,
      },
      select: { id: true },
    });

    if (!employee) {
      const err = new Error('No employee record found for your user account.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    return employee;
  }

  private static async getEmployeeIdForUser(
    companyId: string,
    userId: string,
    options?: { forWrite?: boolean }
  ): Promise<string> {
    const emp = await this.getEmployeeForUser(companyId, userId, options);
    return emp.id;
  }

  /**
   * Legacy compatibility helper: Late Arrival calculation is forbidden under current
   * attendance policy. Always returns 0.
   */
  static calculateLateMinutes(
    _checkIn: Date | null,
    _workDateStr: string,
    _shift: { startTime: string; graceMinutes: number } | null,
    _timeZone = 'UTC'
  ): number {
    return 0;
  }

  /**
   * Helper: Blocks manual attendance mutations when a company-scoped PayrollPeriod covering
   * the workDate is already locked (PROCESSED, ACCOUNTS_APPROVED, or POSTED).
   */
  private static async assertPayrollPeriodUnlocked(
    companyId: string,
    workDateObj: Date,
    workDateStr: string
  ): Promise<void> {
    if (!canUsePrismaDelegate(prisma, 'payrollPeriod', 'findFirst')) {
      return;
    }

    const lockedPayroll = await prisma.payrollPeriod.findFirst({
      where: {
        companyId,
        startDate: { lte: workDateObj },
        endDate: { gte: workDateObj },
        status: { in: ['PROCESSED', 'ACCOUNTS_APPROVED', 'POSTED'] },
      },
      select: { id: true, name: true, status: true },
    });

    if (lockedPayroll) {
      const err = new Error(
        `Cannot modify attendance for ${workDateStr}: payroll period '${lockedPayroll.name || lockedPayroll.id}' is already in '${lockedPayroll.status}' status.`
      );
      (err as { statusCode?: number }).statusCode = 409;
      throw err;
    }
  }

  /**
   * Helper: Detects whether an Attendance record is backed by persisted biometric punch events
   * or work intervals so manual edits cannot corrupt summary fields or diverge from audit links.
   */
  private static async hasBiometricEventsOrIntervals(
    companyId: string,
    attendanceId: string
  ): Promise<boolean> {
    if (canUsePrismaDelegate(prisma, 'attendancePunchEvent', 'count')) {
      const eventCount = await (prisma as any).attendancePunchEvent.count({
        where: { companyId, attendanceId },
      });
      if (eventCount > 0) return true;
    } else if (canUsePrismaDelegate(prisma, 'attendancePunchEvent', 'findMany')) {
      const events = await (prisma as any).attendancePunchEvent.findMany({
        where: { companyId, attendanceId },
        select: { id: true },
        take: 1,
      });
      if (Array.isArray(events) && events.length > 0) return true;
    }

    if (canUsePrismaDelegate(prisma, 'attendanceInterval', 'count')) {
      const intervalCount = await (prisma as any).attendanceInterval.count({
        where: { companyId, attendanceId },
      });
      if (intervalCount > 0) return true;
    } else if (canUsePrismaDelegate(prisma, 'attendanceInterval', 'findMany')) {
      const intervals = await (prisma as any).attendanceInterval.findMany({
        where: { companyId, attendanceId },
        select: { id: true },
        take: 1,
      });
      if (Array.isArray(intervals) && intervals.length > 0) return true;
    }

    return false;
  }

  /**
   * Lists attendance records scoped to company with filters
   */
  static async listAttendance(
    actor: AuthUser,
    filters?: {
      employeeId?: string;
      branchId?: string;
      status?: AttendanceStatus;
      startDate?: string;
      endDate?: string;
    },
    pagination?: {
      page?: number;
      limit?: number;
    },
    resolvedScope?: ResolvedBranchScope
  ): Promise<{ items: AttendanceItem[]; total: number; page: number; limit: number }> {
    const page = Math.max(1, pagination?.page || 1);
    const limit = Math.min(100, Math.max(1, pagination?.limit || 20));
    const skip = (page - 1) * limit;

    const where: {
      companyId: string;
      employeeId?: string;
      employee?: { branchId?: string | { in: string[] } };
      status?: AttendanceStatus;
      workDate?: { gte?: Date; lte?: Date };
    } = { companyId: actor.companyId };

    // If actor is EMPLOYEE, restrict strictly to their own employee ID
    if (actor.role === 'EMPLOYEE') {
      const selfEmployeeId = await this.getEmployeeIdForUser(actor.companyId, actor.userId || actor.id);
      where.employeeId = selfEmployeeId;
    } else {
      const scope = resolvedScope ?? BranchScopePolicy.resolveReadScope(actor, filters?.branchId);
      const branchFilter = BranchScopePolicy.buildBranchIdFilterValue(scope);
      if (branchFilter !== undefined) {
        where.employee = { branchId: branchFilter };
      }

      if (filters?.employeeId) {
        if (!scope.isCompanyWide) {
          const targetEmp = await prisma.employee.findUnique({
            where: { id: filters.employeeId },
            select: { id: true, companyId: true, branchId: true },
          });
          if (targetEmp && targetEmp.companyId === actor.companyId) {
            BranchScopePolicy.assertCanAccessRecordBranch(actor, targetEmp.branchId, {
              action: 'READ',
              resourceName: 'employee attendance',
            });
          }
        }
        where.employeeId = filters.employeeId;
      }
    }

    if (filters?.status) {
      if (!VALID_STATUSES.includes(filters.status)) {
        const err = new Error(`Invalid attendance status '${filters.status}'.`);
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      where.status = filters.status;
    }

    if (filters?.startDate || filters?.endDate) {
      where.workDate = {};
      if (filters.startDate) {
        where.workDate.gte = new Date(`${filters.startDate}T00:00:00.000Z`);
      }
      if (filters.endDate) {
        where.workDate.lte = new Date(`${filters.endDate}T23:59:59.999Z`);
      }
    }

    const includeMultiPairRelations =
      canUsePrismaDelegate(prisma, 'attendanceInterval', 'findMany') ||
      canUsePrismaDelegate(prisma, 'attendancePunchEvent', 'findMany');

    const [total, records] = await Promise.all([
      prisma.attendance.count({ where }),
      prisma.attendance.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ workDate: 'desc' }, { createdAt: 'desc' }],
        include: {
          employee: {
            select: {
              employeeCode: true,
              fullName: true,
              status: true,
              lastWorkingDate: true,
              shiftId: true,
              dailyWorkingHours: true,
              monthlyLeaveAllowance: true,
              shift: {
                select: {
                  id: true,
                  name: true,
                  startTime: true,
                  endTime: true,
                  isOvernight: true,
                },
              },
            },
          },
          shift: {
            select: {
              id: true,
              name: true,
              startTime: true,
              endTime: true,
              isOvernight: true,
            },
          },
          ...(includeMultiPairRelations
            ? {
                intervals: { orderBy: { sequence: 'asc' as const } },
                punchEvents: { orderBy: { punchTime: 'asc' as const } },
              }
            : {}),
        },
      }),
    ]);

    const employeeIds = Array.from(new Set(records.map((r) => r.employeeId)));
    const policyMap = await WorkPolicyService.listRevisionsForEmployees(
      actor.companyId,
      employeeIds,
      prisma
    );

    const items: AttendanceItem[] = records.map((r: any) => {
      const workDateStr = r.workDate.toISOString().split('T')[0];
      const revisions = policyMap.get(r.employeeId) || [];
      const dailyPolicy = WorkPolicyService.resolvePolicyForDate({
        date: workDateStr,
        employee: r.employee || {},
        revisions,
        attendanceShiftOverride: (r.shift as ShiftDurationShape | null) || null,
      });

      const actualWorkedMinutes =
        typeof r.actualWorkedMinutes === 'number'
          ? r.actualWorkedMinutes
          : r.checkIn && r.checkOut
          ? Math.max(0, Math.round((r.checkOut.getTime() - r.checkIn.getTime()) / 60000))
          : null;
      const hasIncompletePunch =
        typeof r.hasIncompletePunch === 'boolean'
          ? r.hasIncompletePunch
          : Boolean((r.checkIn && !r.checkOut) || (!r.checkIn && r.checkOut));
      const punchPairsCount =
        typeof r.punchPairsCount === 'number'
          ? r.punchPairsCount
          : r.checkIn && r.checkOut && r.checkOut.getTime() >= r.checkIn.getTime()
          ? 1
          : 0;

      const requiredMinutes = dailyPolicy.effectiveDailyRequiredMinutes;
      let shortTimeMinutes: number | null = 0;
      let extraTimeMinutes: number | null = 0;
      if (requiredMinutes === null) {
        shortTimeMinutes = null;
        extraTimeMinutes = null;
      } else if (
        !hasIncompletePunch &&
        actualWorkedMinutes !== null &&
        r.status !== 'ABSENT' &&
        r.status !== 'ON_LEAVE' &&
        r.status !== 'HALF_DAY'
      ) {
        shortTimeMinutes = Math.max(0, requiredMinutes - actualWorkedMinutes);
        extraTimeMinutes = Math.max(0, actualWorkedMinutes - requiredMinutes);
      }

      return {
        id: r.id,
        companyId: r.companyId,
        employeeId: r.employeeId,
        employeeCode: r.employee.employeeCode,
        employeeName: r.employee.fullName,
        employeeStatus: r.employee.status ?? null,
        employeeLastWorkingDate: normalizePolicyDateOnly(r.employee.lastWorkingDate),
        shiftId: r.shiftId,
        shiftName: r.shift?.name || null,
        workDate: workDateStr,
        checkIn: r.checkIn ? r.checkIn.toISOString() : null,
        checkOut: r.checkOut ? r.checkOut.toISOString() : null,
        status: r.status as AttendanceStatus,
        lateMinutes: r.lateMinutes,
        overtimeMinutes: r.overtimeMinutes,
        actualWorkedMinutes,
        hasIncompletePunch,
        punchPairsCount,
        requiredMinutes,
        shortTimeMinutes,
        extraTimeMinutes,
        intervals: Array.isArray(r.intervals)
          ? r.intervals.map((iv: any) => ({
              id: iv.id,
              sequence: iv.sequence,
              inEventId: iv.inEventId ?? null,
              outEventId: iv.outEventId ?? null,
              checkIn: iv.checkIn ? new Date(iv.checkIn).toISOString() : null,
              checkOut: iv.checkOut ? new Date(iv.checkOut).toISOString() : null,
              durationMinutes: iv.durationMinutes,
              isComplete: Boolean(iv.isComplete),
            }))
          : undefined,
        punchEvents: Array.isArray(r.punchEvents)
          ? r.punchEvents.map((ev: any) => ({
              id: ev.id,
              rawPunchLogId: ev.rawPunchLogId ?? null,
              punchTime: new Date(ev.punchTime).toISOString(),
              inOutMode: ev.inOutMode,
              source: ev.source,
            }))
          : undefined,
        source: r.source as AttendanceSource,
        notes: r.notes,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
      };
    });

    return { items, total, page, limit };
  }

  /**
   * Gets single attendance record by ID with company and employee scoping
   */
  static async getAttendanceById(actor: AuthUser, id: string): Promise<AttendanceItem> {
    const includeMultiPairRelations =
      canUsePrismaDelegate(prisma, 'attendanceInterval', 'findMany') ||
      canUsePrismaDelegate(prisma, 'attendancePunchEvent', 'findMany');

    const record: any = await prisma.attendance.findUnique({
      where: { id },
      include: {
        employee: {
          select: {
            employeeCode: true,
            fullName: true,
            status: true,
            lastWorkingDate: true,
            userId: true,
            branchId: true,
            shiftId: true,
            dailyWorkingHours: true,
            monthlyLeaveAllowance: true,
            shift: {
              select: {
                id: true,
                name: true,
                startTime: true,
                endTime: true,
                isOvernight: true,
              },
            },
          },
        },
        shift: {
          select: {
            id: true,
            name: true,
            startTime: true,
            endTime: true,
            isOvernight: true,
          },
        },
        ...(includeMultiPairRelations
          ? {
              intervals: { orderBy: { sequence: 'asc' as const } },
              punchEvents: { orderBy: { punchTime: 'asc' as const } },
            }
          : {}),
      },
    });

    if (!record || record.companyId !== actor.companyId) {
      const err = new Error('Attendance record not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    // If EMPLOYEE role, ensure record belongs to actor
    if (actor.role === 'EMPLOYEE') {
      const selfEmployeeId = await this.getEmployeeIdForUser(actor.companyId, actor.userId || actor.id);
      if (record.employeeId !== selfEmployeeId) {
        const err = new Error('Employees are only permitted to view their own attendance records.');
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }
    } else {
      BranchScopePolicy.assertCanAccessRecordBranch(actor, record.employee?.branchId, {
        action: 'READ',
        resourceName: 'attendance record',
      });
    }

    const workDateStr = record.workDate.toISOString().split('T')[0];
    const revisions = await WorkPolicyService.listRevisionsForEmployee(
      actor.companyId,
      record.employeeId,
      prisma
    );
    const dailyPolicy = WorkPolicyService.resolvePolicyForDate({
      date: workDateStr,
      employee: record.employee || {},
      revisions,
      attendanceShiftOverride: (record.shift as ShiftDurationShape | null) || null,
    });

    const actualWorkedMinutes =
      typeof record.actualWorkedMinutes === 'number'
        ? record.actualWorkedMinutes
        : record.checkIn && record.checkOut
        ? Math.max(0, Math.round((record.checkOut.getTime() - record.checkIn.getTime()) / 60000))
        : null;
    const hasIncompletePunch =
      typeof record.hasIncompletePunch === 'boolean'
        ? record.hasIncompletePunch
        : Boolean((record.checkIn && !record.checkOut) || (!record.checkIn && record.checkOut));
    const punchPairsCount =
      typeof record.punchPairsCount === 'number'
        ? record.punchPairsCount
        : record.checkIn && record.checkOut && record.checkOut.getTime() >= record.checkIn.getTime()
        ? 1
        : 0;

    const requiredMinutes = dailyPolicy.effectiveDailyRequiredMinutes;
    let shortTimeMinutes: number | null = 0;
    let extraTimeMinutes: number | null = 0;
    if (requiredMinutes === null) {
      shortTimeMinutes = null;
      extraTimeMinutes = null;
    } else if (
      !hasIncompletePunch &&
      actualWorkedMinutes !== null &&
      record.status !== 'ABSENT' &&
      record.status !== 'ON_LEAVE' &&
      record.status !== 'HALF_DAY'
    ) {
      shortTimeMinutes = Math.max(0, requiredMinutes - actualWorkedMinutes);
      extraTimeMinutes = Math.max(0, actualWorkedMinutes - requiredMinutes);
    }

    return {
      id: record.id,
      companyId: record.companyId,
      employeeId: record.employeeId,
      employeeCode: record.employee.employeeCode,
      employeeName: record.employee.fullName,
      employeeStatus: record.employee.status ?? null,
      employeeLastWorkingDate: normalizePolicyDateOnly(record.employee.lastWorkingDate),
      shiftId: record.shiftId,
      shiftName: record.shift?.name || null,
      workDate: workDateStr,
      checkIn: record.checkIn ? record.checkIn.toISOString() : null,
      checkOut: record.checkOut ? record.checkOut.toISOString() : null,
      status: record.status as AttendanceStatus,
      lateMinutes: record.lateMinutes,
      overtimeMinutes: record.overtimeMinutes,
      actualWorkedMinutes,
      hasIncompletePunch,
      punchPairsCount,
      requiredMinutes,
      shortTimeMinutes,
      extraTimeMinutes,
      intervals: Array.isArray(record.intervals)
        ? record.intervals.map((iv: any) => ({
            id: iv.id,
            sequence: iv.sequence,
            inEventId: iv.inEventId ?? null,
            outEventId: iv.outEventId ?? null,
            checkIn: iv.checkIn ? new Date(iv.checkIn).toISOString() : null,
            checkOut: iv.checkOut ? new Date(iv.checkOut).toISOString() : null,
            durationMinutes: iv.durationMinutes,
            isComplete: Boolean(iv.isComplete),
          }))
        : undefined,
      punchEvents: Array.isArray(record.punchEvents)
        ? record.punchEvents.map((ev: any) => ({
            id: ev.id,
            rawPunchLogId: ev.rawPunchLogId ?? null,
            punchTime: new Date(ev.punchTime).toISOString(),
            inOutMode: ev.inOutMode,
            source: ev.source,
          }))
        : undefined,
      source: record.source as AttendanceSource,
      notes: record.notes,
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
    };
  }

  /**
   * Creates a manual attendance record
   */
  static async createAttendance(
    actor: AuthUser,
    input: CreateAttendanceRequest,
    correlationId?: string
  ): Promise<AttendanceItem> {
    // Phase 5C Rule 7: Reject spoofed non-MANUAL sources immediately before DB access
    assertManualAttendanceSourceOnly(input.source);

    let employeeId = input.employeeId;
    let targetEmployeeSnapshot: {
      id: string;
      companyId?: string;
      branchId?: string | null;
      shiftId?: string | null;
      employeeCode?: string | null;
      fullName?: string | null;
      status?: string | null;
      dateOfJoining?: Date | null;
      resignationDate?: Date | null;
      lastWorkingDate?: Date | null;
      approvedAt?: Date | null;
    } | null = null;

    // If EMPLOYEE role, derive strictly from self
    if (actor.role === 'EMPLOYEE') {
      const selfEmp = await this.getEmployeeForUser(actor.companyId, actor.userId || actor.id, {
        forWrite: true,
      });
      employeeId = selfEmp.id;
      targetEmployeeSnapshot = selfEmp;
    } else {
      if (!employeeId) {
        const err = new Error('Employee ID is required.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      // Verify employee belongs to actor company and authorized branch
      const emp = await prisma.employee.findUnique({
        where: { id: employeeId },
        select: {
          id: true,
          companyId: true,
          branchId: true,
          shiftId: true,
          employeeCode: true,
          fullName: true,
          status: true,
          dateOfJoining: true,
          resignationDate: true,
          lastWorkingDate: true,
          approvedAt: true,
        },
      });
      if (!emp || emp.companyId !== actor.companyId) {
        const err = new Error('Employee not found in this company.');
        (err as { statusCode?: number }).statusCode = 404;
        throw err;
      }
      BranchScopePolicy.assertCanAccessRecordBranch(actor, emp.branchId, {
        action: 'WRITE',
        resourceName: 'employee attendance',
      });
      targetEmployeeSnapshot = emp;
    }

    // Validate workDate
    const workDateStr = (input.workDate || '').trim();
    if (!workDateStr || !/^\d{4}-\d{2}-\d{2}$/.test(workDateStr)) {
      const err = new Error('Work date is required and must be in YYYY-MM-DD format.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const workDateObj = new Date(`${workDateStr}T00:00:00.000Z`);
    if (isNaN(workDateObj.getTime())) {
      const err = new Error('Invalid work date format.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Phase 5C: Enforce EXITED immutability & employment-date window policy early
    if (targetEmployeeSnapshot) {
      assertAttendanceEligibility({
        employee: targetEmployeeSnapshot,
        workDate: workDateObj,
        operation: 'MANUAL_CREATE',
      });
    }

    // Check duplicate attendance record for (companyId, employeeId, workDate)
    const existing = await prisma.attendance.findUnique({
      where: {
        companyId_employeeId_workDate: {
          companyId: actor.companyId,
          employeeId,
          workDate: workDateObj,
        },
      },
    });

    if (existing) {
      const err = new Error(`An attendance record already exists for this employee on date ${workDateStr}.`);
      (err as { statusCode?: number }).statusCode = 409;
      throw err;
    }

    await this.assertPayrollPeriodUnlocked(actor.companyId, workDateObj, workDateStr);

    // Parse checkIn and checkOut
    let checkInDate: Date | null = null;
    let checkOutDate: Date | null = null;

    if (input.checkIn) {
      checkInDate = new Date(input.checkIn);
      if (isNaN(checkInDate.getTime())) {
        const err = new Error('Invalid check-in timestamp.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
    }

    if (input.checkOut) {
      checkOutDate = new Date(input.checkOut);
      if (isNaN(checkOutDate.getTime())) {
        const err = new Error('Invalid check-out timestamp.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
    }

    // Reject check-out earlier than check-in
    if (checkInDate && checkOutDate && checkOutDate.getTime() < checkInDate.getTime()) {
      const err = new Error('Check-out time cannot be earlier than check-in time.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Resolve shift (either explicit or employee default)
    let shiftId = input.shiftId || null;
    let shiftRecord: { id: string; name: string; startTime: string; graceMinutes: number } | null = null;

    if (shiftId) {
      const s = await prisma.shift.findUnique({
        where: { id: shiftId },
        select: { id: true, name: true, companyId: true, startTime: true, graceMinutes: true },
      });
      if (!s || s.companyId !== actor.companyId) {
        const err = new Error('Assigned shift not found in this company.');
        (err as { statusCode?: number }).statusCode = 404;
        throw err;
      }
      shiftRecord = s;
    } else {
      // Lookup employee default shift
      const empWithShift = await prisma.employee.findUnique({
        where: { id: employeeId },
        select: {
          shift: {
            select: { id: true, name: true, startTime: true, graceMinutes: true },
          },
        },
      });
      if (empWithShift?.shift) {
        shiftId = empWithShift.shift.id;
        shiftRecord = empWithShift.shift;
      }
    }

    // Mandatory policy: Late Arrival calculation is forbidden; legacy field stays 0 and status is never LATE.
    const lateMinutes = 0;

    // Validate status
    let status: AttendanceStatus = 'PRESENT';
    if (input.status) {
      if (!VALID_STATUSES.includes(input.status)) {
        const err = new Error(`Invalid status '${input.status}'. Allowed: ${VALID_STATUSES.join(', ')}.`);
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      status = input.status;
    }

    // Rule 7: Manual attendance endpoint strictly permits source 'MANUAL' only
    const source: AttendanceSource = assertManualAttendanceSourceOnly(input.source);

    // Compute manual multi-pair summary fields
    let actualWorkedMinutes: number | null = null;
    let hasIncompletePunch = false;
    let punchPairsCount = 0;

    if (status !== 'ABSENT' && status !== 'ON_LEAVE') {
      if (checkInDate && checkOutDate) {
        actualWorkedMinutes = Math.max(
          0,
          Math.round((checkOutDate.getTime() - checkInDate.getTime()) / (1000 * 60))
        );
        hasIncompletePunch = false;
        punchPairsCount = 1;
      } else if (checkInDate || checkOutDate) {
        actualWorkedMinutes = 0;
        hasIncompletePunch = true;
        punchPairsCount = 0;
      }
    }

    // Execute atomic transaction with Employee FOR SHARE lock + fresh state re-check
    // to close resignation-versus-attendance race conditions deterministically.
    const created = await prisma.$transaction(async (tx) => {
      await acquireEmployeeShareLockSafely(tx, prisma, actor.companyId, employeeId);

      let freshEmployee = targetEmployeeSnapshot;
      if (shouldReloadInTx(tx, prisma, 'employee', 'findUnique')) {
        const reloaded = await tx.employee.findUnique({
          where: { id: employeeId },
          select: {
            id: true,
            companyId: true,
            employeeCode: true,
            fullName: true,
            status: true,
            dateOfJoining: true,
            resignationDate: true,
            lastWorkingDate: true,
            approvedAt: true,
          },
        });
        if (!reloaded || reloaded.companyId !== actor.companyId) {
          const err = new Error('Employee not found in this company.');
          (err as { statusCode?: number }).statusCode = 404;
          throw err;
        }
        freshEmployee = reloaded;
      }

      if (freshEmployee) {
        assertAttendanceEligibility({
          employee: freshEmployee,
          workDate: workDateObj,
          operation: 'MANUAL_CREATE',
        });
      }

      const att = await tx.attendance.create({
        data: {
          companyId: actor.companyId,
          employeeId,
          shiftId,
          workDate: workDateObj,
          checkIn: checkInDate,
          checkOut: checkOutDate,
          status,
          lateMinutes,
          overtimeMinutes: 0, // Prompt: Do not calculate overtime pay or run payroll in this phase
          actualWorkedMinutes,
          hasIncompletePunch,
          punchPairsCount,
          source,
          notes: input.notes?.trim() || null,
        },
        include: {
          employee: {
            select: {
              employeeCode: true,
              fullName: true,
              status: true,
              lastWorkingDate: true,
            },
          },
          shift: { select: { name: true } },
        },
      });

      return att;
    });

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId || actor.id,
      action: 'ATTENDANCE_RECORD',
      entity: 'Attendance',
      entityId: created.id,
      correlationId,
      details: {
        employeeId,
        workDate: workDateStr,
        status,
        lateMinutes,
        source,
      },
    });

    return {
      id: created.id,
      companyId: created.companyId,
      employeeId: created.employeeId,
      employeeCode: created.employee.employeeCode,
      employeeName: created.employee.fullName,
      employeeStatus: (created.employee as any)?.status ?? null,
      employeeLastWorkingDate: normalizePolicyDateOnly((created.employee as any)?.lastWorkingDate),
      shiftId: created.shiftId,
      shiftName: created.shift?.name || null,
      workDate: created.workDate.toISOString().split('T')[0],
      checkIn: created.checkIn ? created.checkIn.toISOString() : null,
      checkOut: created.checkOut ? created.checkOut.toISOString() : null,
      status: created.status as AttendanceStatus,
      lateMinutes: created.lateMinutes,
      overtimeMinutes: created.overtimeMinutes,
      actualWorkedMinutes: (created as any).actualWorkedMinutes ?? actualWorkedMinutes,
      hasIncompletePunch: (created as any).hasIncompletePunch ?? hasIncompletePunch,
      punchPairsCount: (created as any).punchPairsCount ?? punchPairsCount,
      source: created.source as AttendanceSource,
      notes: created.notes,
      createdAt: created.createdAt.toISOString(),
      updatedAt: created.updatedAt.toISOString(),
    };
  }

  /**
   * Updates an existing attendance record
   */
  static async updateAttendance(
    actor: AuthUser,
    id: string,
    input: UpdateAttendanceRequest,
    correlationId?: string
  ): Promise<AttendanceItem> {
    const existing = await prisma.attendance.findUnique({
      where: { id },
      include: {
        employee: {
          select: {
            id: true,
            companyId: true,
            employeeCode: true,
            fullName: true,
            branchId: true,
            status: true,
            dateOfJoining: true,
            resignationDate: true,
            lastWorkingDate: true,
            approvedAt: true,
          },
        },
        shift: { select: { id: true, name: true, startTime: true, graceMinutes: true } },
      },
    });

    if (!existing || existing.companyId !== actor.companyId) {
      const err = new Error('Attendance record not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    // Defense-in-depth: if EMPLOYEE role is granted ATTENDANCE:EDIT via RolePermission override,
    // restrict updates strictly to the employee record linked to actor.userId in actor.companyId.
    if (actor.role === 'EMPLOYEE') {
      const actorUserId = actor.userId || actor.id;
      if (!actorUserId) {
        const err = new Error('Employees are only permitted to update their own attendance records.');
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }
      const selfEmployeeId = await this.getEmployeeIdForUser(actor.companyId, actorUserId);
      if (existing.employeeId !== selfEmployeeId) {
        const err = new Error('Employees are only permitted to update their own attendance records.');
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }
    } else {
      BranchScopePolicy.assertCanAccessRecordBranch(actor, existing.employee?.branchId, {
        action: 'WRITE',
        resourceName: 'attendance record',
      });
    }

    // Phase 5C (Rules 1 & 2): Immediately block manual attendance edits for EXITED employees
    // (including historical records) and dates outside employment boundaries.
    if (existing.employee) {
      assertAttendanceEligibility({
        employee: existing.employee,
        workDate: existing.workDate,
        operation: 'MANUAL_UPDATE',
      });
    }

    const workDateStr = existing.workDate.toISOString().split('T')[0];
    await this.assertPayrollPeriodUnlocked(actor.companyId, existing.workDate, workDateStr);

    const existingPairsCount =
      typeof (existing as any).punchPairsCount === 'number' ? (existing as any).punchPairsCount : 0;
    const hasBiometricIntervalData =
      existingPairsCount > 1 ||
      (await this.hasBiometricEventsOrIntervals(actor.companyId, existing.id));

    if (
      hasBiometricIntervalData &&
      (input.checkIn !== undefined ||
        input.checkOut !== undefined ||
        input.status === 'ABSENT' ||
        input.status === 'ON_LEAVE')
    ) {
      const err = new Error(
        'Cannot manually modify timestamps or change status to ABSENT/ON_LEAVE when biometric punch events or work intervals exist for this attendance record.'
      );
      (err as { statusCode?: number }).statusCode = 409;
      throw err;
    }

    const isProtectedTimingOrAbsenceChange =
      input.checkIn !== undefined ||
      input.checkOut !== undefined ||
      input.status === 'ABSENT' ||
      input.status === 'ON_LEAVE';

    if (existing.source === 'SYSTEM_GENERATED' && isProtectedTimingOrAbsenceChange) {
      const err = new Error(
        'Cannot manually modify timestamps or change status to ABSENT/ON_LEAVE on an attendance record finalized by automatic system check-out (SYSTEM_GENERATED).'
      );
      (err as { statusCode?: number }).statusCode = 409;
      throw err;
    }

    const dataToUpdate: {
      checkIn?: Date | null;
      checkOut?: Date | null;
      shiftId?: string | null;
      status?: AttendanceStatus;
      lateMinutes?: number;
      overtimeMinutes?: number;
      actualWorkedMinutes?: number | null;
      hasIncompletePunch?: boolean;
      punchPairsCount?: number;
      notes?: string | null;
    } = {};

    let effectiveCheckIn = existing.checkIn;
    let effectiveCheckOut = existing.checkOut;

    if (input.checkIn !== undefined) {
      if (input.checkIn === null) {
        effectiveCheckIn = null;
        dataToUpdate.checkIn = null;
      } else {
        effectiveCheckIn = new Date(input.checkIn);
        if (isNaN(effectiveCheckIn.getTime())) {
          const err = new Error('Invalid check-in timestamp.');
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        dataToUpdate.checkIn = effectiveCheckIn;
      }
    }

    if (input.checkOut !== undefined) {
      if (input.checkOut === null) {
        effectiveCheckOut = null;
        dataToUpdate.checkOut = null;
      } else {
        effectiveCheckOut = new Date(input.checkOut);
        if (isNaN(effectiveCheckOut.getTime())) {
          const err = new Error('Invalid check-out timestamp.');
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        dataToUpdate.checkOut = effectiveCheckOut;
      }
    }

    // Validate checkOut >= checkIn
    if (effectiveCheckIn && effectiveCheckOut && effectiveCheckOut.getTime() < effectiveCheckIn.getTime()) {
      const err = new Error('Check-out time cannot be earlier than check-in time.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    let effectiveShift = existing.shift;
    if (input.shiftId !== undefined) {
      if (input.shiftId === null) {
        effectiveShift = null;
        dataToUpdate.shiftId = null;
      } else {
        const s = await prisma.shift.findUnique({
          where: { id: input.shiftId },
          select: { id: true, name: true, companyId: true, startTime: true, graceMinutes: true },
        });
        if (!s || s.companyId !== actor.companyId) {
          const err = new Error('Assigned shift not found in this company.');
          (err as { statusCode?: number }).statusCode = 404;
          throw err;
        }
        effectiveShift = s;
        dataToUpdate.shiftId = s.id;
      }
    }

    // Mandatory policy: Late Arrival and Overtime calculations are forbidden; keep legacy fields at 0.
    if (input.checkIn !== undefined || input.shiftId !== undefined) {
      dataToUpdate.lateMinutes = 0;
      dataToUpdate.overtimeMinutes = 0;
    }

    let effectiveStatus = existing.status as AttendanceStatus;
    if (input.status !== undefined) {
      if (!VALID_STATUSES.includes(input.status)) {
        const err = new Error(`Invalid status '${input.status}'. Allowed: ${VALID_STATUSES.join(', ')}.`);
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      dataToUpdate.status = input.status;
      effectiveStatus = input.status;
    }

    if (input.notes !== undefined) {
      dataToUpdate.notes = input.notes?.trim() || null;
    }

    if (hasBiometricIntervalData) {
      // Preserve biometric interval summary columns (actualWorkedMinutes, hasIncompletePunch, punchPairsCount)
      // on allowed non-timestamp metadata updates (e.g. notes, shiftId, LATE/HALF_DAY/PRESENT).
    } else if (effectiveStatus === 'ABSENT' || effectiveStatus === 'ON_LEAVE') {
      dataToUpdate.actualWorkedMinutes = null;
      dataToUpdate.hasIncompletePunch = false;
      dataToUpdate.punchPairsCount = 0;
    } else if (
      input.checkIn !== undefined ||
      input.checkOut !== undefined ||
      input.status !== undefined
    ) {
      if (effectiveCheckIn && effectiveCheckOut) {
        dataToUpdate.actualWorkedMinutes = Math.max(
          0,
          Math.round((effectiveCheckOut.getTime() - effectiveCheckIn.getTime()) / (1000 * 60))
        );
        dataToUpdate.hasIncompletePunch = false;
        dataToUpdate.punchPairsCount = 1;
      } else if (effectiveCheckIn || effectiveCheckOut) {
        dataToUpdate.actualWorkedMinutes = 0;
        dataToUpdate.hasIncompletePunch = true;
        dataToUpdate.punchPairsCount = 0;
      } else {
        dataToUpdate.actualWorkedMinutes = null;
        dataToUpdate.hasIncompletePunch = false;
        dataToUpdate.punchPairsCount = 0;
      }
    }

    const executeUpdate = async (tx: any) => {
      await acquireEmployeeShareLockSafely(tx, prisma, actor.companyId, existing.employeeId);

      if (shouldReloadInTx(tx, prisma, 'employee', 'findUnique')) {
        const freshEmployee = await tx.employee.findUnique({
          where: { id: existing.employeeId },
          select: {
            id: true,
            companyId: true,
            employeeCode: true,
            fullName: true,
            status: true,
            dateOfJoining: true,
            resignationDate: true,
            lastWorkingDate: true,
            approvedAt: true,
          },
        });
        if (!freshEmployee || freshEmployee.companyId !== actor.companyId) {
          const err = new Error('Employee not found in this company.');
          (err as { statusCode?: number }).statusCode = 404;
          throw err;
        }
        assertAttendanceEligibility({
          employee: freshEmployee,
          workDate: existing.workDate,
          operation: 'MANUAL_UPDATE',
        });
      }

      return tx.attendance.update({
        where: isProtectedTimingOrAbsenceChange
          ? { id, source: { not: 'SYSTEM_GENERATED' } }
          : { id },
        data: dataToUpdate,
        include: {
          employee: {
            select: {
              employeeCode: true,
              fullName: true,
              status: true,
              lastWorkingDate: true,
            },
          },
          shift: { select: { name: true } },
        },
      });
    };

    const hasMockedTx =
      typeof (prisma.$transaction as { mock?: unknown })?.mock === 'object';
    const shouldUseInteractiveTx =
      process.env.NODE_ENV !== 'test' ||
      process.env.COREERP_INTEGRATION_TEST_MODE === 'true' ||
      hasMockedTx;

    let updated: any;
    try {
      updated = shouldUseInteractiveTx
        ? await prisma.$transaction(executeUpdate)
        : await executeUpdate(prisma);
    } catch (err: any) {
      if (isProtectedTimingOrAbsenceChange && err?.code === 'P2025') {
        const conflictErr = new Error(
          'Attendance record was concurrently finalized by automatic system check-out (SYSTEM_GENERATED) and cannot be overwritten.'
        );
        (conflictErr as { statusCode?: number }).statusCode = 409;
        throw conflictErr;
      }
      throw err;
    }

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId || actor.id,
      action: 'ATTENDANCE_UPDATE',
      entity: 'Attendance',
      entityId: updated.id,
      correlationId,
      details: { updatedFields: Object.keys(dataToUpdate) },
    });

    return {
      id: updated.id,
      companyId: updated.companyId,
      employeeId: updated.employeeId,
      employeeCode: updated.employee.employeeCode,
      employeeName: updated.employee.fullName,
      employeeStatus: (updated.employee as any)?.status ?? null,
      employeeLastWorkingDate: normalizePolicyDateOnly((updated.employee as any)?.lastWorkingDate),
      shiftId: updated.shiftId,
      shiftName: updated.shift?.name || null,
      workDate: updated.workDate.toISOString().split('T')[0],
      checkIn: updated.checkIn ? updated.checkIn.toISOString() : null,
      checkOut: updated.checkOut ? updated.checkOut.toISOString() : null,
      status: updated.status as AttendanceStatus,
      lateMinutes: updated.lateMinutes,
      overtimeMinutes: updated.overtimeMinutes,
      actualWorkedMinutes:
        typeof updated.actualWorkedMinutes === 'number'
          ? updated.actualWorkedMinutes
          : updated.checkIn && updated.checkOut
          ? Math.max(0, Math.round((updated.checkOut.getTime() - updated.checkIn.getTime()) / 60000))
          : null,
      hasIncompletePunch:
        typeof updated.hasIncompletePunch === 'boolean'
          ? updated.hasIncompletePunch
          : Boolean((updated.checkIn && !updated.checkOut) || (!updated.checkIn && updated.checkOut)),
      punchPairsCount:
        typeof updated.punchPairsCount === 'number'
          ? updated.punchPairsCount
          : updated.checkIn && updated.checkOut
          ? 1
          : 0,
      source: updated.source as AttendanceSource,
      notes: updated.notes,
      createdAt: updated.createdAt.toISOString(),
      updatedAt: updated.updatedAt.toISOString(),
    };
  }

  /**
   * Stage 1.4: Computes employee pre-logout working-hours summary
   * Strictly read-only: does NOT create or alter attendance check-out punches
   */
  static async getWorkingHoursSummary(actor: AuthUser, employeeId?: string): Promise<WorkingHoursSummary> {
    const canEvaluateRolePermissions =
      typeof (prisma as any)?.rolePermission?.findUnique === 'function' ||
      process.env.VITEST !== 'true' ||
      process.env.COREERP_INTEGRATION_TEST_MODE === 'true';
    if (canEvaluateRolePermissions) {
      const allowed = await PermissionService.hasPermission(
        actor.companyId,
        actor.role,
        'ATTENDANCE',
        'VIEW'
      );
      if (!allowed) {
        const err = new Error(
          `Access denied: role "${actor.role}" lacks permission for ATTENDANCE:VIEW.`
        ) as Error & { statusCode?: number; code?: string };
        err.statusCode = 403;
        err.code = 'FORBIDDEN_PERMISSION_DENIED';
        throw err;
      }
    }

    let targetEmployeeId = employeeId;
    if (actor.role === 'EMPLOYEE' || !targetEmployeeId) {
      targetEmployeeId = await this.getEmployeeIdForUser(actor.companyId, actor.userId || actor.id);
    }

    const employee = await prisma.employee.findUnique({
      where: { id: targetEmployeeId },
      include: {
        company: { select: { id: true, timezone: true } },
        shift: { select: { id: true, name: true, startTime: true, endTime: true, isOvernight: true } },
      },
    });

    if (!employee || employee.companyId !== actor.companyId) {
      const err = new Error('Employee not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    if (
      actor.role !== 'EMPLOYEE' &&
      employee.userId !== (actor.userId || actor.id)
    ) {
      BranchScopePolicy.assertCanAccessRecordBranch(actor, employee.branchId, {
        action: 'READ',
        resourceName: 'working hours summary',
      });
    }

    const timezone = employee.company?.timezone || 'UTC';
    let todayStr: string;
    try {
      todayStr = new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date());
    } catch {
      todayStr = new Date().toISOString().split('T')[0];
    }

    const todayDate = new Date(`${todayStr}T00:00:00.000Z`);

    // Fetch today's attendance record
    let attendance = await prisma.attendance.findFirst({
      where: {
        companyId: actor.companyId,
        employeeId: targetEmployeeId,
        workDate: todayDate,
      },
      include: {
        shift: { select: { id: true, name: true, startTime: true, endTime: true, isOvernight: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const policyRevisions = await WorkPolicyService.listRevisionsForEmployee(
      actor.companyId,
      targetEmployeeId,
      prisma
    );

    // Overnight shift support: resolve the effective-dated work policy applicable to the previous
    // local work date (falling back to employee.shift when no policy revisions exist) instead of
    // checking only the current employee.shift snapshot.
    if (!attendance) {
      const yesterdayStr = addCalendarDaysToDateStr(todayStr, -1);
      const yesterdayPolicy = WorkPolicyService.resolvePolicyForDate({
        date: yesterdayStr,
        employee: employee as any,
        revisions: policyRevisions,
      });

      if (yesterdayPolicy.shift?.isOvernight) {
        const yesterdayDate = new Date(`${yesterdayStr}T00:00:00.000Z`);
        const yesterdayAtt = await prisma.attendance.findFirst({
          where: {
            companyId: actor.companyId,
            employeeId: targetEmployeeId,
            workDate: yesterdayDate,
            checkIn: { not: null },
          },
          include: {
            shift: { select: { id: true, name: true, startTime: true, endTime: true, isOvernight: true } },
          },
          orderBy: { createdAt: 'desc' },
        });

        if (
          yesterdayAtt &&
          (!yesterdayAtt.checkOut || Date.now() - yesterdayAtt.checkIn!.getTime() < 24 * 60 * 60 * 1000)
        ) {
          attendance = yesterdayAtt;
        }
      }
    }

    const referenceWorkDateStr = attendance
      ? attendance.workDate.toISOString().split('T')[0]
      : todayStr;
    const effectivePolicy = WorkPolicyService.resolvePolicyForDate({
      date: referenceWorkDateStr,
      employee: employee as any,
      revisions: policyRevisions,
      attendanceShiftOverride: (attendance?.shift as ShiftDurationShape | null) || null,
    });

    const effectiveShift =
      effectivePolicy.shift ||
      attendance?.shift ||
      (effectivePolicy.source === 'EMPLOYEE_FALLBACK' ? employee.shift : null);
    const expectedMinutes = effectivePolicy.effectiveDailyRequiredMinutes ?? 0;
    const expectedDurationHours = effectivePolicy.effectiveDailyWorkingHours;
    const shiftSchedule =
      effectivePolicy.shiftSchedule ||
      (expectedDurationHours !== null ? `Custom Schedule (${expectedDurationHours}h/day)` : null);

    let status: WorkingHoursStatus;
    let statusMessage: string;
    let requiresAttendanceAction = false;
    let workedDurationHours: number | null = null;
    let shortDurationMinutes = 0;
    let overtimeDurationMinutes = 0;

    const punchPairsCount =
      typeof (attendance as any)?.punchPairsCount === 'number'
        ? (attendance as any).punchPairsCount
        : attendance?.checkIn && attendance?.checkOut && attendance.checkOut.getTime() >= attendance.checkIn.getTime()
        ? 1
        : 0;
    const hasIncompletePunch = attendance
      ? typeof (attendance as any).hasIncompletePunch === 'boolean'
        ? (attendance as any).hasIncompletePunch
        : Boolean((attendance.checkIn && !attendance.checkOut) || (!attendance.checkIn && attendance.checkOut))
      : false;
    const actualWorkedMinutes = attendance
      ? typeof (attendance as any).actualWorkedMinutes === 'number'
        ? (attendance as any).actualWorkedMinutes
        : attendance.checkIn && attendance.checkOut
        ? Math.round((attendance.checkOut.getTime() - attendance.checkIn.getTime()) / (1000 * 60))
        : null
      : null;

    if (effectivePolicy.effectiveDailyRequiredMinutes === null) {
      status = 'NO_SHIFT_ASSIGNED';
      statusMessage = 'No working shift is assigned to your employee account. Daily required working hours are unavailable. Logging out of CoreERP will NOT record attendance.';
    } else if (!attendance || (!attendance.checkIn && !attendance.checkOut)) {
      status = 'MISSING_CHECK_IN';
      statusMessage = 'No attendance check-in has been logged for your account today. Logging out of CoreERP will NOT record attendance.';
      requiresAttendanceAction = true;
    } else if (hasIncompletePunch || (attendance.checkIn && !attendance.checkOut) || (!attendance.checkIn && attendance.checkOut)) {
      status = 'INCOMPLETE_ATTENDANCE';
      if (attendance.checkIn && !attendance.checkOut && punchPairsCount === 0) {
        const checkInTimeLocal = formatTimeInTimezone(attendance.checkIn, timezone, {
          includeZoneAbbr: true,
        });
        statusMessage = `Attendance Incomplete: You checked in today at ${checkInTimeLocal}, but have not recorded a check-out punch. Logging out of CoreERP will NOT record your check-out. Please punch out on the Attendance page if your workday has ended.`;
      } else {
        const workedSoFarHours =
          actualWorkedMinutes !== null ? Math.round((actualWorkedMinutes / 60) * 100) / 100 : null;
        workedDurationHours = workedSoFarHours;
        statusMessage = `Attendance Incomplete: You have an incomplete punch sequence recorded for today${
          workedSoFarHours !== null ? ` (${workedSoFarHours}h completed in paired sessions)` : ''
        }. Logging out of CoreERP will NOT close your punch sequence.`;
      }
      requiresAttendanceAction = true;
    } else if (actualWorkedMinutes !== null) {
      const workedMinutes = actualWorkedMinutes;
      workedDurationHours = Math.round((workedMinutes / 60) * 100) / 100;
      const scheduleTargetLabel = effectiveShift
        ? `your scheduled ${expectedDurationHours}h shift`
        : `your ${expectedDurationHours}h daily working schedule`;

      if (workedMinutes < 0) {
        status = 'DATA_REQUIRES_REVIEW';
        statusMessage = 'Attendance punch timestamps require administrative review because check-out timestamp is earlier than check-in.';
      } else if (workedMinutes < expectedMinutes) {
        status = 'SHORT_HOURS';
        shortDurationMinutes = expectedMinutes - workedMinutes;
        const shortH = Math.floor(shortDurationMinutes / 60);
        const shortM = shortDurationMinutes % 60;
        const shortDurationStr = shortH > 0 ? `${shortH}h ${shortM}m` : `${shortM}m`;
        statusMessage = `Short Hours: You completed ${workedDurationHours}h of work today, which is short by ${shortDurationStr} of ${scheduleTargetLabel}.`;
      } else if (workedMinutes > expectedMinutes) {
        // Mandatory policy: Extra Time is NOT Overtime, carries no overtime pay or leave credit,
        // and never offsets Short Time on other days. Keep overtimeDurationMinutes = 0 and status = HOURS_COMPLETED.
        status = 'HOURS_COMPLETED';
        overtimeDurationMinutes = 0;
        const extraMinutes = workedMinutes - expectedMinutes;
        const exH = Math.floor(extraMinutes / 60);
        const exM = extraMinutes % 60;
        const exStr = exH > 0 ? `${exH}h ${exM}m` : `${exM}m`;
        statusMessage = `Workday Complete: You completed ${workedDurationHours}h of work today (${exStr} above ${scheduleTargetLabel}). Extra time is retained for attendance records only.`;
      } else {
        status = 'HOURS_COMPLETED';
        overtimeDurationMinutes = 0;
        statusMessage = effectiveShift
          ? `Shift Complete: You have completed your scheduled ${expectedDurationHours}h working hours for today.`
          : `Workday Complete: You have completed your ${expectedDurationHours}h required working hours for today.`;
      }
    } else {
      status = 'DATA_REQUIRES_REVIEW';
      statusMessage = 'Attendance record data requires review by an administrator.';
    }

    return {
      workDate: todayStr,
      timezone,
      employeeId: employee.id,
      employeeName: employee.fullName,
      employeeCode: employee.employeeCode,
      shiftId: effectiveShift?.id || null,
      shiftName: effectiveShift?.name || null,
      shiftSchedule,
      expectedDurationHours,
      checkIn: attendance?.checkIn ? attendance.checkIn.toISOString() : null,
      checkOut: attendance?.checkOut ? attendance.checkOut.toISOString() : null,
      workedDurationHours,
      actualWorkedMinutes,
      punchPairsCount,
      hasIncompletePunch,
      shortDurationMinutes,
      overtimeDurationMinutes,
      status,
      statusMessage,
      requiresAttendanceAction,
    };
  }

  /**
   * Stage 1.4: Retrieves Admin-visible notifications for attendance and shift events
   * Strictly tenant-isolated, role-protected, and deduplicated
   */
  static async getAdminNotifications(actor: AuthUser): Promise<{ items: AdminNotificationItem[]; total: number }> {
    if (!['SUPER_ADMIN', 'ADMIN', 'VICE_ADMIN'].includes(actor.role)) {
      const err = new Error('Access denied: Admin notifications are restricted to administrators.');
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    const company = await prisma.company.findUnique({
      where: { id: actor.companyId },
      select: { timezone: true },
    });
    const timezone = company?.timezone || 'UTC';
    let todayStr: string;
    try {
      todayStr = new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date());
    } catch {
      todayStr = new Date().toISOString().split('T')[0];
    }

    const activeEmployees = await prisma.employee.findMany({
      where: { companyId: actor.companyId, status: 'ACTIVE' },
      include: {
        shift: { select: { id: true, name: true, startTime: true, endTime: true, isOvernight: true } },
      },
      orderBy: { employeeCode: 'asc' },
    });

    const sevenDaysAgo = new Date(`${todayStr}T00:00:00.000Z`);
    sevenDaysAgo.setUTCDate(sevenDaysAgo.getUTCDate() - 7);

    const recentAttendances = await prisma.attendance.findMany({
      where: {
        companyId: actor.companyId,
        workDate: { gte: sevenDaysAgo },
      },
      include: {
        employee: {
          select: {
            id: true,
            fullName: true,
            employeeCode: true,
            dailyWorkingHours: true,
            monthlyLeaveAllowance: true,
            shiftId: true,
            shift: { select: { id: true, name: true, startTime: true, endTime: true, isOvernight: true } },
          },
        },
        shift: { select: { id: true, name: true, startTime: true, endTime: true, isOvernight: true } },
      },
      orderBy: [{ workDate: 'desc' }, { createdAt: 'desc' }],
    });

    const allEmployeeIds = Array.from(
      new Set([
        ...activeEmployees.map((e) => e.id),
        ...recentAttendances.map((a) => a.employeeId),
      ])
    );
    const policyMap = await WorkPolicyService.listRevisionsForEmployees(
      actor.companyId,
      allEmployeeIds,
      prisma
    );

    const notificationsMap = new Map<string, AdminNotificationItem>();

    // 1. Unassigned Working Schedules (only flag if neither Shift nor dailyWorkingHours is configured)
    for (const emp of activeEmployees) {
      const todayPolicy = WorkPolicyService.resolvePolicyForDate({
        date: todayStr,
        employee: emp as any,
        revisions: policyMap.get(emp.id) || [],
      });
      if (todayPolicy.effectiveDailyRequiredMinutes === null) {
        const id = `${emp.id}_NO_SHIFT_ASSIGNED_${todayStr}`;
        notificationsMap.set(id, {
          id,
          companyId: actor.companyId,
          type: 'NO_SHIFT_ASSIGNED',
          severity: 'WARN',
          title: 'Unassigned Working Schedule',
          message: `${emp.fullName} (${emp.employeeCode}) has no assigned shift. Configured working hours are unavailable.`,
          employeeId: emp.id,
          employeeName: emp.fullName,
          employeeCode: emp.employeeCode,
          workDate: todayStr,
          actionUrl: '/employees',
          createdAt: new Date().toISOString(),
        });
      }
    }

    // 2. Attendance Events (Incomplete Punch, Short Hours, Hours Completed, Data Review)
    for (const att of recentAttendances) {
      const workDateStr = att.workDate.toISOString().split('T')[0];
      const dayPolicy = WorkPolicyService.resolvePolicyForDate({
        date: workDateStr,
        employee: (att.employee as any) || {},
        revisions: policyMap.get(att.employee.id) || [],
        attendanceShiftOverride: (att.shift as ShiftDurationShape | null) || null,
      });

      const isIncomplete =
        typeof (att as any).hasIncompletePunch === 'boolean'
          ? (att as any).hasIncompletePunch
          : Boolean((att.checkIn && !att.checkOut) || (!att.checkIn && att.checkOut));

      const workedMin =
        typeof (att as any).actualWorkedMinutes === 'number'
          ? (att as any).actualWorkedMinutes
          : att.checkIn && att.checkOut
          ? Math.round((att.checkOut.getTime() - att.checkIn.getTime()) / (1000 * 60))
          : null;

      if (isIncomplete || (att.checkIn && !att.checkOut) || (!att.checkIn && att.checkOut)) {
        const id = `${att.employee.id}_INCOMPLETE_PUNCH_${workDateStr}`;
        if (!notificationsMap.has(id)) {
          notificationsMap.set(id, {
            id,
            companyId: actor.companyId,
            type: 'INCOMPLETE_PUNCH',
            severity: 'WARN',
            title: 'Missing Check-Out Punch',
            message:
              !att.checkIn && att.checkOut
                ? `${att.employee.fullName} (${att.employee.employeeCode}) recorded check-out on ${workDateStr} without matching check-in.`
                : `${att.employee.fullName} (${att.employee.employeeCode}) checked in on ${workDateStr} but has no check-out punch.`,
            employeeId: att.employee.id,
            employeeName: att.employee.fullName,
            employeeCode: att.employee.employeeCode,
            workDate: workDateStr,
            actionUrl: '/attendance',
            createdAt: att.updatedAt.toISOString(),
          });
        }
      } else if (workedMin !== null && workedMin < 0) {
        const id = `${att.employee.id}_ATTENDANCE_REVIEW_REQUIRED_${workDateStr}`;
        if (!notificationsMap.has(id)) {
          notificationsMap.set(id, {
            id,
            companyId: actor.companyId,
            type: 'ATTENDANCE_REVIEW_REQUIRED',
            severity: 'ERROR',
            title: 'Attendance Punch Inversion',
            message: `Check-out timestamp is earlier than check-in for ${att.employee.fullName} on ${workDateStr}.`,
            employeeId: att.employee.id,
            employeeName: att.employee.fullName,
            employeeCode: att.employee.employeeCode,
            workDate: workDateStr,
            actionUrl: '/attendance',
            createdAt: att.updatedAt.toISOString(),
          });
        }
      } else if (
        workedMin !== null &&
        dayPolicy.effectiveDailyRequiredMinutes !== null &&
        dayPolicy.effectiveDailyRequiredMinutes > 0
      ) {
        const expectedMin = dayPolicy.effectiveDailyRequiredMinutes;
        if (workedMin < expectedMin) {
          const id = `${att.employee.id}_SHORT_HOURS_${workDateStr}`;
          if (!notificationsMap.has(id)) {
            const shortMin = expectedMin - workedMin;
            const shortH = Math.floor(shortMin / 60);
            const shortM = shortMin % 60;
            const shortStr = shortH > 0 ? `${shortH}h ${shortM}m` : `${shortM}m`;
            notificationsMap.set(id, {
              id,
              companyId: actor.companyId,
              type: 'SHORT_HOURS',
              severity: 'WARN',
              title: 'Short Hours Recorded',
              message: `${att.employee.fullName} (${att.employee.employeeCode}) was short by ${shortStr} of scheduled shift on ${workDateStr}.`,
              employeeId: att.employee.id,
              employeeName: att.employee.fullName,
              employeeCode: att.employee.employeeCode,
              workDate: workDateStr,
              actionUrl: '/attendance',
              createdAt: att.updatedAt.toISOString(),
            });
          }
        } else if (workedMin >= expectedMin) {
          const id = `${att.employee.id}_HOURS_COMPLETED_${workDateStr}`;
          if (!notificationsMap.has(id)) {
            const workedH = (workedMin / 60).toFixed(1);
            notificationsMap.set(id, {
              id,
              companyId: actor.companyId,
              type: 'HOURS_COMPLETED',
              severity: 'INFO',
              title: 'Shift Hours Completed',
              message: `${att.employee.fullName} (${att.employee.employeeCode}) completed required shift duration (${workedH}h worked) on ${workDateStr}.`,
              employeeId: att.employee.id,
              employeeName: att.employee.fullName,
              employeeCode: att.employee.employeeCode,
              workDate: workDateStr,
              actionUrl: '/attendance',
              createdAt: att.updatedAt.toISOString(),
            });
          }
        }
      }
    }

    const items = Array.from(notificationsMap.values());
    return { items, total: items.length };
  }

  /**
   * Derives currently checked-in employees strictly from biometric attendance records
   * and processed biometric raw punches without any 100-row cap.
   * Covers overnight/cross-midnight shifts by inspecting [yesterdayLocalDate, todayLocalDate].
   */
  static async listOnlineBiometricEmployees(
    actor: AuthUser,
    options?: { branchId?: string }
  ): Promise<OnlineEmployeesResponse> {
    if (actor.role === 'EMPLOYEE') {
      const err = new Error(
        'Access denied. Employee self-service accounts cannot view company-wide online presence.'
      ) as Error & { statusCode?: number; code?: string };
      err.statusCode = 403;
      err.code = 'FORBIDDEN_PERMISSION_DENIED';
      throw err;
    }

    const scope = BranchScopePolicy.resolveReadScope(actor, options?.branchId);
    const branchFilterValue = BranchScopePolicy.buildBranchIdFilterValue(scope);
    const allowedScopeSet =
      scope.scopedBranchIds !== null ? new Set(scope.scopedBranchIds) : null;

    const companyId = actor.companyId;
    const timezone = await resolveStrictCompanyTimezone(companyId);
    const todayDate = formatDateInTimezone(new Date(), timezone);
    const yesterdayDate = addCalendarDaysToDateStr(todayDate, -1);
    const workDatesEvaluated = [yesterdayDate, todayDate];

    const rangeStartUtc = computeLocalDateStartUtc(yesterdayDate, timezone);
    const rangeEndUtc = computeLocalDateEndUtc(todayDate, timezone);
    const includeIntervals = canUsePrismaDelegate(prisma, 'attendanceInterval', 'findMany');

    const [attendances, rawPunches, dbBranches, terminals] = await Promise.all([
      prisma.attendance.findMany({
        where: {
          companyId,
          source: 'BIOMETRIC',
          workDate: {
            gte: new Date(`${yesterdayDate}T00:00:00.000Z`),
            lte: new Date(`${todayDate}T23:59:59.999Z`),
          },
          employee: {
            companyId,
            status: 'ACTIVE',
            ...(branchFilterValue !== undefined ? { branchId: branchFilterValue } : {}),
          },
        },
        orderBy: [{ workDate: 'desc' }, { updatedAt: 'desc' }],
        include: {
          shift: {
            select: {
              id: true,
              code: true,
              name: true,
              startTime: true,
              endTime: true,
              isOvernight: true,
              graceMinutes: true,
            },
          },
          employee: {
            select: {
              id: true,
              employeeCode: true,
              fullName: true,
              photoUrl: true,
              phone: true,
              branchId: true,
              dailyWorkingHours: true,
              monthlyLeaveAllowance: true,
              shiftId: true,
              shift: {
                select: {
                  id: true,
                  code: true,
                  name: true,
                  startTime: true,
                  endTime: true,
                  isOvernight: true,
                  graceMinutes: true,
                },
              },
              branch: { select: { id: true, code: true, name: true } },
              department: { select: { name: true } },
              designation: { select: { name: true } },
            },
          },
          ...(includeIntervals
            ? { intervals: { orderBy: { sequence: 'asc' as const } } }
            : {}),
        },
      }),
      prisma.rawPunchLog.findMany({
        where: {
          companyId,
          matchedEmployeeId: { not: null },
          matchedEmployee: {
            companyId,
            status: 'ACTIVE',
            ...(branchFilterValue !== undefined ? { branchId: branchFilterValue } : {}),
          },
          syncStatus: { notIn: ['IGNORED', 'ERROR'] },
          punchTime: {
            gte: rangeStartUtc,
            lte: rangeEndUtc,
          },
        },
        orderBy: [{ punchTime: 'desc' }],
        include: {
          terminal: {
            select: {
              id: true,
              name: true,
              terminalModel: true,
              branchId: true,
              branch: { select: { id: true, code: true, name: true } },
            },
          },
          attendanceEvent: { select: { inOutMode: true } },
        },
      }),
      prisma.branch.findMany({
        where: {
          companyId,
          isActive: true,
          ...(branchFilterValue !== undefined ? { id: branchFilterValue } : {}),
        },
        orderBy: [{ isHeadquarters: 'desc' }, { name: 'asc' }],
      }),
      prisma.biometricTerminal.findMany({
        where: {
          companyId,
          isActive: true,
          ...(branchFilterValue !== undefined ? { branchId: branchFilterValue } : {}),
        },
        select: {
          id: true,
          name: true,
          terminalModel: true,
          branchId: true,
          branch: { select: { id: true, code: true, name: true } },
        },
      }),
    ]);

    const branchById = new Map<string, CompanyBranchItem>();
    for (const b of dbBranches) {
      branchById.set(b.id, {
        id: b.id,
        companyId: b.companyId,
        code: b.code,
        name: b.name,
        city: b.city || '',
        timezone: b.timezone || timezone,
        address: b.address ?? null,
        isHeadquarters: Boolean(b.isHeadquarters),
        isActive: Boolean(b.isActive),
        createdAt: b.createdAt.toISOString(),
      });
    }

    const latestPunchByEmployeeId = new Map<string, any>();
    const latestCheckInByEmployeeId = new Map<string, any>();
    for (const punch of rawPunches) {
      if (!punch.matchedEmployeeId) continue;
      if (!latestPunchByEmployeeId.has(punch.matchedEmployeeId)) {
        latestPunchByEmployeeId.set(punch.matchedEmployeeId, punch);
      }
      const mode: PunchInOutMode = punch.attendanceEvent?.inOutMode ?? punch.inOutMode;
      if (
        (mode === 'CHECK_IN' || mode === 'BREAK_IN') &&
        !latestCheckInByEmployeeId.has(punch.matchedEmployeeId)
      ) {
        latestCheckInByEmployeeId.set(punch.matchedEmployeeId, punch);
      }
    }

    const terminalById = new Map<string, any>();
    for (const term of terminals) {
      terminalById.set(term.id, term);
    }

    const evaluatedEmployeeIds = Array.from(
      new Set((attendances as any[]).map((att) => att.employeeId).filter(Boolean))
    );
    const policyRevisionsByEmployee = await WorkPolicyService.listRevisionsForEmployees(
      companyId,
      evaluatedEmployeeIds,
      prisma,
      {
        startDate: new Date(`${yesterdayDate}T00:00:00.000Z`),
        endDate: new Date(`${todayDate}T23:59:59.999Z`),
      }
    );

    // Track employees who already have an attendance record for todayDate so a newer
    // closed record today prevents a stale previous-day unclosed row from surfacing.
    const employeesWithTodayRecord = new Set<string>();
    for (const att of attendances as any[]) {
      const wDate =
        att.workDate instanceof Date
          ? att.workDate.toISOString().split('T')[0]
          : String(att.workDate).split('T')[0];
      if (wDate === todayDate && att.employeeId) {
        employeesWithTodayRecord.add(att.employeeId);
      }
    }

    const nowMs = Date.now();
    const STALE_SHIFTLESS_YESTERDAY_MAX_AGE_MS = 14 * 3600_000;
    const STALE_OVERNIGHT_YESTERDAY_MAX_AGE_MS = 16 * 3600_000;

    const unassignedBranchId = 'UNASSIGNED';
    let needsUnassignedBucket =
      scope.isCompanyWide && scope.scopedBranchIds === null && branchById.size === 0;
    const onlineByEmployeeId = new Map<string, OnlineEmployeeItem>();

    for (const att of attendances as any[]) {
      const emp = att.employee;
      if (!emp || onlineByEmployeeId.has(att.employeeId)) continue;

      const workDateStr =
        att.workDate instanceof Date
          ? att.workDate.toISOString().split('T')[0]
          : String(att.workDate).split('T')[0];

      if (workDateStr === yesterdayDate && employeesWithTodayRecord.has(att.employeeId)) {
        continue;
      }

      let activeCheckInDate: Date | null = null;
      if (Array.isArray(att.intervals) && att.intervals.length > 0) {
        const sortedIntervals = [...att.intervals].sort((a, b) => a.sequence - b.sequence);
        const openInterval = [...sortedIntervals]
          .reverse()
          .find((iv) => Boolean(iv.checkIn) && !iv.checkOut);
        if (openInterval?.checkIn) {
          activeCheckInDate = new Date(openInterval.checkIn);
        }
      } else if (att.checkIn && !att.checkOut) {
        activeCheckInDate = new Date(att.checkIn);
      }

      if (!activeCheckInDate) continue;

      // Guard against stale previous-day open attendance rows when auto-checkout did not run
      if (workDateStr === yesterdayDate) {
        const elapsedMs = nowMs - activeCheckInDate.getTime();
        const policy = WorkPolicyService.resolvePolicyForDate({
          date: yesterdayDate,
          employee: {
            shiftId: emp.shiftId ?? null,
            shift: emp.shift ?? null,
            dailyWorkingHours: emp.dailyWorkingHours ?? null,
            monthlyLeaveAllowance: emp.monthlyLeaveAllowance ?? null,
          },
          revisions: policyRevisionsByEmployee.get(att.employeeId) || [],
          attendanceShiftOverride: att.shift ?? null,
        });

        if (policy.shift) {
          if (!policy.shift.isOvernight) {
            continue;
          }
          if (elapsedMs > STALE_OVERNIGHT_YESTERDAY_MAX_AGE_MS) {
            continue;
          }
        } else if (elapsedMs > STALE_SHIFTLESS_YESTERDAY_MAX_AGE_MS) {
          continue;
        }
      }

      // Double-check raw punch logs so an explicit CHECK_OUT never lags behind
      const latestRaw = latestPunchByEmployeeId.get(att.employeeId);
      if (latestRaw) {
        const latestMode: PunchInOutMode =
          latestRaw.attendanceEvent?.inOutMode ?? latestRaw.inOutMode;
        if (
          latestMode === 'CHECK_OUT' &&
          new Date(latestRaw.punchTime).getTime() >= activeCheckInDate.getTime()
        ) {
          continue;
        }
      }

      const checkInPunch = latestCheckInByEmployeeId.get(att.employeeId) || latestRaw;
      const punchTerminal =
        checkInPunch?.terminal ||
        (checkInPunch?.terminalId ? terminalById.get(checkInPunch.terminalId) : undefined);

      // Policy #1: Attendance & presence belong strictly to the employee's home branch,
      // never to the biometric terminal's branch when an employee visits another location.
      const resolvedBranchId =
        emp.branchId && branchById.has(emp.branchId) ? emp.branchId : unassignedBranchId;

      if (resolvedBranchId === unassignedBranchId) {
        if (!scope.isCompanyWide || allowedScopeSet !== null) {
          continue;
        }
        needsUnassignedBucket = true;
      } else if (allowedScopeSet && !allowedScopeSet.has(resolvedBranchId)) {
        continue;
      }

      const branchObj = branchById.get(resolvedBranchId);

      onlineByEmployeeId.set(att.employeeId, {
        employeeId: emp.id,
        companyId,
        employeeCode: emp.employeeCode,
        fullName: emp.fullName,
        photoUrl: emp.photoUrl ?? null,
        phone: emp.phone ?? null,
        departmentName: emp.department?.name ?? null,
        designationName: emp.designation?.name ?? null,
        branchId: resolvedBranchId,
        branchName: branchObj?.name || 'Unassigned / Main Location',
        deviceId: punchTerminal?.id || checkInPunch?.terminalId || 'biometric-device',
        deviceName: punchTerminal?.name || 'Registered Biometric Terminal',
        deviceModel: punchTerminal?.terminalModel || 'Biometric Terminal',
        workDate: workDateStr,
        checkInTime: activeCheckInDate.toISOString(),
        lastPunchTime: latestRaw?.punchTime
          ? new Date(latestRaw.punchTime).toISOString()
          : activeCheckInDate.toISOString(),
        source: 'BIOMETRIC',
        sourceOrigin: 'LIVE_API',
      });
    }

    let branches = Array.from(branchById.values());
    if (
      scope.isCompanyWide &&
      scope.scopedBranchIds === null &&
      needsUnassignedBucket &&
      !branchById.has(unassignedBranchId)
    ) {
      branches.push({
        id: unassignedBranchId,
        companyId,
        code: 'UNASSIGNED',
        name: 'Unassigned / Main Location',
        city: '',
        timezone,
        address: null,
        isHeadquarters: branchById.size === 0,
        isActive: true,
        createdAt: new Date(0).toISOString(),
      });
    }

    if (allowedScopeSet) {
      branches = branches.filter((b) => allowedScopeSet.has(b.id));
    }

    let items = Array.from(onlineByEmployeeId.values()).sort(
      (a, b) => new Date(b.checkInTime).getTime() - new Date(a.checkInTime).getTime()
    );

    if (allowedScopeSet) {
      items = items.filter((item) => allowedScopeSet.has(item.branchId));
    }

    return {
      companyId,
      timezone,
      workDatesEvaluated,
      totalOnline: items.length,
      items,
      branches,
      loadedAtIso: new Date().toISOString(),
    };
  }
}

