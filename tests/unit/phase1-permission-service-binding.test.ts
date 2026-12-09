import { describe, it, expect, vi, afterEach } from 'vitest';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { prisma } from '../../src/server/db/client.js';

describe('Phase 1 F-08 — PermissionService bound Prisma rolePermission.findMany invocation', () => {
  const companyId = '11111111-1111-4111-8111-111111111111';
  const originalDelegate = prisma.rolePermission;

  afterEach(() => {
    (prisma as unknown as { rolePermission: typeof originalDelegate }).rolePermission =
      originalDelegate;
    vi.restoreAllMocks();
  });

  it('invokes prisma.rolePermission.findMany with this bound to prisma.rolePermission and applies overrides', async () => {
    let observedThis: unknown = undefined;
    let observedArgs: unknown = undefined;

    const strictDelegate = {
      marker: 'rolePermission-delegate',
      async findMany(this: unknown, args: unknown) {
        observedThis = this;
        observedArgs = args;
        if (this !== strictDelegate) {
          throw new TypeError('Detached findMany invocation lost Prisma delegate binding');
        }
        return [
          { module: 'PAYMENT_VOUCHER', action: 'VIEW', isGranted: false },
          { module: 'RECEIPT', action: 'VIEW', isGranted: true },
        ];
      },
    };

    (prisma as unknown as { rolePermission: unknown }).rolePermission = strictDelegate;

    const perms = await PermissionService.getEffectivePermissionsForRole(companyId, 'ADMIN');

    expect(observedThis).toBe(strictDelegate);
    expect(observedArgs).toEqual({
      where: { companyId, role: 'ADMIN' },
    });
    expect(perms.PAYMENT_VOUCHER.VIEW).toBe(false);
    expect(perms.RECEIPT.VIEW).toBe(true);
    expect(Object.isFrozen(perms)).toBe(true);
    expect(Object.isFrozen(perms.PAYMENT_VOUCHER)).toBe(true);
  });

  it('fails closed (denies all permissions) when bound prisma.rolePermission.findMany rejects', async () => {
    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const failingDelegate = {
      async findMany(this: unknown) {
        if (this !== failingDelegate) {
          throw new TypeError('Detached findMany invocation');
        }
        throw new Error('Simulated PostgreSQL connection failure');
      },
    };

    (prisma as unknown as { rolePermission: unknown }).rolePermission = failingDelegate;

    const perms = await PermissionService.getEffectivePermissionsForRole(companyId, 'ADMIN');

    expect(perms.PAYMENT_VOUCHER.VIEW).toBe(false);
    expect(perms.RECEIPT.VIEW).toBe(false);
    expect(perms.COMPANY.VIEW).toBe(false);
    expect(consoleErrSpy).toHaveBeenCalled();
  });
});
