import { NextFunction, Request, Response } from 'express';
import { EmployeeService } from '../services/employee.service.js';
import { EmployeeStatementService } from '../services/employee-statement.service.js';
import { BiometricMappingService } from '../services/biometric-mapping.service.js';
import { CompanyService } from '../services/company.service.js';
import { PermissionService } from '../services/permission.service.js';
import { DEFAULT_MONTHLY_LEAVE_ALLOWANCE } from '../services/work-policy.service.js';
import { isCanonicalUuid } from '../db/tx-safety.js';
import { AuthUser, EmployeeStatus } from '../../shared/types.js';
import { BranchScopePolicy } from '../security/branch-scope.policy.js';
import { createExitedEmployeeImmutableError } from '../security/exited-employee.policy.js';

const VALID_EMPLOYMENT_TYPES = ['FULL_TIME', 'PART_TIME', 'CONTRACT', 'INTERN'] as const;
const VALID_NON_EXITED_EMPLOYEE_STATUSES = ['ACTIVE', 'INACTIVE'] as const;
const VALID_ROLES = ['SUPER_ADMIN', 'ADMIN', 'BRANCH_ADMIN', 'VICE_ADMIN', 'EMPLOYEE'] as const;

function validationError(message: string): Error & { statusCode: number; code: string } {
  const err = new Error(message) as Error & { statusCode: number; code: string };
  err.statusCode = 400;
  err.code = 'VALIDATION_ERROR';
  return err;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseStrictCalendarDate(value: unknown, fieldName: string): string {
  if (typeof value !== 'string') {
    throw validationError(`Invalid '${fieldName}': expected calendar date string in YYYY-MM-DD format.`);
  }
  const trimmed = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) {
    throw validationError(`Invalid '${fieldName}': expected calendar date in YYYY-MM-DD format.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw validationError(`Invalid calendar date for '${fieldName}': '${trimmed}'.`);
  }
  return trimmed;
}

function validateOptionalString(value: unknown, fieldName: string): void {
  if (value === undefined || value === null) return;
  if (typeof value !== 'string') {
    throw validationError(`Field '${fieldName}' must be a string or null.`);
  }
}

function validateOptionalUuid(value: unknown, fieldName: string): void {
  if (value === undefined || value === null) return;
  if (typeof value !== 'string') {
    throw validationError(`Field '${fieldName}' must be a UUID string or null.`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw validationError(`Field '${fieldName}' cannot be empty; pass null or a valid canonical UUID.`);
  }
  if (!isCanonicalUuid(trimmed)) {
    throw validationError(`Invalid '${fieldName}': must be a valid canonical UUID.`);
  }
}

function validateDailyWorkingHoursField(value: unknown): void {
  if (value === undefined || value === null) return;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw validationError(`Field 'dailyWorkingHours' must be a finite number or null.`);
  }
  if (value <= 0 || value > 24) {
    throw validationError('Daily required working hours must be greater than 0 and at most 24 hours.');
  }
}

function validateMonthlyLeaveAllowanceField(
  value: unknown,
  permittedOptions: number[],
  options?: { requireIfDefaultDisallowed?: boolean }
): void {
  if (value === undefined) {
    if (
      options?.requireIfDefaultDisallowed &&
      !permittedOptions.includes(DEFAULT_MONTHLY_LEAVE_ALLOWANCE)
    ) {
      throw validationError(
        `Monthly leave allowance is required because the default (${DEFAULT_MONTHLY_LEAVE_ALLOWANCE} days) is not permitted by company policy. Select one of the company-permitted options: ${permittedOptions.join(', ')} days.`
      );
    }
    return;
  }
  if (value === null) {
    throw validationError(
      `Monthly leave allowance cannot be null. It must be one of the company-permitted options: ${permittedOptions.join(', ')} days.`
    );
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw validationError(
      `Field 'monthlyLeaveAllowance' must be a finite integer from the company-permitted options: ${permittedOptions.join(', ')} days.`
    );
  }
  if (!Number.isInteger(value) || !permittedOptions.includes(value)) {
    throw validationError(
      `Monthly leave allowance must be one of the company-permitted options: ${permittedOptions.join(', ')} days.`
    );
  }
}

function validateInitialSalaryField(value: unknown): void {
  if (value === undefined || value === null || value === '') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) {
      throw validationError('Initial salary must be a non-negative finite number.');
    }
    return;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+(\.\d+)?$/.test(trimmed)) {
      throw validationError('Initial salary must be a valid non-negative numeric value.');
    }
    return;
  }
  throw validationError('Initial salary must be a non-negative number or numeric string.');
}

function validateBiometricMappingsField(value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    throw validationError(`Field 'biometricMappings' must be an array.`);
  }
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (!isPlainObject(item)) {
      throw validationError(`Invalid biometric mapping at index ${i}: expected object.`);
    }
    if (typeof item.terminalId !== 'string' || !item.terminalId.trim()) {
      throw validationError(`Invalid biometric mapping at index ${i}: 'terminalId' must be a non-empty string.`);
    }
    if (typeof item.enrollmentId !== 'string' || !item.enrollmentId.trim()) {
      throw validationError(`Invalid biometric mapping at index ${i}: 'enrollmentId' must be a non-empty string.`);
    }
    if (item.isActive !== undefined && typeof item.isActive !== 'boolean') {
      throw validationError(`Invalid biometric mapping at index ${i}: 'isActive' must be a boolean.`);
    }
  }
}

function validateCreateEmployeePayload(body: unknown, permittedAllowances: number[]): void {
  if (!isPlainObject(body)) {
    throw validationError('Request body must be a JSON object.');
  }
  if (typeof body.employeeCode !== 'string' || !body.employeeCode.trim()) {
    throw validationError('Employee code is required and must be a non-empty string.');
  }
  if (typeof body.fullName !== 'string' || !body.fullName.trim()) {
    throw validationError('Employee full name is required and must be a non-empty string.');
  }

  const joiningStr = parseStrictCalendarDate(body.dateOfJoining, 'dateOfJoining');

  if (body.dateOfBirth !== undefined && body.dateOfBirth !== null && body.dateOfBirth !== '') {
    const birthStr = parseStrictCalendarDate(body.dateOfBirth, 'dateOfBirth');
    if (birthStr >= joiningStr) {
      throw validationError('Date of birth must be prior to date of joining.');
    }
  } else if (body.dateOfBirth !== undefined && body.dateOfBirth !== null && typeof body.dateOfBirth !== 'string') {
    throw validationError(`Field 'dateOfBirth' must be a calendar date string (YYYY-MM-DD) or null.`);
  }

  if (body.policyEffectiveFrom !== undefined) {
    if (body.policyEffectiveFrom === null || body.policyEffectiveFrom === '') {
      throw validationError(`Field 'policyEffectiveFrom' must be a valid calendar date string (YYYY-MM-DD).`);
    }
    const policyEffStr = parseStrictCalendarDate(body.policyEffectiveFrom, 'policyEffectiveFrom');
    if (policyEffStr < joiningStr) {
      throw validationError('Work policy effective date cannot be earlier than employee date of joining.');
    }
  }

  validateOptionalString(body.email, 'email');
  validateOptionalString(body.phone, 'phone');
  validateOptionalString(body.address, 'address');
  validateOptionalString(body.photoUrl, 'photoUrl');
  validateOptionalString(body.notes, 'notes');
  validateOptionalString(body.departmentId, 'departmentId');
  validateOptionalString(body.designationId, 'designationId');
  validateOptionalUuid(body.branchId, 'branchId');
  validateOptionalString(body.shiftId, 'shiftId');
  validateOptionalString(body.biometricDeviceId, 'biometricDeviceId');

  if (
    body.employmentType !== undefined &&
    (typeof body.employmentType !== 'string' ||
      !(VALID_EMPLOYMENT_TYPES as readonly string[]).includes(body.employmentType))
  ) {
    throw validationError(
      `Invalid 'employmentType': must be one of ${VALID_EMPLOYMENT_TYPES.join(', ')}.`
    );
  }

  if (body.status === 'EXITED') {
    throw createExitedEmployeeImmutableError(
      'Cannot directly create an employee with status EXITED. Use the authorized resignation workflow instead.'
    );
  }

  if (
    body.status !== undefined &&
    (typeof body.status !== 'string' ||
      !(VALID_NON_EXITED_EMPLOYEE_STATUSES as readonly string[]).includes(body.status))
  ) {
    throw validationError(
      `Invalid 'status': must be one of ${VALID_NON_EXITED_EMPLOYEE_STATUSES.join(', ')}.`
    );
  }

  validateInitialSalaryField(body.initialSalary);
  validateDailyWorkingHoursField(body.dailyWorkingHours);
  validateMonthlyLeaveAllowanceField(body.monthlyLeaveAllowance, permittedAllowances, {
    requireIfDefaultDisallowed: true,
  });
  validateBiometricMappingsField(body.biometricMappings);
}

function validateUpdateEmployeePayload(body: unknown, permittedAllowances: number[]): void {
  if (!isPlainObject(body)) {
    throw validationError('Request body must be a JSON object.');
  }

  if (body.employeeCode !== undefined && (typeof body.employeeCode !== 'string' || !body.employeeCode.trim())) {
    throw validationError('Employee code must be a non-empty string.');
  }
  if (body.fullName !== undefined && (typeof body.fullName !== 'string' || !body.fullName.trim())) {
    throw validationError('Employee full name must be a non-empty string.');
  }

  if (body.dateOfJoining !== undefined) {
    parseStrictCalendarDate(body.dateOfJoining, 'dateOfJoining');
  }
  if (body.dateOfBirth !== undefined && body.dateOfBirth !== null && body.dateOfBirth !== '') {
    parseStrictCalendarDate(body.dateOfBirth, 'dateOfBirth');
  } else if (body.dateOfBirth !== undefined && body.dateOfBirth !== null && typeof body.dateOfBirth !== 'string') {
    throw validationError(`Field 'dateOfBirth' must be a calendar date string (YYYY-MM-DD) or null.`);
  }

  if (body.policyEffectiveFrom !== undefined) {
    parseStrictCalendarDate(body.policyEffectiveFrom, 'policyEffectiveFrom');
  }

  validateOptionalString(body.email, 'email');
  validateOptionalString(body.phone, 'phone');
  validateOptionalString(body.address, 'address');
  validateOptionalString(body.photoUrl, 'photoUrl');
  validateOptionalString(body.notes, 'notes');
  validateOptionalString(body.departmentId, 'departmentId');
  validateOptionalString(body.designationId, 'designationId');
  validateOptionalUuid(body.branchId, 'branchId');
  validateOptionalString(body.shiftId, 'shiftId');
  validateOptionalString(body.biometricDeviceId, 'biometricDeviceId');
  validateOptionalString(body.policyRevisionReason, 'policyRevisionReason');
  validateOptionalString(body.policyRevisionNotes, 'policyRevisionNotes');

  if (
    body.employmentType !== undefined &&
    (typeof body.employmentType !== 'string' ||
      !(VALID_EMPLOYMENT_TYPES as readonly string[]).includes(body.employmentType))
  ) {
    throw validationError(
      `Invalid 'employmentType': must be one of ${VALID_EMPLOYMENT_TYPES.join(', ')}.`
    );
  }

  if (body.status === 'EXITED') {
    throw createExitedEmployeeImmutableError(
      'Cannot transition employee status directly to EXITED via update. Use the authorized resignation workflow (POST /api/employees/:id/resign).'
    );
  }

  if (
    body.status !== undefined &&
    (typeof body.status !== 'string' ||
      !(VALID_NON_EXITED_EMPLOYEE_STATUSES as readonly string[]).includes(body.status))
  ) {
    throw validationError(
      `Invalid 'status': must be one of ${VALID_NON_EXITED_EMPLOYEE_STATUSES.join(', ')}.`
    );
  }

  validateDailyWorkingHoursField(body.dailyWorkingHours);
  validateMonthlyLeaveAllowanceField(body.monthlyLeaveAllowance, permittedAllowances);
  validateBiometricMappingsField(body.biometricMappings);
}

function validateRehireEmployeePayload(body: unknown, permittedAllowances: number[]): void {
  if (!isPlainObject(body)) {
    throw validationError('Request body must be a JSON object.');
  }
  if (typeof body.employeeCode !== 'string' || !body.employeeCode.trim()) {
    throw validationError('New employee code is required and must be a non-empty string.');
  }

  const joiningStr = parseStrictCalendarDate(body.dateOfJoining, 'dateOfJoining');

  if (typeof body.branchId !== 'string' || !body.branchId.trim() || !isCanonicalUuid(body.branchId.trim())) {
    throw validationError("Field 'branchId' is required and must be a valid canonical UUID.");
  }

  if (typeof body.loginEmail !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.loginEmail.trim())) {
    throw validationError("Field 'loginEmail' is required and must be a valid email address.");
  }

  if (typeof body.loginPassword !== 'string' || body.loginPassword.length < 8) {
    throw validationError("Field 'loginPassword' is required and must be at least 8 characters long.");
  }

  if (
    body.loginRole !== undefined &&
    (typeof body.loginRole !== 'string' || !(VALID_ROLES as readonly string[]).includes(body.loginRole))
  ) {
    throw validationError(`Invalid 'loginRole': must be one of ${VALID_ROLES.join(', ')}.`);
  }

  if (body.fullName !== undefined && (typeof body.fullName !== 'string' || !body.fullName.trim())) {
    throw validationError('Employee full name must be a non-empty string when provided.');
  }

  if (body.dateOfBirth !== undefined && body.dateOfBirth !== null && body.dateOfBirth !== '') {
    const birthStr = parseStrictCalendarDate(body.dateOfBirth, 'dateOfBirth');
    if (birthStr >= joiningStr) {
      throw validationError('Date of birth must be prior to date of joining.');
    }
  } else if (body.dateOfBirth !== undefined && body.dateOfBirth !== null && typeof body.dateOfBirth !== 'string') {
    throw validationError(`Field 'dateOfBirth' must be a calendar date string (YYYY-MM-DD) or null.`);
  }

  if (body.policyEffectiveFrom !== undefined && body.policyEffectiveFrom !== '') {
    const policyEffStr = parseStrictCalendarDate(body.policyEffectiveFrom, 'policyEffectiveFrom');
    if (policyEffStr < joiningStr) {
      throw validationError('Work policy effective date cannot be earlier than employee date of joining.');
    }
  }

  validateOptionalString(body.email, 'email');
  validateOptionalString(body.phone, 'phone');
  validateOptionalString(body.address, 'address');
  validateOptionalString(body.photoUrl, 'photoUrl');
  validateOptionalString(body.notes, 'notes');
  validateOptionalString(body.rehireReason, 'rehireReason');
  validateOptionalString(body.departmentId, 'departmentId');
  validateOptionalString(body.designationId, 'designationId');
  validateOptionalString(body.shiftId, 'shiftId');

  if (
    body.employmentType !== undefined &&
    (typeof body.employmentType !== 'string' ||
      !(VALID_EMPLOYMENT_TYPES as readonly string[]).includes(body.employmentType))
  ) {
    throw validationError(
      `Invalid 'employmentType': must be one of ${VALID_EMPLOYMENT_TYPES.join(', ')}.`
    );
  }

  validateInitialSalaryField(body.initialSalary);
  validateDailyWorkingHoursField(body.dailyWorkingHours);
  validateMonthlyLeaveAllowanceField(body.monthlyLeaveAllowance, permittedAllowances, {
    requireIfDefaultDisallowed: true,
  });
  validateBiometricMappingsField(body.biometricMappings);
}

function validateCreateWorkPolicyRevisionPayload(body: unknown, permittedAllowances: number[]): void {
  if (!isPlainObject(body)) {
    throw validationError('Request body must be a JSON object.');
  }

  const hasPolicyField =
    body.shiftId !== undefined ||
    body.dailyWorkingHours !== undefined ||
    body.monthlyLeaveAllowance !== undefined;

  if (!hasPolicyField) {
    throw validationError(
      'At least one work policy field (shiftId, dailyWorkingHours, or monthlyLeaveAllowance) must be provided.'
    );
  }

  validateOptionalString(body.shiftId, 'shiftId');
  validateDailyWorkingHoursField(body.dailyWorkingHours);
  validateMonthlyLeaveAllowanceField(body.monthlyLeaveAllowance, permittedAllowances);

  if (body.effectiveFrom !== undefined) {
    parseStrictCalendarDate(body.effectiveFrom, 'effectiveFrom');
  }

  validateOptionalString(body.revisionReason, 'revisionReason');
  validateOptionalString(body.notes, 'notes');
}

function mapErrorCode(status: number, fallback: string): string {
  if (status === 400) return 'VALIDATION_ERROR';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return 'EMPLOYEE_NOT_FOUND';
  if (status === 409) return 'EMPLOYEE_CONFLICT';
  return fallback;
}

async function enforceNonEmployeeViewPermission(actor: AuthUser, res: Response): Promise<boolean> {
  const canView = await PermissionService.hasPermission(
    actor.companyId,
    actor.role,
    'EMPLOYEE',
    'VIEW'
  );
  if (!canView) {
    res.status(403).json({
      error: {
        code: 'FORBIDDEN_PERMISSION_DENIED',
        message: `Access denied. Role "${actor.role}" does not have permission "VIEW" on module "EMPLOYEE".`,
        timestamp: new Date().toISOString(),
      },
    });
    return false;
  }
  return true;
}

interface EmployeeControllerErrorLike {
  statusCode?: number;
  code?: string;
  details?: unknown;
  message?: string;
}

function handleEmployeeControllerError(
  err: unknown,
  res: Response,
  next: NextFunction | undefined,
  resolveCode: (status: number, typedErr: EmployeeControllerErrorLike) => string,
  options?: {
    includeForbiddenTimestamp?: boolean;
    defaultMessage?: string;
  }
): void {
  const typedErr = (err || {}) as EmployeeControllerErrorLike;
  if (
    typeof typedErr.statusCode === 'number' &&
    typedErr.statusCode >= 400 &&
    typedErr.statusCode < 500
  ) {
    const status = typedErr.statusCode;
    const code = resolveCode(status, typedErr);
    res.status(status).json({
      error: {
        code,
        message: typedErr.message || options?.defaultMessage || 'Request failed.',
        ...(typedErr.details !== undefined ? { details: typedErr.details } : {}),
        ...(options?.includeForbiddenTimestamp && code === 'FORBIDDEN_PERMISSION_DENIED'
          ? { timestamp: new Date().toISOString() }
          : {}),
      },
    });
    return;
  }

  if (typeof next === 'function') {
    next(err);
    return;
  }

  res.status(500).json({
    error: {
      code: 'INTERNAL_ERROR',
      message: 'Internal server error.',
    },
  });
}

export class EmployeeController {
  static async list(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;

      // EMPLOYEE role has default EMPLOYEE:VIEW only for self-service profile access,
      // never for listing the company-wide employee directory.
      if (actor.role === 'EMPLOYEE') {
        res.status(403).json({
          error: {
            code: 'FORBIDDEN',
            message: 'Employees are not authorized to access the company employee directory.',
          },
        });
        return;
      }

      const {
        departmentId,
        designationId,
        branchId,
        status,
        search,
        fromJoiningDate,
        toJoiningDate,
        page,
        limit,
      } = req.query;

      const scope =
        req.branchScope ?? BranchScopePolicy.resolveReadScope(actor, branchId);

      const singleScopedBranchId =
        scope.scopedBranchIds && scope.scopedBranchIds.length === 1
          ? scope.scopedBranchIds[0]
          : undefined;
      const multiScopedBranchIds =
        scope.scopedBranchIds && scope.scopedBranchIds.length > 1
          ? scope.scopedBranchIds
          : undefined;

      const result = await EmployeeService.listEmployees(
        actor.companyId,
        {
          departmentId: typeof departmentId === 'string' ? departmentId : undefined,
          designationId: typeof designationId === 'string' ? designationId : undefined,
          branchId: singleScopedBranchId,
          branchIds: multiScopedBranchIds,
          status: typeof status === 'string' ? (status as EmployeeStatus) : undefined,
          search: typeof search === 'string' ? search : undefined,
          fromJoiningDate: typeof fromJoiningDate === 'string' ? fromJoiningDate : undefined,
          toJoiningDate: typeof toJoiningDate === 'string' ? toJoiningDate : undefined,
        },
        {
          page: typeof page === 'string' ? parseInt(page, 10) : undefined,
          limit: typeof limit === 'string' ? parseInt(limit, 10) : undefined,
        },
        {
          actor,
          redactFinancials: actor.role === 'BRANCH_ADMIN',
        }
      );

      res.json(result);
    } catch (err: unknown) {
      handleEmployeeControllerError(err, res, next, (_status, typedErr) =>
        typedErr.code || 'EMPLOYEE_LIST_FAILED'
      );
    }
  }

  static async getBiometricOptions(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;

      // EMPLOYEE self-service does not require company-wide biometric terminals or employee mappings.
      if (actor.role === 'EMPLOYEE') {
        res.status(403).json({
          error: {
            code: 'FORBIDDEN',
            message: 'Employees are not authorized to access company biometric enrollment options.',
          },
        });
        return;
      }

      const scope =
        req.branchScope ?? BranchScopePolicy.resolveReadScope(actor, req.query?.branchId);

      const options = await BiometricMappingService.getEnrollmentOptionsForCompany(
        actor.companyId,
        undefined,
        scope.scopedBranchIds ? { branchIds: scope.scopedBranchIds } : undefined
      );
      res.json(options);
    } catch (err: unknown) {
      handleEmployeeControllerError(err, res, next, (_status, typedErr) =>
        typedErr.code || 'EMPLOYEE_BIOMETRIC_OPTIONS_FAILED'
      );
    }
  }

  static async getById(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      // If EMPLOYEE role, check if they are requesting themselves
      if (actor.role === 'EMPLOYEE') {
        const selfProfile = await EmployeeService.getEmployeeForSelf(actor.companyId, actor.userId || actor.id);
        if (selfProfile.id !== req.params.id) {
          res.status(403).json({
            error: {
              code: 'FORBIDDEN',
              message: 'Employees are only permitted to view their own profile.',
            },
          });
          return;
        }
        res.json(selfProfile);
        return;
      }

      if (!(await enforceNonEmployeeViewPermission(actor, res))) {
        return;
      }

      // Fail closed immediately if branch-scoped actor has zero active branch assignments
      BranchScopePolicy.resolveReadScope(actor);

      const employee = await EmployeeService.getEmployeeById(actor.companyId, req.params.id, {
        actor,
        redactFinancials: actor.role === 'BRANCH_ADMIN',
      });
      BranchScopePolicy.assertCanAccessRecordBranch(actor, employee.branchId, {
        action: 'READ',
        resourceName: 'employee',
      });
      res.json(employee);
    } catch (err: unknown) {
      handleEmployeeControllerError(err, res, next, (_status, typedErr) =>
        typedErr.code || 'EMPLOYEE_NOT_FOUND'
      );
    }
  }

  /**
   * Self-service profile endpoint: derives identity exclusively from authenticated session
   */
  static async getSelf(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const profile = await EmployeeService.getEmployeeForSelf(actor.companyId, actor.userId || actor.id);
      res.json(profile);
    } catch (err: unknown) {
      handleEmployeeControllerError(err, res, next, (_status, typedErr) =>
        typedErr.code || 'EMPLOYEE_SELF_NOT_FOUND'
      );
    }
  }

  /**
   * Self-service salary revision history: resolves employee strictly from authenticated userId
   */
  static async listSelfSalaries(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const salaries = await EmployeeService.listSelfSalaryRevisions(
        actor.companyId,
        actor.userId || actor.id
      );
      res.json(salaries);
    } catch (err: unknown) {
      handleEmployeeControllerError(err, res, next, (_status, typedErr) =>
        typedErr.code || 'EMPLOYEE_SELF_NOT_FOUND'
      );
    }
  }

  /**
   * Self-service Employee Account Statement endpoint: derives identity exclusively from session.
   * This is the only statement endpoint accessible to EMPLOYEE role users.
   */
  static async getSelfStatement(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const rawFrom = req.query?.fromDate;
      const rawTo = req.query?.toDate;

      if (rawFrom !== undefined && typeof rawFrom !== 'string') {
        throw validationError('Invalid fromDate query parameter. Expected YYYY-MM-DD calendar date.');
      }
      if (rawTo !== undefined && typeof rawTo !== 'string') {
        throw validationError('Invalid toDate query parameter. Expected YYYY-MM-DD calendar date.');
      }

      const fromDate = typeof rawFrom === 'string' ? rawFrom : undefined;
      const toDate = typeof rawTo === 'string' ? rawTo : undefined;

      const statement = await EmployeeStatementService.getSelfEmployeeStatement(
        actor.companyId,
        actor.userId || actor.id,
        {
          fromDate,
          toDate,
        }
      );
      res.json(statement);
    } catch (err: unknown) {
      handleEmployeeControllerError(err, res, next, (status, typedErr) =>
        typedErr.code || mapErrorCode(status, 'EMPLOYEE_STATEMENT_FAILED')
      );
    }
  }

  /**
   * Non-employee Employee Account Statement endpoint.
   * - EMPLOYEE role is always rejected (403) and must use /api/employees/self/statement.
   * - Non-employee roles require EMPLOYEE:VIEW ONLY (respecting explicit DB RolePermission denies).
   */
  static async getStatement(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;

      if (actor.role === 'EMPLOYEE' || actor.role === 'BRANCH_ADMIN') {
        res.status(403).json({
          error: {
            code: 'FORBIDDEN',
            message: 'Financial account statements for employees can only be accessed via your own /api/employees/self/statement endpoint.',
          },
        });
        return;
      }

      if (!(await enforceNonEmployeeViewPermission(actor, res))) {
        return;
      }

      const employeeId = req.params.id;
      if (!employeeId || !employeeId.trim()) {
        throw validationError('Employee ID is required.');
      }
      if (!isCanonicalUuid(employeeId.trim())) {
        res.status(400).json({
          error: {
            code: 'INVALID_EMPLOYEE_ID',
            message: 'Valid Employee ID (UUID) is required.',
          },
        });
        return;
      }

      const rawFrom = req.query?.fromDate;
      const rawTo = req.query?.toDate;
      if (rawFrom !== undefined && typeof rawFrom !== 'string') {
        throw validationError('Invalid fromDate query parameter. Expected YYYY-MM-DD calendar date.');
      }
      if (rawTo !== undefined && typeof rawTo !== 'string') {
        throw validationError('Invalid toDate query parameter. Expected YYYY-MM-DD calendar date.');
      }

      const fromDate = typeof rawFrom === 'string' ? rawFrom : undefined;
      const toDate = typeof rawTo === 'string' ? rawTo : undefined;

      // Enforce branch scope for non-company-wide roles before returning another employee's statement
      const actorBranchCtx = BranchScopePolicy.getActorBranchContext(actor);
      if (!actorBranchCtx.isCompanyWide) {
        BranchScopePolicy.resolveReadScope(actor);
        const targetEmployee = await EmployeeService.getEmployeeById(
          actor.companyId,
          employeeId.trim()
        );
        BranchScopePolicy.assertCanAccessRecordBranch(actor, targetEmployee.branchId, {
          action: 'READ',
          resourceName: 'employee statement',
        });
      }

      const statement = await EmployeeStatementService.getEmployeeStatement(
        actor.companyId,
        employeeId.trim(),
        {
          fromDate,
          toDate,
        },
        actor
      );
      res.json(statement);
    } catch (err: unknown) {
      handleEmployeeControllerError(err, res, next, (status, typedErr) =>
        typedErr.code || mapErrorCode(status, 'EMPLOYEE_STATEMENT_FAILED')
      );
    }
  }

  static async create(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      if (actor.role === 'EMPLOYEE') {
        res.status(403).json({
          error: {
            code: 'FORBIDDEN',
            message: 'Employees are not authorized to create employee records.',
          },
        });
        return;
      }

      if (
        actor.role === 'BRANCH_ADMIN' &&
        isPlainObject(req.body) &&
        req.body.initialSalary !== undefined &&
        req.body.initialSalary !== null &&
        String(req.body.initialSalary).trim() !== ''
      ) {
        res.status(403).json({
          error: {
            code: 'FORBIDDEN',
            message: 'Branch Admins are not authorized to set initialSalary when creating employees.',
          },
        });
        return;
      }

      const permittedAllowances = isPlainObject(req.body)
        ? await CompanyService.getPermittedMonthlyLeaveAllowances(actor.companyId)
        : [4, 5, 6];

      validateCreateEmployeePayload(req.body, permittedAllowances);

      const employee = await EmployeeService.createEmployee(
        actor,
        req.body,
        req.correlationId || (req.headers['x-correlation-id'] as string)
      );
      res.status(201).json(employee);
    } catch (err: unknown) {
      handleEmployeeControllerError(err, res, next, (status, typedErr) =>
        typedErr.code || mapErrorCode(status, 'EMPLOYEE_CREATE_FAILED')
      );
    }
  }

  static async update(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      if (actor.role === 'EMPLOYEE') {
        res.status(403).json({
          error: {
            code: 'FORBIDDEN',
            message: 'Employees are not authorized to update official employee records or working schedules.',
          },
        });
        return;
      }

      if (!req.params.id || !req.params.id.trim()) {
        throw validationError('Employee ID is required.');
      }

      const permittedAllowances =
        isPlainObject(req.body) && req.body.monthlyLeaveAllowance !== undefined
          ? await CompanyService.getPermittedMonthlyLeaveAllowances(actor.companyId)
          : [4, 5, 6];

      validateUpdateEmployeePayload(req.body, permittedAllowances);

      const employee = await EmployeeService.updateEmployee(
        actor,
        req.params.id.trim(),
        req.body,
        req.correlationId || (req.headers['x-correlation-id'] as string)
      );
      res.json(employee);
    } catch (err: unknown) {
      handleEmployeeControllerError(
        err,
        res,
        next,
        (status, typedErr) =>
          typedErr.code === 'FORBIDDEN_PERMISSION_DENIED'
            ? 'FORBIDDEN_PERMISSION_DENIED'
            : typedErr.code || mapErrorCode(status, 'EMPLOYEE_UPDATE_FAILED'),
        { includeForbiddenTimestamp: true }
      );
    }
  }

  static async activate(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const employee = await EmployeeService.activateEmployee(
        actor,
        req.params.id,
        req.correlationId || (req.headers['x-correlation-id'] as string)
      );
      res.json(employee);
    } catch (err: unknown) {
      handleEmployeeControllerError(err, res, next, (_status, typedErr) =>
        typedErr.code || 'EMPLOYEE_ACTIVATE_FAILED'
      );
    }
  }

  static async updateBiometricMappings(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const mappings = Array.isArray(req.body) ? req.body : req.body?.mappings;
      const result = await EmployeeService.updateEmployeeBiometricMappings(
        actor,
        req.params.id,
        mappings,
        req.correlationId || (req.headers['x-correlation-id'] as string)
      );
      res.json(result);
    } catch (err: unknown) {
      handleEmployeeControllerError(err, res, next, (status, typedErr) =>
        typedErr.code ||
        (status === 409 ? 'BIOMETRIC_MAPPING_CONFLICT' : 'EMPLOYEE_BIOMETRIC_MAPPING_FAILED')
      );
    }
  }

  static async deactivate(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const employee = await EmployeeService.deactivateEmployee(
        actor,
        req.params.id,
        req.correlationId || (req.headers['x-correlation-id'] as string)
      );
      res.json(employee);
    } catch (err: unknown) {
      handleEmployeeControllerError(
        err,
        res,
        next,
        (_status, typedErr) =>
          typedErr.code === 'FORBIDDEN_PERMISSION_DENIED'
            ? 'FORBIDDEN_PERMISSION_DENIED'
            : typedErr.code || 'EMPLOYEE_DEACTIVATE_FAILED',
        { includeForbiddenTimestamp: true }
      );
    }
  }

  static async resign(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const employee = await EmployeeService.resignEmployee(
        actor,
        req.params.id,
        req.body,
        req.correlationId || (req.headers['x-correlation-id'] as string)
      );
      res.json(employee);
    } catch (err: unknown) {
      handleEmployeeControllerError(
        err,
        res,
        next,
        (_status, typedErr) =>
          typedErr.code === 'FORBIDDEN_PERMISSION_DENIED'
            ? 'FORBIDDEN_PERMISSION_DENIED'
            : typedErr.code || 'EMPLOYEE_RESIGN_FAILED',
        { includeForbiddenTimestamp: true }
      );
    }
  }

  static async rehire(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      if (actor.role === 'EMPLOYEE' || actor.role === 'BRANCH_ADMIN') {
        res.status(403).json({
          error: {
            code: 'FORBIDDEN',
            message: `Role "${actor.role}" is not authorized to execute employee rehires.`,
          },
        });
        return;
      }

      const previousEmployeeId = req.params.id?.trim();
      if (!previousEmployeeId || !isCanonicalUuid(previousEmployeeId)) {
        throw validationError('Valid previous Employee ID (UUID) is required.');
      }

      const permittedAllowances = isPlainObject(req.body)
        ? await CompanyService.getPermittedMonthlyLeaveAllowances(actor.companyId)
        : [4, 5, 6];

      validateRehireEmployeePayload(req.body, permittedAllowances);

      const result = await EmployeeService.rehireEmployee(
        actor,
        previousEmployeeId,
        req.body,
        req.correlationId || (req.headers['x-correlation-id'] as string)
      );
      res.status(201).json(result);
    } catch (err: unknown) {
      handleEmployeeControllerError(
        err,
        res,
        next,
        (status, typedErr) =>
          typedErr.code === 'FORBIDDEN_PERMISSION_DENIED'
            ? 'FORBIDDEN_PERMISSION_DENIED'
            : typedErr.code || mapErrorCode(status, 'EMPLOYEE_REHIRE_FAILED'),
        { includeForbiddenTimestamp: true }
      );
    }
  }

  static async getEmploymentHistory(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const employeeId = req.params.id?.trim();
      if (!employeeId || !isCanonicalUuid(employeeId)) {
        throw validationError('Valid Employee ID (UUID) is required.');
      }

      if (actor.role === 'EMPLOYEE') {
        const selfProfile = await EmployeeService.getEmployeeForSelf(
          actor.companyId,
          actor.userId || actor.id
        );
        if (selfProfile.id !== employeeId) {
          res.status(403).json({
            error: {
              code: 'FORBIDDEN',
              message: 'Employees are only permitted to view their own employment history.',
            },
          });
          return;
        }
      } else if (!(await enforceNonEmployeeViewPermission(actor, res))) {
        return;
      } else {
        BranchScopePolicy.resolveReadScope(actor);
      }

      const history = await EmployeeService.getEmploymentHistory(actor, employeeId);
      res.json(history);
    } catch (err: unknown) {
      handleEmployeeControllerError(err, res, next, (status, typedErr) =>
        typedErr.code || mapErrorCode(status, 'EMPLOYEE_HISTORY_FAILED')
      );
    }
  }

  static async createLogin(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const employee = await EmployeeService.createEmployeeLogin(
        actor,
        req.params.id,
        req.body,
        req.headers['x-correlation-id'] as string
      );
      res.status(201).json(employee);
    } catch (err: unknown) {
      handleEmployeeControllerError(err, res, next, (_status, typedErr) =>
        typedErr.code || 'EMPLOYEE_LOGIN_CREATE_FAILED'
      );
    }
  }

  static async toggleLogin(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const isActive = req.body.isActive === true;
      const employee = await EmployeeService.toggleEmployeeLoginStatus(
        actor,
        req.params.id,
        isActive,
        req.headers['x-correlation-id'] as string
      );
      res.json(employee);
    } catch (err: unknown) {
      handleEmployeeControllerError(err, res, next, (_status, typedErr) =>
        typedErr.code || 'EMPLOYEE_LOGIN_TOGGLE_FAILED'
      );
    }
  }

  static async linkLedger(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const employee = await EmployeeService.linkEmployeeLedger(
        actor,
        req.params.id,
        req.body,
        req.headers['x-correlation-id'] as string
      );
      res.json(employee);
    } catch (err: unknown) {
      handleEmployeeControllerError(
        err,
        res,
        next,
        (_status, typedErr) => typedErr.code || 'EMPLOYEE_LEDGER_LINK_FAILED',
        { defaultMessage: 'Unable to link employee ledger.' }
      );
    }
  }

  static async listSalaries(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;

      if (actor.role === 'BRANCH_ADMIN') {
        res.status(403).json({
          error: {
            code: 'FORBIDDEN',
            message: 'Branch Admins cannot access employee salary revisions via directory endpoints.',
          },
        });
        return;
      }

      // If EMPLOYEE role, can only view own salary
      if (actor.role === 'EMPLOYEE') {
        const selfProfile = await EmployeeService.getEmployeeForSelf(actor.companyId, actor.userId || actor.id);
        if (selfProfile.id !== req.params.id) {
          res.status(403).json({
            error: {
              code: 'FORBIDDEN',
              message: 'Employees are only permitted to view their own salary history.',
            },
          });
          return;
        }
      } else if (!(await enforceNonEmployeeViewPermission(actor, res))) {
        return;
      } else {
        const actorBranchCtx = BranchScopePolicy.getActorBranchContext(actor);
        if (!actorBranchCtx.isCompanyWide) {
          BranchScopePolicy.resolveReadScope(actor);
          const targetEmployee = await EmployeeService.getEmployeeById(actor.companyId, req.params.id, {
            actor,
            redactFinancials: false,
          });
          BranchScopePolicy.assertCanAccessRecordBranch(actor, targetEmployee.branchId, {
            action: 'READ',
            resourceName: 'employee salary history',
          });
        }
      }

      const salaries = await EmployeeService.listSalaryRevisions(actor.companyId, req.params.id, actor);
      res.json(salaries);
    } catch (err: unknown) {
      handleEmployeeControllerError(err, res, next, (_status, typedErr) =>
        typedErr.code || 'SALARY_LIST_FAILED'
      );
    }
  }

  static async createSalaryRevision(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;

      // Ordinary employees and Branch Admins cannot edit/create salary revisions
      if (actor.role === 'EMPLOYEE' || actor.role === 'BRANCH_ADMIN') {
        res.status(403).json({
          error: {
            code: 'FORBIDDEN',
            message:
              actor.role === 'BRANCH_ADMIN'
                ? 'Branch Admins are not authorized to create or modify employee salary structures.'
                : 'Employees cannot create or alter salary structure.',
          },
        });
        return;
      }

      const rev = await EmployeeService.createSalaryRevision(
        actor,
        req.params.id,
        req.body,
        req.headers['x-correlation-id'] as string
      );
      res.status(201).json(rev);
    } catch (err: unknown) {
      handleEmployeeControllerError(err, res, next, (_status, typedErr) =>
        typedErr.code || 'SALARY_REVISION_CREATE_FAILED'
      );
    }
  }

  static async listWorkPolicies(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const employeeId = req.params.id;
      if (!employeeId || !employeeId.trim()) {
        throw validationError('Employee ID is required.');
      }

      if (actor.role !== 'EMPLOYEE') {
        const canView = await PermissionService.hasPermission(
          actor.companyId,
          actor.role,
          'EMPLOYEE',
          'VIEW'
        );
        if (!canView) {
          res.status(403).json({
            error: {
              code: 'FORBIDDEN_PERMISSION_DENIED',
              message: `Access denied. Role "${actor.role}" does not have permission "VIEW" on module "EMPLOYEE".`,
            },
          });
          return;
        }
      }

      const revisions = await EmployeeService.listWorkPolicyRevisions(actor, employeeId.trim());
      res.json(revisions);
    } catch (err: unknown) {
      handleEmployeeControllerError(err, res, next, (status, typedErr) =>
        typedErr.code || mapErrorCode(status, 'WORK_POLICY_LIST_FAILED')
      );
    }
  }

  static async createWorkPolicyRevision(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;

      if (actor.role === 'EMPLOYEE') {
        res.status(403).json({
          error: {
            code: 'FORBIDDEN',
            message: 'Employees are not authorized to modify work policy revisions.',
          },
        });
        return;
      }

      const employeeId = req.params.id;
      if (!employeeId || !employeeId.trim()) {
        throw validationError('Employee ID is required.');
      }

      const permittedAllowances =
        isPlainObject(req.body) && req.body.monthlyLeaveAllowance !== undefined
          ? await CompanyService.getPermittedMonthlyLeaveAllowances(actor.companyId)
          : [4, 5, 6];

      validateCreateWorkPolicyRevisionPayload(req.body, permittedAllowances);

      const result = await EmployeeService.createWorkPolicyRevision(
        actor,
        employeeId.trim(),
        req.body,
        req.correlationId || (req.headers['x-correlation-id'] as string)
      );
      res.status(201).json(result);
    } catch (err: unknown) {
      handleEmployeeControllerError(err, res, next, (status, typedErr) =>
        typedErr.code ||
        (status === 409
          ? 'WORK_POLICY_CONFLICT'
          : mapErrorCode(status, 'WORK_POLICY_REVISION_CREATE_FAILED'))
      );
    }
  }
}
