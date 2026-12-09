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
} from '../../shared/types.js';
import { AccountingMath, Decimal } from '../accounting/decimal-math.js';
import { AuditService } from './audit.service.js';
import { BiometricMappingService } from './biometric-mapping.service.js';
import { CompanyService } from './company.service.js';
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
  executeInPgSavepoint,
  isPgUniqueViolation,
  isRetryablePgTransactionError,
  lockAccountingRowForUpdate,
  runWithPgTransactionRetry,
} from '../db/tx-safety.js';

const VALID_EMPLOYEE_STATUSES: EmployeeStatus[] = ['ACTIVE', 'INACTIVE', 'EXITED'];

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
    todayStr: string
  ): EmployeeItem {
    const resolvedPolicy = WorkPolicyService.resolvePolicyForDate({
      date: todayStr,
      employee: e,
      revisions: policyRevisions,
    });
    const effectiveShift = resolvedPolicy.shift || null;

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
      employmentType: e.employmentType,
      status: e.status,
      notes: e.notes,
      biometricDeviceId: e.biometricDeviceId,
      biometricMappings: biometricMappings || [],
      userId: e.userId,
      userEmail: e.user?.email || null,
      userActive: e.user?.isActive ?? false,
      ledgerId: e.ledgerId,
      ledgerCode: e.ledger?.code || null,
      ledgerName: e.ledger?.name || null,
      currentSalary: e.salaryRevisions?.[0]
        ? AccountingMath.format(e.salaryRevisions[0].fixedSalary, 2)
        : null,
      salaryRevisionsCount: e._count?.salaryRevisions ?? 0,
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
      status?: EmployeeStatus;
      search?: string;
      fromJoiningDate?: string;
      toJoiningDate?: string;
    },
    pagination?: {
      page?: number;
      limit?: number;
    }
  ): Promise<{ items: EmployeeItem[]; total: number; page: number; limit: number }> {
    const page = Math.max(1, pagination?.page || 1);
    const limit = Math.min(100, Math.max(1, pagination?.limit || 20));
    const skip = (page - 1) * limit;

    const where: {
      companyId: string;
      departmentId?: string;
      designationId?: string;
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
      this.mapEmployeeToItem(e, mappingsMap.get(e.id) || [], policyRevsMap.get(e.id) || [], todayStr)
    );

    return { items, total, page, limit };
  }

  /**
   * Gets single employee by ID
   */
  static async getEmployeeById(companyId: string, id: string): Promise<EmployeeItem> {
    const timezone = await WorkPolicyService.resolveCompanyTimezone(companyId);
    const todayStr = getLocalCalendarDateStr(timezone);
    const todayDate = parseUtcDateOnly(todayStr);

    const e = await prisma.employee.findUnique({
      where: { id },
      include: {
        department: { select: { name: true } },
        designation: { select: { name: true } },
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
      const err = new Error('Employee record not found in this company.');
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

    // Validate initial status if provided (default ACTIVE)
    const initialStatus: EmployeeStatus = input.status || 'ACTIVE';
    if (!VALID_EMPLOYEE_STATUSES.includes(initialStatus)) {
      const err = new Error(`Invalid employee status '${input.status}'. Must be ACTIVE, INACTIVE, or EXITED.`);
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Single database transaction
    const created = await prisma.$transaction(async (tx) => {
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

      return emp;
    });

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId || actor.id,
      action: 'EMPLOYEE_CREATE',
      entity: 'Employee',
      entityId: created.id,
      correlationId,
      details: {
        employeeCode: created.employeeCode,
        fullName: created.fullName,
        status: created.status,
        hasInitialSalary: !!initialSalaryDecimal,
        biometricMappingsCount: Array.isArray(input.biometricMappings) ? input.biometricMappings.length : 0,
      },
    });

    const employeeItem = await this.getEmployeeById(actor.companyId, created.id);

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

    const isDeactivationTransition =
      input.status !== undefined &&
      input.status !== existing.status &&
      (input.status === 'INACTIVE' || input.status === 'EXITED');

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

    if (input.employmentType !== undefined) {
      updateData.employmentType = input.employmentType;
    }

    if (input.status !== undefined) {
      if (!VALID_EMPLOYEE_STATUSES.includes(input.status)) {
        const err = new Error(`Invalid employee status '${input.status}'. Must be ACTIVE, INACTIVE, or EXITED.`);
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

    if (input.biometricMappings !== undefined || hasPolicyInput) {
      await prisma.$transaction(async (tx) => {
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
              id: existing.id,
              dateOfJoining: updateData.dateOfJoining || existing.dateOfJoining,
              shiftId: existing.shiftId,
              dailyWorkingHours: (existing as any).dailyWorkingHours,
              monthlyLeaveAllowance: (existing as any).monthlyLeaveAllowance,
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
      });
    } else if (Object.keys(updateData).length > 0) {
      await prisma.employee.update({
        where: { id },
        data: updateData,
      });
    }

    const statusChanged = input.status !== undefined && input.status !== existing.status;
    const actionName = statusChanged && input.status === 'ACTIVE'
      ? 'EMPLOYEE_ACTIVATE'
      : statusChanged && (input.status === 'INACTIVE' || input.status === 'EXITED')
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

    const updatedEmployee = await this.getEmployeeById(actor.companyId, id);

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

    const employee = await this.getEmployeeById(actor.companyId, id);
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

    const passwordHash = await bcrypt.hash(input.password, 12);

    await prisma.$transaction(async (tx) => {
      const newUser = await tx.user.create({
        data: {
          companyId: actor.companyId,
          email: trimmedEmail,
          fullName: employee.fullName,
          passwordHash,
          role: targetRole,
          isActive: true,
        },
      });

      await tx.employee.update({
        where: { id: employeeId },
        data: { userId: newUser.id },
      });
    });

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId || actor.id,
      action: 'EMPLOYEE_LOGIN_CREATE',
      entity: 'Employee',
      entityId: employeeId,
      correlationId,
      details: { email: trimmedEmail, role: targetRole },
    });

    return this.getEmployeeById(actor.companyId, employeeId);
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

    if (!employee.userId || !employee.user) {
      const err = new Error('This employee does not have a linked user account.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    await prisma.user.update({
      where: { id: employee.userId },
      data: {
        isActive,
        tokenVersion: { increment: 1 },
      },
    });

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId || actor.id,
      action: isActive ? 'EMPLOYEE_LOGIN_ACTIVATE' : 'EMPLOYEE_LOGIN_DEACTIVATE',
      entity: 'Employee',
      entityId: employeeId,
      correlationId,
      details: { userId: employee.userId, isActive },
    });

    return this.getEmployeeById(actor.companyId, employeeId);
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
    const employeePayrollGroupPattern =
      /\b(?:employee(?:s)?|payroll|staff|salar(?:y|ies)|wages?)\b/i;
    const excludedLiabilityGroupPattern =
      /\b(?:tax(?:es)?|gst|vat|tds|tcs|igst|cgst|sgst|statutory|loan(?:s)?|borrowing(?:s)?|mortgage|deferred|unearned|deposit(?:s)?|customer)\b/i;

    const sortedValid = (candidates || [])
      .filter(
        (g) =>
          g &&
          g.rootType === 'LIABILITY' &&
          (g.companyId === undefined || g.companyId === companyId)
      )
      .sort((a, b) => {
        const codeCmp = String(a.code || '').localeCompare(String(b.code || ''));
        if (codeCmp !== 0) return codeCmp;
        return String(a.name || '').localeCompare(String(b.name || ''));
      });

    const matched = sortedValid.find((g) => {
      const name = typeof g.name === 'string' ? g.name.trim() : '';
      return employeePayrollGroupPattern.test(name) && !excludedLiabilityGroupPattern.test(name);
    });

    return matched || null;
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
   * Links or creates an accounting ledger for an employee atomically inside a single transaction.
   * Enforces 1-to-1 company-scoped employee-ledger relationship under AccountLedger FOR UPDATE
   * locking, deterministic Employee/Payroll LIABILITY group selection, shared control ledger
   * protection, savepoint-safe P2002 recovery, conditional update guards, and in-transaction
   * AuditService logging (NEW-10 & RE-AUDIT-5).
   * CRITICAL: Does NOT create journal entries, never mutates existing ledger groupId or
   * classification, and never silently unlinks an employee's already-linked ledger.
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
          const groupDelegate =
            typeof tx?.accountGroup?.findMany === 'function' ||
            typeof tx?.accountGroup?.findUnique === 'function' ||
            typeof tx?.accountGroup?.findFirst === 'function'
              ? tx.accountGroup
              : prisma.accountGroup;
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

          let targetLedgerId: string;
          let createdLedger = false;

          if (input.createLedger) {
            // Deterministic business rule: an already-linked employee cannot be silently
            // re-linked or assigned a second subledger without an explicit unlink workflow.
            if (employee.ledgerId) {
              const err = new Error(
                `Employee "${employee.fullName}" already has a linked payable ledger (${employee.ledgerId}). Unlinking or re-linking an existing employee ledger is not supported automatically.`
              );
              (err as { statusCode?: number; code?: string }).statusCode = 409;
              (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_ALREADY_HAS_LEDGER';
              throw err;
            }

            const requestedGroupId =
              typeof input.groupId === 'string' ? input.groupId.trim() : '';
            let resolvedGroup: {
              id: string;
              companyId: string;
              code: string;
              name: string;
              rootType: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'INCOME' | 'EXPENSE';
            } | null = null;

            if (requestedGroupId) {
              const group =
                typeof groupDelegate?.findUnique === 'function'
                  ? await groupDelegate.findUnique({
                      where: { id: requestedGroupId },
                    })
                  : typeof groupDelegate?.findFirst === 'function'
                    ? await groupDelegate.findFirst({
                        where: { id: requestedGroupId, companyId: actor.companyId },
                      })
                    : null;

              if (!group || group.companyId !== actor.companyId) {
                const err = new Error('Target account group not found in this company.');
                (err as { statusCode?: number; code?: string }).statusCode = 400;
                (err as { statusCode?: number; code?: string }).code =
                  'INVALID_EMPLOYEE_LEDGER_GROUP';
                throw err;
              }
              if (group.rootType !== 'LIABILITY') {
                const err = new Error(
                  `Employee payable ledger must belong to a LIABILITY account group (found ${group.rootType}).`
                );
                (err as { statusCode?: number; code?: string }).statusCode = 400;
                (err as { statusCode?: number; code?: string }).code =
                  'INVALID_EMPLOYEE_LEDGER_GROUP';
                throw err;
              }
              resolvedGroup = group;
            } else {
              // Deterministic Employee/Payroll LIABILITY group lookup (RE-AUDIT-5D)
              let candidateGroups: any[] = [];
              if (typeof groupDelegate?.findMany === 'function') {
                const rows = await groupDelegate.findMany({
                  where: {
                    companyId: actor.companyId,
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
                    companyId: actor.companyId,
                    rootType: 'LIABILITY',
                  },
                });
                if (single) {
                  candidateGroups = [single];
                }
              }

              resolvedGroup = this.selectDefaultEmployeeLiabilityGroup(
                candidateGroups,
                actor.companyId
              );
            }

            if (!resolvedGroup || resolvedGroup.rootType !== 'LIABILITY') {
              const err = new Error(
                'Missing accounting configuration: No Employee/Payroll LIABILITY Account Group was found. Please create an Employee/Payroll LIABILITY group (e.g. "Employees & Payroll") or explicitly specify a LIABILITY groupId.'
              );
              (err as { statusCode?: number; code?: string }).statusCode = 400;
              (err as { statusCode?: number; code?: string }).code = 'MISSING_LIABILITY_GROUP';
              throw err;
            }

            const ledgerName = `${employee.fullName} (${employee.employeeCode})`;
            const ledgerCode = `EMP-${employee.employeeCode}`;

            const duplicate =
              typeof ledgerDelegate?.findFirst === 'function'
                ? await ledgerDelegate.findFirst({
                    where: {
                      companyId: actor.companyId,
                      OR: [{ name: ledgerName }, { code: ledgerCode }],
                    },
                    include: { group: { select: { rootType: true } } },
                  })
                : null;

            if (duplicate) {
              this.validateEmployeePayableLedgerState(duplicate, actor.companyId, employee.id);
              targetLedgerId = duplicate.id;
            } else {
              const derivedNature = getDefaultAccountNature(resolvedGroup);
              const baseCurrency = await CompanyService.getBaseCurrency(
                actor.companyId,
                typeof tx?.company?.findUnique === 'function' ? tx : prisma
              );
              const createWork = () =>
                ledgerDelegate.create({
                  data: {
                    companyId: actor.companyId,
                    groupId: resolvedGroup!.id,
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
              const outcome = await executeInPgSavepoint<{ id: string }>(
                tx,
                'sp_employee_ledger_create',
                createWork
              );
              if (outcome.ok) {
                targetLedgerId = outcome.value.id;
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
                          companyId: actor.companyId,
                          OR: [{ name: ledgerName }, { code: ledgerCode }],
                        },
                        include: { group: { select: { rootType: true } } },
                      })
                    : null;
                if (!recovered) {
                  throw outcome.error;
                }
                targetLedgerId = recovered.id;
              }
            }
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

          // Conditional tenant-scoped update prevents silently overwriting another employee's link
          if (typeof tx?.accountLedger?.updateMany === 'function') {
            const ledgerBind = await tx.accountLedger.updateMany({
              where: {
                id: targetLedgerId,
                companyId: actor.companyId,
                isActive: true,
                OR: [{ employeeId: null }, { employeeId: employee.id }],
              },
              data: { employeeId: employee.id },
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
              data: { employeeId: employee.id },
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
              details: { ledgerId: targetLedgerId, createdLedger },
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

    return this.getEmployeeById(actor.companyId, employeeId);
  }

  /**
   * Lists historical salary revisions for an employee
   */
  static async listSalaryRevisions(
    companyId: string,
    employeeId: string
  ): Promise<SalaryRevisionItem[]> {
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
   * Creates a new salary revision with effective-dating and non-overlapping rule
   * Preserves all historical revisions; does NOT create journal entries
   */
  static async createSalaryRevision(
    actor: AuthUser,
    employeeId: string,
    input: CreateSalaryRevisionRequest,
    correlationId?: string
  ): Promise<SalaryRevisionItem> {
    const employee = await prisma.employee.findUnique({ where: { id: employeeId } });
    if (!employee || employee.companyId !== actor.companyId) {
      const err = new Error('Employee not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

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

    // Atomically close previous open revision and insert new revision
    const created = await prisma.$transaction(async (tx) => {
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
    });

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
      select: { id: true, companyId: true, userId: true },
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

    const result = await prisma.$transaction(async (tx) => {
      return WorkPolicyService.applyWorkPolicyUpdateTx(tx, {
        companyId: actor.companyId,
        employee: {
          id: employee.id,
          dateOfJoining: employee.dateOfJoining,
          shiftId: employee.shiftId,
          dailyWorkingHours: (employee as any).dailyWorkingHours,
          monthlyLeaveAllowance: (employee as any).monthlyLeaveAllowance,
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
    });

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
      this.getEmployeeById(actor.companyId, employeeId),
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
