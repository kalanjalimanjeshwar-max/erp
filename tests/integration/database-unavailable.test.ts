import { describe, it, expect, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import {
  checkPostgresHealth,
  parseHostAndPort,
  sanitizeDatabaseError,
} from '../../src/server/db/health.js';
import { createPrismaClient, sanitizeDatabaseUrl } from '../../src/server/db/client.js';
import { validateEnv } from '../../src/server/config/env.js';

describe('PostgreSQL Exclusivity & Unavailable Database Handling', () => {
  it('should explicitly reject non-PostgreSQL protocols when instantiating client', () => {
    expect(() => {
      createPrismaClient('sqlite://dev.db');
    }).toThrowError(/Only PostgreSQL is supported/);

    expect(() => {
      createPrismaClient('file:./dev.db');
    }).toThrowError(/Only PostgreSQL is supported/);
  });

  it('should return disconnected status and safe diagnostics when database is unreachable', async () => {
    const targetUrl =
      'postgresql://erp_test_user:secret_unreachable_pwd@localhost:5433/core_erp_test?schema=public';
    const connectionError = Object.assign(
      new Error(
        `Can't reach database server at localhost:5433 (${targetUrl})`
      ),
      { code: 'P1001' }
    );
    const mockClient = {
      $queryRawUnsafe: vi.fn().mockRejectedValue(connectionError),
    } as unknown as PrismaClient;

    const health = await checkPostgresHealth({
      client: mockClient,
      targetUrl,
      skipPortCheck: true,
    });

    expect(mockClient.$queryRawUnsafe).toHaveBeenCalledTimes(1);
    expect(mockClient.$queryRawUnsafe).toHaveBeenCalledWith('SELECT 1 AS alive');
    expect(health.database).toBe('PostgreSQL');
    expect(health.status).toBe('disconnected');
    expect(health.category).toBe('network');
    expect(health.code).toBe('P1001');
    expect(health.error).toBeDefined();
    expect(typeof health.error).toBe('string');
    expect(health.error).toContain('localhost:5433');
    // Ensure sanitized diagnostic never exposes database credentials or raw connection strings
    expect(health.error).not.toContain('secret_unreachable_pwd');
    expect(health.error).not.toMatch(/password/i);
    expect(health.error).not.toMatch(/postgresql:\/\/[^@\s]+@/i);
  });

  it('should accept external PostgreSQL URLs with sslmode and mask sensitive auth details', () => {
    const externalUrl =
      'postgresql://cloud_user:secret_remote_pwd123@ep-cool-db.us-east-2.aws.neon.tech:5432/core_erp?sslmode=require';

    // 1. Validate external PostgreSQL URL acceptance in development mode without DB/network access
    const validated = validateEnv({
      NODE_ENV: 'development',
      DATABASE_URL: externalUrl,
    });
    expect(validated.DATABASE_URL).toBe(externalUrl);

    // 2. Verify sanitizeDatabaseUrl() masks credentials and never exposes the original password
    const sanitized = sanitizeDatabaseUrl(externalUrl);
    expect(sanitized).toBe(
      'postgresql://cloud_user:*****@ep-cool-db.us-east-2.aws.neon.tech:5432/core_erp'
    );
    expect(sanitized).not.toContain('secret_remote_pwd123');

    // 3. Verify parseHostAndPort() extracts expected non-secret endpoint metadata
    const parsed = parseHostAndPort(externalUrl);
    expect(parsed).toEqual({
      host: 'ep-cool-db.us-east-2.aws.neon.tech',
      port: 5432,
      database: 'core_erp',
      user: 'cloud_user',
    });

    // 4. Verify sanitizeDatabaseError() categorizes SSL error, retains host:port, and never leaks password
    const sslDiagnostic = sanitizeDatabaseError(
      new Error(
        'SSL connection error for postgresql://cloud_user:secret_remote_pwd123@ep-cool-db.us-east-2.aws.neon.tech:5432/core_erp'
      ),
      externalUrl
    );
    expect(sslDiagnostic.category).toBe('ssl');
    expect(sslDiagnostic.sanitizedMessage).toContain('ep-cool-db.us-east-2.aws.neon.tech:5432');
    expect(sslDiagnostic.sanitizedMessage).not.toContain('secret_remote_pwd123');
  });
});
