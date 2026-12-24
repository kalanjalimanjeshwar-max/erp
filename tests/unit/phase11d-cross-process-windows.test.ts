import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import type { Request, Response } from 'express';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/server/app.js';
import { HealthController } from '../../src/server/controllers/health.controller.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import { BackupStorageService } from '../../src/server/services/backup-storage.service.js';
import {
  BackupUploadStagingService,
  UPLOAD_LEASE_SUFFIX,
  renameWithNtfsRetry,
  unlinkWithNtfsRetry,
  validateSafeUploadFileName,
  type UploadLeaseRecord,
} from '../../src/server/services/backup-upload-staging.service.js';
import { RestoreReconcilerService } from '../../src/server/services/restore-reconciler.service.js';
import { requireFileSymlinkCapability } from '../helpers/symlink-capability.js';

const COMPANY_A_ID = '11111111-1111-4111-8111-111111111111';
const SUPER_ADMIN_A_ID = '22222222-2222-4222-8222-222222222222';

function makeMultipartStream(params: {
  boundary: string;
  fileName: string;
  payload: Buffer;
  extraFields?: Record<string, string>;
}): PassThrough & { headers: Record<string, string>; method: string; url: string } {
  const s = new PassThrough() as PassThrough & {
    headers: Record<string, string>;
    method: string;
    url: string;
  };
  s.headers = {
    'content-type': `multipart/form-data; boundary=${params.boundary}`,
  };
  s.method = 'POST';
  s.url = '/api/backups/verify-upload';
  // Delay ending stream until caller finishes assertions
  const chunks: Buffer[] = [];
  for (const [k, v] of Object.entries(params.extraFields || {})) {
    chunks.push(
      Buffer.from(
        `--${params.boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
        'utf8'
      )
    );
  }
  chunks.push(
    Buffer.from(
      `--${params.boundary}\r\nContent-Disposition: form-data; name="backupFile"; filename="${params.fileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
      'utf8'
    )
  );
  chunks.push(params.payload);
  s.write(Buffer.concat(chunks));
  return s;
}

describe('Phase 11D — Cross-Process Upload Leases (F-1), Readiness Auto-Retry (F-2) & Windows Compatibility', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'coreerp-p11d-f1f2-'));
    RestoreReconcilerService.resetStartupStateForTesting();
    BackupUploadStagingService.resetStateForTesting();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    RestoreReconcilerService.resetStartupStateForTesting();
    BackupUploadStagingService.resetStateForTesting();
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  });

  it('preserves an active upload owned by a separate child process during startup cleanup and reclaims it only after crash + lease expiry', async () => {
    const storageConfig = { storageRoot: tempDir };
    const stagingDir = await BackupUploadStagingService.ensureStagingDir(storageConfig);
    const uploadId = crypto.randomUUID();
    const archiveName = `upload-${uploadId}.coreerp-backup`;
    const archivePath = path.join(stagingDir, archiveName);
    const leasePath = `${archivePath}${UPLOAD_LEASE_SUFFIX}`;
    const ownerToken = crypto.randomBytes(16).toString('hex');

    // Spawn independent child process simulating Process A uploading & restoring a backup
    // while keeping its durable lease heartbeat alive past the stale mtime cutoff.
    const childScript = `
      const fs = require('node:fs');
      const path = require('node:path');
      const archivePath = process.argv[1];
      const leasePath = process.argv[2];
      const uploadId = process.argv[3];
      const ownerToken = process.argv[4];
      const archiveName = path.basename(archivePath);
      const oldDate = new Date(Date.now() - 3 * 60 * 60 * 1000);

      fs.writeFileSync(archivePath, Buffer.from('CERPBAK\\0CHILD-PROCESS-ARCHIVE'), { mode: 0o600 });
      fs.utimesSync(archivePath, oldDate, oldDate);

      let phase = 'STREAMING';
      const writeLease = () => {
        const now = Date.now();
        const tmp = leasePath + '.child.tmp';
        fs.writeFileSync(
          tmp,
          JSON.stringify({
            version: 1,
            uploadId,
            fileName: archiveName,
            ownerToken,
            pid: process.pid,
            hostname: 'child-node',
            processStartedAt: new Date(now).toISOString(),
            phase,
            createdAt: oldDate.toISOString(),
            heartbeatAt: new Date(now).toISOString(),
            expiresAt: new Date(now + 1200).toISOString(),
            leaseTtlMs: 1200,
          }),
          { mode: 0o600 }
        );
        fs.renameSync(tmp, leasePath);
      };

      writeLease();
      const timer = setInterval(writeLease, 250);
      process.stdout.write('READY\\n');

      process.stdin.on('data', (buf) => {
        const cmd = buf.toString('utf8').trim();
        if (cmd === 'RESTORING') {
          phase = 'RESTORING';
          writeLease();
          process.stdout.write('PHASE_RESTORING\\n');
        }
      });

      process.on('SIGTERM', () => {
        clearInterval(timer);
        process.exit(0);
      });
    `;

    const child = spawn(
      process.execPath,
      ['-e', childScript, archivePath, leasePath, uploadId, ownerToken],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );

    const waitForLine = (expected: string) =>
      new Promise<void>((resolve, reject) => {
        let out = '';
        const timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${expected}: ${out}`)), 5000);
        const onData = (chunk: Buffer) => {
          out += chunk.toString('utf8');
          if (out.includes(expected)) {
            clearTimeout(timeout);
            child.stdout.removeListener('data', onData);
            resolve();
          }
        };
        child.stdout.on('data', onData);
        child.once('exit', (code) => {
          clearTimeout(timeout);
          reject(new Error(`Child exited early with code ${code}: ${out}`));
        });
      });

    try {
      await waitForLine('READY');
      expect(fs.existsSync(archivePath)).toBe(true);
      expect(fs.existsSync(leasePath)).toBe(true);

      // Process B (this process) has an EMPTY activeUploadKeys set!
      expect(BackupUploadStagingService.isUploadFileActive(archivePath, storageConfig)).toBe(false);

      // Even though archive mtime is 3 hours old (> 1h maxAgeMs), active child lease MUST protect it
      const sweep1 = await BackupUploadStagingService.cleanupStaleUploadsWithReport(
        60 * 60 * 1000,
        storageConfig
      );
      expect(sweep1.removedCount).toBe(0);
      expect(sweep1.skippedActiveCount).toBe(1);
      expect(fs.existsSync(archivePath)).toBe(true);

      // Simulate child advancing into long-running RESTORING phase while file mtime stays old
      child.stdin.write('RESTORING\n');
      await waitForLine('PHASE_RESTORING');
      const restoringLease = JSON.parse(await fs.promises.readFile(leasePath, 'utf8')) as UploadLeaseRecord;
      expect(restoringLease.phase).toBe('RESTORING');

      const sweep2 = await BackupUploadStagingService.cleanupStaleUploadsWithReport(
        5 * 60 * 1000,
        storageConfig
      );
      expect(sweep2.removedCount).toBe(0);
      expect(sweep2.skippedActiveCount).toBe(1);
      expect(fs.existsSync(archivePath)).toBe(true);

      // Simulate abrupt crash (SIGKILL) with no cleanup hook
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));

      // Immediately after crash, lease has not yet expired -> still preserved
      const sweepBeforeExpiry = await BackupUploadStagingService.cleanupStaleUploadsWithReport(
        5 * 60 * 1000,
        storageConfig
      );
      expect(sweepBeforeExpiry.removedCount).toBe(0);
      expect(sweepBeforeExpiry.skippedActiveCount).toBe(1);
      expect(fs.existsSync(archivePath)).toBe(true);

      // Once lease expires, Process B cleanly reclaims BOTH archive and expired lease sidecar
      const sweepAfterExpiry = await BackupUploadStagingService.cleanupStaleUploadsWithReport(
        5 * 60 * 1000,
        storageConfig,
        { nowMs: Date.now() + 5000 }
      );
      expect(sweepAfterExpiry.removedCount).toBe(1);
      expect(fs.existsSync(archivePath)).toBe(false);
      expect(fs.existsSync(leasePath)).toBe(false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await new Promise<void>((resolve) => child.once('exit', () => resolve()));
      }
    }
  });

  it('keeps lease heartbeat alive across long-running VERIFYING/RESTORING phases, defends against PID reuse, and cleans orphan leases', async () => {
    const storageConfig = { storageRoot: tempDir };
    const stagingDir = await BackupUploadStagingService.ensureStagingDir(storageConfig);

    // 1. Live upload with short leaseTtlMs keeps heartbeat renewing across phases
    const boundary = '----CoreErpLeaseTest';
    const streamReq = makeMultipartStream({
      boundary,
      fileName: 'long-restore.coreerp-backup',
      payload: Buffer.from('CERPBAK\0LONG-RESTORE-PAYLOAD'),
      extraFields: { passphrase: 'Strong-Password-2026!' },
    });

    const uploadPromise = BackupUploadStagingService.streamMultipartBackupUpload(
      streamReq as unknown as Request,
      { storageConfig, leaseTtlMs: 1200 }
    );
    streamReq.end(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));

    const staged = await uploadPromise;
    try {
      expect(fs.existsSync(staged.leasePath)).toBe(true);
      const initialLease = JSON.parse(await fs.promises.readFile(staged.leasePath, 'utf8')) as UploadLeaseRecord;
      expect(initialLease.phase).toBe('STREAMING');
      expect(initialLease.ownerToken).toBe(staged.ownerToken);

      await staged.setPhase('RESTORING');
      const restoringLease = JSON.parse(await fs.promises.readFile(staged.leasePath, 'utf8')) as UploadLeaseRecord;
      expect(restoringLease.phase).toBe('RESTORING');

      // Backdate archive mtime by 4 hours and verify heartbeat keeps lease alive well past initial expiry
      const fourHoursAgo = new Date(Date.now() - 4 * 60 * 60 * 1000);
      await fs.promises.utimes(staged.tempFilePath, fourHoursAgo, fourHoursAgo);
      await new Promise((r) => setTimeout(r, 950));
      const refreshedLease = JSON.parse(await fs.promises.readFile(staged.leasePath, 'utf8')) as UploadLeaseRecord;
      expect(Date.parse(refreshedLease.heartbeatAt)).toBeGreaterThan(Date.parse(initialLease.heartbeatAt));
      expect(Date.parse(refreshedLease.expiresAt)).toBeGreaterThan(Date.now());
    } finally {
      await staged.cleanup();
    }
    expect(fs.existsSync(staged.tempFilePath)).toBe(false);
    expect(fs.existsSync(staged.leasePath)).toBe(false);

    // 2. PID reuse safety: expired lease bearing CURRENT live process.pid + different ownerToken is still reclaimed
    const pidReuseId = crypto.randomUUID();
    const pidReuseArchive = path.join(stagingDir, `upload-${pidReuseId}.coreerp-backup`);
    const pidReuseLease = `${pidReuseArchive}${UPLOAD_LEASE_SUFFIX}`;
    await fs.promises.writeFile(pidReuseArchive, Buffer.from('CERPBAK\0STALE-PID-REUSE'));
    await fs.promises.writeFile(
      pidReuseLease,
      JSON.stringify({
        version: 1,
        uploadId: pidReuseId,
        fileName: path.basename(pidReuseArchive),
        ownerToken: crypto.randomBytes(16).toString('hex'),
        pid: process.pid, // Matches THIS live process PID!
        hostname: os.hostname(),
        processStartedAt: new Date(Date.now() - 60_000).toISOString(),
        phase: 'RESTORING',
        createdAt: new Date(Date.now() - 60_000).toISOString(),
        heartbeatAt: new Date(Date.now() - 30_000).toISOString(),
        expiresAt: new Date(Date.now() - 5_000).toISOString(),
        leaseTtlMs: 10_000,
      }),
      { mode: 0o600 }
    );

    // 3. Orphan expired lease file + stale .lease.json.*.tmp file are reclaimed
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const orphanId = crypto.randomUUID();
    const orphanLease = path.join(stagingDir, `upload-${orphanId}.coreerp-backup${UPLOAD_LEASE_SUFFIX}`);
    await fs.promises.writeFile(
      orphanLease,
      JSON.stringify({
        version: 1,
        uploadId: orphanId,
        fileName: `upload-${orphanId}.coreerp-backup`,
        ownerToken: crypto.randomBytes(16).toString('hex'),
        pid: 99999,
        hostname: os.hostname(),
        processStartedAt: oldTime.toISOString(),
        phase: 'STREAMING',
        createdAt: oldTime.toISOString(),
        heartbeatAt: oldTime.toISOString(),
        expiresAt: new Date(Date.now() - 5_000).toISOString(),
        leaseTtlMs: 10_000,
      })
    );
    const orphanTmp = path.join(stagingDir, `upload-${orphanId}.coreerp-backup${UPLOAD_LEASE_SUFFIX}.abc123.tmp`);
    await fs.promises.writeFile(orphanTmp, '{}');
    await fs.promises.utimes(orphanTmp, oldTime, oldTime);

    const report = await BackupUploadStagingService.cleanupStaleUploadsWithReport(
      60 * 60 * 1000,
      storageConfig
    );
    expect(report.removedCount).toBe(1);
    expect(report.removedOrphanLeasesCount).toBe(1);
    expect(report.removedTempLeaseFilesCount).toBe(1);
    expect(report.skippedSymlinkCount).toBe(0);
    expect(fs.existsSync(pidReuseArchive)).toBe(false);
    expect(fs.existsSync(pidReuseLease)).toBe(false);
    expect(fs.existsSync(orphanLease)).toBe(false);
    expect(fs.existsSync(orphanTmp)).toBe(false);
  });

  it('fails closed on a symlinked upload lease sidecar without deleting the archive or external target', async (ctx) => {
    requireFileSymlinkCapability(ctx, 'phase11d symlinked lease sidecar');
    const storageConfig = { storageRoot: tempDir };
    const stagingDir = await BackupUploadStagingService.ensureStagingDir(storageConfig);

    // Symlinked lease file fails closed (archive MUST NOT be deleted)
    const symLeaseId = crypto.randomUUID();
    const symLeaseArchive = path.join(stagingDir, `upload-${symLeaseId}.coreerp-backup`);
    const symLeasePath = `${symLeaseArchive}${UPLOAD_LEASE_SUFFIX}`;
    const externalTarget = path.join(tempDir, 'outside.json');
    await fs.promises.writeFile(externalTarget, '{}');
    await fs.promises.writeFile(symLeaseArchive, Buffer.from('CERPBAK\0SYMLINK-LEASE'));
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fs.promises.utimes(symLeaseArchive, oldTime, oldTime);
    await fs.promises.symlink(externalTarget, symLeasePath);

    const report = await BackupUploadStagingService.cleanupStaleUploadsWithReport(
      60 * 60 * 1000,
      storageConfig
    );
    expect(report.removedCount).toBe(0);
    expect(report.skippedSymlinkCount).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(symLeaseArchive)).toBe(true);
    expect(fs.existsSync(externalTarget)).toBe(true);
  });

  it('retries transient startup cleanup failures automatically, keeps uploads 503 and /api/ready accurate until recovered, and does not block unrelated business routes (F-2)', async () => {
    const storageConfig = { storageRoot: tempDir };
    const stagingDir = await BackupUploadStagingService.ensureStagingDir(storageConfig);
    const fakeDb = {
      $queryRawUnsafe: vi.fn().mockResolvedValue([{ '?column?': 1 }]),
      company: { count: vi.fn().mockResolvedValue(1), findUnique: vi.fn().mockResolvedValue({ id: COMPANY_A_ID }) },
      user: {
        count: vi.fn().mockResolvedValue(1),
        findUnique: vi.fn().mockResolvedValue({
          id: SUPER_ADMIN_A_ID,
          companyId: COMPANY_A_ID,
          role: 'SUPER_ADMIN',
          isActive: true,
        }),
      },
      auditLog: { create: vi.fn().mockResolvedValue({ id: '1' }), findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;

    vi.spyOn(AuthService, 'verifySessionToken').mockReturnValue({
      userId: SUPER_ADMIN_A_ID,
      companyId: COMPANY_A_ID,
      email: 'admin@acme.test',
      role: 'SUPER_ADMIN',
      tokenVersion: 1,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue({
      id: SUPER_ADMIN_A_ID,
      userId: SUPER_ADMIN_A_ID,
      companyId: COMPANY_A_ID,
      email: 'admin@acme.test',
      fullName: 'Super Admin',
      role: 'SUPER_ADMIN',
      isActive: true,
      tokenVersion: 1,
      isPreview: false,
    });

    // Simulate transient EBUSY/EACCES on staging directory readdir during startup
    let failCount = 2;
    const realReaddir = fs.promises.readdir.bind(fs.promises);
    const readdirSpy = vi.spyOn(fs.promises, 'readdir').mockImplementation(async (target, opts) => {
      if (String(target) === stagingDir && failCount > 0) {
        failCount -= 1;
        const err = new Error('EACCES: transient NTFS antivirus lock') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return realReaddir(target as string, opts as Parameters<typeof fs.promises.readdir>[1]) as never;
    });

    const app = createApp();
    app.locals.prismaClient = fakeDb;
    app.locals.backupStorageConfig = storageConfig;

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const startupStatus = await RestoreReconcilerService.startStartupLifecycle({
      prismaClient: fakeDb,
      storageConfig,
      retryIntervalMs: 80,
      checkDbHealth: async () => ({ status: 'connected', latencyMs: 1 }),
    });

    // Unrelated business reconciliation is READY, while upload staging is retrying (fail-closed)
    expect(startupStatus.ready).toBe(true);
    const midState = BackupUploadStagingService.getUploadStagingReadiness(storageConfig);
    expect(midState.ready).toBe(false);
    expect(midState.retryable).toBe(true);
    expect(midState.lastErrorCode).toBe('EACCES');
    expect(midState.nextRetryAt).toBeTruthy();

    // Upload endpoint MUST fail closed with 503 UPLOAD_STAGING_NOT_READY
    const blockedUpload = await request(app)
      .post('/api/backups/verify-upload')
      .set('Authorization', 'Bearer test-token')
      .field('passphrase', 'Strong-Pass-2026!')
      .attach('backupFile', Buffer.from('CERPBAK\x0012345'), 'test.coreerp-backup');
    expect(blockedUpload.status).toBe(503);
    expect(blockedUpload.body.error.code).toBe('UPLOAD_STAGING_NOT_READY');

    // Unrelated business endpoint (GET /api/backups list) is NOT blocked by upload staging retry
    const listRes = await request(app)
      .get('/api/backups')
      .set('Authorization', 'Bearer test-token');
    expect(listRes.status).toBe(200);

    // /api/ready accurately reports uploadStaging retrying (503) and triggers retry attempt #2
    let readyStatus = 0;
    let readyBody: Record<string, unknown> = {};
    const mockRes = {
      status(code: number) {
        readyStatus = code;
        return this;
      },
      json(body: Record<string, unknown>) {
        readyBody = body;
        return this;
      },
    } as unknown as Response;

    await HealthController.executeReadiness({} as Request, mockRes, {
      client: fakeDb,
      storageConfig,
      targetUrl: 'postgresql://u:p@127.0.0.1:5432/test',
      skipPortCheck: true,
    });
    expect(readyStatus).toBe(503);
    expect((readyBody.checks as { postgres?: { status: string } }).postgres?.status).toBe('connected');
    expect((readyBody.checks as { uploadStaging?: { status: string } }).uploadStaging?.status).toBe('retrying');

    // Automatic retry recovers once transient EACCES clears -> /api/ready becomes 200 ready
    await vi.waitFor(
      () => {
        expect(BackupUploadStagingService.getUploadStagingReadiness(storageConfig).ready).toBe(true);
      },
      { timeout: 2500, interval: 40 }
    );

    await HealthController.executeReadiness({} as Request, mockRes, {
      client: fakeDb,
      storageConfig,
      targetUrl: 'postgresql://u:p@127.0.0.1:5432/test',
      skipPortCheck: true,
    });
    expect(readyStatus).toBe(200);
    expect((readyBody.checks as { postgres?: { status: string } }).postgres?.status).toBe('connected');
    expect((readyBody.checks as { uploadStaging?: { status: string } }).uploadStaging?.status).toBe('ready');

    // Upload endpoint now passes the readiness gate (returns 400 on dummy payload instead of 503)
    const recoveredUpload = await request(app)
      .post('/api/backups/verify-upload')
      .set('Authorization', 'Bearer test-token')
      .field('passphrase', 'Strong-Pass-2026!')
      .attach('backupFile', Buffer.from('NOT-VALID'), 'test.coreerp-backup');
    expect(recoveredUpload.status).not.toBe(503);

    readdirSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('handles Windows reserved filenames, NTFS transient EBUSY/EACCES rename/unlink retries, and F-4 sweep serialization', async () => {
    // 1. Windows reserved device names rejected
    expect(() => validateSafeUploadFileName('CON.coreerp-backup')).toThrow(/reserved/i);
    expect(() => validateSafeUploadFileName('nul.coreerp-backup')).toThrow(/reserved/i);
    expect(() => validateSafeUploadFileName('COM1.coreerp-backup')).toThrow(/reserved/i);
    expect(() => validateSafeUploadFileName('LPT9.coreerp-backup')).toThrow(/reserved/i);
    expect(validateSafeUploadFileName('company_backup.coreerp-backup')).toBe('company_backup.coreerp-backup');

    // 2. NTFS retry helpers recover from transient EBUSY/EACCES/EPERM
    const src = path.join(tempDir, 'src.tmp');
    const dest = path.join(tempDir, 'dest.lease.json');
    await fs.promises.writeFile(src, '{}');

    let renameAttempts = 0;
    const realRename = fs.promises.rename.bind(fs.promises);
    const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (a, b) => {
      renameAttempts += 1;
      if (renameAttempts === 1) {
        const err = new Error('EBUSY') as NodeJS.ErrnoException;
        err.code = 'EBUSY';
        throw err;
      }
      if (renameAttempts === 2) {
        const err = new Error('EPERM') as NodeJS.ErrnoException;
        err.code = 'EPERM';
        throw err;
      }
      return realRename(a, b);
    });
    await renameWithNtfsRetry(src, dest);
    expect(renameAttempts).toBe(3);
    expect(fs.existsSync(dest)).toBe(true);
    renameSpy.mockRestore();

    let unlinkAttempts = 0;
    const realUnlink = fs.promises.unlink.bind(fs.promises);
    const unlinkSpy = vi.spyOn(fs.promises, 'unlink').mockImplementation(async (a) => {
      unlinkAttempts += 1;
      if (unlinkAttempts === 1) {
        const err = new Error('EACCES') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return realUnlink(a);
    });
    await unlinkWithNtfsRetry(dest);
    expect(unlinkAttempts).toBe(2);
    expect(fs.existsSync(dest)).toBe(false);
    unlinkSpy.mockRestore();

    // 3. F-4: concurrent sweeps with different maxAgeMs do not silently return the wrong caller's report
    const storageConfig = { storageRoot: tempDir };
    const stagingDir = await BackupUploadStagingService.ensureStagingDir(storageConfig);
    const thirtyMinOld = path.join(stagingDir, `upload-${crypto.randomUUID()}.coreerp-backup`);
    await fs.promises.writeFile(thirtyMinOld, Buffer.from('CERPBAK\0THIRTY-MIN'));
    const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000);
    await fs.promises.utimes(thirtyMinOld, thirtyMinAgo, thirtyMinAgo);

    const [oneHourReport, tenMinReport] = await Promise.all([
      BackupUploadStagingService.cleanupStaleUploadsWithReport(60 * 60 * 1000, storageConfig),
      BackupUploadStagingService.cleanupStaleUploadsWithReport(10 * 60 * 1000, storageConfig),
    ]);
    expect(oneHourReport.removedCount).toBe(0);
    expect(tenMinReport.removedCount).toBe(1);
    expect(fs.existsSync(thirtyMinOld)).toBe(false);
  });
});
