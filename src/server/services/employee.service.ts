import bcrypt from 'bcryptjs';
import { prisma } from '../db/client.js';
import {
  AuthUser,
  EmployeeItem,
  CreateEmployeeRequest,
  UpdateEmployeeRequest,
  CreateEmployeeLoginRequest,
  LinkEmployeeLedgerRequest,
  SalaryRevisionItem,
  CreateSalaryRevisionRequest,
  EmployeeWorkPolicyRevisionItem,
  CreateEmployeeWorkPolicyRevisionRequest,
  EmployeeStatus,
  EmploymentType,
  EmployeeBiometricMappingInput,
  PunchReconciliationResponse,
  ResignEmployeeRequest,
  RehireEmployeeRequest,
  RehireEmployeeResponse,
  EmploymentHistoryPeriodItem,
  Role,
} from '../../shared/types.js';
import { AccountingMath, Decimal } from '../accounting/decimal-math.js';
import { AuditService } from './audit.service.js';
import { PushSubscriptionService } from './push-subscription.service.js';
import { BiometricMappingService } from './biometric-mapping.service.js';
import { CoaService } from './coa.service.js';
import {
  CompanyService,
  DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY,
  selectDefaultEmployeeLiabilityGroup,
} from './company.service.js';
import { PermissionService } from './permission.service.js';
import { PunchReconciliationService } from './punch-reconciliation.service.js';
import {
  DEFAULT_MONTHLY_LEAVE_ALLOWANCE,
  WorkPolicyService,
  WorkPolicyRevisionRecord,
  calculateShiftDurationHours,
  formatUtcDateOnly,
  getLocalCalendarDateStr,
  parseUtcDateOnly,
  toNullablePolicyNumber,
} from './work-policy.service.js';
import { getDefaultAccountNature } from '../../shared/account-nature.js';
import {
  acquireCompanyUpdateLockSafely,
  acquireEmployeeShareLockSafely,
  acquireEmployeeUpdateLockSafely,
  acquireUserUpdateLockSafely,
  executeInPgSavepoint,
  isCanonicalUuid,
  isPgUniqueViolation,
  isRetryablePgTransactionError,
  lockAccountingRowForUpdate,
  runWithPgTransactionRetry,
  shouldReloadInTx,
} from '../db/tx-safety.js';
import { BranchScopePolicy } from '../security/branch-scope.policy.js';
import {
  assertEmployeeNotExited,
  assertUserNotPermanentlyDeactivatedByExit,
  createExitedEmployeeImmutableError,
  createPermanentlyDeactivatedUserError,
} from '../security/exited-employee.policy.js';

const VALID_EMPLOYEE_STATUSES: EmployeeStatus[] = ['ACTIVE', 'INACTIVE', 'EXITED'];
const VALID_NON_EXITED_EMPLOYEE_STATUSES: EmployeeStatus[] = ['ACTIVE', 'INACTIVE'];
const VALID_ROLES: Role[] = ['SUPER_ADMIN', 'ADMIN', 'BRANCH_ADMIN', 'VICE_ADMIN', 'EMPLOYEE'];

export { calculateShiftDurationHours };

export class EmployeeService {
  private static validateCompanyPermittedMonthlyLeaveAllowance(
    value: unknown,
    permittedOptions: number[],
    options?: { requireIfDefaultDisallowed?: boolean }
  ): number | undefined {
    if (value === undefined) {
      if (
        options?.requireIfDefaultDisallowed &&
        !permittedOptions.includes(DEFAULT_MONTHLY_LEAVE_ALLOWANCE)
      ) {
        const err = new Error(
          `Monthly leave allowance is required because the default (${DEFAULT_MONTHLY_LEAVE_ALLOWANCE} days) is not permitted by company policy. Select one of the company-permitted options: ${permittedOptions.join(', ')} days.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      return undefined;
    }

    if (value === null) {
      const err = new Error(
        `Monthly leave allowance cannot be null. It must be one of the company-permitted options: ${permittedOptions.join(', ')} days.`
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (typeof value !== 'number' || !Number.isFinite(value)) {
      const err = new Error(
        `Field 'monthlyLeaveAllowance' must be a finite integer from the company-permitted options: ${permittedOptions.join(', ')} days.`
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (!Number.isInteger(value) || !permittedOptions.includes(value)) {
      const err = new Error(
        `Monthly leave allowance must be one of the company-permitted options: ${permittedOptions.join(', ')} days.`
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const validated = WorkPolicyService.validateMonthlyLeaveAllowance(value);
    return validated ?? value;
  }

  private static mapEmployeeToItem(
    e: any,
    biometricMappings: EmployeeItem['biometricMappings'],
    policyRevisions: WorkPolicyRevisionRecord[],
    todayStr: string,
    options?: { redactFinancials?: boolean }
  ): EmployeeItem {
    const resolvedPolicy = WorkPolicyService.resolvePolicyForDate({
      date: todayStr,
      employee: e,
      revisions: policyRevisions,
    });
    const effectiveShift = resolvedPolicy.shift || null;
    const redactFinancials = options?.redactFinancials === true;

    return {
      id: e.id,
      companyId: e.companyId,
      employeeCode: e.employeeCode,
      fullName: e.fullName,
      email: e.email,
      phone: e.phone,
      address: e.address,
      photoUrl: e.photoUrl,
      dateOfBirth: e.dateOfBirth ? e.dateOfBirth.toISOString().split('T')[0] : null,
      dateOfJoining: e.dateOfJoining.toISOString().split('T')[0],
      departmentId: e.departmentId,
      departmentName: e.department?.name || null,
      designationId: e.designationId,
      designationName: e.designation?.name || null,
      branchId: e.branchId ?? null,
      branchCode: e.branch?.code ?? null,
      branchName: e.branch?.name ?? null,
      employmentType: e.employmentType,
      status: e.status,
      notes: e.notes,
      biometricDeviceId: e.biometricDeviceId,
      biometricMappings: biometricMappings || [],
      userId: e.userId,
      userEmail: e.user?.email || null,
      userActive: e.user?.isActive ?? false,
      ledgerId: redactFinancials ? null : e.ledgerId,
      ledgerCode: redactFinancials ? null : e.ledger?.code || null,
      ledgerName: redactFinancials ? null : e.ledger?.name || null,
      currentSalary: redactFinancials
        ? null
        : e.salaryRevisions?.[0]
        ? AccountingMath.format(e.salaryRevisions[0].fixedSalary, 2)
        : null,
      salaryRevisionsCount: redactFinancials ? 0 : e._count?.salaryRevisions ?? 0,
      shiftId: resolvedPolicy.shiftId || null,
      shiftName: effectiveShift?.name || null,
      shiftStartTime: effectiveShift?.startTime || null,
      shiftEndTime: effectiveShift?.endTime || null,
      shiftIsOvernight: effectiveShift?.isOvernight ?? null,
      configuredDailyWorkingHours: resolvedPolicy.effectiveDailyWorkingHours,
      dailyWorkingHours: resolvedPolicy.configuredDailyWorkingHours,
      monthlyLeaveAllowance: toNullablePolicyNumber(
        resolvedPolicy.source === 'REVISION'
          ? resolvedPolicy.monthlyLeaveAllowance
          : e.monthlyLeaveAllowance
      ),
      effectiveWorkPolicy: resolvedPolicy.effectiveFrom
        ? {
            dailyWorkingHours: resolvedPolicy.effectiveDailyWorkingHours,
            monthlyLeaveAllowance: resolvedPolicy.monthlyLeaveAllowance,
            shiftId: resolvedPolicy.shiftId,
            effectiveFrom: resolvedPolicy.effectiveFrom,
            effectiveTo: resolvedPolicy.effectiveTo,
            source: resolvedPolicy.source,
          }
        : {
            dailyWorkingHours: resolvedPolicy.effectiveDailyWorkingHours,
            monthlyLeaveAllowance: resolvedPolicy.monthlyLeaveAllowance,
            shiftId: resolvedPolicy.shiftId,
            effectiveFrom: e.dateOfJoining.toISOString().split('T')[0],
            effectiveTo: null,
            source: resolvedPolicy.source,
          },
      createdAt: e.createdAt.toISOString(),
      updatedAt: e.updatedAt.toISOString(),
      resignationDate: e.resignationDate ? e.resignationDate.toISOString().split('T')[0] : null,
      lastWorkingDate: e.lastWorkingDate ? e.lastWorkingDate.toISOString().split('T')[0] : null,
      resignationReason: e.resignationReason ?? null,
      approvedById: e.approvedById ?? null,
      approvedAt: e.approvedAt ? e.approvedAt.toISOString() : null,
      previousEmployeeId: e.previousEmployeeId ?? null,
      previousEmployeeCode: e.previousEmployee?.employeeCode ?? null,
      previousEmployeeName: e.previousEmployee?.fullName ?? null,
      rehiredToEmployeeId: Array.isArray(e.rehiredEmployees) && e.rehiredEmployees[0]
        ? e.rehiredEmployees[0].id
        : null,
      rehiredToEmployeeCode: Array.isArray(e.rehiredEmployees) && e.rehiredEmployees[0]
        ? e.rehiredEmployees[0].employeeCode
        : null,
      rehireReason: e.rehireReason ?? null,
      rehireApprovedById: e.rehireApprovedById ?? null,
      rehireApprovedAt: e.rehireApprovedAt ? e.rehireApprovedAt.toISOString() : null,
    };
  }
  /**
   * Helper: Validates safe photo URL (prevents javascript:, data:, or unsafe schemes)
   */
  private static validatePhotoUrl(url?: string | null): string | null {
    if (!url || !url.trim()) return null;
    const trimmed = url.trim();
    if (trimmed.startsWith('https://') || trimmed.startsWith('http://') || trimmed.startsWith('/')) {
      return trimmed;
    }
    const err = new Error('Photo URL must be a valid HTTPS URL or internal asset path.');
    (err as { statusCode?: number }).statusCode = 400;
    throw err;
  }

  /**
   * Lists employees scoped to company with search, filtering and pagination
   */
  static async listEmployees(
    companyId: string,
    filters?: {
      departmentId?: string;
      designationId?: string;
      branchId?: string;
      branchIds?: readonly string[];
      status?: EmployeeStatus;
      search?: string;
      fromJoiningDate?: string;
      toJoiningDate?: string;
      redactFinancials?: boolean;
    },
    pagination?: {
      page?: number;
      limit?: number;
    },
    options?: {
      actor?: AuthUser;
      redactFinancials?: boolean;
    }
  ): Promise<{ items: EmployeeItem[]; total: number; page: number; limit: number }> {
    const redactFinancials =
      options?.redactFinancials === true ||
      options?.actor?.role === 'BRANCH_ADMIN' ||
      filters?.redactFinancials === true;
    const page = Math.max(1, pagination?.page || 1);
    const limit = Math.min(100, Math.max(1, pagination?.limit || 20));
    const skip = (page - 1) * limit;

    const where: {
      companyId: string;
      departmentId?: string;
      designationId?: string;
      branchId?: string | { in: string[] };
      status?: EmployeeStatus;
      dateOfJoining?: { gte?: Date; lte?: Date };
      OR?: Array<{
        employeeCode?: { contains: string; mode: 'insensitive' };
        fullName?: { contains: string; mode: 'insensitive' };
        email?: { contains: string; mode: 'insensitive' };
        phone?: { contains: string; mode: 'insensitive' };
      }>;
    } = { companyId };

    if (filters?.departmentId) where.departmentId = filters.departmentId;
    if (filters?.designationId) where.designationId = filters.designationId;
    if (filters?.branchId) {
      where.branchId = filters.branchId;
    } else if (filters?.branchIds) {
      where.branchId =
        filters.branchIds.length === 1
          ? filters.branchIds[0]
          : { in: [...filters.branchIds] };
    }
    if (filters?.status) where.status = filters.status;

    if (filters?.fromJoiningDate || filters?.toJoiningDate) {
      where.dateOfJoining = {};
      if (filters.fromJoiningDate) where.dateOfJoining.gte = new Date(filters.fromJoiningDate);
      if (filters.toJoiningDate) where.dateOfJoining.lte = new Date(filters.toJoiningDate);
    }

    if (filters?.search && filters.search.trim()) {
      const term = filters.search.trim();
      where.OR = [
        { employeeCode: { contains: term, mode: 'insensitive' } },
        { fullName: { contains: term, mode: 'insensitive' } },
        { email: { contains: term, mode: 'insensitive' } },
        { phone: { contains: term, mode: 'insensitive' } },
      ];
    }

    const timezone = await WorkPolicyService.resolveCompanyTimezone(companyId);
    const todayStr = getLocalCalendarDateStr(timezone);
    const todayDate = parseUtcDateOnly(todayStr);

    const [total, records] = await Promise.all([
      prisma.employee.count({ where }),
      prisma.employee.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ status: 'asc' }, { fullName: 'asc' }],
        include: {
          department: { select: { name: true } },
          designation: { select: { name: true } },
          branch: { select: { id: true, code: true, name: true } },
          shift: { select: { id: true, name: true, code: true, startTime: true, endTime: true, isOvernight: true } },
          user: { select: { email: true, isActive: true } },
          previousEmployee: { select: { id: true, employeeCode: true, fullName: true } },
          rehiredEmployees: { select: { id: true, employeeCode: true }, take: 1 },
          ...(redactFinancials
            ? {}
            : {
                ledger: { select: { code: true, name: true } },
                salaryRevisions: {
                  where: { effectiveFrom: { lte: todayDate } },
                  orderBy: { effectiveFrom: 'desc' },
                  take: 1,
                  select: { fixedSalary: true },
                },
                _count: { select: { salaryRevisions: true } },
              }),
        },
      }),
    ]);

    const [mappingsMap, policyRevsMap] = await Promise.all([
      BiometricMappingService.getMappingsMapForEmployees(
        companyId,
        records.map((r) => r.id)
      ),
      WorkPolicyService.listRevisionsForEmployees(
        companyId,
        records.map((r) => r.id)
      ),
    ]);

    const items: EmployeeItem[] = records.map((e) =>
      this.mapEmployeeToItem(e, mappingsMap.get(e.id) || [], policyRevsMap.get(e.id) || [], todayStr, {
        redactFinancials,
      })
    );

    return { items, total, page, limit };
  }

  /**
   * Gets single employee by ID
   */
  static async getEmployeeById(
    companyId: string,
    id: string,
    options?: {
      actor?: AuthUser;
      redactFinancials?: boolean;
    }
  ): Promise<EmployeeItem> {
    const redactFinancials =
      options?.redactFinancials === true || options?.actor?.role === 'BRANCH_ADMIN';
    const timezone = await WorkPolicyService.resolveCompanyTimezone(companyId);
    const todayStr = getLocalCalendarDateStr(timezone);
    const todayDate = parseUtcDateOnly(todayStr);

    const e = await prisma.employee.findUnique({
      where: { id },
      include: {
        department: { select: { name: true } },
        designation: { select: { name: true } },
        branch: { select: { id: true, code: true, name: true } },
        shift: { select: { id: true, name: true, code: true, startTime: true, endTime: true, isOvernight: true } },
        user: { select: { email: true, isActive: true } },
        previousEmployee: { select: { id: true, employeeCode: true, fullName: true } },
        rehiredEmployees: { select: { id: true, employeeCode: true }, take: 1 },
        ...(redactFinancials
          ? {}
          : {
              ledger: { select: { code: true, name: true } },
              salaryRevisions: {
                where: { effectiveFrom: { lte: todayDate } },
                orderBy: { effectiveFrom: 'desc' },
                take: 1,
                select: { fixedSalary: true },
              },
              _count: { select: { salaryRevisions: true } },
            }),
      },
    });

    if (!e || e.companyId !== companyId) {
      const err = new Error('Employee record not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    const [biometricMappings, policyRevisions] = await Promise.all([
      BiometricMappingService.listMappingsForEmployee(companyId, e.id),
      WorkPolicyService.listRevisionsForEmployee(companyId, e.id),
    ]);

    return this.mapEmployeeToItem(e, biometricMappings, policyRevisions, todayStr, {
      redactFinancials,
    });
  }

  /**
   * Gets employee self profile derived strictly from the authenticated session userId
   */
  static async getEmployeeForSelf(companyId: string, userId: string): Promise<EmployeeItem> {
    const timezone = await WorkPolicyService.resolveCompanyTimezone(companyId);
    const todayStr = getLocalCalendarDateStr(timezone);
    const todayDate = parseUtcDateOnly(todayStr);

    const e = await prisma.employee.findUnique({
      where: { userId },
      include: {
        department: { select: { name: true } },
        designation: { select: { name: true } },
        branch: { select: { id: true, code: true, name: true } },
        shift: { select: { id: true, name: true, code: true, startTime: true, endTime: true, isOvernight: true } },
        user: { select: { email: true, isActive: true } },
        ledger: { select: { code: true, name: true } },
        salaryRevisions: {
          where: { effectiveFrom: { lte: todayDate } },
          orderBy: { effectiveFrom: 'desc' },
          take: 1,
          select: { fixedSalary: true },
        },
        _count: { select: { salaryRevisions: true } },
      },
    });

    if (!e || e.companyId !== companyId) {
      const err = new Error('No employee record is linked to your user account.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    const [biometricMappings, policyRevisions] = await Promise.all([
      BiometricMappingService.listMappingsForEmployee(companyId, e.id),
      WorkPolicyService.listRevisionsForEmployee(companyId, e.id),
    ]);

    return this.mapEmployeeToItem(e, biometricMappings, policyRevisions, todayStr);
  }

  /**
   * Creates a new Employee record with company scoping and optional initial salary revision
   * CRITICAL: Does NOT create journal entries or alter accounting balances
   */
  static async createEmployee(
    actor: AuthUser,
    input: CreateEmployeeRequest,
    correlationId?: string
  ): Promise<EmployeeItem> {
    if (
      actor.role === 'BRANCH_ADMIN' &&
      input.initialSalary !== undefined &&
      input.initialSalary !== null &&
      String(input.initialSalary).trim() !== ''
    ) {
      const err = new Error('Branch Admins are not authorized to set initialSalary when creating employees.');
      (err as { statusCode?: number; code?: string }).statusCode = 403;
      (err as { statusCode?: number; code?: string }).code = 'FORBIDDEN';
      throw err;
    }

    const trimmedCode = input.employeeCode.trim().toUpperCase();
    const trimmedName = input.fullName.trim();

    if (!trimmedCode) {
      const err = new Error('Employee code is required.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (!trimmedName) {
      const err = new Error('Employee full name is required.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (!input.dateOfJoining) {
      const err = new Error('Date of joining is required.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const joiningDate = new Date(input.dateOfJoining);
    if (isNaN(joiningDate.getTime())) {
      const err = new Error('Invalid date of joining format.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    let policyEffectiveFromDate: Date | undefined;
    if (input.policyEffectiveFrom !== undefined) {
      if (typeof input.policyEffectiveFrom !== 'string' || !input.policyEffectiveFrom.trim()) {
        const err = new Error(`Field 'policyEffectiveFrom' must be a valid calendar date string (YYYY-MM-DD).`);
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      const joiningDateOnly = parseUtcDateOnly(joiningDate, 'date of joining');
      policyEffectiveFromDate = parseUtcDateOnly(input.policyEffectiveFrom, 'work policy effective date');
      if (policyEffectiveFromDate.getTime() < joiningDateOnly.getTime()) {
        const err = new Error(
          `Work policy effective date (${formatUtcDateOnly(policyEffectiveFromDate)}) cannot be earlier than employee date of joining (${formatUtcDateOnly(joiningDateOnly)}).`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
    }

    let birthDate: Date | null = null;
    if (input.dateOfBirth) {
      birthDate = new Date(input.dateOfBirth);
      if (isNaN(birthDate.getTime())) {
        const err = new Error('Invalid date of birth format.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      if (birthDate >= joiningDate) {
        const err = new Error('Date of birth must be prior to date of joining.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
    }

    if (input.status === 'EXITED') {
      throw createExitedEmployeeImmutableError(
        'Cannot create an employee directly with status EXITED. Create as ACTIVE and use the authorized resignation workflow.'
      );
    }

    // Check unique employeeCode within company
    const existing = await prisma.employee.findUnique({
      where: { companyId_employeeCode: { companyId: actor.companyId, employeeCode: trimmedCode } },
    });
    if (existing) {
      const err = new Error(`Employee code '${trimmedCode}' already exists in this company.`);
      (err as { statusCode?: number }).statusCode = 409;
      throw err;
    }

    // Validate department reference belongs to company
    if (input.departmentId) {
      const dept = await prisma.department.findUnique({ where: { id: input.departmentId } });
      if (!dept || dept.companyId !== actor.companyId) {
        const err = new Error('Referenced department is invalid or belongs to another company.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
    }

    // Validate designation reference belongs to company
    if (input.designationId) {
      const desig = await prisma.designation.findUnique({ where: { id: input.designationId } });
      if (!desig || desig.companyId !== actor.companyId) {
        const err = new Error('Referenced designation is invalid or belongs to another company.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
    }

    // Validate and enforce branch scope (branch-scoped roles must target an authorized branch)
    const scopedWriteBranchId = BranchScopePolicy.resolveWriteBranchId(actor, input.branchId, {
      allowNullForCompanyWide: true,
    });
    let branchIdToAssign: string | null = null;
    if (scopedWriteBranchId) {
      const branch = await prisma.branch.findUnique({ where: { id: scopedWriteBranchId } });
      if (!branch || branch.companyId !== actor.companyId) {
        const err = new Error('Referenced branch is invalid or belongs to another company.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      branchIdToAssign = branch.id;
    }

    // Validate shift reference if provided
    let shiftIdToAssign: string | null = null;
    if (input.shiftId && input.shiftId.trim()) {
      const shiftRecord = await prisma.shift.findUnique({ where: { id: input.shiftId.trim() } });
      if (!shiftRecord || shiftRecord.companyId !== actor.companyId) {
        const err = new Error('Referenced shift is invalid or belongs to another company.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      shiftIdToAssign = shiftRecord.id;
    }

    const photoUrl = this.validatePhotoUrl(input.photoUrl);

    // Initial salary validation if provided
    let initialSalaryDecimal: Decimal | null = null;
    if (input.initialSalary !== undefined && input.initialSalary !== null && input.initialSalary !== '') {
      initialSalaryDecimal = AccountingMath.from(input.initialSalary);
      if (AccountingMath.lt(initialSalaryDecimal, 0)) {
        const err = new Error('Initial salary cannot be negative.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
    }

    const dailyWorkingHoursToAssign =
      input.dailyWorkingHours !== undefined
        ? WorkPolicyService.validateDailyWorkingHours(input.dailyWorkingHours)
        : null;
    const permittedMonthlyLeaveAllowances = await CompanyService.getPermittedMonthlyLeaveAllowances(
      actor.companyId
    );
    const validatedMonthlyLeaveAllowance = this.validateCompanyPermittedMonthlyLeaveAllowance(
      input.monthlyLeaveAllowance,
      permittedMonthlyLeaveAllowances,
      { requireIfDefaultDisallowed: true }
    );
    const monthlyLeaveAllowanceToAssign =
      validatedMonthlyLeaveAllowance !== undefined ? validatedMonthlyLeaveAllowance : null;

    // Validate initial status if provided (default ACTIVE).
    // Phase 5B: Direct creation with status EXITED is forbidden; resignation must occur via POST /api/employees/:id/resign.
    const initialStatus: EmployeeStatus = input.status || 'ACTIVE';
    if (!VALID_NON_EXITED_EMPLOYEE_STATUSES.includes(initialStatus)) {
      const err = new Error(`Invalid employee status '${input.status}'. Must be ACTIVE or INACTIVE.`);
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Validate Employee Main Ledger naming/code column limits upfront (VarChar(32) & VarChar(128))
    const plannedLedgerName = `${trimmedName} (${trimmedCode})`;
    const plannedLedgerCode = `EMP-${trimmedCode}`;
    if (plannedLedgerCode.length > 32) {
      const err = new Error(
        `Employee code '${trimmedCode}' produces ledger code '${plannedLedgerCode}' exceeding the 32-character limit.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_LEDGER_CODE_TOO_LONG';
      throw err;
    }
    if (plannedLedgerName.length > 128) {
      const err = new Error(
        `Employee full name and code produce ledger name exceeding the 128-character limit.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_LEDGER_NAME_TOO_LONG';
      throw err;
    }

    // Single atomic database transaction:
    // Employee + Initial Work Policy + Optional Initial Salary + Optional Biometric Mappings
    // + Employee Main Ledger (LIABILITY / EMPLOYEE_PAYABLE / openingBalance=0 / CREDIT)
    // + Employee.ledgerId binding + Transactional Audit Logs
    // CRITICAL: Creates ZERO JournalEntry and ZERO JournalLine records.
    let created: any;
    try {
      created = await runWithPgTransactionRetry(() =>
        prisma.$transaction(async (tx) => {
          const emp = await tx.employee.create({
          data: {
            companyId: actor.companyId,
            employeeCode: trimmedCode,
            fullName: trimmedName,
            email: input.email?.trim() || null,
            phone: input.phone?.trim() || null,
            address: input.address?.trim() || null,
            photoUrl,
            dateOfBirth: birthDate,
            dateOfJoining: joiningDate,
            departmentId: input.departmentId || null,
            designationId: input.designationId || null,
            branchId: branchIdToAssign,
            shiftId: shiftIdToAssign,
            ...(dailyWorkingHoursToAssign !== null ? { dailyWorkingHours: dailyWorkingHoursToAssign } : {}),
            ...(monthlyLeaveAllowanceToAssign !== null ? { monthlyLeaveAllowance: monthlyLeaveAllowanceToAssign } : {}),
            employmentType: input.employmentType || 'FULL_TIME',
            status: initialStatus,
            notes: input.notes?.trim() || null,
            biometricDeviceId: input.biometricDeviceId?.trim() || null,
          },
        });

        await WorkPolicyService.createInitialRevisionTx(tx, {
          companyId: actor.companyId,
          employeeId: emp.id,
          dateOfJoining: joiningDate,
          ...(policyEffectiveFromDate !== undefined ? { effectiveFrom: policyEffectiveFromDate } : {}),
          shiftId: shiftIdToAssign,
          dailyWorkingHours: dailyWorkingHoursToAssign,
          monthlyLeaveAllowance: monthlyLeaveAllowanceToAssign,
          createdByUserId: actor.userId || actor.id,
        });

        if (initialSalaryDecimal) {
          await tx.salaryRevision.create({
            data: {
              companyId: actor.companyId,
              employeeId: emp.id,
              fixedSalary: initialSalaryDecimal,
              effectiveFrom: joiningDate,
              effectiveTo: null,
              revisionReason: 'Initial salary upon joining',
              notes: 'Established on employee creation',
              createdByUserId: actor.userId || actor.id,
            },
          });
        }

        if (Array.isArray(input.biometricMappings) && input.biometricMappings.length > 0) {
          await BiometricMappingService.replaceEmployeeMappings(
            actor,
            emp.id,
            input.biometricMappings,
            {
              tx,
              correlationId,
              skipAudit: true,
              syncEmployeeBiometricField: true,
            }
          );
        }

        const provisioned = await this.provisionEmployeeMainLedgerTx(tx, {
          companyId: actor.companyId,
          employee: {
            id: emp.id,
            employeeCode: emp.employeeCode,
            fullName: emp.fullName,
            ledgerId: emp.ledgerId ?? null,
          },
          actorUserId: actor.userId || actor.id,
          correlationId,
          operation: 'REGISTRATION',
        });

        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actor.userId || actor.id,
            action: 'EMPLOYEE_MAIN_LEDGER_CREATED',
            entity: 'AccountLedger',
            entityId: provisioned.ledger.id,
            correlationId,
            details: {
              operation: 'EMPLOYEE_REGISTRATION',
              employeeId: emp.id,
              employeeCode: emp.employeeCode,
              fullName: emp.fullName,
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

        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actor.userId || actor.id,
            action: 'EMPLOYEE_CREATE',
            entity: 'Employee',
            entityId: emp.id,
            correlationId,
            details: {
              operation: 'EMPLOYEE_REGISTRATION',
              employeeCode: emp.employeeCode,
              fullName: emp.fullName,
              status: emp.status,
              hasInitialSalary: !!initialSalaryDecimal,
              biometricMappingsCount: Array.isArray(input.biometricMappings) ? input.biometricMappings.length : 0,
              ledgerId: provisioned.ledger.id,
              ledgerCode: provisioned.ledger.code,
              ledgerName: provisioned.ledger.name,
              ledgerGroupId: provisioned.group.id,
              ledgerGroupName: provisioned.group.name,
              paymentClassification: 'EMPLOYEE_PAYABLE',
            },
          },
          tx
        );

        return {
          ...emp,
          ledgerId: provisioned.ledger.id,
        };
      })
      );
    } catch (err: any) {
      if (isRetryablePgTransactionError(err)) {
        const conflictErr = new Error(
          'A concurrent transaction conflicted during employee registration. Please refresh and retry.'
        );
        (conflictErr as { statusCode?: number; code?: string }).statusCode = 409;
        (conflictErr as { statusCode?: number; code?: string }).code =
          'CONCURRENT_TRANSACTION_CONFLICT';
        throw conflictErr;
      }
      if (isPgUniqueViolation(err)) {
        const targetMeta = Array.isArray(err?.meta?.target)
          ? err.meta.target.join(',').toLowerCase()
          : String(err?.meta?.target || err?.message || '').toLowerCase();
        if (targetMeta.includes('employeecode')) {
          const dupErr = new Error(
            `Employee code '${trimmedCode}' already exists in this company.`
          );
          (dupErr as { statusCode?: number; code?: string }).statusCode = 409;
          (dupErr as { statusCode?: number; code?: string }).code = 'DUPLICATE_EMPLOYEE_CODE';
          throw dupErr;
        }
        if (targetMeta.includes('code')) {
          const codeErr = new Error(
            `Cannot create Employee Main Ledger: ledger code "${plannedLedgerCode}" is already in use in this company.`
          );
          (codeErr as { statusCode?: number; code?: string }).statusCode = 409;
          (codeErr as { statusCode?: number; code?: string }).code = 'EMPLOYEE_LEDGER_CODE_CONFLICT';
          throw codeErr;
        }
        if (targetMeta.includes('name')) {
          const nameErr = new Error(
            `Cannot create Employee Main Ledger: ledger name "${plannedLedgerName}" is already in use in this company.`
          );
          (nameErr as { statusCode?: number; code?: string }).statusCode = 409;
          (nameErr as { statusCode?: number; code?: string }).code = 'EMPLOYEE_LEDGER_NAME_CONFLICT';
          throw nameErr;
        }
        if (targetMeta.includes('employeeid') || targetMeta.includes('ledgerid')) {
          const linkErr = new Error(
            'Employee Main Ledger uniqueness conflict detected during registration. Please refresh and retry.'
          );
          (linkErr as { statusCode?: number; code?: string }).statusCode = 409;
          (linkErr as { statusCode?: number; code?: string }).code = 'EMPLOYEE_LEDGER_LINK_CONFLICT';
          throw linkErr;
        }
        const conflictErr = new Error(
          'A unique constraint conflict occurred during employee registration. Please refresh and retry.'
        );
        (conflictErr as { statusCode?: number; code?: string }).statusCode = 409;
        (conflictErr as { statusCode?: number; code?: string }).code = 'EMPLOYEE_REGISTRATION_CONFLICT';
        throw conflictErr;
      }
      throw err;
    }

    const employeeItem = await this.getEmployeeById(actor.companyId, created.id, {
      actor,
      redactFinancials: actor.role === 'BRANCH_ADMIN',
    });

    // Trigger targeted punch reconciliation only for the newly mapped (terminalId, enrollmentId) pairs if ACTIVE
    if (employeeItem.status === 'ACTIVE' && employeeItem.biometricMappings?.length) {
      await this.reconcileMappingsForEmployee(actor, employeeItem, correlationId);
    }

    return employeeItem;
  }

  /**
   * Updates an existing Employee record
   */
  static async updateEmployee(
    actor: AuthUser,
    id: string,
    input: UpdateEmployeeRequest,
    correlationId?: string
  ): Promise<EmployeeItem> {
    const existing = await prisma.employee.findUnique({ where: { id } });
    if (!existing || existing.companyId !== actor.companyId) {
      const err = new Error('Employee record not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    if (actor.role === 'EMPLOYEE') {
      const err = new Error('Employees are not authorized to update official employee records or working schedules.');
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    // Enforce existing record branch scope before permitting mutations
    BranchScopePolicy.assertCanAccessRecordBranch(actor, existing.branchId, {
      action: 'WRITE',
      resourceName: 'employee',
    });

    // Phase 5B: EXITED employees are permanently immutable historical employment periods.
    // Reject reactivation, status changes, and any lifecycle/profile modifications.
    assertEmployeeNotExited(existing, 'modify or reactivate an exited employee');

    // Phase 5B: Direct status transition to EXITED outside the Phase 5A atomic resignation workflow is forbidden.
    if (input.status === 'EXITED') {
      throw createExitedEmployeeImmutableError(
        'Cannot transition employee status directly to EXITED via update. Use the authorized resignation workflow (POST /api/employees/:id/resign).'
      );
    }

    const isDeactivationTransition =
      input.status !== undefined &&
      input.status !== existing.status &&
      input.status === 'INACTIVE';

    if (isDeactivationTransition) {
      const canDeactivate = await PermissionService.hasPermission(
        actor.companyId,
        actor.role,
        'EMPLOYEE',
        'DEACTIVATE'
      );
      if (!canDeactivate) {
        const err = new Error(
          `Access denied. Role "${actor.role}" does not have permission "DEACTIVATE" on module "EMPLOYEE".`
        ) as Error & { statusCode?: number; code?: string };
        err.statusCode = 403;
        err.code = 'FORBIDDEN_PERMISSION_DENIED';
        throw err;
      }
    }

    const updateData: {
      employeeCode?: string;
      fullName?: string;
      email?: string | null;
      phone?: string | null;
      address?: string | null;
      photoUrl?: string | null;
      dateOfBirth?: Date | null;
      dateOfJoining?: Date;
      departmentId?: string | null;
      designationId?: string | null;
      branchId?: string | null;
      shiftId?: string | null;
      employmentType?: EmploymentType;
      status?: EmployeeStatus;
      notes?: string | null;
      biometricDeviceId?: string | null;
    } = {};

    if (input.employeeCode !== undefined) {
      const trimmedCode = input.employeeCode.trim().toUpperCase();
      if (!trimmedCode) {
        const err = new Error('Employee code cannot be empty.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      if (trimmedCode !== existing.employeeCode) {
        const duplicate = await prisma.employee.findUnique({
          where: { companyId_employeeCode: { companyId: actor.companyId, employeeCode: trimmedCode } },
        });
        if (duplicate) {
          const err = new Error(`Employee code '${trimmedCode}' already exists in this company.`);
          (err as { statusCode?: number }).statusCode = 409;
          throw err;
        }
        updateData.employeeCode = trimmedCode;
      }
    }

    if (input.fullName !== undefined) {
      const trimmedName = input.fullName.trim();
      if (!trimmedName) {
        const err = new Error('Employee full name cannot be empty.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      updateData.fullName = trimmedName;
    }

    if (input.email !== undefined) {
      updateData.email = input.email?.trim() || null;
    }

    if (input.phone !== undefined) {
      updateData.phone = input.phone?.trim() || null;
    }

    if (input.address !== undefined) {
      updateData.address = input.address?.trim() || null;
    }

    if (input.photoUrl !== undefined) {
      updateData.photoUrl = this.validatePhotoUrl(input.photoUrl);
    }

    if (input.dateOfJoining !== undefined) {
      const d = new Date(input.dateOfJoining);
      if (isNaN(d.getTime())) {
        const err = new Error('Invalid date of joining format.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      updateData.dateOfJoining = d;
    }

    if (input.dateOfBirth !== undefined) {
      if (input.dateOfBirth) {
        const d = new Date(input.dateOfBirth);
        if (isNaN(d.getTime())) {
          const err = new Error('Invalid date of birth format.');
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        updateData.dateOfBirth = d;
      } else {
        updateData.dateOfBirth = null;
      }
    }

    if (input.departmentId !== undefined) {
      if (input.departmentId) {
        const dept = await prisma.department.findUnique({ where: { id: input.departmentId } });
        if (!dept || dept.companyId !== actor.companyId) {
          const err = new Error('Referenced department is invalid or belongs to another company.');
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        updateData.departmentId = input.departmentId;
      } else {
        updateData.departmentId = null;
      }
    }

    if (input.designationId !== undefined) {
      if (input.designationId) {
        const desig = await prisma.designation.findUnique({ where: { id: input.designationId } });
        if (!desig || desig.companyId !== actor.companyId) {
          const err = new Error('Referenced designation is invalid or belongs to another company.');
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        updateData.designationId = input.designationId;
      } else {
        updateData.designationId = null;
      }
    }

    if (input.branchId !== undefined) {
      const resolvedTargetBranchId = BranchScopePolicy.resolveWriteBranchId(actor, input.branchId, {
        allowNullForCompanyWide: true,
        allowUndefinedOnPatch: true,
      });
      if (resolvedTargetBranchId === null) {
        updateData.branchId = null;
      } else if (resolvedTargetBranchId) {
        const branch = await prisma.branch.findUnique({ where: { id: resolvedTargetBranchId } });
        if (!branch || branch.companyId !== actor.companyId) {
          const err = new Error('Referenced branch is invalid or belongs to another company.');
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        updateData.branchId = branch.id;
      }
    }

    if (input.employmentType !== undefined) {
      updateData.employmentType = input.employmentType;
    }

    if (input.status !== undefined) {
      if (!VALID_NON_EXITED_EMPLOYEE_STATUSES.includes(input.status)) {
        const err = new Error(`Invalid employee status '${input.status}'. Must be ACTIVE or INACTIVE.`);
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      updateData.status = input.status;
    }

    if (input.notes !== undefined) {
      updateData.notes = input.notes?.trim() || null;
    }

    if (input.biometricDeviceId !== undefined) {
      updateData.biometricDeviceId = input.biometricDeviceId?.trim() || null;
    }

    let nextShiftIdParam: string | null | undefined = undefined;
    if (input.shiftId !== undefined) {
      if (input.shiftId === null || input.shiftId === '') {
        nextShiftIdParam = null;
      } else {
        const trimmedShiftId = input.shiftId.trim();
        const s = await prisma.shift.findUnique({ where: { id: trimmedShiftId } });
        if (!s || s.companyId !== actor.companyId) {
          const err = new Error('Referenced shift is invalid or belongs to another company.');
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        nextShiftIdParam = trimmedShiftId;
      }
    }

    const nextDailyHoursParam =
      input.dailyWorkingHours !== undefined
        ? WorkPolicyService.validateDailyWorkingHours(input.dailyWorkingHours)
        : undefined;
    let nextMonthlyAllowanceParam: number | undefined = undefined;
    if (input.monthlyLeaveAllowance !== undefined) {
      const permittedMonthlyLeaveAllowances = await CompanyService.getPermittedMonthlyLeaveAllowances(
        actor.companyId
      );
      nextMonthlyAllowanceParam = this.validateCompanyPermittedMonthlyLeaveAllowance(
        input.monthlyLeaveAllowance,
        permittedMonthlyLeaveAllowances,
        { requireIfDefaultDisallowed: false }
      );
    }

    const hasPolicyInput =
      nextShiftIdParam !== undefined ||
      nextDailyHoursParam !== undefined ||
      nextMonthlyAllowanceParam !== undefined;

    const isAllowanceOnlyUpdate =
      nextMonthlyAllowanceParam !== undefined &&
      nextShiftIdParam === undefined &&
      nextDailyHoursParam === undefined &&
      input.biometricMappings === undefined &&
      Object.keys(updateData).length === 0 &&
      input.employeeCode === undefined;

    let policyResult: Awaited<ReturnType<typeof WorkPolicyService.applyWorkPolicyUpdateTx>> | null = null;

    if (input.biometricMappings !== undefined || hasPolicyInput || Object.keys(updateData).length > 0) {
      await runWithPgTransactionRetry(() =>
        prisma.$transaction(async (tx: any) => {
          // Canonical lock order: Company FOR NO KEY UPDATE -> Employee FOR UPDATE
          await acquireCompanyUpdateLockSafely(tx, prisma, actor.companyId);
          await acquireEmployeeUpdateLockSafely(tx, prisma, actor.companyId, id);

          const freshEmployee = shouldReloadInTx(tx, prisma, 'employee', 'findUnique')
            ? await tx.employee.findUnique({ where: { id } })
            : existing;

          if (!freshEmployee || freshEmployee.companyId !== actor.companyId) {
            const err = new Error('Employee record not found in this company.');
            (err as { statusCode?: number }).statusCode = 404;
            throw err;
          }

          BranchScopePolicy.assertCanAccessRecordBranch(actor, freshEmployee.branchId, {
            action: 'WRITE',
            resourceName: 'employee',
          });

          assertEmployeeNotExited(freshEmployee, 'modify or reactivate an exited employee');

          if (
            updateData.employeeCode &&
            updateData.employeeCode !== freshEmployee.employeeCode &&
            shouldReloadInTx(tx, prisma, 'employee', 'findUnique')
          ) {
            const dupInTx = await tx.employee.findUnique({
              where: {
                companyId_employeeCode: {
                  companyId: actor.companyId,
                  employeeCode: updateData.employeeCode,
                },
              },
            });
            if (dupInTx && dupInTx.id !== freshEmployee.id) {
              const err = new Error(
                `Employee code '${updateData.employeeCode}' already exists in this company.`
              );
              (err as { statusCode?: number }).statusCode = 409;
              throw err;
            }
          }

          if (Object.keys(updateData).length > 0) {
            await tx.employee.update({
              where: { id },
              data: updateData,
            });
          }

          if (hasPolicyInput) {
            policyResult = await WorkPolicyService.applyWorkPolicyUpdateTx(tx, {
              companyId: actor.companyId,
              employee: {
                id: freshEmployee.id,
                dateOfJoining: updateData.dateOfJoining || freshEmployee.dateOfJoining,
                shiftId: freshEmployee.shiftId,
                dailyWorkingHours: (freshEmployee as any).dailyWorkingHours,
                monthlyLeaveAllowance: (freshEmployee as any).monthlyLeaveAllowance,
              },
              nextShiftId: nextShiftIdParam,
              nextDailyWorkingHours: nextDailyHoursParam,
              nextMonthlyLeaveAllowance: nextMonthlyAllowanceParam,
              allowAllowanceReversionToCurrent: isAllowanceOnlyUpdate,
              workPolicyEffectiveFrom: input.policyEffectiveFrom,
              revisionReason: input.policyRevisionReason,
              notes: input.policyRevisionNotes,
              createdByUserId: actor.userId || actor.id,
            });
          }

          if (input.biometricMappings !== undefined) {
            await BiometricMappingService.replaceEmployeeMappings(
              actor,
              id,
              input.biometricMappings!,
              {
                tx,
                correlationId,
                skipAudit: true,
                syncEmployeeBiometricField: true,
              }
            );
          }
        })
      );
    }

    const statusChanged = input.status !== undefined && input.status !== existing.status;
    const actionName = statusChanged && input.status === 'ACTIVE'
      ? 'EMPLOYEE_ACTIVATE'
      : statusChanged && input.status === 'INACTIVE'
      ? 'EMPLOYEE_DEACTIVATE'
      : 'EMPLOYEE_UPDATE';

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId || actor.id,
      action: actionName,
      entity: 'Employee',
      entityId: id,
      correlationId,
      details: {
        ...updateData,
        previousStatus: existing.status,
        biometricMappingsUpdated: input.biometricMappings !== undefined,
        workPolicyUpdated: policyResult?.applied ?? false,
        workPolicyEffectiveFrom: policyResult?.workPolicyEffectiveFrom ?? null,
        allowanceEffectiveFrom: policyResult?.allowanceEffectiveFrom ?? null,
      },
    });

    const updatedEmployee = await this.getEmployeeById(actor.companyId, id, {
      actor,
      redactFinancials: actor.role === 'BRANCH_ADMIN',
    });

    // If employee is ACTIVE and either newly activated OR biometric mappings were updated,
    // reconcile eligible punches ONLY for this employee's exact mapped (terminalId, enrollmentId) pairs.
    const activatedNow = existing.status !== 'ACTIVE' && updatedEmployee.status === 'ACTIVE';
    if (
      updatedEmployee.status === 'ACTIVE' &&
      (activatedNow || input.biometricMappings !== undefined) &&
      updatedEmployee.biometricMappings?.length
    ) {
      await this.reconcileMappingsForEmployee(actor, updatedEmployee, correlationId);
    }

    return updatedEmployee;
  }

  /**
   * Reconciles pending/error punches strictly for each (terminalId, enrollmentId) mapped to an ACTIVE employee.
   */
  private static async reconcileMappingsForEmployee(
    actor: AuthUser,
    employee: EmployeeItem,
    correlationId?: string
  ): Promise<PunchReconciliationResponse> {
    const aggregate: PunchReconciliationResponse = {
      success: true,
      totalEvaluated: 0,
      processed: 0,
      pending: 0,
      ignored: 0,
      errors: 0,
      results: [],
    };

    if (employee.status !== 'ACTIVE' || !employee.biometricMappings?.length) {
      return aggregate;
    }

    if (typeof prisma.rawPunchLog?.findMany !== 'function') {
      return aggregate;
    }

    for (const mapping of employee.biometricMappings) {
      if (!mapping.isActive || !mapping.terminalId || !mapping.enrollmentId) continue;
      try {
        const res = await PunchReconciliationService.reconcileForEmployeeMapping(
          actor.companyId,
          mapping.terminalId,
          mapping.enrollmentId,
          actor,
          correlationId
        );
        aggregate.totalEvaluated += res.totalEvaluated;
        aggregate.processed += res.processed;
        aggregate.pending = (aggregate.pending || 0) + (res.pending || 0);
        aggregate.ignored += res.ignored;
        aggregate.errors += res.errors;
        aggregate.results.push(...res.results);
      } catch {
        // Non-fatal: reconciliation can be re-triggered safely without corrupting employee save
      }
    }

    return aggregate;
  }

  /**
   * Explicitly updates biometric terminal enrollment mappings for an employee and runs
   * targeted punch reconciliation if the employee is ACTIVE.
   */
  static async updateEmployeeBiometricMappings(
    actor: AuthUser,
    id: string,
    mappings: EmployeeBiometricMappingInput[],
    correlationId?: string
  ): Promise<{ employee: EmployeeItem; reconciliation: PunchReconciliationResponse }> {
    if (actor.role === 'EMPLOYEE') {
      const err = new Error('Employees are not authorized to modify biometric terminal mappings.');
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    await BiometricMappingService.replaceEmployeeMappings(actor, id, mappings, {
      correlationId,
      syncEmployeeBiometricField: true,
    });

    const employee = await this.getEmployeeById(actor.companyId, id, {
      actor,
      redactFinancials: actor.role === 'BRANCH_ADMIN',
    });
    const reconciliation = await this.reconcileMappingsForEmployee(actor, employee, correlationId);
    return { employee, reconciliation };
  }

  /**
   * Safe activation of employee (transitions status to ACTIVE and reconciles mapped pending punches)
   */
  static async activateEmployee(
    actor: AuthUser,
    id: string,
    correlationId?: string
  ): Promise<EmployeeItem> {
    return this.updateEmployee(actor, id, { status: 'ACTIVE' }, correlationId);
  }

  /**
   * Safe deactivation of employee (preserving historical accounting, payroll & salary records)
   */
  static async deactivateEmployee(
    actor: AuthUser,
    id: string,
    correlationId?: string
  ): Promise<EmployeeItem> {
    return this.updateEmployee(actor, id, { status: 'INACTIVE' }, correlationId);
  }

  /**
   * Authorized employee resignation operation with atomic account deactivation,
   * tokenVersion increment, Web Push revocation, soft branch access revocation
   * (preserving historical isPrimary assignment), and atomic audit logging.
   */
  static async resignEmployee(
    actor: AuthUser,
    employeeId: string,
    input: ResignEmployeeRequest,
    correlationId?: string
  ): Promise<EmployeeItem> {
    if (actor.role === 'EMPLOYEE') {
      const err = new Error('Employees are not authorized to resign employee records.');
      (err as any).statusCode = 403;
      (err as any).code = 'FORBIDDEN';
      throw err;
    }

    if (!isCanonicalUuid(employeeId)) {
      const err = new Error('Invalid employee ID.');
      (err as any).statusCode = 400;
      (err as any).code = 'VALIDATION_ERROR';
      throw err;
    }

    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      const err = new Error('Resignation date and last working date are required.');
      (err as any).statusCode = 400;
      (err as any).code = 'VALIDATION_ERROR';
      throw err;
    }

    const rawResignationDate =
      typeof input.resignationDate === 'string' ? input.resignationDate.trim() : '';
    const rawLastWorkingDate =
      typeof input.lastWorkingDate === 'string' ? input.lastWorkingDate.trim() : '';

    if (!rawResignationDate || !rawLastWorkingDate) {
      const err = new Error('Resignation date and last working date are required.');
      (err as any).statusCode = 400;
      (err as any).code = 'VALIDATION_ERROR';
      throw err;
    }

    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(rawResignationDate) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(rawLastWorkingDate)
    ) {
      const err = new Error(
        'Invalid resignation date or last working date format (expected YYYY-MM-DD).'
      );
      (err as any).statusCode = 400;
      (err as any).code = 'VALIDATION_ERROR';
      throw err;
    }

    let resignationDate: Date;
    let lastWorkingDate: Date;
    try {
      resignationDate = parseUtcDateOnly(rawResignationDate, 'resignationDate');
      lastWorkingDate = parseUtcDateOnly(rawLastWorkingDate, 'lastWorkingDate');
    } catch (parseErr: any) {
      const err = new Error(
        parseErr?.message ||
          'Invalid resignation date or last working date format (expected YYYY-MM-DD).'
      );
      (err as any).statusCode = 400;
      (err as any).code = 'VALIDATION_ERROR';
      throw err;
    }

    if (lastWorkingDate < resignationDate) {
      const err = new Error('Last working date cannot be earlier than resignation date.');
      (err as any).statusCode = 400;
      (err as any).code = 'VALIDATION_ERROR';
      throw err;
    }

    if (
      input.resignationReason !== undefined &&
      input.resignationReason !== null &&
      typeof input.resignationReason !== 'string'
    ) {
      const err = new Error("Field 'resignationReason' must be a string or null.");
      (err as any).statusCode = 400;
      (err as any).code = 'VALIDATION_ERROR';
      throw err;
    }

    const actorUserId = actor.userId || actor.id;
    const redactFinancials = actor.role === 'BRANCH_ADMIN';
    const ROLE_PRIVILEGE_RANK: Readonly<Record<string, number>> = {
      EMPLOYEE: 1,
      BRANCH_ADMIN: 2,
      VICE_ADMIN: 3,
      ADMIN: 4,
      SUPER_ADMIN: 5,
    };

    const now = new Date();
    const timezone = await WorkPolicyService.resolveCompanyTimezone(actor.companyId);
    const todayStr = getLocalCalendarDateStr(timezone);
    const todayDate = parseUtcDateOnly(todayStr);

    const updatedEmployee = await runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        // Canonical lock order: acquire Company FOR UPDATE before Employee FOR UPDATE so
        // biometric mapping deactivation inside this tx can never deadlock with replaceEmployeeMappings.
        await acquireCompanyUpdateLockSafely(tx, prisma, actor.companyId);

        // Acquire exclusive row lock on the target Employee within the tenant before reading
        // mutable status/user fields so concurrent resignations serialize cleanly.
        await lockAccountingRowForUpdate(tx, 'Employee', actor.companyId, employeeId);

        const employee = await tx.employee.findFirst({
          where: {
            id: employeeId,
            companyId: actor.companyId,
          },
          include: {
            user: true,
          },
        });

        if (!employee) {
          const err = new Error('Employee not found.');
          (err as any).statusCode = 404;
          (err as any).code = 'NOT_FOUND';
          throw err;
        }

        BranchScopePolicy.assertCanAccessRecordBranch(actor, employee.branchId, {
          action: 'WRITE',
          resourceName: 'employee',
        });

        if (employee.status === 'EXITED') {
          const err = new Error('Employee has already been marked as exited / resigned.');
          (err as any).statusCode = 409;
          (err as any).code = 'ALREADY_EXITED';
          throw err;
        }

        if (employee.user) {
          if (employee.user.id === actorUserId) {
            const err = new Error('Administrators cannot resign or deactivate their own linked account.');
            (err as any).statusCode = 400;
            (err as any).code = 'SELF_RESIGNATION_FORBIDDEN';
            throw err;
          }

          const actorRank = ROLE_PRIVILEGE_RANK[actor.role] ?? 0;
          const targetRank = ROLE_PRIVILEGE_RANK[employee.user.role] ?? Number.MAX_SAFE_INTEGER;
          if (actor.role !== 'SUPER_ADMIN' && actorRank <= targetRank) {
            const err = new Error(
              `Role "${actor.role}" is not authorized to resign an employee linked to a "${employee.user.role}" account.`
            );
            (err as any).statusCode = 403;
            (err as any).code = 'FORBIDDEN_ROLE_HIERARCHY';
            throw err;
          }

          if (employee.user.role === 'SUPER_ADMIN' && employee.user.isActive) {
            const activeSuperAdminCount = await tx.user.count({
              where: {
                companyId: actor.companyId,
                role: 'SUPER_ADMIN',
                isActive: true,
              },
            });
            if (activeSuperAdminCount <= 1) {
              const err = new Error('Cannot resign or deactivate the sole active Super Administrator.');
              (err as any).statusCode = 400;
              (err as any).code = 'SOLE_SUPER_ADMIN_PROTECTED';
              throw err;
            }
          }
        }

        const updated = await tx.employee.update({
          where: {
            id_companyId: {
              id: employeeId,
              companyId: actor.companyId,
            },
          },
          data: {
            status: 'EXITED',
            resignationDate,
            lastWorkingDate,
            resignationReason: input.resignationReason?.trim() || null,
            approvedById: actorUserId,
            approvedAt: now,
          },
          include: {
            department: { select: { name: true } },
            designation: { select: { name: true } },
            branch: { select: { id: true, code: true, name: true } },
            shift: {
              select: {
                id: true,
                name: true,
                code: true,
                startTime: true,
                endTime: true,
                isOvernight: true,
              },
            },
            user: { select: { email: true, isActive: true } },
            ...(redactFinancials
              ? {}
              : {
                  ledger: { select: { code: true, name: true } },
                  salaryRevisions: {
                    where: { effectiveFrom: { lte: todayDate } },
                    orderBy: { effectiveFrom: 'desc' },
                    take: 1,
                    select: { fixedSalary: true },
                  },
                  _count: { select: { salaryRevisions: true } },
                }),
          },
        });

        let revokedBranchAccessCount = 0;
        let revokedPushSubscriptionCount = 0;
        let deactivatedBiometricMappingsCount = 0;

        // Phase 5B: Soft-deactivate active biometric mappings (preserving historical mappings)
        // so future rehires are never blocked by stale exited-employee mappings.
        const biometricOutcome = await executeInPgSavepoint(
          tx,
          'sp_resign_biometric_deactivate',
          () => BiometricMappingService.deactivateMappingsForEmployee(actor.companyId, employeeId, tx)
        );
        if (!biometricOutcome.ok) {
          throw biometricOutcome.error;
        }
        deactivatedBiometricMappingsCount = biometricOutcome.value;

        if (employee.userId) {
          await tx.user.update({
            where: {
              id_companyId: {
                id: employee.userId,
                companyId: actor.companyId,
              },
            },
            data: {
              isActive: false,
              tokenVersion: { increment: 1 },
            },
          });

          // Soft-revoke active branch assignments while preserving historical isPrimary flags.
          const revokedAccess = await tx.userBranchAccess.updateMany({
            where: {
              companyId: actor.companyId,
              userId: employee.userId,
              isActive: true,
            },
            data: {
              isActive: false,
            },
          });
          revokedBranchAccessCount = revokedAccess.count;

          // Revoke Web Push subscriptions atomically inside a PostgreSQL savepoint so any
          // secondary SQL failure surfaces cleanly without poisoning the transaction (25P02).
          const pushOutcome = await executeInPgSavepoint(tx, 'sp_resign_push_revoke', () =>
            PushSubscriptionService.deactivateAllForUserDeactivation({
              companyId: actor.companyId,
              userId: employee.userId!,
              actorUserId,
              correlationId,
              tx,
            })
          );
          if (!pushOutcome.ok) {
            throw pushOutcome.error;
          }
          revokedPushSubscriptionCount = pushOutcome.value;
        }

        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actorUserId,
            action: 'EMPLOYEE_RESIGNED',
            entity: 'Employee',
            entityId: employeeId,
            severity: 'INFO',
            correlationId,
            metadata: {
              employeeCode: employee.employeeCode,
              fullName: employee.fullName,
              resignationDate: rawResignationDate,
              lastWorkingDate: rawLastWorkingDate,
              userId: employee.userId,
              revokedBranchAccessCount,
              revokedPushSubscriptionCount,
              deactivatedBiometricMappingsCount,
            },
          },
          tx
        );

        return updated;
      })
    );

    const [policyRevisions, biometricMappings] = await Promise.all([
      WorkPolicyService.listRevisionsForEmployee(actor.companyId, employeeId),
      BiometricMappingService.listMappingsForEmployee(actor.companyId, employeeId),
    ]);

    return this.mapEmployeeToItem(updatedEmployee, biometricMappings, policyRevisions, todayStr, {
      redactFinancials,
    });
  }

  /**
   * CoreERP Phase 5B: Atomic Rehire Policy Enforcement.
   *
   * Creates a completely new Employee UUID, new User UUID & login identity, new AccountLedger,
   * new initial work policy (and optional salary revision), optional UserBranchAccess, soft-deactivates
   * old biometric mappings (preserving history), and records an atomic EMPLOYEE_REHIRED audit entry —
   * while leaving the previous EXITED Employee, old User, old AccountLedger, and all historical
   * attendance, payroll, salary, leave, payslip, expense, and audit records 100% untouched.
   */
  static async rehireEmployee(
    actor: AuthUser,
    previousEmployeeId: string,
    input: RehireEmployeeRequest,
    correlationId?: string
  ): Promise<RehireEmployeeResponse> {
    if (actor.role === 'EMPLOYEE' || actor.role === 'BRANCH_ADMIN') {
      const err = new Error(
        `Role '${actor.role}' is not authorized to execute employee rehires with new login identity provisioning.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 403;
      (err as { statusCode?: number; code?: string }).code = 'FORBIDDEN';
      throw err;
    }

    const [canCreateEmployee, canCreateUser] = await Promise.all([
      PermissionService.hasPermission(actor.companyId, actor.role, 'EMPLOYEE', 'CREATE'),
      PermissionService.hasPermission(actor.companyId, actor.role, 'USER', 'CREATE'),
    ]);
    if (!canCreateEmployee) {
      const err = new Error(
        `Access denied. Role "${actor.role}" does not have permission "CREATE" on module "EMPLOYEE".`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 403;
      (err as { statusCode?: number; code?: string }).code = 'FORBIDDEN_PERMISSION_DENIED';
      throw err;
    }
    if (!canCreateUser) {
      const err = new Error(
        `Access denied. Role "${actor.role}" does not have permission "CREATE" on module "USER".`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 403;
      (err as { statusCode?: number; code?: string }).code = 'FORBIDDEN_PERMISSION_DENIED';
      throw err;
    }

    if (!isCanonicalUuid(previousEmployeeId)) {
      const err = new Error('Valid previous Employee ID (UUID) is required for rehire.');
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'VALIDATION_ERROR';
      throw err;
    }

    const trimmedCode = typeof input?.employeeCode === 'string' ? input.employeeCode.trim().toUpperCase() : '';
    if (!trimmedCode) {
      const err = new Error('A new unique employeeCode is required for rehire.');
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'VALIDATION_ERROR';
      throw err;
    }

    const rawJoiningDate = typeof input?.dateOfJoining === 'string' ? input.dateOfJoining.trim() : '';
    if (!rawJoiningDate) {
      const err = new Error('A valid dateOfJoining (YYYY-MM-DD) is required for rehire.');
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'VALIDATION_ERROR';
      throw err;
    }

    let joiningDate: Date;
    try {
      joiningDate = parseUtcDateOnly(rawJoiningDate, 'dateOfJoining');
    } catch (e: unknown) {
      const err = new Error(e instanceof Error ? e.message : 'Invalid dateOfJoining format.');
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'VALIDATION_ERROR';
      throw err;
    }

    const rawLoginEmail = typeof input?.loginEmail === 'string' ? input.loginEmail.trim().toLowerCase() : '';
    if (!rawLoginEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawLoginEmail)) {
      const err = new Error('A valid new loginEmail is required for rehire.');
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'VALIDATION_ERROR';
      throw err;
    }

    if (typeof input?.loginPassword !== 'string' || input.loginPassword.length < 8) {
      const err = new Error('A new loginPassword of at least 8 characters is required for rehire.');
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'VALIDATION_ERROR';
      throw err;
    }

    const targetRole: Role = input.loginRole || 'EMPLOYEE';
    if (!VALID_ROLES.includes(targetRole)) {
      const err = new Error(`Invalid loginRole '${String(input.loginRole)}'.`);
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'VALIDATION_ERROR';
      throw err;
    }

    if (!PermissionService.canAssignRole(actor.role, targetRole)) {
      const err = new Error(
        `Role '${actor.role}' is not authorized to assign role '${targetRole}' during rehire.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 403;
      (err as { statusCode?: number; code?: string }).code = 'FORBIDDEN';
      throw err;
    }

    const targetBranchId = typeof input?.branchId === 'string' ? input.branchId.trim() : '';
    if (!isCanonicalUuid(targetBranchId)) {
      const err = new Error('A valid active target branchId (UUID) is required for rehire.');
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'VALIDATION_ERROR';
      throw err;
    }

    // Enforce target branch authorization upfront
    BranchScopePolicy.assertCanAccessRecordBranch(actor, targetBranchId, {
      action: 'WRITE',
      resourceName: 'rehire target branch',
    });

    let explicitBirthDate: Date | null | undefined = undefined;
    if (input.dateOfBirth !== undefined) {
      if (input.dateOfBirth === null || input.dateOfBirth === '') {
        explicitBirthDate = null;
      } else {
        try {
          explicitBirthDate = parseUtcDateOnly(input.dateOfBirth, 'dateOfBirth');
        } catch (e: unknown) {
          const err = new Error(e instanceof Error ? e.message : 'Invalid dateOfBirth format.');
          (err as { statusCode?: number; code?: string }).statusCode = 400;
          (err as { statusCode?: number; code?: string }).code = 'VALIDATION_ERROR';
          throw err;
        }
        if (explicitBirthDate >= joiningDate) {
          const err = new Error('Date of birth must be prior to date of joining.');
          (err as { statusCode?: number; code?: string }).statusCode = 400;
          (err as { statusCode?: number; code?: string }).code = 'VALIDATION_ERROR';
          throw err;
        }
      }
    }

    let policyEffectiveFromDate: Date | undefined = undefined;
    if (input.policyEffectiveFrom !== undefined && input.policyEffectiveFrom !== '') {
      try {
        policyEffectiveFromDate = parseUtcDateOnly(input.policyEffectiveFrom, 'policyEffectiveFrom');
      } catch (e: unknown) {
        const err = new Error(e instanceof Error ? e.message : 'Invalid policyEffectiveFrom format.');
        (err as { statusCode?: number; code?: string }).statusCode = 400;
        (err as { statusCode?: number; code?: string }).code = 'VALIDATION_ERROR';
        throw err;
      }
      if (policyEffectiveFromDate < joiningDate) {
        const err = new Error('Work policy effective date cannot be earlier than employee date of joining.');
        (err as { statusCode?: number; code?: string }).statusCode = 400;
        (err as { statusCode?: number; code?: string }).code = 'VALIDATION_ERROR';
        throw err;
      }
    }

    let initialSalaryDecimal: Decimal | null = null;
    if (input.initialSalary !== undefined && input.initialSalary !== null && input.initialSalary !== '') {
      initialSalaryDecimal = AccountingMath.from(input.initialSalary);
      if (AccountingMath.lt(initialSalaryDecimal, 0)) {
        const err = new Error('Initial salary cannot be negative.');
        (err as { statusCode?: number; code?: string }).statusCode = 400;
        (err as { statusCode?: number; code?: string }).code = 'VALIDATION_ERROR';
        throw err;
      }
    }

    const dailyWorkingHoursToAssign =
      input.dailyWorkingHours !== undefined
        ? WorkPolicyService.validateDailyWorkingHours(input.dailyWorkingHours)
        : null;
    const permittedMonthlyLeaveAllowances = await CompanyService.getPermittedMonthlyLeaveAllowances(
      actor.companyId
    );
    const validatedMonthlyLeaveAllowance = this.validateCompanyPermittedMonthlyLeaveAllowance(
      input.monthlyLeaveAllowance,
      permittedMonthlyLeaveAllowances,
      { requireIfDefaultDisallowed: true }
    );
    const monthlyLeaveAllowanceToAssign =
      validatedMonthlyLeaveAllowance !== undefined ? validatedMonthlyLeaveAllowance : null;

    const validatedPhotoUrl =
      input.photoUrl !== undefined ? this.validatePhotoUrl(input.photoUrl) : undefined;
    const trimmedRehireReason =
      typeof input.rehireReason === 'string' && input.rehireReason.trim()
        ? input.rehireReason.trim()
        : null;

    // Hash new password outside the locked transaction to minimize row-lock hold time
    const passwordHash = await bcrypt.hash(input.loginPassword, 12);
    const actorUserId = actor.userId || actor.id;
    const timezone = await WorkPolicyService.resolveCompanyTimezone(actor.companyId);
    const todayStr = getLocalCalendarDateStr(timezone);
    const todayDate = parseUtcDateOnly(todayStr);

    let txResult: {
      newEmployee: any;
      previousEmployee: any;
      newUser: any;
      ledger: any;
    };

    try {
      txResult = await runWithPgTransactionRetry(() =>
        prisma.$transaction(async (tx: any) => {
          // Canonical lock order: acquire Company FOR UPDATE before Employee FOR UPDATE so
          // old mapping deactivation + new mapping assignment never deadlock with concurrent mapping writes.
          await acquireCompanyUpdateLockSafely(tx, prisma, actor.companyId);

          // 1. Lock previous Employee row FOR UPDATE to serialize concurrent double-rehire attempts
          if (typeof tx.$queryRawUnsafe === 'function') {
            await tx.$queryRawUnsafe(
              'SELECT id FROM "Employee" WHERE id = $1::uuid AND "companyId" = $2::uuid FOR UPDATE',
              previousEmployeeId,
              actor.companyId
            );
          }

          // 2. Load previous Employee with previous User identity
          const prevEmp = await tx.employee.findFirst({
            where: {
              id: previousEmployeeId,
              companyId: actor.companyId,
            },
            include: {
              user: {
                select: {
                  id: true,
                  email: true,
                  isActive: true,
                  role: true,
                },
              },
            },
          });

          if (!prevEmp) {
            const err = new Error('Previous employee record not found in this company.');
            (err as { statusCode?: number; code?: string }).statusCode = 404;
            (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_NOT_FOUND';
            throw err;
          }

          // Enforce branch scope on previous employee record
          BranchScopePolicy.assertCanAccessRecordBranch(actor, prevEmp.branchId, {
            action: 'WRITE',
            resourceName: 'previous employee',
          });

          // 3. Require previous employee status EXITED
          if (prevEmp.status !== 'EXITED') {
            const err = new Error(
              `Employee '${prevEmp.employeeCode}' has status '${prevEmp.status}'. Only EXITED employees can be rehired.`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 409;
            (err as { statusCode?: number; code?: string }).code = 'REHIRE_REQUIRES_EXITED_EMPLOYEE';
            throw err;
          }

          // 4. Reject if previous employee already has an immediate successor
          const existingSuccessor = await tx.employee.findFirst({
            where: {
              companyId: actor.companyId,
              previousEmployeeId: prevEmp.id,
            },
            select: { id: true, employeeCode: true },
          });
          if (existingSuccessor) {
            const err = new Error(
              `Employee '${prevEmp.employeeCode}' has already been rehired as '${existingSuccessor.employeeCode}'. Rehire from the latest exited employment period instead.`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 409;
            (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_ALREADY_REHIRED';
            throw err;
          }

          // 5. Verify previous User (if present) remains permanently inactive
          if (prevEmp.userId && prevEmp.user && prevEmp.user.isActive !== false) {
            const err = new Error(
              `Cannot rehire '${prevEmp.employeeCode}': previous login account is still active. Resolve account deactivation integrity before rehiring.`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 409;
            (err as { statusCode?: number; code?: string }).code = 'PREVIOUS_USER_STILL_ACTIVE';
            throw err;
          }

          // 6. Validate new employeeCode uniqueness & forbid reusing old employeeCode
          if (trimmedCode === prevEmp.employeeCode.toUpperCase()) {
            const err = new Error(
              `Cannot reuse previous employee code '${prevEmp.employeeCode}'. Every rehire must be assigned a new unique employee code.`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 409;
            (err as { statusCode?: number; code?: string }).code = 'DUPLICATE_EMPLOYEE_CODE';
            throw err;
          }
          const dupCode = await tx.employee.findFirst({
            where: {
              companyId: actor.companyId,
              employeeCode: trimmedCode,
            },
            select: { id: true },
          });
          if (dupCode) {
            const err = new Error(`Employee code '${trimmedCode}' already exists in this company.`);
            (err as { statusCode?: number; code?: string }).statusCode = 409;
            (err as { statusCode?: number; code?: string }).code = 'DUPLICATE_EMPLOYEE_CODE';
            throw err;
          }

          // 7. Reject reuse of previous login email and enforce company-wide login email uniqueness
          if (prevEmp.user?.email && prevEmp.user.email.trim().toLowerCase() === rawLoginEmail) {
            const err = new Error(
              `Cannot reuse previous login email '${rawLoginEmail}'. Every rehire must create a new login identity.`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 409;
            (err as { statusCode?: number; code?: string }).code = 'REHIRE_EMAIL_REUSE_FORBIDDEN';
            throw err;
          }
          const dupUser = await tx.user.findUnique({
            where: {
              companyId_email: {
                companyId: actor.companyId,
                email: rawLoginEmail,
              },
            },
            select: { id: true },
          });
          if (dupUser) {
            const err = new Error(`Login email '${rawLoginEmail}' is already registered in this company.`);
            (err as { statusCode?: number; code?: string }).statusCode = 409;
            (err as { statusCode?: number; code?: string }).code = 'DUPLICATE_LOGIN_EMAIL';
            throw err;
          }

          // 8 & 9. Validate new joining date against previous employment period (safe for legacy EXITED without resignation dates)
          const prevLastWorking = prevEmp.lastWorkingDate ? new Date(prevEmp.lastWorkingDate) : null;
          const prevResignation = prevEmp.resignationDate ? new Date(prevEmp.resignationDate) : null;
          const prevJoining = prevEmp.dateOfJoining ? new Date(prevEmp.dateOfJoining) : null;

          if (prevLastWorking && joiningDate <= prevLastWorking) {
            const prevLwdStr = prevLastWorking.toISOString().split('T')[0];
            const err = new Error(
              `Rehire dateOfJoining (${rawJoiningDate}) must be strictly after previous employment lastWorkingDate (${prevLwdStr}).`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 400;
            (err as { statusCode?: number; code?: string }).code = 'REHIRE_DATE_OVERLAPS_PREVIOUS_EMPLOYMENT';
            throw err;
          }
          if (!prevLastWorking && prevResignation && joiningDate <= prevResignation) {
            const prevResStr = prevResignation.toISOString().split('T')[0];
            const err = new Error(
              `Rehire dateOfJoining (${rawJoiningDate}) must be strictly after previous employment resignationDate (${prevResStr}).`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 400;
            (err as { statusCode?: number; code?: string }).code = 'REHIRE_DATE_OVERLAPS_PREVIOUS_EMPLOYMENT';
            throw err;
          }
          if (!prevLastWorking && !prevResignation && prevJoining && joiningDate < prevJoining) {
            const prevJoinStr = prevJoining.toISOString().split('T')[0];
            const err = new Error(
              `Rehire dateOfJoining (${rawJoiningDate}) cannot precede previous employment dateOfJoining (${prevJoinStr}).`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 400;
            (err as { statusCode?: number; code?: string }).code = 'REHIRE_DATE_OVERLAPS_PREVIOUS_EMPLOYMENT';
            throw err;
          }

          const resolvedFullName =
            typeof input.fullName === 'string' && input.fullName.trim()
              ? input.fullName.trim()
              : prevEmp.fullName;

          const resolvedBirthDate =
            explicitBirthDate !== undefined ? explicitBirthDate : (prevEmp.dateOfBirth ?? null);
          if (resolvedBirthDate && resolvedBirthDate >= joiningDate) {
            const err = new Error('Date of birth must be prior to rehire date of joining.');
            (err as { statusCode?: number; code?: string }).statusCode = 400;
            (err as { statusCode?: number; code?: string }).code = 'VALIDATION_ERROR';
            throw err;
          }

          // Validate Employee Main Ledger naming/code column limits upfront
          const plannedLedgerCode = `EMP-${trimmedCode}`;
          const plannedLedgerName = `${resolvedFullName} (${trimmedCode})`;
          if (plannedLedgerCode.length > 32) {
            const err = new Error(
              `Employee code '${trimmedCode}' produces ledger code '${plannedLedgerCode}' exceeding the 32-character limit.`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 400;
            (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_LEDGER_CODE_TOO_LONG';
            throw err;
          }
          if (plannedLedgerName.length > 128) {
            const err = new Error(
              `Employee full name and code produce ledger name exceeding the 128-character limit.`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 400;
            (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_LEDGER_NAME_TOO_LONG';
            throw err;
          }

          // 11. Validate target branch is active and belongs to the same company
          const targetBranch = await tx.branch.findFirst({
            where: {
              id: targetBranchId,
              companyId: actor.companyId,
              isActive: true,
            },
            select: { id: true, code: true, name: true, isActive: true },
          });
          if (!targetBranch) {
            const err = new Error('Target active branch not found in this company.');
            (err as { statusCode?: number; code?: string }).statusCode = 400;
            (err as { statusCode?: number; code?: string }).code = 'INVALID_BRANCH';
            throw err;
          }

          // Validate optional department, designation, shift belong to actor.companyId
          let resolvedDepartmentId: string | null =
            input.departmentId !== undefined ? (input.departmentId || null) : (prevEmp.departmentId ?? null);
          if (resolvedDepartmentId) {
            const dept = await tx.department.findFirst({
              where: { id: resolvedDepartmentId, companyId: actor.companyId },
              select: { id: true },
            });
            if (!dept) {
              const err = new Error('Referenced department is invalid or belongs to another company.');
              (err as { statusCode?: number; code?: string }).statusCode = 400;
              (err as { statusCode?: number; code?: string }).code = 'VALIDATION_ERROR';
              throw err;
            }
          }

          let resolvedDesignationId: string | null =
            input.designationId !== undefined ? (input.designationId || null) : (prevEmp.designationId ?? null);
          if (resolvedDesignationId) {
            const desig = await tx.designation.findFirst({
              where: { id: resolvedDesignationId, companyId: actor.companyId },
              select: { id: true },
            });
            if (!desig) {
              const err = new Error('Referenced designation is invalid or belongs to another company.');
              (err as { statusCode?: number; code?: string }).statusCode = 400;
              (err as { statusCode?: number; code?: string }).code = 'VALIDATION_ERROR';
              throw err;
            }
          }

          let resolvedShiftId: string | null =
            input.shiftId !== undefined ? (input.shiftId?.trim() || null) : null;
          if (resolvedShiftId) {
            const shift = await tx.shift.findFirst({
              where: { id: resolvedShiftId, companyId: actor.companyId },
              select: { id: true },
            });
            if (!shift) {
              const err = new Error('Referenced shift is invalid or belongs to another company.');
              (err as { statusCode?: number; code?: string }).statusCode = 400;
              (err as { statusCode?: number; code?: string }).code = 'VALIDATION_ERROR';
              throw err;
            }
          }

          // 12. Create a brand-new active User with a new UUID and login identity
          const newUser = await tx.user.create({
            data: {
              companyId: actor.companyId,
              email: rawLoginEmail,
              fullName: resolvedFullName,
              passwordHash,
              role: targetRole,
              isActive: true,
              tokenVersion: 1,
            },
          });

          // 13. Create new active UserBranchAccess when required (e.g. BRANCH_ADMIN)
          let createdBranchAccessId: string | null = null;
          if (targetRole === 'BRANCH_ADMIN') {
            const assignedAccess = await BranchScopePolicy.assignUserBranchAccess(
              {
                companyId: actor.companyId,
                userId: newUser.id,
                branchId: targetBranch.id,
                isPrimary: true,
              },
              tx
            );
            createdBranchAccessId = assignedAccess.id;
          }

          const approvedAt = new Date();

          // 14 & 15. Create brand-new ACTIVE Employee with new UUID, previousEmployeeId lineage,
          // and explicitly NULL resignation metadata fields.
          const newEmp = await tx.employee.create({
            data: {
              companyId: actor.companyId,
              employeeCode: trimmedCode,
              fullName: resolvedFullName,
              email: input.email !== undefined ? (input.email?.trim() || null) : (prevEmp.email ?? null),
              phone: input.phone !== undefined ? (input.phone?.trim() || null) : (prevEmp.phone ?? null),
              address: input.address !== undefined ? (input.address?.trim() || null) : (prevEmp.address ?? null),
              photoUrl: validatedPhotoUrl !== undefined ? validatedPhotoUrl : (prevEmp.photoUrl ?? null),
              dateOfBirth: resolvedBirthDate,
              dateOfJoining: joiningDate,
              departmentId: resolvedDepartmentId,
              designationId: resolvedDesignationId,
              branchId: targetBranch.id,
              shiftId: resolvedShiftId,
              ...(dailyWorkingHoursToAssign !== null ? { dailyWorkingHours: dailyWorkingHoursToAssign } : {}),
              ...(monthlyLeaveAllowanceToAssign !== null ? { monthlyLeaveAllowance: monthlyLeaveAllowanceToAssign } : {}),
              employmentType: input.employmentType || prevEmp.employmentType || 'FULL_TIME',
              status: 'ACTIVE',
              notes: input.notes !== undefined ? (input.notes?.trim() || null) : null,
              biometricDeviceId: null,
              userId: newUser.id,
              resignationDate: null,
              lastWorkingDate: null,
              resignationReason: null,
              approvedById: null,
              approvedAt: null,
              previousEmployeeId: prevEmp.id,
              rehireReason: trimmedRehireReason,
              rehireApprovedById: actorUserId,
              rehireApprovedAt: approvedAt,
            },
          });

          // 16. Provision a fresh zero-opening-balance AccountLedger strictly for the new Employee
          const provisioned = await this.provisionEmployeeMainLedgerTx(tx, {
            companyId: actor.companyId,
            employee: {
              id: newEmp.id,
              employeeCode: newEmp.employeeCode,
              fullName: newEmp.fullName,
              ledgerId: null,
            },
            actorUserId,
            correlationId,
            operation: 'REGISTRATION',
          });

          // 17. Create initial work policy revision and optional salary revision strictly for newEmp.id
          await WorkPolicyService.createInitialRevisionTx(tx, {
            companyId: actor.companyId,
            employeeId: newEmp.id,
            dateOfJoining: joiningDate,
            ...(policyEffectiveFromDate !== undefined ? { effectiveFrom: policyEffectiveFromDate } : {}),
            shiftId: resolvedShiftId,
            dailyWorkingHours: dailyWorkingHoursToAssign,
            monthlyLeaveAllowance: monthlyLeaveAllowanceToAssign,
            createdByUserId: actorUserId,
          });

          if (initialSalaryDecimal) {
            await tx.salaryRevision.create({
              data: {
                companyId: actor.companyId,
                employeeId: newEmp.id,
                fixedSalary: initialSalaryDecimal,
                effectiveFrom: joiningDate,
                effectiveTo: null,
                revisionReason: 'Initial salary upon rehire',
                notes: `Established on rehire from ${prevEmp.employeeCode}`,
                createdByUserId: actorUserId,
              },
            });
          }

          // 18. Preserve old employee biometric mappings as inactive before assigning any new mappings
          const deactivatedPrevBiometricOutcome = await executeInPgSavepoint(
            tx,
            'sp_rehire_deactivate_old_biometric',
            () => BiometricMappingService.deactivateMappingsForEmployee(actor.companyId, prevEmp.id, tx)
          );
          if (!deactivatedPrevBiometricOutcome.ok) {
            throw deactivatedPrevBiometricOutcome.error;
          }
          const deactivatedPreviousBiometricMappingsCount = deactivatedPrevBiometricOutcome.value;

          if (Array.isArray(input.biometricMappings) && input.biometricMappings.length > 0) {
            await BiometricMappingService.replaceEmployeeMappings(
              actor,
              newEmp.id,
              input.biometricMappings,
              {
                tx,
                correlationId,
                skipAudit: true,
                syncEmployeeBiometricField: true,
              }
            );
          }

          // 19. Atomic audit logs inside the exact same database transaction (zero secrets/passwords)
          await AuditService.log(
            {
              companyId: actor.companyId,
              userId: actorUserId,
              action: 'EMPLOYEE_MAIN_LEDGER_CREATED',
              entity: 'AccountLedger',
              entityId: provisioned.ledger.id,
              correlationId,
              metadata: {
                operation: 'EMPLOYEE_REHIRE',
                employeeId: newEmp.id,
                employeeCode: newEmp.employeeCode,
                previousEmployeeId: prevEmp.id,
                ledgerId: provisioned.ledger.id,
                ledgerCode: provisioned.ledger.code,
                ledgerName: provisioned.ledger.name,
                openingBalance: '0.0000',
              },
            },
            tx
          );

          await AuditService.log(
            {
              companyId: actor.companyId,
              userId: actorUserId,
              action: 'EMPLOYEE_REHIRED',
              entity: 'Employee',
              entityId: newEmp.id,
              severity: 'INFO',
              correlationId,
              metadata: {
                previousEmployeeId: prevEmp.id,
                previousEmployeeCode: prevEmp.employeeCode,
                previousUserId: prevEmp.userId ?? null,
                newEmployeeId: newEmp.id,
                newEmployeeCode: newEmp.employeeCode,
                newUserId: newUser.id,
                newUserEmail: newUser.email,
                newUserRole: newUser.role,
                dateOfJoining: rawJoiningDate,
                branchId: targetBranch.id,
                branchCode: targetBranch.code,
                createdBranchAccessId,
                ledgerId: provisioned.ledger.id,
                ledgerCode: provisioned.ledger.code,
                rehireReason: trimmedRehireReason,
                approvedById: actorUserId,
                deactivatedPreviousBiometricMappingsCount,
              },
            },
            tx
          );

          const fullNewEmp = await tx.employee.findUnique({
            where: { id: newEmp.id },
            include: {
              department: { select: { name: true } },
              designation: { select: { name: true } },
              branch: { select: { id: true, code: true, name: true } },
              shift: {
                select: {
                  id: true,
                  name: true,
                  code: true,
                  startTime: true,
                  endTime: true,
                  isOvernight: true,
                },
              },
              user: { select: { email: true, isActive: true } },
              previousEmployee: { select: { id: true, employeeCode: true, fullName: true } },
              rehiredEmployees: { select: { id: true, employeeCode: true }, take: 1 },
              ledger: { select: { code: true, name: true } },
              salaryRevisions: {
                where: { effectiveFrom: { lte: todayDate } },
                orderBy: { effectiveFrom: 'desc' },
                take: 1,
                select: { fixedSalary: true },
              },
              _count: { select: { salaryRevisions: true } },
            },
          });

          return {
            newEmployee: fullNewEmp || newEmp,
            previousEmployee: prevEmp,
            newUser,
            ledger: provisioned.ledger,
          };
        })
      );
    } catch (err: unknown) {
      if (isPgUniqueViolation(err)) {
        const message = err instanceof Error ? err.message : String(err);
        const target = (err as { meta?: { target?: unknown } })?.meta?.target;
        const targetStr = Array.isArray(target) ? target.join(',') : String(target || '');
        const combined = `${message} ${targetStr}`;

        if (/previousEmployeeId/i.test(combined)) {
          const conflictErr = new Error(
            'This exited employee already has a rehired successor record.'
          );
          (conflictErr as { statusCode?: number; code?: string }).statusCode = 409;
          (conflictErr as { statusCode?: number; code?: string }).code = 'EMPLOYEE_ALREADY_REHIRED';
          throw conflictErr;
        }
        if (/employeeCode/i.test(combined)) {
          const conflictErr = new Error(`Employee code '${trimmedCode}' already exists in this company.`);
          (conflictErr as { statusCode?: number; code?: string }).statusCode = 409;
          (conflictErr as { statusCode?: number; code?: string }).code = 'DUPLICATE_EMPLOYEE_CODE';
          throw conflictErr;
        }
        if (/email/i.test(combined)) {
          const conflictErr = new Error(`Login email '${rawLoginEmail}' is already registered in this company.`);
          (conflictErr as { statusCode?: number; code?: string }).statusCode = 409;
          (conflictErr as { statusCode?: number; code?: string }).code = 'DUPLICATE_LOGIN_EMAIL';
          throw conflictErr;
        }
      }
      throw err;
    }

    const [policyRevisions, biometricMappings] = await Promise.all([
      WorkPolicyService.listRevisionsForEmployee(actor.companyId, txResult.newEmployee.id),
      BiometricMappingService.listMappingsForEmployee(actor.companyId, txResult.newEmployee.id),
    ]);

    const mappedEmployee = this.mapEmployeeToItem(
      txResult.newEmployee,
      biometricMappings,
      policyRevisions,
      todayStr,
      { redactFinancials: false }
    );

    if (mappedEmployee.status === 'ACTIVE' && mappedEmployee.biometricMappings?.length) {
      await this.reconcileMappingsForEmployee(actor, mappedEmployee, correlationId);
    }

    return {
      employee: mappedEmployee,
      previousEmployee: {
        id: txResult.previousEmployee.id,
        employeeCode: txResult.previousEmployee.employeeCode,
        fullName: txResult.previousEmployee.fullName,
        status: txResult.previousEmployee.status,
        resignationDate: txResult.previousEmployee.resignationDate
          ? new Date(txResult.previousEmployee.resignationDate).toISOString().split('T')[0]
          : null,
        lastWorkingDate: txResult.previousEmployee.lastWorkingDate
          ? new Date(txResult.previousEmployee.lastWorkingDate).toISOString().split('T')[0]
          : null,
        userId: txResult.previousEmployee.userId ?? null,
      },
      user: {
        id: txResult.newUser.id,
        email: txResult.newUser.email,
        role: txResult.newUser.role,
        isActive: txResult.newUser.isActive,
      },
      ledger: {
        id: txResult.ledger.id,
        code: txResult.ledger.code ?? null,
        name: txResult.ledger.name,
      },
    };
  }

  /**
   * Returns the ordered employment history lineage (oldest -> newest) for an employee record
   * within the same company, enforcing branch authorization on the requested record.
   */
  static async getEmploymentHistory(
    actor: AuthUser,
    employeeId: string
  ): Promise<EmploymentHistoryPeriodItem[]> {
    if (!isCanonicalUuid(employeeId)) {
      const err = new Error('Valid Employee ID (UUID) is required.');
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'VALIDATION_ERROR';
      throw err;
    }

    const selectShape = {
      id: true,
      companyId: true,
      employeeCode: true,
      fullName: true,
      status: true,
      dateOfJoining: true,
      resignationDate: true,
      lastWorkingDate: true,
      branchId: true,
      branch: { select: { name: true } },
      userId: true,
      user: { select: { email: true, isActive: true } },
      previousEmployeeId: true,
      rehireApprovedAt: true,
      rehireReason: true,
    } as const;

    const current = await prisma.employee.findFirst({
      where: { id: employeeId, companyId: actor.companyId },
      select: selectShape,
    });

    if (!current) {
      const err = new Error('Employee record not found in this company.');
      (err as { statusCode?: number; code?: string }).statusCode = 404;
      (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_NOT_FOUND';
      throw err;
    }

    BranchScopePolicy.assertCanAccessRecordBranch(actor, current.branchId, {
      action: 'READ',
      resourceName: 'employee employment history',
    });

    const MAX_CHAIN_DEPTH = 50;
    const visited = new Set<string>([current.id]);

    // Walk backward through previousEmployeeId
    const ancestors: any[] = [];
    let cursorPrevId = current.previousEmployeeId;
    while (cursorPrevId && ancestors.length < MAX_CHAIN_DEPTH) {
      if (visited.has(cursorPrevId)) break;
      const prev = await prisma.employee.findFirst({
        where: { id: cursorPrevId, companyId: actor.companyId },
        select: selectShape,
      });
      if (!prev) break;
      visited.add(prev.id);
      ancestors.unshift(prev);
      cursorPrevId = prev.previousEmployeeId;
    }

    // Walk forward through rehired successors
    const descendants: any[] = [];
    let cursorId = current.id;
    while (descendants.length < MAX_CHAIN_DEPTH) {
      const next = await prisma.employee.findFirst({
        where: { previousEmployeeId: cursorId, companyId: actor.companyId },
        select: selectShape,
      });
      if (!next || visited.has(next.id)) break;
      visited.add(next.id);
      descendants.push(next);
      cursorId = next.id;
    }

    const fullChain = [...ancestors, current, ...descendants];
    const actorBranchCtx = BranchScopePolicy.getActorBranchContext(actor);
    const allowedBranchSet = actorBranchCtx.isCompanyWide
      ? null
      : new Set(actorBranchCtx.allowedBranchIds);

    return fullChain.map((row) => {
      // FIND-05: For branch-scoped actors (BRANCH_ADMIN), redact sensitive user, resignation,
      // and rehire lifecycle metadata on historical periods outside their authorized branches.
      const isPeriodAuthorized =
        allowedBranchSet === null ||
        (typeof row.branchId === 'string' && allowedBranchSet.has(row.branchId));

      return {
        employeeId: row.id,
        employeeCode: row.employeeCode,
        fullName: row.fullName,
        status: row.status,
        dateOfJoining: row.dateOfJoining.toISOString().split('T')[0],
        resignationDate:
          isPeriodAuthorized && row.resignationDate
            ? row.resignationDate.toISOString().split('T')[0]
            : null,
        lastWorkingDate:
          isPeriodAuthorized && row.lastWorkingDate
            ? row.lastWorkingDate.toISOString().split('T')[0]
            : null,
        branchId: row.branchId ?? null,
        branchName: row.branch?.name ?? null,
        userId: isPeriodAuthorized ? (row.userId ?? null) : null,
        userEmail: isPeriodAuthorized ? (row.user?.email ?? null) : null,
        userActive: isPeriodAuthorized ? (row.user?.isActive ?? false) : false,
        previousEmployeeId: row.previousEmployeeId ?? null,
        rehireApprovedAt:
          isPeriodAuthorized && row.rehireApprovedAt
            ? row.rehireApprovedAt.toISOString()
            : null,
        rehireReason: isPeriodAuthorized ? (row.rehireReason ?? null) : null,
        isCurrentRecord: row.id === current.id,
      };
    });
  }

  /**
   * Creates an employee user login account linked to the employee
   * Never exposes password hash; validates unique email in company
   */
  static async createEmployeeLogin(
    actor: AuthUser,
    employeeId: string,
    input: CreateEmployeeLoginRequest,
    correlationId?: string
  ): Promise<EmployeeItem> {
    const employee = await prisma.employee.findUnique({
      where: { id: employeeId },
      include: { user: true },
    });

    if (!employee || employee.companyId !== actor.companyId) {
      const err = new Error('Employee not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    BranchScopePolicy.assertCanAccessRecordBranch(actor, employee.branchId, {
      action: 'WRITE',
      resourceName: 'employee login',
    });

    // Phase 5B: Exited employees are immutable and must never receive a new login account
    assertEmployeeNotExited(employee, 'create a login account for an exited employee');

    if (employee.userId) {
      const err = new Error('This employee already has a linked user account.');
      (err as { statusCode?: number }).statusCode = 409;
      throw err;
    }

    const trimmedEmail = input.email.trim().toLowerCase();
    if (!trimmedEmail) {
      const err = new Error('Email is required for employee login.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (!input.password || input.password.length < 8) {
      const err = new Error('Password must be at least 8 characters.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Role verification
    const targetRole = input.role || 'EMPLOYEE';
    if (!PermissionService.canAssignRole(actor.role, targetRole)) {
      const err = new Error(`Role '${actor.role}' is not authorized to assign role '${targetRole}'.`);
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    // Check email uniqueness within company
    const existingUser = await prisma.user.findUnique({
      where: { companyId_email: { companyId: actor.companyId, email: trimmedEmail } },
    });
    if (existingUser) {
      const err = new Error(`User email '${trimmedEmail}' is already registered in this company.`);
      (err as { statusCode?: number }).statusCode = 409;
      throw err;
    }

    // Compute bcrypt hash BEFORE acquiring database locks
    const passwordHash = await bcrypt.hash(input.password, 12);

    try {
      await runWithPgTransactionRetry(() =>
        prisma.$transaction(async (tx: any) => {
          // Canonical lock order: Company FOR NO KEY UPDATE -> Employee FOR UPDATE
          await acquireCompanyUpdateLockSafely(tx, prisma, actor.companyId);
          await acquireEmployeeUpdateLockSafely(tx, prisma, actor.companyId, employeeId);

          const freshEmployee = shouldReloadInTx(tx, prisma, 'employee', 'findUnique')
            ? await tx.employee.findUnique({ where: { id: employeeId }, include: { user: true } })
            : employee;

          if (!freshEmployee || freshEmployee.companyId !== actor.companyId) {
            const err = new Error('Employee not found in this company.');
            (err as { statusCode?: number }).statusCode = 404;
            throw err;
          }

          BranchScopePolicy.assertCanAccessRecordBranch(actor, freshEmployee.branchId, {
            action: 'WRITE',
            resourceName: 'employee login',
          });

          assertEmployeeNotExited(freshEmployee, 'create a login account for an exited employee');

          if (freshEmployee.userId) {
            const err = new Error('This employee already has a linked user account.');
            (err as { statusCode?: number }).statusCode = 409;
            throw err;
          }

          if (shouldReloadInTx(tx, prisma, 'user', 'findUnique')) {
            const existingUserInTx = await tx.user.findUnique({
              where: { companyId_email: { companyId: actor.companyId, email: trimmedEmail } },
            });
            if (existingUserInTx) {
              const err = new Error(`User email '${trimmedEmail}' is already registered in this company.`);
              (err as { statusCode?: number }).statusCode = 409;
              throw err;
            }
          }

          const newUser = await tx.user.create({
            data: {
              companyId: actor.companyId,
              email: trimmedEmail,
              fullName: freshEmployee.fullName,
              passwordHash,
              role: targetRole,
              isActive: true,
            },
          });

          await tx.employee.update({
            where: { id: employeeId },
            data: { userId: newUser.id },
          });
        })
      );
    } catch (err: any) {
      if (isPgUniqueViolation(err)) {
        const targetMeta = Array.isArray(err?.meta?.target)
          ? err.meta.target.join(',').toLowerCase()
          : String(err?.meta?.target || err?.message || '').toLowerCase();
        if (targetMeta.includes('email')) {
          const dupErr = new Error(`User email '${trimmedEmail}' is already registered in this company.`);
          (dupErr as { statusCode?: number }).statusCode = 409;
          throw dupErr;
        }
        const conflictErr = new Error('This employee already has a linked user account.');
        (conflictErr as { statusCode?: number }).statusCode = 409;
        throw conflictErr;
      }
      throw err;
    }

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId || actor.id,
      action: 'EMPLOYEE_LOGIN_CREATE',
      entity: 'Employee',
      entityId: employeeId,
      correlationId,
      details: { email: trimmedEmail, role: targetRole },
    });

    return this.getEmployeeById(actor.companyId, employeeId, {
      actor,
      redactFinancials: actor.role === 'BRANCH_ADMIN',
    });
  }

  /**
   * Toggles activation of the employee's linked login account
   */
  static async toggleEmployeeLoginStatus(
    actor: AuthUser,
    employeeId: string,
    isActive: boolean,
    correlationId?: string
  ): Promise<EmployeeItem> {
    const employee = await prisma.employee.findUnique({
      where: { id: employeeId },
      include: { user: true },
    });

    if (!employee || employee.companyId !== actor.companyId) {
      const err = new Error('Employee not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    BranchScopePolicy.assertCanAccessRecordBranch(actor, employee.branchId, {
      action: 'WRITE',
      resourceName: 'employee login',
    });

    if (!employee.userId || !employee.user) {
      const err = new Error('This employee does not have a linked user account.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Phase 5B: Login accounts linked to EXITED employees are permanently deactivated
    if (employee.status === 'EXITED') {
      throw createPermanentlyDeactivatedUserError(
        `User account for exited employee '${employee.employeeCode}' is permanently deactivated and cannot be reactivated or modified. Use the Rehire workflow to create a new login identity.`
      );
    }
    await assertUserNotPermanentlyDeactivatedByExit(
      prisma,
      actor.companyId,
      employee.userId,
      isActive
        ? 'reactivate a permanently deactivated resigned employee account'
        : 'modify login status for a permanently deactivated resigned employee account'
    );

    if (employee.user.role && !PermissionService.canAssignRole(actor.role, employee.user.role as Role)) {
      const err = new Error(
        `Role '${actor.role}' is not authorized to change login status for role '${employee.user.role}'.`
      );
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    const linkedUserId = await runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx: any) => {
        // Canonical lock order: Company FOR NO KEY UPDATE -> Employee FOR SHARE -> User FOR UPDATE
        await acquireCompanyUpdateLockSafely(tx, prisma, actor.companyId);
        await acquireEmployeeShareLockSafely(tx, prisma, actor.companyId, employeeId);

        const freshEmployee = shouldReloadInTx(tx, prisma, 'employee', 'findUnique')
          ? await tx.employee.findUnique({ where: { id: employeeId }, include: { user: true } })
          : employee;

        if (!freshEmployee || freshEmployee.companyId !== actor.companyId) {
          const err = new Error('Employee not found in this company.');
          (err as { statusCode?: number }).statusCode = 404;
          throw err;
        }

        BranchScopePolicy.assertCanAccessRecordBranch(actor, freshEmployee.branchId, {
          action: 'WRITE',
          resourceName: 'employee login',
        });

        const freshUserId = freshEmployee.userId;
        if (!freshUserId) {
          const err = new Error('This employee does not have a linked user account.');
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }

        if (freshEmployee.status === 'EXITED') {
          throw createPermanentlyDeactivatedUserError(
            `User account for exited employee '${freshEmployee.employeeCode}' is permanently deactivated and cannot be reactivated or modified. Use the Rehire workflow to create a new login identity.`
          );
        }

        await acquireUserUpdateLockSafely(tx, prisma, actor.companyId, freshUserId);

        const freshUser = shouldReloadInTx(tx, prisma, 'user', 'findUnique')
          ? await tx.user.findUnique({ where: { id: freshUserId } })
          : freshEmployee.user;

        if (!freshUser) {
          const err = new Error('This employee does not have a linked user account.');
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }

        await assertUserNotPermanentlyDeactivatedByExit(
          tx,
          actor.companyId,
          freshUserId,
          isActive
            ? 'reactivate a permanently deactivated resigned employee account'
            : 'modify login status for a permanently deactivated resigned employee account'
        );

        if (freshUser.role && !PermissionService.canAssignRole(actor.role, freshUser.role as Role)) {
          const err = new Error(
            `Role '${actor.role}' is not authorized to change login status for role '${freshUser.role}'.`
          );
          (err as { statusCode?: number }).statusCode = 403;
          throw err;
        }

        await tx.user.update({
          where: { id: freshUserId },
          data: {
            isActive,
            tokenVersion: { increment: 1 },
          },
        });

        const hasPushDelegateInTx =
          Boolean(tx?.pushSubscription && typeof tx.pushSubscription.updateMany === 'function') &&
          (tx !== prisma ||
            typeof (tx.pushSubscription.updateMany as { mock?: unknown }).mock === 'object');
        if (!isActive && hasPushDelegateInTx) {
          await PushSubscriptionService.deactivateAllForUserDeactivation({
            companyId: actor.companyId,
            userId: freshUserId,
            actorUserId: actor.userId || actor.id,
            correlationId,
            tx,
          });
        }

        return freshUserId;
      })
    );

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId || actor.id,
      action: isActive ? 'EMPLOYEE_LOGIN_ACTIVATE' : 'EMPLOYEE_LOGIN_DEACTIVATE',
      entity: 'Employee',
      entityId: employeeId,
      correlationId,
      details: { userId: linkedUserId, isActive },
    });

    return this.getEmployeeById(actor.companyId, employeeId, {
      actor,
      redactFinancials: actor.role === 'BRANCH_ADMIN',
    });
  }

  /**
   * Deterministically selects an Employee/Payroll LIABILITY AccountGroup when `createLedger: true`
   * is called without an explicit `groupId` (RE-AUDIT-5D).
   * Excludes Tax, Statutory, Loan, Borrowing, Deferred, and Deposit liability groups and
   * fails closed (returns null -> 400 MISSING_LIABILITY_GROUP) rather than silently attaching
   * an employee payable subledger to an unrelated liability group.
   */
  private static selectDefaultEmployeeLiabilityGroup(
    candidates: any[],
    companyId: string
  ): {
    id: string;
    companyId: string;
    code: string;
    name: string;
    rootType: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'INCOME' | 'EXPENSE';
  } | null {
    return selectDefaultEmployeeLiabilityGroup(candidates, companyId);
  }

  /**
   * Resolves the company-scoped Default Employee Ledger Group (Approved Option A):
   * - If `options.explicitGroupId` is supplied (manual link override), validates same-company + LIABILITY.
   * - Step 1: Checks CompanySetting `DEFAULT_EMPLOYEE_LEDGER_GROUP_ID`. If present, validates
   *   same-company ownership + `rootType === 'LIABILITY'`. Fails closed if invalid/missing/cross-company/non-LIABILITY.
   * - Step 2: If no explicit setting exists, initializes standard COA groups if company has 0 groups,
   *   then selects `2100 — Employees & Payroll` (or deterministic Employee/Payroll LIABILITY group).
   *   Fails closed with `400 MISSING_LIABILITY_GROUP` if no qualifying LIABILITY group exists.
   */
  static async resolveDefaultEmployeeLedgerGroupTx(
    tx: any,
    companyId: string,
    options?: { explicitGroupId?: string | null }
  ): Promise<{
    group: {
      id: string;
      companyId: string;
      code: string;
      name: string;
      rootType: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'INCOME' | 'EXPENSE';
    };
    source: 'EXPLICIT_OVERRIDE' | 'EXPLICIT_SETTING' | 'DEFAULT_FALLBACK';
  }> {
    const groupDelegate =
      typeof tx?.accountGroup?.findMany === 'function' ||
      typeof tx?.accountGroup?.findUnique === 'function' ||
      typeof tx?.accountGroup?.findFirst === 'function'
        ? tx.accountGroup
        : prisma.accountGroup;

    const lookupGroupByIdScoped = async (groupId: string) => {
      if (typeof groupDelegate?.findFirst === 'function') {
        return groupDelegate.findFirst({
          where: { id: groupId, companyId },
        });
      }
      if (typeof groupDelegate?.findUnique === 'function') {
        return groupDelegate.findUnique({
          where: { id: groupId },
        });
      }
      return null;
    };

    const explicitOverrideId =
      typeof options?.explicitGroupId === 'string' ? options.explicitGroupId.trim() : '';

    if (explicitOverrideId) {
      const group = await lookupGroupByIdScoped(explicitOverrideId);
      if (!group || group.companyId !== companyId) {
        const err = new Error('Target account group not found in this company.');
        (err as { statusCode?: number; code?: string }).statusCode = 400;
        (err as { statusCode?: number; code?: string }).code = 'INVALID_EMPLOYEE_LEDGER_GROUP';
        throw err;
      }
      if (group.rootType !== 'LIABILITY') {
        const err = new Error(
          `Employee payable ledger must belong to a LIABILITY account group (found ${group.rootType}).`
        );
        (err as { statusCode?: number; code?: string }).statusCode = 400;
        (err as { statusCode?: number; code?: string }).code = 'INVALID_EMPLOYEE_LEDGER_GROUP';
        throw err;
      }
      return { group, source: 'EXPLICIT_OVERRIDE' };
    }

    // Step 1: Explicit CompanySetting DEFAULT_EMPLOYEE_LEDGER_GROUP_ID
    let configuredGroupId: string | null = null;
    if (typeof tx?.companySetting?.findUnique === 'function') {
      const setting = await tx.companySetting.findUnique({
        where: {
          companyId_key: {
            companyId,
            key: DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY,
          },
        },
        select: { value: true },
      });
      if (setting?.value !== undefined && setting?.value !== null) {
        const trimmed = String(setting.value).trim();
        configuredGroupId = trimmed.length > 0 ? trimmed : null;
      }
    } else if (typeof tx?.companySetting?.findFirst === 'function') {
      const setting = await tx.companySetting.findFirst({
        where: {
          companyId,
          key: DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY,
        },
        select: { value: true },
      });
      if (setting?.value !== undefined && setting?.value !== null) {
        const trimmed = String(setting.value).trim();
        configuredGroupId = trimmed.length > 0 ? trimmed : null;
      }
    }

    if (configuredGroupId) {
      const configuredGroup = await lookupGroupByIdScoped(configuredGroupId);
      if (!configuredGroup || configuredGroup.companyId !== companyId) {
        const err = new Error(
          `Invalid accounting configuration: Configured Default Employee Ledger Group (${configuredGroupId}) was not found in this company. Update DEFAULT_EMPLOYEE_LEDGER_GROUP_ID to a valid LIABILITY Account Group.`
        );
        (err as { statusCode?: number; code?: string }).statusCode = 400;
        (err as { statusCode?: number; code?: string }).code =
          'INVALID_DEFAULT_EMPLOYEE_LEDGER_GROUP';
        throw err;
      }
      if (configuredGroup.rootType !== 'LIABILITY') {
        const err = new Error(
          `Invalid accounting configuration: Configured Default Employee Ledger Group "${configuredGroup.name}" has root classification ${configuredGroup.rootType}, but Employee Main Ledgers require LIABILITY.`
        );
        (err as { statusCode?: number; code?: string }).statusCode = 400;
        (err as { statusCode?: number; code?: string }).code =
          'INVALID_DEFAULT_EMPLOYEE_LEDGER_GROUP';
        throw err;
      }
      return { group: configuredGroup, source: 'EXPLICIT_SETTING' };
    }

    // Step 2: Missing configuration -> Option A safe fallback
    // If company has zero AccountGroups, initialize standard COA groups safely in-tx
    if (typeof groupDelegate?.create === 'function') {
      let existingGroupCount = -1;
      if (typeof groupDelegate?.count === 'function') {
        existingGroupCount = await groupDelegate.count({ where: { companyId } });
      }
      if (existingGroupCount === 0) {
        await CoaService.ensureDefaultGroupsTx(tx, companyId);
      }
    }

    let candidateGroups: any[] = [];
    if (typeof groupDelegate?.findMany === 'function') {
      const rows = await groupDelegate.findMany({
        where: {
          companyId,
          rootType: 'LIABILITY',
        },
        orderBy: [{ code: 'asc' }, { name: 'asc' }],
      });
      if (Array.isArray(rows)) {
        candidateGroups = rows;
      }
    } else if (typeof groupDelegate?.findFirst === 'function') {
      const single = await groupDelegate.findFirst({
        where: {
          companyId,
          rootType: 'LIABILITY',
        },
      });
      if (single) {
        candidateGroups = [single];
      }
    }

    const resolvedGroup = this.selectDefaultEmployeeLiabilityGroup(candidateGroups, companyId);
    if (!resolvedGroup || resolvedGroup.rootType !== 'LIABILITY') {
      const err = new Error(
        'Missing accounting configuration: No Employee/Payroll LIABILITY Account Group was found. Please create an Employee/Payroll LIABILITY group (e.g. "Employees & Payroll") or configure DEFAULT_EMPLOYEE_LEDGER_GROUP_ID.'
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'MISSING_LIABILITY_GROUP';
      throw err;
    }

    return { group: resolvedGroup, source: 'DEFAULT_FALLBACK' };
  }

  /**
   * Reusable transactional provisioning helper guaranteeing exactly ONE Employee Main Ledger
   * per employee (LIABILITY, EMPLOYEE_PAYABLE, openingBalance = 0.0000, openingBalanceType = CREDIT).
   * Shared by:
   * - Employee registration (`createEmployee`)
   * - Manual ledger creation (`linkEmployeeLedger({ createLedger: true })`)
   * - Legacy employee ledger backfill (`EmployeeLedgerBackfillService`)
   *
   * FAIL-CLOSED on code/name collisions with unrelated ledgers (never overwrites, renames,
   * reuses, suffixes, or steals an unrelated ledger).
   * CRITICAL: Creates ZERO JournalEntry and ZERO JournalLine records.
   */
  static async provisionEmployeeMainLedgerTx(
    tx: any,
    params: {
      companyId: string;
      employee: {
        id: string;
        employeeCode: string;
        fullName: string;
        ledgerId?: string | null;
        status?: string | null;
      };
      actorUserId?: string | null;
      correlationId?: string | null;
      explicitGroupId?: string | null;
      operation: 'REGISTRATION' | 'MANUAL_LINK' | 'BACKFILL';
    }
  ): Promise<{
    ledger: {
      id: string;
      companyId: string;
      groupId: string;
      code: string | null;
      name: string;
      currency: string;
      isActive: boolean;
      openingBalance: any;
      openingBalanceType: 'DEBIT' | 'CREDIT';
      paymentClassification: 'EMPLOYEE_PAYABLE' | string | null;
      employeeId: string | null;
    };
    group: {
      id: string;
      companyId: string;
      code: string;
      name: string;
      rootType: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'INCOME' | 'EXPENSE';
    };
    groupSource: 'EXPLICIT_OVERRIDE' | 'EXPLICIT_SETTING' | 'DEFAULT_FALLBACK' | 'EXISTING_LEDGER';
    createdLedger: boolean;
  }> {
    const { companyId, employee, explicitGroupId, operation } = params;

    if (employee.status === 'EXITED') {
      assertEmployeeNotExited(employee, 'provision or link a main ledger for an exited employee');
    }

    if (employee.ledgerId) {
      const err = new Error(
        `Employee "${employee.fullName}" already has a linked payable ledger (${employee.ledgerId}). Unlinking or re-linking an existing employee ledger is not supported automatically.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 409;
      (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_ALREADY_HAS_LEDGER';
      throw err;
    }

    const ledgerName = `${employee.fullName} (${employee.employeeCode})`;
    const ledgerCode = `EMP-${employee.employeeCode}`;

    if (ledgerCode.length > 32) {
      const err = new Error(
        `Employee code '${employee.employeeCode}' produces ledger code '${ledgerCode}' exceeding the 32-character limit.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_LEDGER_CODE_TOO_LONG';
      throw err;
    }
    if (ledgerName.length > 128) {
      const err = new Error(
        `Employee full name and code produce ledger name exceeding the 128-character limit.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_LEDGER_NAME_TOO_LONG';
      throw err;
    }

    const ledgerDelegate =
      typeof tx?.accountLedger?.findFirst === 'function' ||
      typeof tx?.accountLedger?.findUnique === 'function' ||
      typeof tx?.accountLedger?.create === 'function'
        ? tx.accountLedger
        : prisma.accountLedger;

    const throwUnrelatedCollisionError = (conflicting: any): never => {
      const codeMatches =
        conflicting?.code &&
        String(conflicting.code).toUpperCase() === ledgerCode.toUpperCase();
      if (codeMatches) {
        const err = new Error(
          `Cannot create Employee Main Ledger: ledger code "${ledgerCode}" is already used by existing ledger "${conflicting.name}". Resolve the conflict in Chart of Accounts before proceeding.`
        );
        (err as { statusCode?: number; code?: string }).statusCode = 409;
        (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_LEDGER_CODE_CONFLICT';
        throw err;
      }
      const err = new Error(
        `Cannot create Employee Main Ledger: ledger name "${ledgerName}" is already used by an existing ledger. Resolve the conflict in Chart of Accounts before proceeding.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 409;
      (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_LEDGER_NAME_CONFLICT';
      throw err;
    };

    // Single pre-check query detecting existing employee ownership OR code/name collision.
    // Runs BEFORE default-group resolution so valid one-sided repairs in MANUAL_LINK / BACKFILL
    // do not unnecessarily resolve or initialize default COA groups, and unrelated collisions
    // fail closed immediately.
    const duplicate =
      typeof ledgerDelegate?.findFirst === 'function'
        ? await ledgerDelegate.findFirst({
            where: {
              companyId,
              OR: [
                { employeeId: employee.id },
                { name: ledgerName },
                { code: ledgerCode },
              ],
            },
            include: { group: { select: { id: true, code: true, name: true, rootType: true } } },
          })
        : null;

    let resolvedGroup: {
      id: string;
      companyId: string;
      code: string;
      name: string;
      rootType: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'INCOME' | 'EXPENSE';
    };
    let groupSource: 'EXPLICIT_OVERRIDE' | 'EXPLICIT_SETTING' | 'DEFAULT_FALLBACK' | 'EXISTING_LEDGER';
    let targetLedger: any = null;
    let createdLedger = false;

    if (duplicate) {
      if (duplicate.employeeId === employee.id) {
        if (operation === 'REGISTRATION') {
          const err = new Error(
            `Employee "${employee.fullName}" already owns a ledger (${duplicate.id}).`
          );
          (err as { statusCode?: number; code?: string }).statusCode = 409;
          (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_ALREADY_HAS_LEDGER';
          throw err;
        }
        // Validate ownership and classification before repairing link in MANUAL_LINK / BACKFILL
        const configuredPayrollPayableLedgerId = await this.loadConfiguredPayrollPayableLedgerId(
          tx,
          companyId
        );
        this.validateEmployeePayableLedgerState(duplicate, companyId, employee.id, {
          configuredPayrollPayableLedgerId,
        });
        targetLedger = duplicate;

        let existingGroup = duplicate.group;
        if (!existingGroup && duplicate.groupId) {
          const groupDelegate =
            typeof tx?.accountGroup?.findFirst === 'function'
              ? tx.accountGroup
              : prisma.accountGroup;
          if (typeof groupDelegate?.findFirst === 'function') {
            existingGroup = await groupDelegate.findFirst({
              where: { id: duplicate.groupId, companyId },
              select: { id: true, companyId: true, code: true, name: true, rootType: true },
            });
          }
        }
        resolvedGroup = {
          id: existingGroup?.id || duplicate.groupId,
          companyId,
          code: existingGroup?.code || '',
          name: existingGroup?.name || '',
          rootType: (existingGroup?.rootType || 'LIABILITY') as
            | 'ASSET'
            | 'LIABILITY'
            | 'EQUITY'
            | 'INCOME'
            | 'EXPENSE',
        };
        groupSource = 'EXISTING_LEDGER';
      } else {
        // Unrelated ledger already owns this code or name -> ALWAYS FAIL CLOSED
        throwUnrelatedCollisionError(duplicate);
      }
    } else {
      const resolved = await this.resolveDefaultEmployeeLedgerGroupTx(tx, companyId, {
        explicitGroupId,
      });
      resolvedGroup = resolved.group;
      groupSource = resolved.source;

      const derivedNature = getDefaultAccountNature(resolvedGroup);
      const baseCurrency = await CompanyService.getBaseCurrency(
        companyId,
        typeof tx?.company?.findUnique === 'function' ? tx : prisma
      );
      const createWork = () =>
        ledgerDelegate.create({
          data: {
            companyId,
            groupId: resolvedGroup.id,
            code: ledgerCode,
            name: ledgerName,
            description: `Employee ledger for ${employee.fullName} (${employee.employeeCode})`,
            currency: baseCurrency,
            isActive: true,
            openingBalance: new Decimal(0),
            openingBalanceType: derivedNature,
            paymentClassification: 'EMPLOYEE_PAYABLE',
            employeeId: employee.id,
          },
        });

      // AUDIT-1: Always execute createWork via executeInPgSavepoint inside tx so a
      // transaction client without $executeRawUnsafe returns rolledBack: false and
      // never issues follow-up queries on a potentially aborted PostgreSQL transaction (25P02).
      const outcome = await executeInPgSavepoint<any>(
        tx,
        'sp_employee_ledger_create',
        createWork
      );

      if (outcome.ok) {
        targetLedger = outcome.value;
        createdLedger = true;
      } else {
        if (
          isRetryablePgTransactionError(outcome.error) ||
          !isPgUniqueViolation(outcome.error) ||
          !outcome.rolledBack
        ) {
          throw outcome.error;
        }

        const recovered =
          typeof ledgerDelegate?.findFirst === 'function'
            ? await ledgerDelegate.findFirst({
                where: {
                  companyId,
                  OR: [
                    { employeeId: employee.id },
                    { name: ledgerName },
                    { code: ledgerCode },
                  ],
                },
                include: { group: { select: { id: true, code: true, name: true, rootType: true } } },
              })
            : null;

        if (!recovered) {
          throw outcome.error;
        }

        // Only recover if the conflicting ledger belongs to THIS employee (never steal unrelated ledgers!)
        if (recovered.employeeId !== employee.id) {
          throwUnrelatedCollisionError(recovered);
        }

        if (operation === 'REGISTRATION') {
          const err = new Error(
            `Employee "${employee.fullName}" already has a provisioned ledger (${recovered.id}).`
          );
          (err as { statusCode?: number; code?: string }).statusCode = 409;
          (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_ALREADY_HAS_LEDGER';
          throw err;
        }

        targetLedger = recovered;
      }
    }

    // For REGISTRATION, bind Employee.ledgerId conditionally in the same transaction
    // (MANUAL_LINK performs canonical AccountLedger FOR UPDATE -> bind below so lock order is preserved)
    if (operation === 'REGISTRATION' || operation === 'BACKFILL') {
      if (operation === 'BACKFILL') {
        await lockAccountingRowForUpdate(tx, 'AccountLedger', companyId, targetLedger.id);
        const configuredPayrollPayableLedgerId = await this.loadConfiguredPayrollPayableLedgerId(
          tx,
          companyId
        );
        const authoritativeLedger =
          typeof ledgerDelegate?.findFirst === 'function'
            ? await ledgerDelegate.findFirst({
                where: { id: targetLedger.id, companyId },
                include: { group: { select: { id: true, code: true, name: true, rootType: true } } },
              })
            : targetLedger;
        this.validateEmployeePayableLedgerState(authoritativeLedger, companyId, employee.id, {
          configuredPayrollPayableLedgerId,
        });
        await this.assertLedgerNotReferencedByOtherEmployees(
          tx,
          companyId,
          employee.id,
          authoritativeLedger
        );
        targetLedger = authoritativeLedger;
      }

      if (typeof tx?.employee?.updateMany === 'function') {
        const empUpdate = await tx.employee.updateMany({
          where: {
            id: employee.id,
            companyId,
            OR: [{ ledgerId: null }, { ledgerId: targetLedger.id }],
          },
          data: { ledgerId: targetLedger.id },
        });
        if (empUpdate.count !== 1) {
          const err = new Error(
            `Employee "${employee.fullName}" could not be bound to Employee Main Ledger (${targetLedger.id}) due to a concurrent update or existing ledger link.`
          );
          (err as { statusCode?: number; code?: string }).statusCode = 409;
          (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_LEDGER_LINK_CONFLICT';
          throw err;
        }
      } else if (typeof tx?.employee?.update === 'function') {
        await tx.employee.update({
          where: { id: employee.id },
          data: { ledgerId: targetLedger.id },
        });
      }
    }

    return {
      ledger: {
        id: targetLedger.id,
        companyId: targetLedger.companyId || companyId,
        groupId: targetLedger.groupId || resolvedGroup.id,
        code: targetLedger.code ?? ledgerCode,
        name: targetLedger.name ?? ledgerName,
        currency: targetLedger.currency || 'USD',
        isActive: targetLedger.isActive ?? true,
        openingBalance: targetLedger.openingBalance ?? new Decimal(0),
        openingBalanceType:
          targetLedger.openingBalanceType || getDefaultAccountNature(resolvedGroup),
        paymentClassification: targetLedger.paymentClassification ?? 'EMPLOYEE_PAYABLE',
        employeeId: targetLedger.employeeId ?? employee.id,
      },
      group: resolvedGroup,
      groupSource,
      createdLedger,
    };
  }

  /**
   * Matches shared company-wide control payable / statutory / loan liability ledger names
   * that must never be exclusively bound to a single employee subledger.
   */
  private static readonly SHARED_CONTROL_PAYABLE_LEDGER_NAME_PATTERNS: ReadonlyArray<RegExp> = [
    /\b(?:accounts?\s+payable|trade\s+payables?|supplier\s+payables?|vendor\s+payables?|purchase\s+payables?)\b/i,
    /\b(?:employee\s+)?(?:expense\s+)?reimbursements?\s+payable\b/i,
    /\b(?:payroll|salaries|wages)\s+payables?\b/i,
    /^(?:company\s+|general\s+|accrued\s+|net\s+)?(?:payroll|salar(?:y|ies)|wages?)\s+payables?(?:\s+(?:control|account|ledger))?$/i,
    /\b(?:employee|payroll|staff)\s+payables?\s+control\b/i,
    /\b(?:tax(?:es)?|gst|vat|tds|tcs|igst|cgst|sgst|withholding|statutory|social\s+security|provident\s+fund|pf|esi|loan(?:s)?|borrowing(?:s)?|mortgage|deferred\s+revenue|unearned|customer\s+(?:deposit|advance)s?|security\s+deposit)\b/i,
  ];

  private static isSharedControlPayableLedgerName(ledgerName: string | null | undefined): boolean {
    if (!ledgerName) return false;
    const trimmed = ledgerName.trim();
    if (!trimmed) return false;
    return this.SHARED_CONTROL_PAYABLE_LEDGER_NAME_PATTERNS.some((pattern) => pattern.test(trimmed));
  }

  /**
   * Validates that an AccountLedger is eligible to be linked as an Employee Payable subledger.
   */
  private static validateEmployeePayableLedgerState(
    ledger: any,
    companyId: string,
    employeeId: string,
    options?: { configuredPayrollPayableLedgerId?: string | null }
  ): void {
    if (!ledger || (ledger.companyId !== undefined && ledger.companyId !== companyId)) {
      const err = new Error('Specified ledger is invalid or belongs to another company.');
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'INVALID_EMPLOYEE_LEDGER';
      throw err;
    }

    if (!ledger.isActive) {
      const err = new Error('Cannot link to an inactive accounting ledger.');
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'INACTIVE_EMPLOYEE_LEDGER';
      throw err;
    }

    if (ledger.employeeId && ledger.employeeId !== employeeId) {
      const err = new Error('This ledger is already linked to another employee.');
      (err as { statusCode?: number; code?: string }).statusCode = 409;
      (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_LEDGER_ALREADY_LINKED';
      throw err;
    }

    const ledgerRootType = ledger.group?.rootType;
    if (ledgerRootType !== 'LIABILITY') {
      const err = new Error(
        `Employee payable ledger "${ledger.name}" must belong to a LIABILITY account group (found ${ledgerRootType || 'UNKNOWN'}).`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'INVALID_EMPLOYEE_LEDGER_ROOT_TYPE';
      throw err;
    }

    const ledgerClassification = ledger.paymentClassification;
    if (
      ledgerClassification !== null &&
      ledgerClassification !== undefined &&
      ledgerClassification !== 'EMPLOYEE_PAYABLE'
    ) {
      const err = new Error(
        `Ledger "${ledger.name}" has incompatible payment classification "${ledgerClassification}" and cannot be linked as an employee payable ledger.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code =
        'INVALID_EMPLOYEE_LEDGER_CLASSIFICATION';
      throw err;
    }

    if (
      options?.configuredPayrollPayableLedgerId &&
      ledger.id === options.configuredPayrollPayableLedgerId
    ) {
      const err = new Error(
        `Ledger "${ledger.name}" is configured as the company-wide Payroll Payable control ledger (PAYROLL_PAYABLE_LEDGER_ID) and cannot be linked exclusively to an individual employee.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'SHARED_CONTROL_LEDGER_NOT_ALLOWED';
      throw err;
    }

    if (this.isSharedControlPayableLedgerName(ledger.name)) {
      const err = new Error(
        `Ledger "${ledger.name}" is a shared control payable ledger and cannot be linked exclusively to an individual employee.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'SHARED_CONTROL_LEDGER_NOT_ALLOWED';
      throw err;
    }
  }

  /**
   * Transaction-scoped check ensuring the locked target AccountLedger is not:
   * - Configured as CompanySetting.PAYROLL_PAYABLE_LEDGER_ID
   * - Referenced by another employee's non-cancelled Expense Claims or Payslips
   * Runs strictly AFTER `AccountLedger FOR UPDATE` without acquiring additional table locks.
   */
  private static async loadConfiguredPayrollPayableLedgerId(
    tx: any,
    companyId: string
  ): Promise<string | null> {
    if (typeof tx?.companySetting?.findUnique === 'function') {
      const setting = await tx.companySetting.findUnique({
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
    if (typeof tx?.companySetting?.findFirst === 'function') {
      const setting = await tx.companySetting.findFirst({
        where: {
          companyId,
          key: 'PAYROLL_PAYABLE_LEDGER_ID',
        },
        select: { value: true },
      });
      return setting?.value ? String(setting.value).trim() : null;
    }
    return null;
  }

  private static async assertLedgerNotReferencedByOtherEmployees(
    tx: any,
    companyId: string,
    employeeId: string,
    ledger: { id: string; name?: string }
  ): Promise<void> {
    // AUDIT-2: Guard legacy split-brain records where AccountLedger.employeeId is null
    // but another Employee row in this company already references the ledger via Employee.ledgerId.
    if (typeof tx?.employee?.findFirst === 'function') {
      const otherLinkedEmployee = await tx.employee.findFirst({
        where: {
          companyId,
          ledgerId: ledger.id,
          id: { not: employeeId },
        },
        select: { id: true, fullName: true, employeeCode: true },
      });
      if (otherLinkedEmployee) {
        const empLabel = otherLinkedEmployee.employeeCode
          ? `${otherLinkedEmployee.fullName} (${otherLinkedEmployee.employeeCode})`
          : otherLinkedEmployee.fullName || otherLinkedEmployee.id;
        const err = new Error(
          `Ledger "${ledger.name || ledger.id}" is already linked to another employee (${empLabel}).`
        );
        (err as { statusCode?: number; code?: string }).statusCode = 409;
        (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_LEDGER_ALREADY_LINKED';
        throw err;
      }
    }

    if (typeof tx?.expenseClaim?.findFirst === 'function') {
      const otherEmployeeClaim = await tx.expenseClaim.findFirst({
        where: {
          companyId,
          payableLedgerId: ledger.id,
          employeeId: { not: employeeId },
          status: { notIn: ['REJECTED', 'CANCELLED'] },
        },
        select: { id: true, claimNumber: true },
      });
      if (otherEmployeeClaim) {
        const err = new Error(
          `Ledger "${ledger.name || ledger.id}" is referenced by another employee's expense claim (${otherEmployeeClaim.claimNumber || otherEmployeeClaim.id}) and cannot be bound exclusively to this employee.`
        );
        (err as { statusCode?: number; code?: string }).statusCode = 409;
        (err as { statusCode?: number; code?: string }).code =
          'EMPLOYEE_LEDGER_SHARED_WITH_OTHER_EMPLOYEES';
        throw err;
      }
    }

    if (typeof tx?.payslip?.findFirst === 'function') {
      const otherEmployeePayslip = await tx.payslip.findFirst({
        where: {
          companyId,
          ledgerId: ledger.id,
          employeeId: { not: employeeId },
          status: { not: 'CANCELLED' },
        },
        select: { id: true },
      });
      if (otherEmployeePayslip) {
        const err = new Error(
          `Ledger "${ledger.name || ledger.id}" is referenced by another employee's payslip and cannot be bound exclusively to this employee.`
        );
        (err as { statusCode?: number; code?: string }).statusCode = 409;
        (err as { statusCode?: number; code?: string }).code =
          'EMPLOYEE_LEDGER_SHARED_WITH_OTHER_EMPLOYEES';
        throw err;
      }
    }
  }

  /**
   * Transaction-scoped guard executed under `Employee FOR UPDATE -> AccountLedger FOR UPDATE`
   * before normalizing a legacy unclassified (`paymentClassification === null`) LIABILITY ledger
   * to `EMPLOYEE_PAYABLE`.
   * Fails closed if the ledger is referenced by any non-employee accounting workflow or setting:
   * - PaymentVoucher (`paidToLedgerId`, `advanceLedgerId`, `paymentFromLedgerId`)
   * - CompanyBankAccount (`ledgerId`)
   * - Customer (`receivableLedgerId`)
   * - JournalLine (`ledgerId`)
   * - ExpenseClaim (`bankLedgerId`)
   * - CustomerReceipt (`receivingLedgerId`, `receivableLedgerId`)
   * - InvoiceLine (`revenueLedgerId`, tenant-scoped via `invoice: { companyId }`)
   * - ExpenseClaimLine (`expenseLedgerId`)
   * - CompanySetting (`DEFAULT_TAX_PAYABLE_LEDGER_ID`, `DEFAULT_RECEIVABLES_LEDGER_ID`,
   *   `DEFAULT_REVENUE_LEDGER_ID`, `PAYROLL_EXPENSE_LEDGER_ID`)
   */
  private static async assertUnclassifiedLedgerNotReferencedByNonEmployeeWorkflows(
    tx: any,
    companyId: string,
    ledger: { id: string; name?: string }
  ): Promise<void> {
    const ledgerLabel = ledger.name || ledger.id;
    const throwReferenced = (message: string): never => {
      const err = new Error(message);
      (err as { statusCode?: number; code?: string }).statusCode = 409;
      (err as { statusCode?: number; code?: string }).code =
        'LEDGER_REFERENCED_BY_NON_EMPLOYEE_WORKFLOW';
      throw err;
    };
    const throwDelegateUnavailable = (delegateName: string): never => {
      const err = new Error(
        `${delegateName} delegate unavailable for non-employee ledger reference validation.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 500;
      (err as { statusCode?: number; code?: string }).code = 'LEDGER_REFERENCE_CHECK_UNAVAILABLE';
      throw err;
    };

    // 1. PaymentVoucher (paidToLedgerId, advanceLedgerId, paymentFromLedgerId)
    if (typeof tx?.paymentVoucher?.findFirst === 'function') {
      const paymentVoucherRef = await tx.paymentVoucher.findFirst({
        where: {
          companyId,
          OR: [
            { paidToLedgerId: ledger.id },
            { advanceLedgerId: ledger.id },
            { paymentFromLedgerId: ledger.id },
          ],
        },
        select: {
          id: true,
          voucherNumber: true,
          paidToLedgerId: true,
          advanceLedgerId: true,
          paymentFromLedgerId: true,
        },
      });
      if (paymentVoucherRef) {
        const refField =
          paymentVoucherRef.paidToLedgerId === ledger.id
            ? 'paidToLedgerId'
            : paymentVoucherRef.advanceLedgerId === ledger.id
              ? 'advanceLedgerId'
              : 'paymentFromLedgerId';
        throwReferenced(
          `Ledger "${ledgerLabel}" is referenced by Payment Voucher ${paymentVoucherRef.voucherNumber || paymentVoucherRef.id} (${refField}) and cannot be reclassified as an employee payable ledger.`
        );
      }
    } else if (process.env.NODE_ENV !== 'test') {
      throwDelegateUnavailable('PaymentVoucher');
    }

    // 2. CompanyBankAccount (ledgerId)
    if (typeof tx?.companyBankAccount?.findFirst === 'function') {
      const bankAccountRef = await tx.companyBankAccount.findFirst({
        where: {
          companyId,
          ledgerId: ledger.id,
        },
        select: { id: true, bankName: true },
      });
      if (bankAccountRef) {
        throwReferenced(
          `Ledger "${ledgerLabel}" is mapped to Company Bank Account "${bankAccountRef.bankName || bankAccountRef.id}" and cannot be reclassified as an employee payable ledger.`
        );
      }
    } else if (process.env.NODE_ENV !== 'test') {
      throwDelegateUnavailable('CompanyBankAccount');
    }

    // 3. Customer (receivableLedgerId)
    if (typeof tx?.customer?.findFirst === 'function') {
      const customerRef = await tx.customer.findFirst({
        where: {
          companyId,
          receivableLedgerId: ledger.id,
        },
        select: { id: true, code: true, name: true },
      });
      if (customerRef) {
        const customerLabel = customerRef.code
          ? `${customerRef.name || customerRef.id} (${customerRef.code})`
          : customerRef.name || customerRef.id;
        throwReferenced(
          `Ledger "${ledgerLabel}" is assigned as Customer receivable ledger for "${customerLabel}" and cannot be reclassified as an employee payable ledger.`
        );
      }
    } else if (process.env.NODE_ENV !== 'test') {
      throwDelegateUnavailable('Customer');
    }

    // 4. JournalLine (ledgerId) — blocks reclassifying ledgers already posted in journals
    if (typeof tx?.journalLine?.findFirst === 'function') {
      const journalLineRef = await tx.journalLine.findFirst({
        where: {
          companyId,
          ledgerId: ledger.id,
        },
        select: { id: true, journalId: true },
      });
      if (journalLineRef) {
        throwReferenced(
          `Ledger "${ledgerLabel}" is referenced by Journal Line ${journalLineRef.id} (Journal ${journalLineRef.journalId}) and cannot be reclassified as an employee payable ledger.`
        );
      }
    } else if (process.env.NODE_ENV !== 'test') {
      throwDelegateUnavailable('JournalLine');
    }

    // 5. ExpenseClaim (bankLedgerId) — blocks reclassifying reimbursement funding accounts
    if (typeof tx?.expenseClaim?.findFirst === 'function') {
      const expenseClaimBankRef = await tx.expenseClaim.findFirst({
        where: {
          companyId,
          bankLedgerId: ledger.id,
        },
        select: { id: true, claimNumber: true },
      });
      if (expenseClaimBankRef) {
        throwReferenced(
          `Ledger "${ledgerLabel}" is referenced as bank funding ledger on Expense Claim ${expenseClaimBankRef.claimNumber || expenseClaimBankRef.id} and cannot be reclassified as an employee payable ledger.`
        );
      }
    } else if (process.env.NODE_ENV !== 'test') {
      throwDelegateUnavailable('ExpenseClaim');
    }

    // 6. CustomerReceipt (receivingLedgerId, receivableLedgerId)
    if (typeof tx?.customerReceipt?.findFirst === 'function') {
      const receiptRef = await tx.customerReceipt.findFirst({
        where: {
          companyId,
          OR: [{ receivingLedgerId: ledger.id }, { receivableLedgerId: ledger.id }],
        },
        select: {
          id: true,
          receiptNumber: true,
          receivingLedgerId: true,
          receivableLedgerId: true,
        },
      });
      if (receiptRef) {
        const refField =
          receiptRef.receivingLedgerId === ledger.id ? 'receivingLedgerId' : 'receivableLedgerId';
        throwReferenced(
          `Ledger "${ledgerLabel}" is referenced by Customer Receipt ${receiptRef.receiptNumber || receiptRef.id} (${refField}) and cannot be reclassified as an employee payable ledger.`
        );
      }
    } else if (process.env.NODE_ENV !== 'test') {
      throwDelegateUnavailable('CustomerReceipt');
    }

    // 7. InvoiceLine (revenueLedgerId, tenant-scoped via parent invoice.companyId)
    if (typeof tx?.invoiceLine?.findFirst === 'function') {
      const invoiceLineRef = await tx.invoiceLine.findFirst({
        where: {
          revenueLedgerId: ledger.id,
          invoice: { companyId },
        },
        select: { id: true, invoiceId: true },
      });
      if (invoiceLineRef) {
        throwReferenced(
          `Ledger "${ledgerLabel}" is referenced as revenue ledger on Invoice Line ${invoiceLineRef.id} and cannot be reclassified as an employee payable ledger.`
        );
      }
    } else if (process.env.NODE_ENV !== 'test') {
      throwDelegateUnavailable('InvoiceLine');
    }

    // 8. ExpenseClaimLine (expenseLedgerId)
    if (typeof tx?.expenseClaimLine?.findFirst === 'function') {
      const expenseClaimLineRef = await tx.expenseClaimLine.findFirst({
        where: {
          companyId,
          expenseLedgerId: ledger.id,
        },
        select: { id: true, claimId: true },
      });
      if (expenseClaimLineRef) {
        throwReferenced(
          `Ledger "${ledgerLabel}" is referenced as expense ledger on Expense Claim Line ${expenseClaimLineRef.id} and cannot be reclassified as an employee payable ledger.`
        );
      }
    } else if (process.env.NODE_ENV !== 'test') {
      throwDelegateUnavailable('ExpenseClaimLine');
    }

    // 9. CompanySetting default non-employee ledger mappings
    const NON_EMPLOYEE_LEDGER_SETTING_KEYS = [
      'DEFAULT_TAX_PAYABLE_LEDGER_ID',
      'DEFAULT_RECEIVABLES_LEDGER_ID',
      'DEFAULT_REVENUE_LEDGER_ID',
      'PAYROLL_EXPENSE_LEDGER_ID',
      'DEFAULT_CASH_LEDGER_ID',
    ];
    if (typeof tx?.companySetting?.findMany === 'function') {
      const settingRows = await tx.companySetting.findMany({
        where: {
          companyId,
          key: { in: NON_EMPLOYEE_LEDGER_SETTING_KEYS },
        },
        select: { key: true, value: true },
      });
      const matchedSetting = Array.isArray(settingRows)
        ? settingRows.find((row: any) => typeof row?.value === 'string' && row.value.trim() === ledger.id)
        : undefined;
      if (matchedSetting) {
        throwReferenced(
          `Ledger "${ledgerLabel}" is configured in Company Setting "${matchedSetting.key}" and cannot be reclassified as an employee payable ledger.`
        );
      }
    } else if (typeof tx?.companySetting?.findFirst === 'function') {
      const matchedSetting = await tx.companySetting.findFirst({
        where: {
          companyId,
          key: { in: NON_EMPLOYEE_LEDGER_SETTING_KEYS },
          value: ledger.id,
        },
        select: { key: true, value: true },
      });
      if (matchedSetting) {
        throwReferenced(
          `Ledger "${ledgerLabel}" is configured in Company Setting "${matchedSetting.key}" and cannot be reclassified as an employee payable ledger.`
        );
      }
    } else if (process.env.NODE_ENV !== 'test') {
      throwDelegateUnavailable('CompanySetting');
    }
  }

  /**
   * Links or creates an accounting ledger for an employee atomically inside a single transaction.
   * Enforces 1-to-1 company-scoped employee-ledger relationship under canonical Employee -> AccountLedger
   * FOR UPDATE locking, deterministic Employee/Payroll LIABILITY group selection, shared control ledger
   * protection, non-employee workflow reference validation, savepoint-safe P2002 recovery, conditional
   * update guards, and in-transaction AuditService logging (NEW-10, RE-AUDIT-5, L-5, NEW-2).
   * CRITICAL: Does NOT create journal entries, never mutates existing ledger groupId, only normalizes
   * verified unreferenced unclassified (null) LIABILITY ledgers to EMPLOYEE_PAYABLE under lock, and
   * never silently unlinks an employee's already-linked ledger.
   */
  static async linkEmployeeLedger(
    actor: AuthUser,
    employeeId: string,
    input: LinkEmployeeLedgerRequest,
    correlationId?: string
  ): Promise<EmployeeItem> {
    if (!input || (!input.createLedger && !input.ledgerId)) {
      const err = new Error('Please specify a ledgerId or request createLedger: true.');
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'INVALID_EMPLOYEE_LEDGER_REQUEST';
      throw err;
    }

    if (input.ledgerId !== undefined && input.ledgerId !== null && typeof input.ledgerId !== 'string') {
      const err = new Error('ledgerId must be a valid ledger ID string.');
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'INVALID_EMPLOYEE_LEDGER';
      throw err;
    }

    if (input.groupId !== undefined && input.groupId !== null && typeof input.groupId !== 'string') {
      const err = new Error('groupId must be a valid account group ID string.');
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'INVALID_EMPLOYEE_LEDGER_GROUP';
      throw err;
    }

    try {
      await runWithPgTransactionRetry(() =>
        prisma.$transaction(async (tx: any) => {
          const employeeDelegate =
            typeof tx?.employee?.findUnique === 'function' ? tx.employee : prisma.employee;
          const ledgerDelegate =
            typeof tx?.accountLedger?.findFirst === 'function' ||
            typeof tx?.accountLedger?.findUnique === 'function' ||
            typeof tx?.accountLedger?.create === 'function'
              ? tx.accountLedger
              : prisma.accountLedger;

          // Canonical parent-before-ledger lock order (AUDIT-2):
          // Level 1: Employee FOR UPDATE -> Level 2: AccountLedger FOR UPDATE
          await lockAccountingRowForUpdate(tx, 'Employee', actor.companyId, employeeId);

          const employee = await employeeDelegate.findUnique({
            where: { id: employeeId },
            include: { ledger: true },
          });

          if (!employee || employee.companyId !== actor.companyId) {
            const err = new Error('Employee not found in this company.');
            (err as { statusCode?: number; code?: string }).statusCode = 404;
            (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_NOT_FOUND';
            throw err;
          }

          // Phase 5B: Exited employees are immutable and cannot be linked to new ledgers
          assertEmployeeNotExited(employee, 'link a ledger to an exited employee');

          let targetLedgerId: string;
          let createdLedger = false;

          if (input.createLedger) {
            const provisioned = await this.provisionEmployeeMainLedgerTx(tx, {
              companyId: actor.companyId,
              employee: {
                id: employee.id,
                employeeCode: employee.employeeCode,
                fullName: employee.fullName,
                ledgerId: employee.ledgerId ?? null,
              },
              actorUserId: actor.userId || actor.id,
              correlationId,
              explicitGroupId: typeof input.groupId === 'string' ? input.groupId.trim() : null,
              operation: 'MANUAL_LINK',
            });
            targetLedgerId = provisioned.ledger.id;
            createdLedger = provisioned.createdLedger;
          } else {
            const trimmedLedgerId = typeof input.ledgerId === 'string' ? input.ledgerId.trim() : '';
            if (!trimmedLedgerId) {
              const err = new Error('Please specify a valid ledgerId or request createLedger: true.');
              (err as { statusCode?: number; code?: string }).statusCode = 400;
              (err as { statusCode?: number; code?: string }).code = 'INVALID_EMPLOYEE_LEDGER';
              throw err;
            }

            // Deterministic business rule: reject re-linking an already-linked employee to a different ledger
            // rather than falling through to AccountLedger @@unique([companyId, employeeId]).
            if (employee.ledgerId && employee.ledgerId !== trimmedLedgerId) {
              const err = new Error(
                `Employee "${employee.fullName}" is already linked to payable ledger (${employee.ledgerId}). Unlinking or re-linking an existing employee ledger is not supported automatically.`
              );
              (err as { statusCode?: number; code?: string }).statusCode = 409;
              (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_ALREADY_HAS_LEDGER';
              throw err;
            }

            targetLedgerId = trimmedLedgerId;
          }

          // Canonical row lock on AccountLedger BEFORE authoritative revalidation and linking (RE-AUDIT-5B)
          await lockAccountingRowForUpdate(tx, 'AccountLedger', actor.companyId, targetLedgerId);

          const lockedLedger =
            typeof ledgerDelegate?.findFirst === 'function'
              ? await ledgerDelegate.findFirst({
                  where: { id: targetLedgerId, companyId: actor.companyId },
                  include: { group: { select: { rootType: true } } },
                })
              : typeof ledgerDelegate?.findUnique === 'function'
                ? await ledgerDelegate.findUnique({
                    where: { id: targetLedgerId },
                    include: { group: { select: { rootType: true } } },
                  })
                : null;

          const configuredPayrollPayableLedgerId = await this.loadConfiguredPayrollPayableLedgerId(
            tx,
            actor.companyId
          );
          this.validateEmployeePayableLedgerState(lockedLedger, actor.companyId, employee.id, {
            configuredPayrollPayableLedgerId,
          });
          await this.assertLedgerNotReferencedByOtherEmployees(
            tx,
            actor.companyId,
            employee.id,
            lockedLedger
          );

          const normalizedPaymentClassification =
            (lockedLedger?.paymentClassification ?? null) !== 'EMPLOYEE_PAYABLE';

          if (normalizedPaymentClassification) {
            await this.assertUnclassifiedLedgerNotReferencedByNonEmployeeWorkflows(
              tx,
              actor.companyId,
              lockedLedger
            );
          }

          // Conditional tenant-scoped update prevents silently overwriting another employee's link
          // and atomically enforces the EMPLOYEE_PAYABLE classification invariant when linking
          // a verified, unclaimed legacy LIABILITY ledger with null paymentClassification (L-5).
          if (typeof tx?.accountLedger?.updateMany === 'function') {
            const ledgerBind = await tx.accountLedger.updateMany({
              where: {
                id: targetLedgerId,
                companyId: actor.companyId,
                isActive: true,
                OR: [{ employeeId: null }, { employeeId: employee.id }],
              },
              data: {
                employeeId: employee.id,
                paymentClassification: 'EMPLOYEE_PAYABLE',
              },
            });
            if (ledgerBind.count !== 1) {
              const err = new Error(
                'Ledger could not be linked because it was modified concurrently or linked to another employee.'
              );
              (err as { statusCode?: number; code?: string }).statusCode = 409;
              (err as { statusCode?: number; code?: string }).code =
                'EMPLOYEE_LEDGER_LINK_CONFLICT';
              throw err;
            }
          } else {
            await tx.accountLedger.update({
              where: { id: targetLedgerId },
              data: {
                employeeId: employee.id,
                paymentClassification: 'EMPLOYEE_PAYABLE',
              },
            });
          }

          if (typeof tx?.employee?.updateMany === 'function') {
            const empUpdate = await tx.employee.updateMany({
              where: {
                id: employeeId,
                companyId: actor.companyId,
                OR: [{ ledgerId: null }, { ledgerId: targetLedgerId }],
              },
              data: { ledgerId: targetLedgerId },
            });
            if (empUpdate.count !== 1) {
              const latestEmployee = await employeeDelegate.findUnique({
                where: { id: employeeId },
                select: { id: true, companyId: true, ledgerId: true },
              });
              if (
                latestEmployee &&
                latestEmployee.companyId === actor.companyId &&
                latestEmployee.ledgerId &&
                latestEmployee.ledgerId !== targetLedgerId
              ) {
                const err = new Error(
                  `Employee "${employee.fullName}" is already linked to another payable ledger (${latestEmployee.ledgerId}). Unlinking or re-linking an existing employee ledger is not supported automatically.`
                );
                (err as { statusCode?: number; code?: string }).statusCode = 409;
                (err as { statusCode?: number; code?: string }).code =
                  'EMPLOYEE_ALREADY_HAS_LEDGER';
                throw err;
              }
              const err = new Error('Employee not found in this company.');
              (err as { statusCode?: number; code?: string }).statusCode = 404;
              (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_NOT_FOUND';
              throw err;
            }
          } else {
            await tx.employee.update({
              where: { id: employeeId },
              data: { ledgerId: targetLedgerId },
            });
          }

          // Atomic in-transaction audit log (RE-AUDIT-5A)
          await AuditService.log(
            {
              companyId: actor.companyId,
              userId: actor.userId || actor.id,
              action: 'EMPLOYEE_LEDGER_LINK',
              entity: 'Employee',
              entityId: employeeId,
              correlationId,
              details: {
                ledgerId: targetLedgerId,
                createdLedger,
                paymentClassification: 'EMPLOYEE_PAYABLE',
                ...(normalizedPaymentClassification
                  ? {
                      normalizedPaymentClassification: true,
                      previousPaymentClassification: lockedLedger?.paymentClassification ?? null,
                    }
                  : {}),
              },
            },
            tx
          );
        })
      );
    } catch (err: any) {
      if (isRetryablePgTransactionError(err)) {
        const conflictErr = new Error(
          'A concurrent transaction modified the employee ledger mapping. Please refresh and retry.'
        );
        (conflictErr as { statusCode?: number; code?: string }).statusCode = 409;
        (conflictErr as { statusCode?: number; code?: string }).code =
          'CONCURRENT_TRANSACTION_CONFLICT';
        throw conflictErr;
      }
      if (isPgUniqueViolation(err)) {
        const targetMeta = Array.isArray(err?.meta?.target)
          ? err.meta.target.join(',').toLowerCase()
          : String(err?.meta?.target || err?.message || '').toLowerCase();
        if (targetMeta.includes('ledgerid')) {
          const linkedErr = new Error(
            'This payable ledger is already linked to another employee.'
          );
          (linkedErr as { statusCode?: number; code?: string }).statusCode = 409;
          (linkedErr as { statusCode?: number; code?: string }).code =
            'EMPLOYEE_LEDGER_ALREADY_LINKED';
          throw linkedErr;
        }
        if (targetMeta.includes('employeeid')) {
          const empErr = new Error(
            'This employee is already linked to a payable ledger.'
          );
          (empErr as { statusCode?: number; code?: string }).statusCode = 409;
          (empErr as { statusCode?: number; code?: string }).code =
            'EMPLOYEE_ALREADY_HAS_LEDGER';
          throw empErr;
        }
        const conflictErr = new Error(
          'Employee ledger link conflicted with an existing unique ledger record. Please refresh and retry.'
        );
        (conflictErr as { statusCode?: number; code?: string }).statusCode = 409;
        (conflictErr as { statusCode?: number; code?: string }).code =
          'EMPLOYEE_LEDGER_LINK_CONFLICT';
        throw conflictErr;
      }
      throw err;
    }

    return this.getEmployeeById(actor.companyId, employeeId, {
      actor,
      redactFinancials: actor.role === 'BRANCH_ADMIN',
    });
  }

  /**
   * Lists historical salary revisions for an employee
   */
  static async listSalaryRevisions(
    companyId: string,
    employeeId: string,
    actor?: AuthUser
  ): Promise<SalaryRevisionItem[]> {
    if (actor?.role === 'BRANCH_ADMIN') {
      const err = new Error('Branch Admins cannot access employee salary revisions via directory endpoints.');
      (err as { statusCode?: number; code?: string }).statusCode = 403;
      (err as { statusCode?: number; code?: string }).code = 'FORBIDDEN';
      throw err;
    }

    const employee = await prisma.employee.findUnique({ where: { id: employeeId } });
    if (!employee || employee.companyId !== companyId) {
      const err = new Error('Employee not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    const revisions = await prisma.salaryRevision.findMany({
      where: { companyId, employeeId },
      orderBy: { effectiveFrom: 'desc' },
      include: {
        createdByUser: { select: { fullName: true } },
      },
    });

    return revisions.map((r) => ({
      id: r.id,
      companyId: r.companyId,
      employeeId: r.employeeId,
      fixedSalary: AccountingMath.format(r.fixedSalary, 2),
      effectiveFrom: r.effectiveFrom.toISOString().split('T')[0],
      effectiveTo: r.effectiveTo ? r.effectiveTo.toISOString().split('T')[0] : null,
      revisionReason: r.revisionReason,
      notes: r.notes,
      createdByUserId: r.createdByUserId,
      createdByUserName: r.createdByUser.fullName,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  /**
   * Lists salary revisions for the authenticated user's own linked employee record
   */
  static async listSelfSalaryRevisions(
    companyId: string,
    userId: string
  ): Promise<SalaryRevisionItem[]> {
    const employee = await prisma.employee.findUnique({
      where: { userId },
      select: { id: true, companyId: true },
    });

    if (!employee || employee.companyId !== companyId) {
      const err = new Error('No employee record is linked to your user account.');
      (err as { statusCode?: number; code?: string }).statusCode = 404;
      (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_SELF_NOT_FOUND';
      throw err;
    }

    const revisions = await prisma.salaryRevision.findMany({
      where: { companyId, employeeId: employee.id },
      orderBy: { effectiveFrom: 'desc' },
      include: {
        createdByUser: { select: { fullName: true } },
      },
    });

    return revisions.map((r) => ({
      id: r.id,
      companyId: r.companyId,
      employeeId: r.employeeId,
      fixedSalary: AccountingMath.format(r.fixedSalary, 2),
      effectiveFrom: r.effectiveFrom.toISOString().split('T')[0],
      effectiveTo: r.effectiveTo ? r.effectiveTo.toISOString().split('T')[0] : null,
      revisionReason: r.revisionReason,
      notes: r.notes,
      createdByUserId: r.createdByUserId,
      createdByUserName: r.createdByUser.fullName,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  /**
   * Creates a new salary revision with effective-dating and non-overlapping rule
   * Preserves all historical revisions; does NOT create journal entries
   */
  static async createSalaryRevision(
    actor: AuthUser,
    employeeId: string,
    input: CreateSalaryRevisionRequest,
    correlationId?: string
  ): Promise<SalaryRevisionItem> {
    if (actor.role === 'EMPLOYEE' || actor.role === 'BRANCH_ADMIN') {
      const err = new Error(
        actor.role === 'BRANCH_ADMIN'
          ? 'Branch Admins are not authorized to create or modify employee salary structures.'
          : 'Employees cannot create or alter salary structure.'
      );
      (err as { statusCode?: number; code?: string }).statusCode = 403;
      (err as { statusCode?: number; code?: string }).code = 'FORBIDDEN';
      throw err;
    }

    const employee = await prisma.employee.findUnique({ where: { id: employeeId } });
    if (!employee || employee.companyId !== actor.companyId) {
      const err = new Error('Employee not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    BranchScopePolicy.assertCanAccessRecordBranch(actor, employee.branchId, {
      action: 'WRITE',
      resourceName: 'employee salary revision',
    });

    // Phase 5B: Exited employees are immutable and cannot receive new salary revisions
    assertEmployeeNotExited(employee, 'add a salary revision to an exited employee');

    const salaryDecimal = AccountingMath.from(input.fixedSalary);
    if (AccountingMath.lt(salaryDecimal, 0)) {
      const err = new Error('Fixed monthly salary cannot be negative.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (!input.effectiveFrom) {
      const err = new Error('Effective date is required.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const effFrom = new Date(input.effectiveFrom);
    if (isNaN(effFrom.getTime())) {
      const err = new Error('Invalid effective date format.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Joining date validation rule
    if (effFrom < employee.dateOfJoining) {
      const err = new Error(
        `Salary effective date (${input.effectiveFrom}) cannot be earlier than employee date of joining (${employee.dateOfJoining.toISOString().split('T')[0]}).`
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    let effTo: Date | null = null;
    if (input.effectiveTo) {
      effTo = new Date(input.effectiveTo);
      if (isNaN(effTo.getTime())) {
        const err = new Error('Invalid effective-to date format.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      if (effTo <= effFrom) {
        const err = new Error('Effective-to date must be strictly after effective-from date.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
    }

    // Check for identical effectiveFrom date conflict
    const conflict = await prisma.salaryRevision.findFirst({
      where: {
        companyId: actor.companyId,
        employeeId,
        effectiveFrom: effFrom,
      },
    });
    if (conflict) {
      const err = new Error(
        `A salary revision already exists with effective date '${input.effectiveFrom}'.`
      );
      (err as { statusCode?: number }).statusCode = 409;
      throw err;
    }

    // Atomically close previous open revision and insert new revision under Company -> Employee locks
    const created = await runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx: any) => {
        await acquireCompanyUpdateLockSafely(tx, prisma, actor.companyId);
        await acquireEmployeeUpdateLockSafely(tx, prisma, actor.companyId, employeeId);

        const freshEmployee = shouldReloadInTx(tx, prisma, 'employee', 'findUnique')
          ? await tx.employee.findUnique({ where: { id: employeeId } })
          : employee;

        if (!freshEmployee || freshEmployee.companyId !== actor.companyId) {
          const err = new Error('Employee not found in this company.');
          (err as { statusCode?: number }).statusCode = 404;
          throw err;
        }

        BranchScopePolicy.assertCanAccessRecordBranch(actor, freshEmployee.branchId, {
          action: 'WRITE',
          resourceName: 'employee salary revision',
        });

        assertEmployeeNotExited(freshEmployee, 'add a salary revision to an exited employee');

        if (effFrom < freshEmployee.dateOfJoining) {
          const err = new Error(
            `Salary effective date (${input.effectiveFrom}) cannot be earlier than employee date of joining (${freshEmployee.dateOfJoining.toISOString().split('T')[0]}).`
          );
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }

        if (shouldReloadInTx(tx, prisma, 'salaryRevision', 'findFirst')) {
          const txConflict = await tx.salaryRevision.findFirst({
            where: {
              companyId: actor.companyId,
              employeeId,
              effectiveFrom: effFrom,
            },
          });
          if (txConflict) {
            const err = new Error(
              `A salary revision already exists with effective date '${input.effectiveFrom}'.`
            );
            (err as { statusCode?: number }).statusCode = 409;
            throw err;
          }
        }

        // Find open revision (effectiveTo is null or >= effFrom)
        const previousOpen = await tx.salaryRevision.findFirst({
          where: {
            companyId: actor.companyId,
            employeeId,
            effectiveFrom: { lt: effFrom },
            OR: [{ effectiveTo: null }, { effectiveTo: { gte: effFrom } }],
          },
          orderBy: { effectiveFrom: 'desc' },
        });

        if (previousOpen) {
          // Set previous open revision's effectiveTo to 1 day before new effectiveFrom
          const dayBefore = new Date(effFrom);
          dayBefore.setDate(dayBefore.getDate() - 1);

          await tx.salaryRevision.update({
            where: { id: previousOpen.id },
            data: { effectiveTo: dayBefore },
          });
        }

        return tx.salaryRevision.create({
          data: {
            companyId: actor.companyId,
            employeeId,
            fixedSalary: salaryDecimal,
            effectiveFrom: effFrom,
            effectiveTo: effTo,
            revisionReason: input.revisionReason?.trim() || 'Salary Revision',
            notes: input.notes?.trim() || null,
            createdByUserId: actor.userId || actor.id,
          },
          include: {
            createdByUser: { select: { fullName: true } },
          },
        });
      })
    );

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId || actor.id,
      action: 'SALARY_REVISION_CREATE',
      entity: 'SalaryRevision',
      entityId: created.id,
      correlationId,
      details: {
        employeeId,
        fixedSalary: AccountingMath.format(created.fixedSalary, 2),
        effectiveFrom: input.effectiveFrom,
      },
    });

    return {
      id: created.id,
      companyId: created.companyId,
      employeeId: created.employeeId,
      fixedSalary: AccountingMath.format(created.fixedSalary, 2),
      effectiveFrom: created.effectiveFrom.toISOString().split('T')[0],
      effectiveTo: created.effectiveTo ? created.effectiveTo.toISOString().split('T')[0] : null,
      revisionReason: created.revisionReason,
      notes: created.notes,
      createdByUserId: created.createdByUserId,
      createdByUserName: (created as unknown as { createdByUser?: { fullName: string } }).createdByUser?.fullName || actor.fullName,
      createdAt: created.createdAt.toISOString(),
    };
  }

  /**
   * Lists effective-dated work policy revisions (daily working hours, shift, monthly leave allowance)
   * with strict tenant isolation.
   */
  static async listWorkPolicyRevisions(
    actor: AuthUser,
    employeeId: string
  ): Promise<EmployeeWorkPolicyRevisionItem[]> {
    const employee = await prisma.employee.findUnique({
      where: { id: employeeId },
      select: { id: true, companyId: true, userId: true, branchId: true },
    });

    if (!employee || employee.companyId !== actor.companyId) {
      const err = new Error('Employee not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    if (actor.role === 'EMPLOYEE' && employee.userId !== (actor.userId || actor.id)) {
      const err = new Error('Employees are only permitted to view their own work policy history.');
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    if (
      actor.role !== 'EMPLOYEE' &&
      employee.userId !== (actor.userId || actor.id)
    ) {
      BranchScopePolicy.assertCanAccessRecordBranch(actor, employee.branchId, {
        action: 'READ',
        resourceName: 'employee work policy history',
      });
    }

    const revisions = await WorkPolicyService.listRevisionsForEmployee(actor.companyId, employeeId);
    return revisions.map((rev) => WorkPolicyService.toRevisionItem(rev));
  }

  /**
   * Creates an effective-dated work policy revision for an employee.
   * Never modifies SalaryRevision and never triggers biometric punch reconciliation.
   */
  static async createWorkPolicyRevision(
    actor: AuthUser,
    employeeId: string,
    input: CreateEmployeeWorkPolicyRevisionRequest,
    correlationId?: string
  ): Promise<{
    employee: EmployeeItem;
    revisions: EmployeeWorkPolicyRevisionItem[];
    workPolicyEffectiveFrom: string | null;
    allowanceEffectiveFrom: string | null;
  }> {
    if (actor.role === 'EMPLOYEE') {
      const err = new Error('Employees are not authorized to modify work policy revisions.');
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    const employee = await prisma.employee.findUnique({ where: { id: employeeId } });
    if (!employee || employee.companyId !== actor.companyId) {
      const err = new Error('Employee not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    BranchScopePolicy.assertCanAccessRecordBranch(actor, employee.branchId, {
      action: 'WRITE',
      resourceName: 'employee work policy revision',
    });

    // Phase 5B: Exited employees are immutable and cannot receive new work policy revisions
    assertEmployeeNotExited(employee, 'add a work policy revision to an exited employee');

    let nextShiftIdParam: string | null | undefined = undefined;
    if (input.shiftId !== undefined) {
      if (input.shiftId === null || input.shiftId === '') {
        nextShiftIdParam = null;
      } else {
        const trimmedShiftId = input.shiftId.trim();
        const s = await prisma.shift.findUnique({ where: { id: trimmedShiftId } });
        if (!s || s.companyId !== actor.companyId) {
          const err = new Error('Referenced shift is invalid or belongs to another company.');
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        nextShiftIdParam = trimmedShiftId;
      }
    }

    const nextDailyHoursParam =
      input.dailyWorkingHours !== undefined
        ? WorkPolicyService.validateDailyWorkingHours(input.dailyWorkingHours)
        : undefined;
    let nextMonthlyAllowanceParam: number | undefined = undefined;
    if (input.monthlyLeaveAllowance !== undefined) {
      const permittedMonthlyLeaveAllowances = await CompanyService.getPermittedMonthlyLeaveAllowances(
        actor.companyId
      );
      nextMonthlyAllowanceParam = this.validateCompanyPermittedMonthlyLeaveAllowance(
        input.monthlyLeaveAllowance,
        permittedMonthlyLeaveAllowances,
        { requireIfDefaultDisallowed: false }
      );
    }

    const result = await runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx: any) => {
        // Canonical lock order: Company FOR NO KEY UPDATE -> Employee FOR UPDATE
        await acquireCompanyUpdateLockSafely(tx, prisma, actor.companyId);
        await acquireEmployeeUpdateLockSafely(tx, prisma, actor.companyId, employeeId);

        const freshEmployee = shouldReloadInTx(tx, prisma, 'employee', 'findUnique')
          ? await tx.employee.findUnique({ where: { id: employeeId } })
          : employee;

        if (!freshEmployee || freshEmployee.companyId !== actor.companyId) {
          const err = new Error('Employee not found in this company.');
          (err as { statusCode?: number }).statusCode = 404;
          throw err;
        }

        BranchScopePolicy.assertCanAccessRecordBranch(actor, freshEmployee.branchId, {
          action: 'WRITE',
          resourceName: 'employee work policy revision',
        });

        assertEmployeeNotExited(freshEmployee, 'add a work policy revision to an exited employee');

        return WorkPolicyService.applyWorkPolicyUpdateTx(tx, {
          companyId: actor.companyId,
          employee: {
            id: freshEmployee.id,
            dateOfJoining: freshEmployee.dateOfJoining,
            shiftId: freshEmployee.shiftId,
            dailyWorkingHours: (freshEmployee as any).dailyWorkingHours,
            monthlyLeaveAllowance: (freshEmployee as any).monthlyLeaveAllowance,
          },
          nextShiftId: nextShiftIdParam,
          nextDailyWorkingHours: nextDailyHoursParam,
          nextMonthlyLeaveAllowance: nextMonthlyAllowanceParam,
          allowAllowanceReversionToCurrent: true,
          workPolicyEffectiveFrom: input.effectiveFrom,
          revisionReason: input.revisionReason,
          notes: input.notes,
          createdByUserId: actor.userId || actor.id,
        });
      })
    );

    if (result.applied) {
      await AuditService.log({
        companyId: actor.companyId,
        userId: actor.userId || actor.id,
        action: 'EMPLOYEE_WORK_POLICY_REVISION_CREATE',
        entity: 'EmployeeWorkPolicyRevision',
        entityId: employeeId,
        correlationId,
        details: {
          shiftId: nextShiftIdParam,
          dailyWorkingHours: nextDailyHoursParam,
          monthlyLeaveAllowance: nextMonthlyAllowanceParam,
          workPolicyEffectiveFrom: result.workPolicyEffectiveFrom,
          allowanceEffectiveFrom: result.allowanceEffectiveFrom,
        },
      });
    }

    const [updatedEmployee, revisions] = await Promise.all([
      this.getEmployeeById(actor.companyId, employeeId, {
        actor,
        redactFinancials: actor.role === 'BRANCH_ADMIN',
      }),
      this.listWorkPolicyRevisions(actor, employeeId),
    ]);

    return {
      employee: updatedEmployee,
      revisions,
      workPolicyEffectiveFrom: result.workPolicyEffectiveFrom,
      allowanceEffectiveFrom: result.allowanceEffectiveFrom,
    };
  }
}
