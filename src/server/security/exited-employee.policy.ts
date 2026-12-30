/**
 * CoreERP Phase 5B: Authoritative Exited-Employee & Permanently-Deactivated-User Policy
 *
 * Centralizes server-side enforcement of:
 * - HTTP 409 `EMPLOYEE_EXITED_IMMUTABLE`: Exited employees are immutable historical employment periods
 *   and must never be reactivated, edited, or attached to new accounts/revisions.
 * - HTTP 409 `USER_PERMANENTLY_DEACTIVATED_RESIGNED`: Login accounts linked to EXITED employees
 *   are permanently deactivated and must never be reactivated, role-modified, password-reset,
 *   or granted new active branch access.
 */

export const EMPLOYEE_EXITED_IMMUTABLE_CODE = 'EMPLOYEE_EXITED_IMMUTABLE' as const;
export const USER_PERMANENTLY_DEACTIVATED_RESIGNED_CODE =
  'USER_PERMANENTLY_DEACTIVATED_RESIGNED' as const;

export interface PolicyError extends Error {
  statusCode: number;
  code: string;
}

export function createExitedEmployeeImmutableError(message?: string): PolicyError {
  const err = new Error(
    message ||
      'Exited employee records are permanently immutable and cannot be reactivated or modified. Use the Rehire workflow to create a new employment period.'
  ) as PolicyError;
  err.statusCode = 409;
  err.code = EMPLOYEE_EXITED_IMMUTABLE_CODE;
  return err;
}

export function createPermanentlyDeactivatedUserError(message?: string): PolicyError {
  const err = new Error(
    message ||
      'This user account belongs to an exited employee and is permanently deactivated. It cannot be reactivated or modified; create a new identity through the Rehire workflow.'
  ) as PolicyError;
  err.statusCode = 409;
  err.code = USER_PERMANENTLY_DEACTIVATED_RESIGNED_CODE;
  return err;
}

export function assertEmployeeNotExited(
  employee: { status?: string | null; employeeCode?: string | null; fullName?: string | null } | null | undefined,
  actionDescription?: string
): void {
  if (!employee || employee.status !== 'EXITED') {
    return;
  }
  const label = employee.employeeCode
    ? `Employee '${employee.employeeCode}'`
    : 'This employee record';
  const actionSuffix = actionDescription ? ` Cannot ${actionDescription}.` : '';
  throw createExitedEmployeeImmutableError(
    `${label} has status EXITED and is permanently immutable.${actionSuffix} Use the Rehire workflow to create a new employment period.`
  );
}

/**
 * Queries whether `userId` in `companyId` is linked to an `EXITED` Employee record.
 * Works with both the global PrismaClient and transactional Prisma clients.
 */
export async function findExitedEmployeeForUser(
  db: any,
  companyId: string,
  userId: string
): Promise<{ id: string; employeeCode: string; fullName: string; status: string } | null> {
  if (!db || !companyId || !userId) {
    return null;
  }
  if (typeof db.employee?.findFirst === 'function') {
    const exited = await db.employee.findFirst({
      where: {
        companyId,
        userId,
        status: 'EXITED',
      },
      select: {
        id: true,
        employeeCode: true,
        fullName: true,
        status: true,
      },
    });
    return exited || null;
  }
  if (typeof db.employee?.findUnique === 'function') {
    const emp = await db.employee.findUnique({
      where: { userId },
      select: {
        id: true,
        companyId: true,
        employeeCode: true,
        fullName: true,
        status: true,
      },
    });
    if (emp && emp.companyId === companyId && emp.status === 'EXITED') {
      return {
        id: emp.id,
        employeeCode: emp.employeeCode,
        fullName: emp.fullName,
        status: emp.status,
      };
    }
  }
  return null;
}

/**
 * Authoritative shared guard ensuring a User linked to an EXITED Employee
 * can never be reactivated, role-modified, password-reset, or granted new active branch access.
 * Unrelated users without an EXITED employee link are unaffected.
 */
export async function assertUserNotPermanentlyDeactivatedByExit(
  db: any,
  companyId: string,
  userId: string,
  actionDescription?: string
): Promise<void> {
  const exitedEmployee = await findExitedEmployeeForUser(db, companyId, userId);
  if (exitedEmployee) {
    const actionSuffix = actionDescription ? ` Cannot ${actionDescription}.` : '';
    throw createPermanentlyDeactivatedUserError(
      `User account is linked to exited employee '${exitedEmployee.employeeCode}' and is permanently deactivated.${actionSuffix} Rehired employees must use a brand-new login identity.`
    );
  }
}
