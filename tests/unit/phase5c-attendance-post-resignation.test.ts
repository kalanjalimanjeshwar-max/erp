import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import {
  evaluateAttendanceEligibility,
  assertAttendanceEligibility,
  assertManualAttendanceSourceOnly,
  isPunchBeforeEmployeeEffectiveStart,
  ATTENDANCE_OUTSIDE_EMPLOYMENT_WINDOW_CODE,
  INVALID_ATTENDANCE_SOURCE_CODE,
} from '../../src/server/security/attendance-eligibility.policy.js';
import { EMPLOYEE_EXITED_IMMUTABLE_CODE } from '../../src/server/security/exited-employee.policy.js';
import { AttendanceService } from '../../src/server/services/attendance.service.js';
import { LeaveService } from '../../src/server/services/leave.service.js';
import {
  BiometricMappingService,
  BIOMETRIC_MAPPINGS_SETTING_KEY,
} from '../../src/server/services/biometric-mapping.service.js';
import { PunchReconciliationService } from '../../src/server/services/punch-reconciliation.service.js';
import { AutoCheckoutService } from '../../src/server/services/auto-checkout.service.js';
import { BiometricService } from '../../src/server/services/biometric.service.js';
import { BiometricController } from '../../src/server/controllers/biometric.controller.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { AuthUser } from '../../src/shared/types.js';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_COMPANY_ID = '22222222-2222-4222-8222-222222222222';
const BRANCH_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BRANCH_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TERMINAL_PRIMARY = '33333333-3333-4333-8333-333333333331';
const TERMINAL_SECONDARY = '33333333-3333-4333-8333-333333333332';
const EMP_E1_ID = '44444444-4444-4444-8444-444444444401';
const EMP_E2_ID = '44444444-4444-4444-8444-444444444402';
const EMP_E3_ID = '44444444-4444-4444-8444-444444444403';
const USER_ADMIN_ID = '55555555-5555-4555-8555-555555555501';

const adminActor: AuthUser = {
  id: USER_ADMIN_ID,
  userId: USER_ADMIN_ID,
  companyId: COMPANY_ID,
  email: 'admin@coreerp.local',
  fullName: 'Company Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
  allowedBranchIds: [],
  defaultBranchId: null,
  isCompanyWide: true,
  effectivePermissions: {} as any,
};

const branchAdminActor: AuthUser = {
  ...adminActor,
  id: '55555555-5555-4555-8555-555555555502',
  userId: '55555555-5555-4555-8555-555555555502',
  role: 'BRANCH_ADMIN',
  allowedBranchIds: [BRANCH_A],
  defaultBranchId: BRANCH_A,
  isCompanyWide: false,
};

describe('CoreERP Phase 5C — Attendance Post-Resignation Punch Protection', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ===========================================================================
  // 1. CENTRAL ATTENDANCE ELIGIBILITY POLICY
  // ===========================================================================
  describe('1. Central Attendance Eligibility Policy', () => {
    const exitedEmployee = {
      id: EMP_E1_ID,
      employeeCode: 'EMP-101',
      fullName: 'Anita Rao',
      status: 'EXITED',
      dateOfJoining: '2025-01-10',
      resignationDate: '2026-06-01',
      lastWorkingDate: '2026-06-30',
      approvedAt: '2026-06-30T14:00:00.000Z',
    };

    it('blocks MANUAL_CREATE and MANUAL_UPDATE for EXITED employees even on historical dates with 409 EMPLOYEE_EXITED_IMMUTABLE', () => {
      for (const operation of ['MANUAL_CREATE', 'MANUAL_UPDATE'] as const) {
        const decision = evaluateAttendanceEligibility({
          employee: exitedEmployee,
          workDate: '2026-06-15',
          operation,
        });
        expect(decision.allowed).toBe(false);
        expect(decision.reasonCode).toBe(EMPLOYEE_EXITED_IMMUTABLE_CODE);
        expect(decision.httpStatus).toBe(409);

        expect(() =>
          assertAttendanceEligibility({
            employee: exitedEmployee,
            workDate: '2026-06-15',
            operation,
          })
        ).toThrow(/EXITED/i);
      }
    });

    it('rejects manual attendance before dateOfJoining or after lastWorkingDate for ACTIVE employees', () => {
      const activeEmp = {
        id: EMP_E2_ID,
        employeeCode: 'EMP-202',
        fullName: 'Ravi Kumar',
        status: 'ACTIVE',
        dateOfJoining: '2026-07-01',
        lastWorkingDate: '2026-12-31',
      };

      const preJoin = evaluateAttendanceEligibility({
        employee: activeEmp,
        workDate: '2026-06-30',
        operation: 'MANUAL_CREATE',
      });
      expect(preJoin.allowed).toBe(false);
      expect(preJoin.reasonCode).toBe('PRE_JOINING_DATE');
      expect(preJoin.httpStatus).toBe(400);

      const postLwd = evaluateAttendanceEligibility({
        employee: activeEmp,
        workDate: '2027-01-01',
        operation: 'MANUAL_CREATE',
      });
      expect(postLwd.allowed).toBe(false);
      expect(postLwd.reasonCode).toBe('POST_LAST_WORKING_DATE');
      expect(postLwd.httpStatus).toBe(400);

      const valid = evaluateAttendanceEligibility({
        employee: activeEmp,
        workDate: '2026-07-01',
        operation: 'MANUAL_CREATE',
      });
      expect(valid.allowed).toBe(true);
    });

    it('enforces Rule 7: manual attendance source must be MANUAL only', () => {
      expect(assertManualAttendanceSourceOnly(undefined)).toBe('MANUAL');
      expect(assertManualAttendanceSourceOnly('MANUAL')).toBe('MANUAL');

      try {
        assertManualAttendanceSourceOnly('BIOMETRIC');
        expect.fail('Expected INVALID_ATTENDANCE_SOURCE error');
      } catch (err: any) {
        expect(err.statusCode).toBe(400);
        expect(err.code).toBe(INVALID_ATTENDANCE_SOURCE_CODE);
      }

      try {
        assertManualAttendanceSourceOnly('SYSTEM_GENERATED');
        expect.fail('Expected INVALID_ATTENDANCE_SOURCE error');
      } catch (err: any) {
        expect(err.statusCode).toBe(400);
        expect(err.code).toBe(INVALID_ATTENDANCE_SOURCE_CODE);
      }
    });

    it('Rule 3: allows delayed biometric punch for EXITED employee when workDate <= lastWorkingDate and punchTime <= approvedAt', () => {
      const delayed = evaluateAttendanceEligibility({
        employee: exitedEmployee,
        workDate: '2026-06-30',
        punchTime: '2026-06-30T12:30:00.000Z',
        operation: 'BIOMETRIC_RECONCILE',
      });
      expect(delayed.allowed).toBe(true);
      expect(delayed.isHistoricalExitedException).toBe(true);

      // Post-approval physical punch on the same calendar date is blocked
      const postApproval = evaluateAttendanceEligibility({
        employee: exitedEmployee,
        workDate: '2026-06-30',
        punchTime: '2026-06-30T16:00:00.000Z',
        operation: 'BIOMETRIC_RECONCILE',
      });
      expect(postApproval.allowed).toBe(false);
      expect(postApproval.reasonCode).toBe('POST_RESIGNATION_PUNCH_IGNORED');
      expect(postApproval.message).toContain('[POST_RESIGNATION_PUNCH_IGNORED]');

      // Punch on workDate > lastWorkingDate is blocked
      const nextDay = evaluateAttendanceEligibility({
        employee: exitedEmployee,
        workDate: '2026-07-01',
        punchTime: '2026-07-01T09:00:00.000Z',
        operation: 'BIOMETRIC_RECONCILE',
      });
      expect(nextDay.allowed).toBe(false);
      expect(nextDay.reasonCode).toBe('POST_RESIGNATION_PUNCH_IGNORED');
      expect(nextDay.message).toContain('[POST_RESIGNATION_PUNCH_IGNORED]');
    });

    it('Rule 4: accepts legitimate overnight checkout for night shift beginning on lastWorkingDate even after approval', () => {
      const overnightCheckout = evaluateAttendanceEligibility({
        employee: exitedEmployee,
        workDate: '2026-06-30',
        punchTime: '2026-07-01T06:00:00.000Z',
        operation: 'BIOMETRIC_RECONCILE',
        isOvernightShift: true,
        punchLocalDate: '2026-07-01',
        punchLocalHour: 6,
        hasExistingOpenAttendanceOnWorkDate: true,
      });
      expect(overnightCheckout.allowed).toBe(true);
      expect(overnightCheckout.isHistoricalExitedException).toBe(true);

      // Next night's shift starting on lastWorkingDate + 1 is rejected
      const nextNightStart = evaluateAttendanceEligibility({
        employee: exitedEmployee,
        workDate: '2026-07-01',
        punchTime: '2026-07-01T22:00:00.000Z',
        operation: 'BIOMETRIC_RECONCILE',
        isOvernightShift: true,
        punchLocalDate: '2026-07-01',
        punchLocalHour: 22,
      });
      expect(nextNightStart.allowed).toBe(false);
      expect(nextNightStart.reasonCode).toBe('POST_RESIGNATION_PUNCH_IGNORED');

      // FIND-01: Next-day morning punch WITHOUT an existing open attendance record on
      // lastWorkingDate MUST NEVER be allowed (even when approvedAt is null or later)
      for (const empVariant of [
        exitedEmployee,
        { ...exitedEmployee, approvedAt: null },
        { ...exitedEmployee, approvedAt: '2026-07-01T08:00:00.000Z' },
      ]) {
        const orphanMorning = evaluateAttendanceEligibility({
          employee: empVariant,
          workDate: '2026-06-30',
          punchTime: '2026-07-01T06:15:00.000Z',
          operation: 'BIOMETRIC_RECONCILE',
          isOvernightShift: true,
          punchLocalDate: '2026-07-01',
          punchLocalHour: 6,
          hasExistingOpenAttendanceOnWorkDate: false,
        });
        expect(orphanMorning.allowed).toBe(false);
        expect(orphanMorning.reasonCode).toBe('POST_RESIGNATION_PUNCH_IGNORED');
        expect(orphanMorning.message).toContain('[POST_RESIGNATION_PUNCH_IGNORED]');
      }

      // FIND-01: Non-overnight shift or afternoon punch (>= 12) on lastWorkingDate + 1 rejected
      const nonOvernightMorning = evaluateAttendanceEligibility({
        employee: exitedEmployee,
        workDate: '2026-06-30',
        punchTime: '2026-07-01T06:15:00.000Z',
        operation: 'BIOMETRIC_RECONCILE',
        isOvernightShift: false,
        punchLocalDate: '2026-07-01',
        punchLocalHour: 6,
        hasExistingOpenAttendanceOnWorkDate: true,
      });
      expect(nonOvernightMorning.allowed).toBe(false);
      expect(nonOvernightMorning.reasonCode).toBe('POST_RESIGNATION_PUNCH_IGNORED');
    });

    it('Rule 5: allows AUTO_CHECKOUT on/before lastWorkingDate for EXITED employee, blocks > lastWorkingDate and INACTIVE', () => {
      const validOpenInterval = evaluateAttendanceEligibility({
        employee: exitedEmployee,
        workDate: '2026-06-30',
        operation: 'AUTO_CHECKOUT',
      });
      expect(validOpenInterval.allowed).toBe(true);

      const postLwdAuto = evaluateAttendanceEligibility({
        employee: exitedEmployee,
        workDate: '2026-07-01',
        operation: 'AUTO_CHECKOUT',
      });
      expect(postLwdAuto.allowed).toBe(false);
      expect(postLwdAuto.autoCheckoutSkipReason).toBe('EXITED_OUTSIDE_EMPLOYMENT_WINDOW');

      const inactiveAuto = evaluateAttendanceEligibility({
        employee: { ...exitedEmployee, status: 'INACTIVE' },
        workDate: '2026-06-30',
        operation: 'AUTO_CHECKOUT',
      });
      expect(inactiveAuto.allowed).toBe(false);
      expect(inactiveAuto.autoCheckoutSkipReason).toBe('INACTIVE_EMPLOYEE');
    });

    it('detects pre-rehire effective timestamp boundaries on reused enrollment slots', () => {
      const rehiredE2 = {
        id: EMP_E2_ID,
        employeeCode: 'EMP-102',
        status: 'ACTIVE',
        dateOfJoining: '2026-06-30',
        previousEmployeeId: EMP_E1_ID,
        rehireApprovedAt: '2026-06-30T15:00:00.000Z',
      };

      const beforeRehire = isPunchBeforeEmployeeEffectiveStart({
        employee: rehiredE2,
        workDate: '2026-06-30',
        punchTime: '2026-06-30T10:00:00.000Z',
        priorSlotDeactivatedAt: '2026-06-30T14:00:00.000Z',
      });
      expect(beforeRehire.beforeStart).toBe(true);
      expect(beforeRehire.reasonCode).toBe('PRE_REHIRE_EFFECTIVE_TIMESTAMP');

      const afterRehire = isPunchBeforeEmployeeEffectiveStart({
        employee: rehiredE2,
        workDate: '2026-06-30',
        punchTime: '2026-06-30T15:30:00.000Z',
        priorSlotDeactivatedAt: '2026-06-30T14:00:00.000Z',
      });
      expect(afterRehire.beforeStart).toBe(false);
    });
  });

  // ===========================================================================
  // 2. MANUAL ATTENDANCE & LEAVE SERVICE PROTECTIONS
  // ===========================================================================
  describe('2. Manual Attendance & Leave Service Enforcement', () => {
    it('blocks AttendanceService.createAttendance with source BIOMETRIC (Rule 7)', async () => {
      await expect(
        AttendanceService.createAttendance(adminActor, {
          employeeId: EMP_E1_ID,
          workDate: '2026-06-15',
          status: 'PRESENT',
          source: 'BIOMETRIC',
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: INVALID_ATTENDANCE_SOURCE_CODE,
      });
    });

    it('blocks AttendanceService.createAttendance for EXITED employee with HTTP 409 EMPLOYEE_EXITED_IMMUTABLE', async () => {
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValue({
        id: EMP_E1_ID,
        companyId: COMPANY_ID,
        branchId: BRANCH_A,
        employeeCode: 'EMP-101',
        fullName: 'Anita Rao',
        status: 'EXITED',
        dateOfJoining: new Date('2025-01-10T00:00:00.000Z'),
        resignationDate: new Date('2026-06-01T00:00:00.000Z'),
        lastWorkingDate: new Date('2026-06-30T00:00:00.000Z'),
        approvedAt: new Date('2026-06-30T14:00:00.000Z'),
        shiftId: null,
      } as any);

      await expect(
        AttendanceService.createAttendance(adminActor, {
          employeeId: EMP_E1_ID,
          workDate: '2026-06-15',
          status: 'PRESENT',
          source: 'MANUAL',
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: EMPLOYEE_EXITED_IMMUTABLE_CODE,
      });
    });

    it('blocks AttendanceService.createAttendance when date precedes dateOfJoining with 400 ATTENDANCE_OUTSIDE_EMPLOYMENT_WINDOW', async () => {
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValue({
        id: EMP_E2_ID,
        companyId: COMPANY_ID,
        branchId: BRANCH_A,
        employeeCode: 'EMP-202',
        fullName: 'Anita Rao (Period 2)',
        status: 'ACTIVE',
        dateOfJoining: new Date('2026-07-05T00:00:00.000Z'),
        resignationDate: null,
        lastWorkingDate: null,
        approvedAt: null,
        shiftId: null,
      } as any);

      await expect(
        AttendanceService.createAttendance(adminActor, {
          employeeId: EMP_E2_ID,
          workDate: '2026-07-01',
          status: 'PRESENT',
          source: 'MANUAL',
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: ATTENDANCE_OUTSIDE_EMPLOYMENT_WINDOW_CODE,
      });
    });

    it('blocks AttendanceService.updateAttendance for EXITED employee even on historical records with HTTP 409', async () => {
      vi.spyOn(prisma.attendance, 'findUnique').mockResolvedValue({
        id: 'att-hist-1',
        companyId: COMPANY_ID,
        employeeId: EMP_E1_ID,
        workDate: new Date('2026-06-10T00:00:00.000Z'),
        checkIn: new Date('2026-06-10T09:00:00.000Z'),
        checkOut: new Date('2026-06-10T17:00:00.000Z'),
        status: 'PRESENT',
        source: 'MANUAL',
        shiftId: null,
        shift: null,
        notes: null,
        employee: {
          id: EMP_E1_ID,
          branchId: BRANCH_A,
          employeeCode: 'EMP-101',
          fullName: 'Anita Rao',
          status: 'EXITED',
          dateOfJoining: new Date('2025-01-10T00:00:00.000Z'),
          resignationDate: new Date('2026-06-01T00:00:00.000Z'),
          lastWorkingDate: new Date('2026-06-30T00:00:00.000Z'),
          approvedAt: new Date('2026-06-30T14:00:00.000Z'),
          shiftId: null,
          shift: null,
          dailyWorkingHours: 8,
          monthlyLeaveAllowance: 4,
        },
        _count: { punchEvents: 0, intervals: 0 },
      } as any);

      await expect(
        AttendanceService.updateAttendance(adminActor, 'att-hist-1', {
          notes: 'Attempting historical edit after exit',
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: EMPLOYEE_EXITED_IMMUTABLE_CODE,
      });
    });

    it('enforces cross-company and cross-branch isolation on manual attendance', async () => {
      // Cross-company: employee belongs to COMPANY_ID while actor is in OTHER_COMPANY_ID
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValue({
        id: EMP_E1_ID,
        companyId: COMPANY_ID,
        branchId: BRANCH_A,
        status: 'ACTIVE',
      } as any);
      await expect(
        AttendanceService.createAttendance(
          { ...adminActor, companyId: OTHER_COMPANY_ID },
          {
            employeeId: EMP_E1_ID,
            workDate: '2026-06-15',
            status: 'PRESENT',
          }
        )
      ).rejects.toMatchObject({ statusCode: 404 });

      // Cross-branch: BRANCH_ADMIN in BRANCH_A attempting to create attendance for BRANCH_B employee
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValue({
        id: EMP_E2_ID,
        companyId: COMPANY_ID,
        branchId: BRANCH_B,
        employeeCode: 'EMP-202',
        fullName: 'Branch B Emp',
        status: 'ACTIVE',
        dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
        resignationDate: null,
        lastWorkingDate: null,
        approvedAt: null,
        shiftId: null,
      } as any);

      await expect(
        AttendanceService.createAttendance(branchAdminActor, {
          employeeId: EMP_E2_ID,
          workDate: '2026-06-15',
          status: 'PRESENT',
        })
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('blocks LeaveService.submitLeaveRequest and reviewLeaveRequest(APPROVE) for EXITED employee, while allowing REJECT', async () => {
      const exitedEmpRow = {
        id: EMP_E1_ID,
        companyId: COMPANY_ID,
        branchId: BRANCH_A,
        employeeCode: 'EMP-101',
        fullName: 'Anita Rao',
        status: 'EXITED',
        dateOfJoining: new Date('2025-01-10T00:00:00.000Z'),
        resignationDate: new Date('2026-06-01T00:00:00.000Z'),
        lastWorkingDate: new Date('2026-06-30T00:00:00.000Z'),
        approvedAt: new Date('2026-06-30T14:00:00.000Z'),
      };

      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValue(exitedEmpRow as any);
      vi.spyOn(prisma.leaveType, 'findUnique').mockResolvedValue({
        id: 'lt-1',
        companyId: COMPANY_ID,
        code: 'CL',
        name: 'Casual Leave',
        isActive: true,
      } as any);

      await expect(
        LeaveService.submitLeaveRequest(adminActor, {
          employeeId: EMP_E1_ID,
          leaveTypeId: 'lt-1',
          startDate: '2026-06-20',
          endDate: '2026-06-21',
          reason: 'Leave after resignation',
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: EMPLOYEE_EXITED_IMMUTABLE_CODE,
      });

      const pendingLeave = {
        id: 'lr-1',
        companyId: COMPANY_ID,
        employeeId: EMP_E1_ID,
        leaveTypeId: 'lt-1',
        startDate: new Date('2026-06-20T00:00:00.000Z'),
        endDate: new Date('2026-06-21T00:00:00.000Z'),
        totalDays: 2,
        status: 'PENDING',
        reason: 'Old pending request',
        employee: exitedEmpRow,
        leaveType: { id: 'lt-1', code: 'CL', name: 'Casual Leave' },
      };

      vi.spyOn(prisma.leaveRequest, 'findUnique').mockResolvedValue(pendingLeave as any);

      // APPROVE must be blocked with 409
      await expect(
        LeaveService.reviewLeaveRequest(adminActor, 'lr-1', 'APPROVE')
      ).rejects.toMatchObject({
        statusCode: 409,
        code: EMPLOYEE_EXITED_IMMUTABLE_CODE,
      });

      // REJECT on stale pending leave request must remain allowed
      vi.spyOn(prisma.leaveRequest, 'update').mockResolvedValue({
        ...pendingLeave,
        status: 'REJECTED',
        reviewedById: adminActor.userId,
        reviewedAt: new Date(),
        rejectionReason: 'Employee exited',
        createdAt: new Date(),
        updatedAt: new Date(),
        reviewedBy: { fullName: adminActor.fullName },
      } as any);

      const rejected = await LeaveService.reviewLeaveRequest(
        adminActor,
        'lr-1',
        'REJECT',
        'Employee exited'
      );
      expect(rejected.status).toBe('REJECTED');
    });
  });

  // ===========================================================================
  // 3. BIOMETRIC MAPPING RESOLUTION, REHIRE ISOLATION & MAPPING LOCK SAFETY
  // ===========================================================================
  describe('3. Biometric Mapping Resolution, E1->E2->E3 Rehire Isolation & Lock Safety', () => {
    it('resolves post-resignation punches on BOTH primary and secondary terminals to EXITED employee via INACTIVE_MAPPING', async () => {
      const inactiveMappings = [
        {
          id: 'm1',
          companyId: COMPANY_ID,
          employeeId: EMP_E1_ID,
          terminalId: TERMINAL_PRIMARY,
          enrollmentId: '101',
          isActive: false,
          createdAt: '2025-01-10T00:00:00.000Z',
          updatedAt: '2026-06-30T14:00:00.000Z',
        },
        {
          id: 'm2',
          companyId: COMPANY_ID,
          employeeId: EMP_E1_ID,
          terminalId: TERMINAL_SECONDARY,
          enrollmentId: '99101', // Different enrollment ID on secondary terminal
          isActive: false,
          createdAt: '2025-02-01T00:00:00.000Z',
          updatedAt: '2026-06-30T14:00:00.000Z',
        },
      ];

      vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue({
        companyId: COMPANY_ID,
        key: BIOMETRIC_MAPPINGS_SETTING_KEY,
        value: JSON.stringify(inactiveMappings),
      } as any);
      const exitedE1 = {
        id: EMP_E1_ID,
        companyId: COMPANY_ID,
        branchId: BRANCH_A,
        employeeCode: 'EMP-101',
        fullName: 'Anita Rao',
        status: 'EXITED',
        dateOfJoining: new Date('2025-01-10T00:00:00.000Z'),
        lastWorkingDate: new Date('2026-06-30T00:00:00.000Z'),
        approvedAt: new Date('2026-06-30T14:00:00.000Z'),
        biometricDeviceId: '101',
      };
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValue(exitedE1 as any);
      vi.spyOn(prisma.employee, 'findMany').mockResolvedValue([exitedE1] as any);

      const primaryRes = await BiometricMappingService.resolveEmployeeForPunch(
        COMPANY_ID,
        TERMINAL_PRIMARY,
        '101',
        prisma,
        { punchTime: '2026-07-02T09:00:00.000Z', companyTimezone: 'UTC' }
      );
      expect(primaryRes.matchedVia).toBe('INACTIVE_MAPPING');
      expect(primaryRes.employee?.id).toBe(EMP_E1_ID);

      const secondaryRes = await BiometricMappingService.resolveEmployeeForPunch(
        COMPANY_ID,
        TERMINAL_SECONDARY,
        '99101',
        prisma,
        { punchTime: '2026-07-02T09:05:00.000Z', companyTimezone: 'UTC' }
      );
      expect(secondaryRes.matchedVia).toBe('INACTIVE_MAPPING');
      expect(secondaryRes.employee?.id).toBe(EMP_E1_ID);
    });

    it('attributes E1 -> E2 -> E3 reused enrollment ID punches strictly to the right employment period using timestamps', async () => {
      const mappings = [
        {
          id: 'm-e1',
          companyId: COMPANY_ID,
          employeeId: EMP_E1_ID,
          terminalId: TERMINAL_PRIMARY,
          enrollmentId: '101',
          isActive: false,
          createdAt: '2025-01-01T00:00:00.000Z',
          updatedAt: '2026-03-31T14:00:00.000Z',
        },
        {
          id: 'm-e2',
          companyId: COMPANY_ID,
          employeeId: EMP_E2_ID,
          terminalId: TERMINAL_PRIMARY,
          enrollmentId: '101',
          isActive: false,
          createdAt: '2026-04-01T08:00:00.000Z',
          updatedAt: '2026-06-30T14:00:00.000Z',
        },
        {
          id: 'm-e3',
          companyId: COMPANY_ID,
          employeeId: EMP_E3_ID,
          terminalId: TERMINAL_PRIMARY,
          enrollmentId: '101',
          isActive: true,
          createdAt: '2026-06-30T16:00:00.000Z',
          updatedAt: '2026-06-30T16:00:00.000Z',
        },
      ];

      const employeesById: Record<string, any> = {
        [EMP_E1_ID]: {
          id: EMP_E1_ID,
          companyId: COMPANY_ID,
          employeeCode: 'EMP-E1',
          status: 'EXITED',
          dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
          lastWorkingDate: new Date('2026-03-31T00:00:00.000Z'),
          approvedAt: new Date('2026-03-31T14:00:00.000Z'),
          previousEmployeeId: null,
        },
        [EMP_E2_ID]: {
          id: EMP_E2_ID,
          companyId: COMPANY_ID,
          employeeCode: 'EMP-E2',
          status: 'EXITED',
          dateOfJoining: new Date('2026-04-01T00:00:00.000Z'),
          lastWorkingDate: new Date('2026-06-30T00:00:00.000Z'),
          approvedAt: new Date('2026-06-30T14:00:00.000Z'),
          previousEmployeeId: EMP_E1_ID,
          rehireApprovedAt: new Date('2026-04-01T08:00:00.000Z'),
        },
        [EMP_E3_ID]: {
          id: EMP_E3_ID,
          companyId: COMPANY_ID,
          employeeCode: 'EMP-E3',
          status: 'ACTIVE',
          dateOfJoining: new Date('2026-06-30T00:00:00.000Z'),
          lastWorkingDate: null,
          previousEmployeeId: EMP_E2_ID,
          rehireApprovedAt: new Date('2026-06-30T16:00:00.000Z'),
        },
      };

      vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue({
        companyId: COMPANY_ID,
        key: BIOMETRIC_MAPPINGS_SETTING_KEY,
        value: JSON.stringify(mappings),
      } as any);
      vi.spyOn(prisma.employee, 'findUnique').mockImplementation((async (args: any) => {
        const id = args?.where?.id;
        return employeesById[id] ?? null;
      }) as any);
      vi.spyOn(prisma.employee, 'findFirst').mockImplementation((async (args: any) => {
        const id = args?.where?.id;
        return employeesById[id] ?? null;
      }) as any);
      vi.spyOn(prisma.employee, 'findMany').mockImplementation((async (args: any) => {
        const ids: string[] = args?.where?.id?.in || [];
        return ids.map((id) => employeesById[id]).filter(Boolean);
      }) as any);

      // Delayed punch from E1 period (March 2026) -> matches E1, NEVER E3
      const e1Punch = await BiometricMappingService.resolveEmployeeForPunch(
        COMPANY_ID,
        TERMINAL_PRIMARY,
        '101',
        prisma,
        { punchTime: '2026-03-30T10:00:00.000Z', companyTimezone: 'UTC' }
      );
      expect(e1Punch.employee?.id).toBe(EMP_E1_ID);
      expect(e1Punch.matchedVia).toBe('INACTIVE_MAPPING');

      // Same-day punch BEFORE E3 rehireApprovedAt (June 30, 11:00 UTC) -> matches E2, NEVER E3
      const e2SameDayPunch = await BiometricMappingService.resolveEmployeeForPunch(
        COMPANY_ID,
        TERMINAL_PRIMARY,
        '101',
        prisma,
        { punchTime: '2026-06-30T11:00:00.000Z', companyTimezone: 'UTC' }
      );
      expect(e2SameDayPunch.employee?.id).toBe(EMP_E2_ID);
      expect(e2SameDayPunch.matchedVia).toBe('INACTIVE_MAPPING');

      // Punch AFTER E3 rehireApprovedAt (June 30, 16:30 UTC) -> matches active E3
      const e3Punch = await BiometricMappingService.resolveEmployeeForPunch(
        COMPANY_ID,
        TERMINAL_PRIMARY,
        '101',
        prisma,
        { punchTime: '2026-06-30T16:30:00.000Z', companyTimezone: 'UTC' }
      );
      expect(e3Punch.employee?.id).toBe(EMP_E3_ID);
      expect(e3Punch.matchedVia).toBe('MAPPING');
      expect(e3Punch.priorSlotDeactivatedAt).toBe('2026-06-30T14:00:00.000Z');
    });

    it('acquires Company FOR NO KEY UPDATE lock in deactivateMappingsForEmployee to prevent lost-update resurrection without blocking FOR KEY SHARE FK checks', async () => {
      const queryRawCalls: string[] = [];
      const mockTx: any = {
        $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
          queryRawCalls.push(strings.join('?'));
          return [{ id: COMPANY_ID }];
        }),
        companySetting: {
          findUnique: vi.fn(async () => ({
            companyId: COMPANY_ID,
            key: BIOMETRIC_MAPPINGS_SETTING_KEY,
            value: JSON.stringify([
              {
                id: 'm1',
                companyId: COMPANY_ID,
                employeeId: EMP_E1_ID,
                terminalId: TERMINAL_PRIMARY,
                enrollmentId: '101',
                isActive: true,
                createdAt: '2025-01-01T00:00:00.000Z',
                updatedAt: '2025-01-01T00:00:00.000Z',
              },
            ]),
          })),
          upsert: vi.fn(async () => ({})),
        },
      };

      const count = await BiometricMappingService.deactivateMappingsForEmployee(
        COMPANY_ID,
        EMP_E1_ID,
        mockTx
      );

      expect(count).toBe(1);
      expect(
        queryRawCalls.some((q) => q.includes('"Company"') && q.includes('FOR NO KEY UPDATE'))
      ).toBe(true);
      expect(mockTx.companySetting.upsert).toHaveBeenCalledTimes(1);
      const savedJson = mockTx.companySetting.upsert.mock.calls[0][0].update.value;
      const savedMappings = JSON.parse(savedJson);
      expect(savedMappings[0].isActive).toBe(false);
    });

    it('passes interactive tx to AuditService.log in replaceEmployeeMappings (preventing cross-connection self-deadlock) and reuses terminalMap without redundant query', async () => {
      vi.restoreAllMocks();
      const queryRawCalls: string[] = [];
      const findManySpy = vi.fn(async () => [
        {
          id: TERMINAL_PRIMARY,
          companyId: COMPANY_ID,
          branchId: BRANCH_A,
          name: 'Primary Gate',
          terminalModel: 'eSSL X2008',
          deviceSerialNumber: 'SN-P-01',
          isActive: true,
          status: 'ONLINE',
        },
      ]);
      const auditCreateSpy = vi.fn(async () => ({ id: 'audit-1' }));

      const mockTx: any = {
        $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
          queryRawCalls.push(strings.join('?'));
          return [{ id: COMPANY_ID }];
        }),
        employee: {
          findUnique: vi.fn(async () => ({
            id: EMP_E1_ID,
            companyId: COMPANY_ID,
            branchId: BRANCH_A,
            status: 'ACTIVE',
            employeeCode: 'E1',
            fullName: 'Active Worker',
          })),
          update: vi.fn(async () => ({ id: EMP_E1_ID })),
        },
        biometricTerminal: {
          findMany: findManySpy,
        },
        companySetting: {
          findUnique: vi.fn(async () => null),
          upsert: vi.fn(async () => ({})),
        },
        auditLog: {
          create: auditCreateSpy,
        },
      };

      const auditLogSpy = vi.spyOn(AuditService, 'log');
      vi.spyOn(prisma, '$transaction').mockImplementation((async (fn: any) => fn(mockTx)) as any);

      const enriched = await BiometricMappingService.replaceEmployeeMappings(
        adminActor,
        EMP_E1_ID,
        [{ terminalId: TERMINAL_PRIMARY, enrollmentId: '101' }]
      );

      expect(
        queryRawCalls.some((q) => q.includes('"Company"') && q.includes('FOR NO KEY UPDATE'))
      ).toBe(true);
      // AuditService.log MUST receive the exact same interactive tx client (never fallback to root prisma)
      expect(auditLogSpy).toHaveBeenCalledTimes(1);
      expect(auditLogSpy.mock.calls[0][1]).toBe(mockTx);
      expect(auditCreateSpy).toHaveBeenCalledTimes(1);
      // Only a single terminal lookup inside tx (no redundant buildTerminalMetaMap scan)
      expect(findManySpy).toHaveBeenCalledTimes(1);
      expect(enriched).toHaveLength(1);
      expect(enriched[0]).toMatchObject({
        terminalId: TERMINAL_PRIMARY,
        enrollmentId: '101',
        terminalName: 'Primary Gate',
        terminalModel: 'eSSL X2008',
        deviceSerialNumber: 'SN-P-01',
        terminalIsActive: true,
      });
    });
  });

  // ===========================================================================
  // 4. PUNCH RECONCILIATION & ESSL HTTP 200 ACK
  // ===========================================================================
  describe('4. Biometric Punch Reconciliation, Overnight Checkout & ESSL HTTP 200 ACK', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-07-02T16:00:00.000Z'));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('marks post-resignation physical punch as IGNORED with [POST_RESIGNATION_PUNCH_IGNORED] and never creates Attendance', async () => {
      const now = new Date();
      const todayStr = now.toISOString().split('T')[0];
      const yesterdayDate = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const yesterdayStr = yesterdayDate.toISOString().split('T')[0];

      const exitedEmp = {
        id: EMP_E1_ID,
        companyId: COMPANY_ID,
        branchId: BRANCH_A,
        employeeCode: 'EMP-101',
        fullName: 'Anita Rao',
        status: 'EXITED',
        dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
        lastWorkingDate: new Date(`${yesterdayStr}T00:00:00.000Z`),
        approvedAt: new Date(`${yesterdayStr}T14:00:00.000Z`),
        shift: null,
      };

      const punchId = '66666666-6666-4666-8666-666666666601';
      const rawPunchUpdates: any[] = [];
      const attendanceCreateSpy = vi.fn();

      const mockTx: any = {
        $queryRaw: vi.fn(async () => [{ id: punchId }]),
        $executeRaw: vi.fn(async () => 1),
        company: {
          findUnique: vi.fn(async () => ({ id: COMPANY_ID, timezone: 'UTC' })),
        },
        rawPunchLog: {
          findUnique: vi.fn(async () => ({
            id: punchId,
            companyId: COMPANY_ID,
            terminalId: TERMINAL_SECONDARY,
            userEnrollmentId: '99101',
            punchTime: now,
            inOutMode: 'CHECK_IN',
            syncStatus: 'PENDING',
            matchedEmployeeId: null,
            matchedEmployee: null,
            company: { id: COMPANY_ID, timezone: 'UTC' },
            terminal: { id: TERMINAL_SECONDARY, name: 'Gate 2', location: 'Rear', branchId: BRANCH_A },
          })),
          update: vi.fn(async (args: any) => {
            rawPunchUpdates.push(args.data);
            return args.data;
          }),
        },
        employee: {
          findUnique: vi.fn(async () => exitedEmp),
        },
        employeeWorkPolicyRevision: {
          findMany: vi.fn(async () => []),
        },
        attendance: {
          findUnique: vi.fn(async () => null),
          create: attendanceCreateSpy,
        },
      };

      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));
      vi.spyOn(BiometricMappingService, 'resolveEmployeeForPunch').mockResolvedValue({
        employee: exitedEmp as any,
        matchedVia: 'INACTIVE_MAPPING',
        mapping: {
          id: 'm2',
          companyId: COMPANY_ID,
          employeeId: EMP_E1_ID,
          terminalId: TERMINAL_SECONDARY,
          enrollmentId: '99101',
          isActive: false,
          source: 'EXPLICIT',
          createdAt: '2025-01-01T00:00:00.000Z',
          updatedAt: `${yesterdayStr}T14:00:00.000Z`,
        },
      });

      const res = await PunchReconciliationService.reconcilePunch(punchId, 'corr-1', {
        expectedCompanyId: COMPANY_ID,
      });

      expect(res.status).toBe('IGNORED');
      expect(res.workDate).toBe(todayStr);
      expect(res.message).toContain('[POST_RESIGNATION_PUNCH_IGNORED]');
      expect(res.matchedEmployeeId).toBe(EMP_E1_ID);
      expect(attendanceCreateSpy).not.toHaveBeenCalled();
      expect(rawPunchUpdates[rawPunchUpdates.length - 1]).toMatchObject({
        matchedEmployeeId: EMP_E1_ID,
        syncStatus: 'IGNORED',
      });
    });

    it('accepts legitimate overnight checkout on lastWorkingDate (Rule 4) for EXITED employee', async () => {
      const now = new Date();
      // Construct an early-morning punch (05:30 UTC today) whose night shift started yesterday (lastWorkingDate)
      const todayStr = now.toISOString().split('T')[0];
      const checkoutTime = new Date(`${todayStr}T05:30:00.000Z`);
      const yesterdayStr = new Date(checkoutTime.getTime() - 24 * 60 * 60 * 1000)
        .toISOString()
        .split('T')[0];
      const checkInTime = new Date(`${yesterdayStr}T22:00:00.000Z`);

      const nightShift = {
        id: 'shift-night',
        code: 'NIGHT',
        name: 'Night Shift',
        startTime: '22:00',
        endTime: '06:00',
        isOvernight: true,
        graceMinutes: 15,
        halfDayMinutes: 240,
      };

      const exitedEmp = {
        id: EMP_E1_ID,
        companyId: COMPANY_ID,
        branchId: BRANCH_A,
        employeeCode: 'EMP-101',
        fullName: 'Night Worker',
        status: 'EXITED',
        dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
        lastWorkingDate: new Date(`${yesterdayStr}T00:00:00.000Z`),
        approvedAt: new Date(`${yesterdayStr}T23:00:00.000Z`), // Approved during shift
        dailyWorkingHours: 8,
        shiftId: nightShift.id,
        shift: nightShift,
      };

      const punchId = '66666666-6666-4666-8666-666666666602';
      const attendanceUpdates: any[] = [];

      const mockTx: any = {
        $queryRaw: vi.fn(async () => [{ id: punchId }]),
        $executeRaw: vi.fn(async () => 1),
        company: {
          findUnique: vi.fn(async () => ({ id: COMPANY_ID, timezone: 'UTC' })),
        },
        rawPunchLog: {
          findUnique: vi.fn(async () => ({
            id: punchId,
            companyId: COMPANY_ID,
            terminalId: TERMINAL_PRIMARY,
            userEnrollmentId: '101',
            punchTime: checkoutTime,
            inOutMode: 'CHECK_OUT',
            syncStatus: 'PENDING',
            matchedEmployeeId: null,
            matchedEmployee: null,
            company: { id: COMPANY_ID, timezone: 'UTC' },
            terminal: { id: TERMINAL_PRIMARY, name: 'Main', location: 'HQ', branchId: BRANCH_A },
          })),
          update: vi.fn(async (args: any) => args.data),
        },
        employee: {
          findUnique: vi.fn(async () => exitedEmp),
        },
        employeeWorkPolicyRevision: {
          findMany: vi.fn(async () => []),
        },
        payrollPeriod: {
          findFirst: vi.fn(async () => null),
        },
        leaveRequest: {
          findFirst: vi.fn(async () => null),
        },
        attendance: {
          findUnique: vi.fn(async () => ({
            id: 'att-night-1',
            companyId: COMPANY_ID,
            employeeId: EMP_E1_ID,
            workDate: new Date(`${yesterdayStr}T00:00:00.000Z`),
            checkIn: checkInTime,
            checkOut: null,
            hasIncompletePunch: true,
            source: 'BIOMETRIC',
            status: 'PRESENT',
            shiftId: nightShift.id,
            notes: null,
          })),
          update: vi.fn(async (args: any) => {
            attendanceUpdates.push(args.data);
            return { id: 'att-night-1', ...args.data };
          }),
        },
      };

      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));
      vi.spyOn(BiometricMappingService, 'resolveEmployeeForPunch').mockResolvedValue({
        employee: exitedEmp as any,
        matchedVia: 'INACTIVE_MAPPING',
        mapping: {
          id: 'm1',
          companyId: COMPANY_ID,
          employeeId: EMP_E1_ID,
          terminalId: TERMINAL_PRIMARY,
          enrollmentId: '101',
          isActive: false,
          source: 'EXPLICIT',
          createdAt: '2025-01-01T00:00:00.000Z',
          updatedAt: `${yesterdayStr}T23:00:00.000Z`,
        },
      });

      const res = await PunchReconciliationService.reconcilePunch(punchId, 'corr-night', {
        expectedCompanyId: COMPANY_ID,
        enforcedTimeWindow: {
          effectiveFrom: new Date(`${todayStr}T00:00:00.000Z`),
          effectiveTo: new Date(`${todayStr}T23:59:59.000Z`),
        },
      });

      expect(res.status).toBe('PROCESSED');
      expect(res.workDate).toBe(yesterdayStr);
      expect(res.matchedEmployeeId).toBe(EMP_E1_ID);
      expect(attendanceUpdates.length).toBeGreaterThan(0);
    });

    it('FIND-01: rejects and never creates Attendance for next-day 06:15 overnight punch of EXITED employee without an open lastWorkingDate record (or closed / SYSTEM_GENERATED / ON_LEAVE)', async () => {
      const now = new Date();
      const todayStr = now.toISOString().split('T')[0];
      const punchTime = new Date(`${todayStr}T06:15:00.000Z`);
      const yesterdayStr = new Date(punchTime.getTime() - 24 * 60 * 60 * 1000)
        .toISOString()
        .split('T')[0];

      const nightShift = {
        id: 'shift-night',
        code: 'NIGHT',
        name: 'Night Shift',
        startTime: '22:00',
        endTime: '06:00',
        isOvernight: true,
        graceMinutes: 15,
        halfDayMinutes: 240,
      };

      const scenarios = [
        { label: 'no existing Attendance row on LWD', attendanceRow: null, approvedAt: new Date(`${yesterdayStr}T23:00:00.000Z`) },
        { label: 'no existing Attendance row on LWD and null approvedAt', attendanceRow: null, approvedAt: null },
        {
          label: 'already closed Attendance row on LWD',
          attendanceRow: {
            id: 'att-closed-lwd',
            companyId: COMPANY_ID,
            employeeId: EMP_E1_ID,
            workDate: new Date(`${yesterdayStr}T00:00:00.000Z`),
            checkIn: new Date(`${yesterdayStr}T22:00:00.000Z`),
            checkOut: new Date(`${todayStr}T05:30:00.000Z`),
            hasIncompletePunch: false,
            source: 'BIOMETRIC',
            status: 'PRESENT',
          },
          approvedAt: new Date(`${yesterdayStr}T23:00:00.000Z`),
        },
        {
          label: 'SYSTEM_GENERATED auto-checked-out Attendance row on LWD',
          attendanceRow: {
            id: 'att-sys-lwd',
            companyId: COMPANY_ID,
            employeeId: EMP_E1_ID,
            workDate: new Date(`${yesterdayStr}T00:00:00.000Z`),
            checkIn: new Date(`${yesterdayStr}T22:00:00.000Z`),
            checkOut: null,
            hasIncompletePunch: true,
            source: 'SYSTEM_GENERATED',
            status: 'PRESENT',
          },
          approvedAt: new Date(`${yesterdayStr}T23:00:00.000Z`),
        },
        {
          label: 'ON_LEAVE Attendance row on LWD',
          attendanceRow: {
            id: 'att-leave-lwd',
            companyId: COMPANY_ID,
            employeeId: EMP_E1_ID,
            workDate: new Date(`${yesterdayStr}T00:00:00.000Z`),
            checkIn: new Date(`${yesterdayStr}T22:00:00.000Z`),
            checkOut: null,
            hasIncompletePunch: true,
            source: 'MANUAL',
            status: 'ON_LEAVE',
          },
          approvedAt: new Date(`${yesterdayStr}T23:00:00.000Z`),
        },
      ];

      for (const scenario of scenarios) {
        const exitedEmp = {
          id: EMP_E1_ID,
          companyId: COMPANY_ID,
          branchId: BRANCH_A,
          employeeCode: 'EMP-101',
          fullName: 'Night Worker',
          status: 'EXITED',
          dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
          lastWorkingDate: new Date(`${yesterdayStr}T00:00:00.000Z`),
          approvedAt: scenario.approvedAt,
          dailyWorkingHours: 8,
          shiftId: nightShift.id,
          shift: nightShift,
        };

        const punchId = '66666666-6666-4666-8666-666666666699';
        const attendanceCreateSpy = vi.fn();
        const attendanceUpdateSpy = vi.fn();
        const rawPunchUpdates: any[] = [];

        const mockTx: any = {
          $queryRaw: vi.fn(async () => [{ id: punchId }]),
          $executeRaw: vi.fn(async () => 1),
          company: {
            findUnique: vi.fn(async () => ({ id: COMPANY_ID, timezone: 'UTC' })),
          },
          rawPunchLog: {
            findUnique: vi.fn(async () => ({
              id: punchId,
              companyId: COMPANY_ID,
              terminalId: TERMINAL_PRIMARY,
              userEnrollmentId: '101',
              punchTime,
              inOutMode: 'CHECK_IN',
              syncStatus: 'PENDING',
              matchedEmployeeId: null,
              matchedEmployee: null,
              company: { id: COMPANY_ID, timezone: 'UTC' },
              terminal: { id: TERMINAL_PRIMARY, name: 'Main', location: 'HQ', branchId: BRANCH_A },
            })),
            update: vi.fn(async (args: any) => {
              rawPunchUpdates.push(args.data);
              return args.data;
            }),
          },
          employee: {
            findUnique: vi.fn(async () => exitedEmp),
          },
          employeeWorkPolicyRevision: {
            findMany: vi.fn(async () => []),
          },
          attendance: {
            findUnique: vi.fn(async () => scenario.attendanceRow),
            create: attendanceCreateSpy,
            update: attendanceUpdateSpy,
          },
        };

        vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));
        vi.spyOn(BiometricMappingService, 'resolveEmployeeForPunch').mockResolvedValue({
          employee: exitedEmp as any,
          matchedVia: 'INACTIVE_MAPPING',
        });

        const res = await PunchReconciliationService.reconcilePunch(punchId, `corr-find01-${scenario.label}`, {
          expectedCompanyId: COMPANY_ID,
          enforcedTimeWindow: {
            effectiveFrom: new Date(`${todayStr}T00:00:00.000Z`),
            effectiveTo: new Date(`${todayStr}T23:59:59.000Z`),
          },
        });

        expect(res.status, scenario.label).toBe('IGNORED');
        expect(res.message, scenario.label).toContain('[POST_RESIGNATION_PUNCH_IGNORED]');
        expect(attendanceCreateSpy, scenario.label).not.toHaveBeenCalled();
        expect(attendanceUpdateSpy, scenario.label).not.toHaveBeenCalled();
        expect(rawPunchUpdates[rawPunchUpdates.length - 1]?.syncStatus, scenario.label).toBe('IGNORED');
      }
    });

    it('preserves idempotent replay when an already IGNORED post-resignation punch is re-reconciled', async () => {
      const punchId = '66666666-6666-4666-8666-666666666603';
      const updateSpy = vi.fn();
      const mockTx: any = {
        $queryRaw: vi.fn(async () => [{ id: punchId }]),
        rawPunchLog: {
          findUnique: vi.fn(async () => ({
            id: punchId,
            companyId: COMPANY_ID,
            terminalId: TERMINAL_PRIMARY,
            userEnrollmentId: '101',
            punchTime: new Date(),
            syncStatus: 'IGNORED',
            matchedEmployeeId: EMP_E1_ID,
            errorMessage: '[POST_RESIGNATION_PUNCH_IGNORED] Already ignored.',
            company: { id: COMPANY_ID, timezone: 'UTC' },
            terminal: { id: TERMINAL_PRIMARY, name: 'Main', location: 'HQ', branchId: BRANCH_A },
            matchedEmployee: null,
          })),
          update: updateSpy,
        },
      };

      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));

      const res = await PunchReconciliationService.reconcilePunch(punchId);
      expect(res.status).toBe('IGNORED');
      expect(res.message).toContain('[POST_RESIGNATION_PUNCH_IGNORED]');
      expect(updateSpy).not.toHaveBeenCalled();
    });

    it('never attributes a pre-rehire punch on a reused enrollment slot to E2 when blocked by policy', async () => {
      const now = new Date();
      const todayStr = now.toISOString().split('T')[0];
      const preRehirePunchTime = new Date(`${todayStr}T08:00:00.000Z`);
      const rehireApprovedAt = new Date(`${todayStr}T14:00:00.000Z`);

      const activeE2 = {
        id: EMP_E2_ID,
        companyId: COMPANY_ID,
        branchId: BRANCH_A,
        employeeCode: 'EMP-202',
        fullName: 'Anita Rao (Rehired)',
        status: 'ACTIVE',
        dateOfJoining: new Date(`${todayStr}T00:00:00.000Z`),
        previousEmployeeId: EMP_E1_ID,
        rehireApprovedAt,
        shift: null,
      };

      const punchId = '66666666-6666-4666-8666-666666666604';
      const rawPunchUpdates: any[] = [];
      const mockTx: any = {
        $queryRaw: vi.fn(async () => [{ id: punchId }]),
        $executeRaw: vi.fn(async () => 1),
        company: {
          findUnique: vi.fn(async () => ({ id: COMPANY_ID, timezone: 'UTC' })),
        },
        rawPunchLog: {
          findUnique: vi.fn(async () => ({
            id: punchId,
            companyId: COMPANY_ID,
            terminalId: TERMINAL_PRIMARY,
            userEnrollmentId: '101',
            punchTime: preRehirePunchTime,
            inOutMode: 'CHECK_IN',
            syncStatus: 'PENDING',
            matchedEmployeeId: null,
            matchedEmployee: null,
            company: { id: COMPANY_ID, timezone: 'UTC' },
            terminal: { id: TERMINAL_PRIMARY, name: 'Main', location: 'HQ', branchId: BRANCH_A },
          })),
          update: vi.fn(async (args: any) => {
            rawPunchUpdates.push(args.data);
            return args.data;
          }),
        },
        employee: {
          findUnique: vi.fn(async () => activeE2),
        },
        employeeWorkPolicyRevision: {
          findMany: vi.fn(async () => []),
        },
      };

      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));
      vi.spyOn(BiometricMappingService, 'resolveEmployeeForPunch').mockResolvedValue({
        employee: activeE2 as any,
        matchedVia: 'MAPPING',
        priorSlotDeactivatedAt: rehireApprovedAt.toISOString(),
      });

      const res = await PunchReconciliationService.reconcilePunch(punchId, 'corr-pre-rehire', {
        expectedCompanyId: COMPANY_ID,
        enforcedTimeWindow: {
          effectiveFrom: new Date(`${todayStr}T00:00:00.000Z`),
          effectiveTo: new Date(`${todayStr}T23:59:59.000Z`),
        },
      });

      expect(res.status).toBe('IGNORED');
      expect(res.matchedEmployeeId).toBeNull();
      expect(res.message).toContain('[PRE_REHIRE_EFFECTIVE_TIMESTAMP]');
      expect(rawPunchUpdates[rawPunchUpdates.length - 1].matchedEmployeeId).toBeUndefined();
    });

    it('returns HTTP 200 ACK from ESSL BiometricController.ingestPunches even when batch contains post-resignation punches', async () => {
      vi.spyOn(BiometricService, 'ingestPunches').mockResolvedValue({
        success: true,
        terminalId: TERMINAL_PRIMARY,
        receivedCount: 1,
        insertedCount: 1,
        duplicateCount: 0,
        reconciledCount: 0,
        ignoredCount: 1,
        errorCount: 0,
        results: [
          {
            userEnrollmentId: '101',
            punchTime: '2026-07-02T09:00:00.000Z',
            idempotencyKey: 'key-1',
            status: 'INSERTED',
            reconciliationStatus: 'IGNORED',
          },
        ],
      } as any);

      const jsonSpy = vi.fn();
      const statusSpy = vi.fn(() => ({ json: jsonSpy }));
      const req: any = {
        terminal: { id: TERMINAL_PRIMARY, companyId: COMPANY_ID },
        body: {
          punches: [{ userEnrollmentId: '101', punchTime: '2026-07-02T09:00:00.000Z' }],
        },
        correlationId: 'essl-ack-1',
      };
      const res: any = { json: jsonSpy, status: statusSpy };

      await BiometricController.ingestPunches(req, res);

      expect(statusSpy).not.toHaveBeenCalled(); // Express default 200 OK
      expect(jsonSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          insertedCount: 1,
          ignoredCount: 1,
        })
      );
    });
  });

  // ===========================================================================
  // 5. AUTO-CHECKOUT RULE 5 & CONCURRENT RESIGNATION RACE PROTECTION
  // ===========================================================================
  describe('5. AutoCheckoutService Rule 5 & Resignation Concurrency', () => {
    it('closes a valid open attendance interval on lastWorkingDate for an EXITED employee', async () => {
      const workDateStr = '2026-06-30';
      const workDateObj = new Date(`${workDateStr}T00:00:00.000Z`);
      const exitedEmp = {
        id: EMP_E1_ID,
        companyId: COMPANY_ID,
        employeeCode: 'EMP-101',
        fullName: 'Anita Rao',
        status: 'EXITED',
        dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
        lastWorkingDate: workDateObj,
        dailyWorkingHours: 8,
        monthlyLeaveAllowance: 4,
        shiftId: null,
        shift: null,
      };
      const openAttendance = {
        id: 'att-open-lwd',
        companyId: COMPANY_ID,
        employeeId: EMP_E1_ID,
        workDate: workDateObj,
        checkIn: new Date(`${workDateStr}T09:00:00.000Z`),
        checkOut: null,
        hasIncompletePunch: true,
        punchPairsCount: 0,
        source: 'BIOMETRIC',
        status: 'PRESENT',
        shiftId: null,
        shift: null,
        notes: null,
        employee: exitedEmp,
      };

      const lockOrder: string[] = [];
      const mockTx: any = {
        $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
          lockOrder.push(strings.join('?'));
          return [{ id: EMP_E1_ID }];
        }),
        $executeRaw: vi.fn(async (strings: TemplateStringsArray) => {
          lockOrder.push(strings.join('?'));
          return 1;
        }),
        employee: {
          findUnique: vi.fn(async () => exitedEmp),
        },
        payrollPeriod: {
          findFirst: vi.fn(async () => null),
        },
        leaveRequest: {
          findFirst: vi.fn(async () => null),
        },
        attendance: {
          findUnique: vi.fn(async () => openAttendance),
          update: vi.fn(async (args: any) => ({ ...openAttendance, ...args.data })),
          updateMany: vi.fn(async () => ({ count: 1 })),
        },
        attendanceInterval: {
          findMany: vi.fn(async () => []),
        },
      };

      vi.spyOn(prisma.payrollPeriod, 'findFirst').mockResolvedValue(null);
      vi.spyOn(prisma.attendance, 'findMany').mockResolvedValueOnce([openAttendance] as any).mockResolvedValueOnce([] as any);
      vi.spyOn(prisma.employeeWorkPolicyRevision, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));

      const result = await AutoCheckoutService.runForCompanyDate(COMPANY_ID, workDateStr, {
        companyTimezone: 'UTC',
        referenceNow: new Date(`${workDateStr}T23:56:00.000Z`),
      });

      expect(result.autoCheckedOut).toBe(1);
      expect(result.outcomes[0].outcome).toBe('AUTO_CHECKED_OUT');
      expect(result.outcomes[0].employeeId).toBe(EMP_E1_ID);

      // Verify canonical lock order: Employee FOR SHARE BEFORE pg_advisory_xact_lock
      const empLockIdx = lockOrder.findIndex((s) => s.includes('FOR SHARE'));
      const advLockIdx = lockOrder.findIndex((s) => s.includes('pg_advisory_xact_lock'));
      expect(empLockIdx).toBeGreaterThanOrEqual(0);
      expect(advLockIdx).toBeGreaterThan(empLockIdx);
    });

    it('re-checks fresh Employee state inside tx and skips when concurrent resignation sets lastWorkingDate < workDate', async () => {
      const workDateStr = '2026-07-02';
      const workDateObj = new Date(`${workDateStr}T00:00:00.000Z`);

      // Stale snapshot read before tx saw ACTIVE
      const staleActiveEmp = {
        id: EMP_E1_ID,
        companyId: COMPANY_ID,
        employeeCode: 'EMP-101',
        fullName: 'Anita Rao',
        status: 'ACTIVE',
        dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
        lastWorkingDate: null,
        dailyWorkingHours: 8,
        monthlyLeaveAllowance: 4,
        shiftId: null,
        shift: null,
      };
      // Fresh committed state read inside tx after FOR SHARE lock sees EXITED with earlier LWD
      const freshExitedEmp = {
        ...staleActiveEmp,
        status: 'EXITED',
        lastWorkingDate: new Date('2026-06-30T00:00:00.000Z'),
      };

      const candidate = {
        id: 'att-race-1',
        companyId: COMPANY_ID,
        employeeId: EMP_E1_ID,
        workDate: workDateObj,
        checkIn: new Date(`${workDateStr}T09:00:00.000Z`),
        checkOut: null,
        hasIncompletePunch: true,
        source: 'BIOMETRIC',
        status: 'PRESENT',
        shiftId: null,
        shift: null,
        employee: staleActiveEmp,
      };

      const updateSpy = vi.fn();
      const mockTx: any = {
        $queryRaw: vi.fn(async () => [{ id: EMP_E1_ID }]),
        $executeRaw: vi.fn(async () => 1),
        employee: {
          findUnique: vi.fn(async () => freshExitedEmp),
        },
        attendance: {
          update: updateSpy,
        },
      };

      vi.spyOn(prisma.payrollPeriod, 'findFirst').mockResolvedValue(null);
      vi.spyOn(prisma.attendance, 'findMany').mockResolvedValueOnce([candidate] as any).mockResolvedValueOnce([] as any);
      vi.spyOn(prisma.employeeWorkPolicyRevision, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));

      const result = await AutoCheckoutService.runForCompanyDate(COMPANY_ID, workDateStr, {
        companyTimezone: 'UTC',
        referenceNow: new Date(`${workDateStr}T23:56:00.000Z`),
      });

      expect(result.autoCheckedOut).toBe(0);
      expect(result.skipped).toBe(1);
      expect(result.outcomes[0].outcome).toBe('SKIPPED');
      expect(result.outcomes[0].reason).toBe('EXITED_OUTSIDE_EMPLOYMENT_WINDOW');
      expect(updateSpy).not.toHaveBeenCalled();
    });

    it('filters out EXITED out-of-window rows in discoverMissedAutoCheckoutDates while retaining valid lastWorkingDate rows', async () => {
      vi.spyOn(prisma.attendance, 'findMany').mockResolvedValue([
        {
          workDate: new Date('2026-06-30T00:00:00.000Z'),
          employee: {
            status: 'EXITED',
            dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
            lastWorkingDate: new Date('2026-06-30T00:00:00.000Z'),
          },
        },
        {
          workDate: new Date('2026-07-01T00:00:00.000Z'),
          employee: {
            status: 'EXITED',
            dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
            lastWorkingDate: new Date('2026-06-30T00:00:00.000Z'),
          },
        },
        {
          workDate: new Date('2026-07-02T00:00:00.000Z'),
          employee: {
            status: 'INACTIVE',
            dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
            lastWorkingDate: null,
          },
        },
      ] as any);

      const dates = await AutoCheckoutService.discoverMissedAutoCheckoutDates(
        COMPANY_ID,
        '2026-07-05',
        prisma
      );

      expect(dates).toEqual(['2026-06-30']);
    });
  });
});
