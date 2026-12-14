import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';

vi.mock('../../src/server/db/health.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/server/db/health.js')>();
  return {
    ...actual,
    checkPostgresHealth: vi.fn(),
  };
});

import { createApp } from '../../src/server/app.js';
import { checkPostgresHealth } from '../../src/server/db/health.js';

describe('Health & Diagnostics API Endpoints', () => {
  const app = createApp();
  const mockedCheckPostgresHealth = vi.mocked(checkPostgresHealth);

  beforeEach(() => {
    mockedCheckPostgresHealth.mockReset();
  });

  afterEach(() => {
    mockedCheckPostgresHealth.mockReset();
  });

  it('GET /api/health should return 200 with process health data', async () => {
    const res = await request(app).get('/api/health');

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('status', 'ok');
    expect(res.body).toHaveProperty('uptimeSeconds');
    expect(res.body).toHaveProperty('version');
    expect(res.body).toHaveProperty('timestamp');
    expect(mockedCheckPostgresHealth).not.toHaveBeenCalled();
  });

  it('GET /api/ready should return 200 and ready status when PostgreSQL is connected', async () => {
    mockedCheckPostgresHealth.mockResolvedValueOnce({
      status: 'connected',
      database: 'PostgreSQL',
      latencyMs: 4,
    });

    const res = await request(app).get('/api/ready');

    expect(mockedCheckPostgresHealth).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('status', 'ready');
    expect(res.body).toHaveProperty('timestamp');
    expect(res.body).toHaveProperty('details');
    expect(res.body.checks).toEqual({
      postgres: {
        status: 'connected',
        database: 'PostgreSQL',
        latencyMs: 4,
      },
    });

    const rawBody = JSON.stringify(res.body);
    expect(rawBody).not.toMatch(/password/i);
    expect(rawBody).not.toMatch(/postgresql:\/\/[^@\s]+@/i);
  });

  it('GET /api/ready should return 503 and not_ready status without leaking credentials when PostgreSQL is disconnected', async () => {
    mockedCheckPostgresHealth.mockResolvedValueOnce({
      status: 'disconnected',
      database: 'PostgreSQL',
      latencyMs: 12,
      error: 'Cannot reach PostgreSQL database server at localhost:5433. Verify Docker or host service.',
      category: 'network',
      code: 'P1001',
    });

    const res = await request(app).get('/api/ready');

    expect(mockedCheckPostgresHealth).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(503);
    expect(res.body).toHaveProperty('status', 'not_ready');
    expect(res.body).toHaveProperty('timestamp');
    expect(res.body.details).toContain('PostgreSQL connection check failed');
    expect(res.body.checks).toEqual({
      postgres: {
        status: 'disconnected',
        database: 'PostgreSQL',
        latencyMs: 12,
        error: 'Cannot reach PostgreSQL database server at localhost:5433. Verify Docker or host service.',
        category: 'network',
        code: 'P1001',
      },
    });

    // Critical check: Ensure no database passwords or raw connection strings are leaked
    const rawBody = JSON.stringify(res.body);
    expect(rawBody).not.toMatch(/password/i);
    expect(rawBody).not.toMatch(/postgresql:\/\/[^@\s]+@/i);
  });
});
