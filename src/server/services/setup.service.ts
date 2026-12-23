import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Prisma } from '@prisma/client';
import { prisma } from '../db/client.js';
import { checkPostgresHealth } from '../db/health.js';
import { InitialSetupInput } from '../validation/setup.schema.js';
import { InitialSetupResult, SetupStatusResponse } from '../../shared/types.js';
import { BrandingAssetService } from './branding-asset.service.js';
import { CoaService } from './coa.service.js';

/**
 * Shared global bootstrap lock namespace coordinated between `SetupService.bootstrapInitialSetup`
 * and `RestoreService.restoreFreshInstallation` so an interactive setup wizard and a fresh-install
 * backup recovery can never race on an uninitialized database.
 */
export const FRESH_INSTALL_BOOTSTRAP_LOCK_NAMESPACE = 'coreerp_fresh_install_bootstrap_lock:v1';

let activeFreshInstallBootstrap = false;

export function computeFreshInstallBootstrapLockKeys(): [number, number] {
  const digest = crypto
    .createHash('sha256')
    .update(FRESH_INSTALL_BOOTSTRAP_LOCK_NAMESPACE, 'utf8')
    .digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

export async function withFreshInstallBootstrapLock<T>(fn: () => Promise<T>): Promise<T> {
  if (activeFreshInstallBootstrap) {
    const err = new Error(
      'Another initial setup or fresh-installation recovery operation is already in progress.'
    );
    (err as { code?: string; statusCode?: number }).code = 'FRESH_INSTALL_IN_PROGRESS';
    (err as { code?: string; statusCode?: number }).statusCode = 409;
    throw err;
  }
  activeFreshInstallBootstrap = true;
  try {
    return await fn();
  } finally {
    activeFreshInstallBootstrap = false;
  }
}

export async function acquireFreshInstallBootstrapAdvisoryLock(
  tx: { $queryRaw?: Prisma.TransactionClient['$queryRaw'] },
  options?: { requireRawQuery?: boolean; busyMessage?: string }
): Promise<void> {
  const [key1, key2] = computeFreshInstallBootstrapLockKeys();
  if (typeof tx.$queryRaw !== 'function') {
    if (options?.requireRawQuery || process.env.NODE_ENV !== 'test') {
      const err = new Error(
        'Database advisory locking is unavailable; refusing to execute bootstrap without concurrency protection.'
      );
      (err as { code?: string; statusCode?: number }).code = 'RESTORE_LOCK_UNAVAILABLE';
      (err as { code?: string; statusCode?: number }).statusCode = 503;
      throw err;
    }
    return;
  }

  const rows = await tx.$queryRaw<Array<{ acquired: boolean }>>(
    Prisma.sql`SELECT pg_try_advisory_xact_lock(${key1}::int, ${key2}::int)::boolean AS acquired`
  );
  if (!Array.isArray(rows) || rows[0]?.acquired !== true) {
    const err = new Error(
      options?.busyMessage ||
        'Another initial setup or fresh-installation recovery operation currently holds the bootstrap lock.'
    );
    (err as { code?: string; statusCode?: number }).code = 'FRESH_INSTALL_IN_PROGRESS';
    (err as { code?: string; statusCode?: number }).statusCode = 409;
    throw err;
  }
}

export class SetupService {
  /**
   * Evaluates whether initial company and super admin setup is required
   */
  static async getSetupStatus(): Promise<SetupStatusResponse> {
    const health = await checkPostgresHealth();
    if (health.status !== 'connected') {
      return {
        isSetupRequired: false,
        hasCompany: false,
        hasSuperAdmin: false,
        databaseConnected: false,
      };
    }

    try {
      const companyCount = await prisma.company.count();
      const superAdminCount = await prisma.user.count({
        where: { role: 'SUPER_ADMIN' },
      });

      const isSetupRequired = companyCount === 0 || superAdminCount === 0;

      let companyInfo;
      if (companyCount > 0) {
        const company = await prisma.company.findFirst({
          select: {
            name: true,
            code: true,
            currency: true,
            timezone: true,
            logoUrl: true,
          },
        });
        if (company) {
          companyInfo = company;
        }
      }

      return {
        isSetupRequired,
        hasCompany: companyCount > 0,
        hasSuperAdmin: superAdminCount > 0,
        databaseConnected: true,
        companyInfo,
      };
    } catch {
      return {
        isSetupRequired: false,
        hasCompany: false,
        hasSuperAdmin: false,
        databaseConnected: false,
      };
    }
  }

  /**
   * Atomically bootstraps the initial company and super admin user
   */
  static async bootstrapInitialSetup(
    input: InitialSetupInput,
    metadata?: { ipAddress?: string; userAgent?: string }
  ): Promise<InitialSetupResult> {
    return await withFreshInstallBootstrapLock(async () => {
      const health = await checkPostgresHealth();
      if (health.status !== 'connected') {
        const err = new Error(
          'Cannot bootstrap initial setup: PostgreSQL database is currently unreachable.'
        );
        (err as { statusCode?: number }).statusCode = 503;
        throw err;
      }

      // Check if initial setup has already been completed to prevent hijacking
      const currentCompanyCount = await prisma.company.count();
      const currentAdminCount = await prisma.user.count({
        where: { role: 'SUPER_ADMIN' },
      });

      if (currentCompanyCount > 0 && currentAdminCount > 0) {
        const err = new Error(
          'Initial setup has already been completed. Further super administrators must be invited by an existing Super Admin.'
        );
        (err as { statusCode?: number }).statusCode = 409;
        throw err;
      }

      const saltRounds = 12;
      const passwordHash = await bcrypt.hash(input.superAdmin.password, saltRounds);

      // Execute atomic transaction: Company + User + Base Currency + Audit Log
      const result = await prisma.$transaction(async (tx) => {
        // 0. Coordinate bootstrap mutual exclusion with RestoreService.restoreFreshInstallation
        await acquireFreshInstallBootstrapAdvisoryLock(tx, {
          requireRawQuery: false,
          busyMessage:
            'Another initial setup or fresh-installation recovery operation is already in progress.',
        });

        // Protect against concurrent bootstrap races inside the transaction
        const companyCountInTx = await tx.company.count();
        const adminCountInTx = await tx.user.count({ where: { role: 'SUPER_ADMIN' } });
        if (companyCountInTx > 0 && adminCountInTx > 0) {
          const err = new Error(
            'Initial setup has already been completed. Further super administrators must be invited by an existing Super Admin.'
          );
          (err as { statusCode?: number }).statusCode = 409;
          throw err;
        }

        // Explicit duplicate checks
        const existingCompany = await tx.company.findUnique({
          where: { code: input.company.code },
        });
      if (existingCompany) {
        const err = new Error(`Company code '${input.company.code}' is already registered in the system.`);
        (err as { statusCode?: number }).statusCode = 409;
        throw err;
      }

      const normalizedEmail = input.superAdmin.email.toLowerCase();
      const existingUser = await tx.user.findFirst({
        where: { email: normalizedEmail },
      });
      if (existingUser) {
        const err = new Error(`User with email '${normalizedEmail}' already exists.`);
        (err as { statusCode?: number }).statusCode = 409;
        throw err;
      }

      // 1. Create Company
      const company = await tx.company.create({
        data: {
          name: input.company.name,
          code: input.company.code,
          legalName: input.company.legalName || null,
          taxId: input.company.taxId || null,
          currency: input.company.currency,
          timezone: input.company.timezone,
          logoUrl: input.company.logoUrl || null,
          isConfigured: true,
        },
      });

      // 2. Create Base Currency with exact decimal rate
      await tx.currencyConfig.create({
        data: {
          companyId: company.id,
          currencyCode: input.company.currency,
          exchangeRate: '1.000000',
          roundingPrecision: 2,
          isBaseCurrency: true,
        },
      });

      // 3. Create Super Admin User
      const superAdmin = await tx.user.create({
        data: {
          companyId: company.id,
          email: input.superAdmin.email.toLowerCase(),
          fullName: input.superAdmin.fullName,
          passwordHash,
          role: 'SUPER_ADMIN',
          isActive: true,
          tokenVersion: 1,
        },
      });

      // 3b. Promote staged Company Branding Assets (Logo, Seal, Signature) if uploaded
      if (input.company.brandingAssetIds) {
        await BrandingAssetService.promoteSetupAssetsToCompany(
          tx,
          company.id,
          superAdmin.id,
          input.company.brandingAssetIds
        );
      }

      // 3c. Initialize standard Chart of Accounts root groups, 2100 Employees & Payroll group, and Default Cash Ledger
      await CoaService.ensureDefaultGroupsTx(tx, company.id);
      await CoaService.ensureDefaultCashLedger(company.id, tx);

      // 4. Record Audit Log for system bootstrap
      await tx.auditLog.create({
        data: {
          companyId: company.id,
          userId: superAdmin.id,
          action: 'SYSTEM_BOOTSTRAP',
          entity: 'Company',
          entityId: company.id,
          severity: 'INFO',
          correlationId: `bootstrap-${Date.now()}`,
          ipAddress: metadata?.ipAddress,
          userAgent: metadata?.userAgent,
          details: JSON.stringify({
            message: 'First company and Super Admin initialized successfully',
            companyCode: company.code,
            adminEmail: superAdmin.email,
            brandingAssetsPromoted: Boolean(input.company.brandingAssetIds),
          }),
        },
      });

      return { company, superAdmin };
    });

      return {
        success: true,
        message: 'Initial company and Super Admin created successfully.',
        company: {
          id: result.company.id,
          name: result.company.name,
          code: result.company.code,
          currency: result.company.currency,
        },
        superAdmin: {
          id: result.superAdmin.id,
          email: result.superAdmin.email,
          fullName: result.superAdmin.fullName,
          role: result.superAdmin.role,
        },
      };
    });
  }
}
