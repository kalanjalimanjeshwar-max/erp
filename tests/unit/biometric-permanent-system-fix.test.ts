import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import {
  buildZkTcpFrame,
  decodeAttendancePayload,
  extractZkTcpFrames,
  ZK_CMD,
  ZK_FCT,
  ZKTecoTcpAdapter,
  ZkProtocolError,
} from '../../bridges/essl-x2008-bridge/src/protocol/zkteco-tcp.adapter.js';
import { BiometricBridgeRunner } from '../../bridges/essl-x2008-bridge/src/bridge-runner.js';
import { loadBridgeConfig } from '../../bridges/essl-x2008-bridge/src/config.js';
import { CheckpointStore } from '../../bridges/essl-x2008-bridge/src/checkpoint-store.js';
import { BridgeHealthServer } from '../../bridges/essl-x2008-bridge/src/health-server.js';
import { BridgeLogger } from '../../bridges/essl-x2008-bridge/src/logger.js';
import type {
  BridgeConfig,
  DeviceAttendanceRecord,
  DeviceInfo,
  IBiometricProtocolAdapter,
} from '../../bridges/essl-x2008-bridge/src/types.js';
import type {
  BatchSubmitResult,
  HeartbeatPayload,
  HeartbeatResult,
  ICoreErpClient,
} from '../../bridges/essl-x2008-bridge/src/coreerp-client.js';
import { prisma } from '../../src/server/db/client.js';
import { BiometricService } from '../../src/server/services/biometric.service.js';
import { BiometricController } from '../../src/server/controllers/biometric.controller.js';
import { BiometricMappingService } from '../../src/server/services/biometric-mapping.service.js';
import { PunchReconciliationService } from '../../src/server/services/punch-reconciliation.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { AutoCheckoutScheduler } from '../../src/server/services/auto-checkout.scheduler.js';
import { AutoCheckoutService } from '../../src/server/services/auto-checkout.service.js';

function encodeZkTimestamp(dt: {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}): number {
  return (
    ((((((dt.year - 2000) * 12 + (dt.month - 1)) * 31 + (dt.day - 1)) * 24 + dt.hour) * 60 +
      dt.minute) *
      60 +
      dt.second) >>>
    0
  );
}

function build40ByteAttendanceRecord(params: {
  uid: number;
  userId: string;
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  verifyCode?: number;
  inOutCode?: number;
}): Buffer {
  const buf = Buffer.alloc(40, 0);
  buf.writeUInt16LE(params.uid, 0);
  buf.write(params.userId, 2, Math.min(24, params.userId.length), 'ascii');
  buf.writeUInt8(params.verifyCode ?? 1, 26);
  const packed = encodeZkTimestamp({
    year: params.year,
    month: params.month,
    day: params.day,
    hour: params.hour,
    minute: params.minute,
    second: params.second,
  });
  buf.writeUInt32LE(packed, 27);
  buf.writeUInt8(params.inOutCode ?? 0, 31);
  buf.writeUInt32LE(0, 32);
  return buf;
}

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'coreerp-bio-fix-'));
}

function seedValidCheckpoint(
  dataDir: string,
  terminalId: string,
  serialNumber: string,
  watermarkIso: string
): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'checkpoints.json'),
    JSON.stringify(
      {
        version: 1,
        updatedAt: watermarkIso,
        terminals: {
          [terminalId]: {
            terminalKey: terminalId,
            serialNumber,
            lastSyncedPunchTimeIso: watermarkIso,
            lastSyncedDevicePunchId: null,
            recentPunchIds: [],
            pendingQueue: [],
            lastSuccessfulHeartbeatAt: null,
            lastSuccessfulSyncAt: watermarkIso,
            lastSyncAttemptAt: watermarkIso,
            lastProcessedPunchCount: 0,
            lastError: null,
          },
        },
      },
      null,
      2
    ),
    'utf8'
  );
}

function createBaseBridgeConfig(tmpDir: string, syncMode: 'FULL' | 'USER_SYNC_ONLY' = 'FULL'): BridgeConfig {
  return {
    coreErpBaseUrl: 'http://127.0.0.1:3000',
    allowInsecureHttp: true,
    bridgeHost: 'test-bridge-host',
    bridgeVersion: '1.0.0',
    syncMode,
    healthPort: 0,
    healthHost: '127.0.0.1',
    dataDir: path.join(tmpDir, 'data'),
    logDir: path.join(tmpDir, 'logs'),
    logLevel: 'error',
    batchSize: 100,
    pollIntervalMs: 60_000,
    heartbeatIntervalMs: 60_000,
    deviceHealthCheckIntervalMs: 60_000,
    jobPollIntervalMs: 60_000,
    connectTimeoutMs: 2000,
    maxBackoffMs: 5000,
    dpapiStorePath: path.join(tmpDir, 'data', 'credentials.dpapi.json'),
    terminals: [
      {
        id: 'term-x2008',
        name: 'Main Gate X2008',
        serialNumber: 'NFZ8252800275',
        ipAddress: '127.0.0.1',
        port: 4370,
        deviceTimezone: 'Asia/Kolkata',
        apiKey: 'bio_live_test_secret_key_do_not_leak_12345',
        enabled: true,
      },
    ],
  };
}

describe('CoreERP Permanent Biometric & Attendance System Fix — Regression Suite', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failure
      }
    }
  });

  describe('1. ZKTeco TCP Adapter — Truncation Detection & Ver 6.60 Buffered Attendance Fallback', () => {
    it('rejects truncated 4-byte-header attendance payloads even on 40-byte boundaries instead of silently dropping newest tail records', () => {
      const rec1 = build40ByteAttendanceRecord({
        uid: 1,
        userId: '101',
        year: 2026,
        month: 12,
        day: 2,
        hour: 9,
        minute: 0,
        second: 0,
      });
      const rec2 = build40ByteAttendanceRecord({
        uid: 1,
        userId: '101',
        year: 2026,
        month: 12,
        day: 2,
        hour: 13,
        minute: 0,
        second: 0,
      });
      // Header declares 3 records (120 bytes) while only 2 records (80 bytes) arrived
      const truncated = Buffer.alloc(4 + 80);
      truncated.writeUInt32LE(120, 0);
      rec1.copy(truncated, 4);
      rec2.copy(truncated, 44);

      expect(() => decodeAttendancePayload(truncated)).toThrow(ZkProtocolError);
      expect(() => decodeAttendancePayload(truncated)).toThrow(/Truncated ZK attendance payload/i);
    });

    it('falls back to Ver 6.60 CMD_PREPARE_BUFFER + CMD_READ_BUFFER when direct CMD_ATTLOG_RRQ truncates tail records below CMD_GET_FREE_SIZES count', async () => {
      const records = [
        build40ByteAttendanceRecord({ uid: 1, userId: '101', year: 2026, month: 12, day: 2, hour: 9, minute: 0, second: 0 }),
        build40ByteAttendanceRecord({ uid: 1, userId: '101', year: 2026, month: 12, day: 2, hour: 12, minute: 30, second: 0 }),
        build40ByteAttendanceRecord({ uid: 1, userId: '101', year: 2026, month: 12, day: 2, hour: 17, minute: 45, second: 0 }),
      ];
      const fullBody = Buffer.concat(records);
      const fullPayload = Buffer.alloc(4 + fullBody.length);
      fullPayload.writeUInt32LE(fullBody.length, 0);
      fullBody.copy(fullPayload, 4);

      let preparedBuffer = Buffer.alloc(0);
      let usedPrepareBufferForAttlog = false;

      const server = net.createServer((socket) => {
        let rxBuf: Buffer = Buffer.alloc(0);
        const sessionId = 4242;

        socket.on('data', (chunk) => {
          rxBuf = Buffer.concat([rxBuf, chunk]);
          const { frames, remaining } = extractZkTcpFrames(rxBuf);
          rxBuf = remaining;

          for (const frame of frames) {
            if (frame.command === ZK_CMD.CONNECT) {
              socket.write(buildZkTcpFrame(ZK_CMD.ACK_OK, sessionId, frame.replyId));
            } else if (frame.command === ZK_CMD.GET_FREE_SIZES) {
              const buf = Buffer.alloc(80, 0);
              buf.writeInt32LE(5, 16);
              buf.writeInt32LE(5, 24);
              buf.writeInt32LE(records.length, 32); // Device reports 3 attendance logs
              socket.write(buildZkTcpFrame(ZK_CMD.ACK_OK, sessionId, frame.replyId, buf));
            } else if (frame.command === ZK_CMD.ATTLOG_RRQ) {
              // Simulate direct CMD_ATTLOG_RRQ silently returning only 2 of 3 records (tail missing!)
              const partialBody = Buffer.concat(records.slice(0, 2));
              const partialPayload = Buffer.alloc(4 + partialBody.length);
              partialPayload.writeUInt32LE(partialBody.length, 0);
              partialBody.copy(partialPayload, 4);
              socket.write(buildZkTcpFrame(ZK_CMD.ACK_DATA, sessionId, frame.replyId, partialPayload));
            } else if (frame.command === ZK_CMD.PREPARE_BUFFER) {
              const subCmd = frame.payload.readInt16LE(1);
              const fct = frame.payload.readInt32LE(3);
              if (subCmd === ZK_CMD.ATTLOG_RRQ && fct === ZK_FCT.ATTLOG) {
                usedPrepareBufferForAttlog = true;
                preparedBuffer = fullPayload;
                const resp = Buffer.alloc(9, 0);
                resp.writeUInt8(1, 0);
                resp.writeUInt32LE(preparedBuffer.length, 1);
                resp.writeUInt32LE(preparedBuffer.length, 5);
                socket.write(buildZkTcpFrame(ZK_CMD.ACK_OK, sessionId, frame.replyId, resp));
              } else {
                socket.write(buildZkTcpFrame(ZK_CMD.ACK_ERROR, sessionId, frame.replyId));
              }
            } else if (frame.command === ZK_CMD.READ_BUFFER) {
              const offset = frame.payload.readInt32LE(0);
              const len = frame.payload.readInt32LE(4);
              socket.write(
                buildZkTcpFrame(ZK_CMD.ACK_DATA, sessionId, frame.replyId, preparedBuffer.subarray(offset, offset + len))
              );
            } else if (frame.command === ZK_CMD.FREE_DATA || frame.command === ZK_CMD.EXIT) {
              socket.write(buildZkTcpFrame(ZK_CMD.ACK_OK, sessionId, frame.replyId));
            }
          }
        });
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address() as net.AddressInfo;

      try {
        const adapter = new ZKTecoTcpAdapter({ maxChunkBytes: 64 });
        await adapter.connect({ host: '127.0.0.1', port: addr.port, timeoutMs: 2000 });
        const logs = await adapter.getAttendanceLogs();
        await adapter.disconnect();

        expect(usedPrepareBufferForAttlog).toBe(true);
        expect(logs).toHaveLength(3);
        expect(logs[2].localDateTime).toMatchObject({ hour: 17, minute: 45, second: 0 });
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  describe('2. Bridge Runner — Sequential Punches, Poll-Loop Drain, Wake Recovery & Honest /health', () => {
    it('detects 1st, 2nd, and 3rd same-day CHECK_IN punches across sequential polls and updates observability telemetry', async () => {
      const tmpDir = makeTempDir();
      tempDirs.push(tmpDir);
      const cfg = createBaseBridgeConfig(tmpDir, 'FULL');
      seedValidCheckpoint(cfg.dataDir, 'term-x2008', 'NFZ8252800275', '2026-12-01T18:30:00.000Z');

      const deviceLogs: DeviceAttendanceRecord[] = [
        {
          uid: 1,
          userEnrollmentId: '101',
          localDateTime: { year: 2026, month: 12, day: 2, hour: 9, minute: 0, second: 0 },
          verifyCode: 1,
          verifyType: 'FINGERPRINT',
          inOutCode: 0,
          inOutMode: 'CHECK_IN',
          workCode: 0,
          recordSequence: 0,
        },
      ];

      const submittedBatches: Array<Array<{ devicePunchId: string; punchTime: string }>> = [];
      const mockClient: ICoreErpClient = {
        sendHeartbeat: vi.fn(async (): Promise<HeartbeatResult> => ({
          success: true,
          serverTime: '2026-12-02T06:00:00.000Z',
          terminalId: 'term-x2008',
          terminalName: 'Main Gate X2008',
          status: 'ONLINE',
        })),
        submitPunches: vi.fn(async (_key, _sn, punches): Promise<BatchSubmitResult> => {
          submittedBatches.push(punches.map((p) => ({ devicePunchId: p.devicePunchId, punchTime: p.punchTime })));
          return {
            success: true,
            totalReceived: punches.length,
            inserted: punches.length,
            duplicates: 0,
            unmappedEmployees: 0,
            terminalId: 'term-x2008',
            terminalName: 'Main Gate X2008',
          };
        }),
        syncUsers: vi.fn(),
      };

      const adapterFactory = (): IBiometricProtocolAdapter => ({
        protocolName: 'mock-zk',
        connect: vi.fn(async () => undefined),
        getDeviceInfo: vi.fn(async (): Promise<DeviceInfo> => ({
          serialNumber: 'NFZ8252800275',
          platform: 'ZLM60_TFT',
          fingerprintAlgorithm: 'VX10.0',
          firmwareVersion: 'Ver 6.60',
          deviceName: 'X2008',
          oemVendor: 'eSSL',
        })),
        getAttendanceLogs: vi.fn(async () => [...deviceLogs]),
        disconnect: vi.fn(async () => undefined),
      });

      const runner = new BiometricBridgeRunner({
        config: cfg,
        logger: new BridgeLogger({ level: 'error', logDir: cfg.logDir }),
        checkpointStore: new CheckpointStore(cfg.dataDir),
        coreErpClient: mockClient,
        adapterFactory,
        nowProvider: () => new Date('2026-12-02T12:00:00.000Z'), // 17:30 IST
      });

      // Poll 1: 1st punch (09:00 IST)
      const r1 = await runner.syncTerminalOnce('term-x2008');
      expect(r1.uploadedCount).toBe(1);

      // Employee punches a 2nd time (12:30 IST — raw device still sends CHECK_IN)
      deviceLogs.push({
        uid: 1,
        userEnrollmentId: '101',
        localDateTime: { year: 2026, month: 12, day: 2, hour: 12, minute: 30, second: 0 },
        verifyCode: 1,
        verifyType: 'FINGERPRINT',
        inOutCode: 0,
        inOutMode: 'CHECK_IN',
        workCode: 0,
        recordSequence: 1,
      });

      const r2 = await runner.syncTerminalOnce('term-x2008');
      expect(r2.uploadedCount).toBe(1);

      // Employee punches a 3rd time (13:30 IST — raw device still sends CHECK_IN)
      deviceLogs.push({
        uid: 1,
        userEnrollmentId: '101',
        localDateTime: { year: 2026, month: 12, day: 2, hour: 13, minute: 30, second: 0 },
        verifyCode: 1,
        verifyType: 'FINGERPRINT',
        inOutCode: 0,
        inOutMode: 'CHECK_IN',
        workCode: 0,
        recordSequence: 2,
      });

      const r3 = await runner.syncTerminalOnce('term-x2008');
      expect(r3.uploadedCount).toBe(1);

      expect(submittedBatches).toHaveLength(3);
      expect(submittedBatches[0][0].punchTime).toBe('2026-12-02T03:30:00.000Z');
      expect(submittedBatches[1][0].punchTime).toBe('2026-12-02T07:00:00.000Z');
      expect(submittedBatches[2][0].punchTime).toBe('2026-12-02T08:00:00.000Z');

      const snap = runner.getStatusSnapshot();
      expect(snap.terminals[0].lastPulledRecordCount).toBe(3);
      expect(snap.terminals[0].lastUploadedPunchCount).toBe(1);
      expect(snap.terminals[0].lastSyncedPunchTimeIso).toBe('2026-12-02T08:00:00.000Z');
      expect(snap.terminals[0].latestPulledPunchTimeIso).toBe('2026-12-02T08:00:00.000Z');
      expect(snap.terminals[0].punchPollingEnabled).toBe(true);
    });

    it('drains deferredPunchSyncPending when runTerminalUserSync returns early on claim=false and resumes FULL polling on triggerImmediateRecoveryAll', async () => {
      const tmpDir = makeTempDir();
      tempDirs.push(tmpDir);
      const cfg = createBaseBridgeConfig(tmpDir, 'FULL');
      seedValidCheckpoint(cfg.dataDir, 'term-x2008', 'NFZ8252800275', '2026-12-01T18:30:00.000Z');

      let pollCalls = 0;
      const mockClient: ICoreErpClient = {
        sendHeartbeat: vi.fn(async (): Promise<HeartbeatResult> => ({
          success: true,
          serverTime: '2026-12-02T06:00:00.000Z',
          terminalId: 'term-x2008',
          terminalName: 'Main Gate X2008',
          status: 'ONLINE',
        })),
        submitPunches: vi.fn(async () => ({
          success: true,
          totalReceived: 0,
          inserted: 0,
          duplicates: 0,
          unmappedEmployees: 0,
          terminalId: 'term-x2008',
          terminalName: 'Main Gate X2008',
        })),
        syncUsers: vi.fn(),
        claimUserSyncJob: vi.fn(async () => ({
          success: true,
          claimed: false,
          terminalId: 'term-x2008',
          job: null,
        })),
      };

      const adapterFactory = (): IBiometricProtocolAdapter => ({
        protocolName: 'mock-zk',
        connect: vi.fn(async () => undefined),
        getDeviceInfo: vi.fn(async (): Promise<DeviceInfo> => ({
          serialNumber: 'NFZ8252800275',
          platform: 'ZLM60_TFT',
          fingerprintAlgorithm: 'VX10.0',
          firmwareVersion: 'Ver 6.60',
          deviceName: 'X2008',
          oemVendor: 'eSSL',
        })),
        getAttendanceLogs: vi.fn(async () => {
          pollCalls += 1;
          return [];
        }),
        disconnect: vi.fn(async () => undefined),
      });

      const runner = new BiometricBridgeRunner({
        config: cfg,
        logger: new BridgeLogger({ level: 'error', logDir: cfg.logDir }),
        checkpointStore: new CheckpointStore(cfg.dataDir),
        coreErpClient: mockClient,
        adapterFactory,
        nowProvider: () => new Date('2026-12-02T06:00:00.000Z'),
      });

      await runner.start();
      // Wait for initial startup tasks to settle
      await new Promise((r) => setTimeout(r, 80));
      const pollsAfterStart = pollCalls;
      expect(pollsAfterStart).toBeGreaterThanOrEqual(1);

      // Simulate a deferred punch poll pending when runTerminalUserSync receives claimed=false
      const ctrl = (runner as any).controllers.get('term-x2008');
      ctrl.deferredPunchSyncPending = true;
      await (runner as any).runTerminalUserSync('term-x2008');
      await new Promise((r) => setTimeout(r, 60));
      expect(ctrl.deferredPunchSyncPending).toBe(false);
      expect(pollCalls).toBeGreaterThan(pollsAfterStart);

      // Simulate Windows sleep/wake recovery triggering FULL-mode poll immediately
      const pollsBeforeWake = pollCalls;
      runner.triggerImmediateRecoveryAll();
      await new Promise((r) => setTimeout(r, 80));
      expect(pollCalls).toBeGreaterThan(pollsBeforeWake);

      await runner.stop();
    });

    it('reports honest HTTP 503 Blocked on /health when syncMode is USER_SYNC_ONLY and HTTP 200 Healthy when FULL & connected', async () => {
      const tmpDir = makeTempDir();
      tempDirs.push(tmpDir);

      // Case A: USER_SYNC_ONLY -> MUST return 503 Blocked, never 200 ok
      const blockedCfg = createBaseBridgeConfig(tmpDir, 'USER_SYNC_ONLY');
      const blockedRunner = new BiometricBridgeRunner({
        config: blockedCfg,
        logger: new BridgeLogger({ level: 'error', logDir: blockedCfg.logDir }),
        checkpointStore: new CheckpointStore(blockedCfg.dataDir),
        coreErpClient: {
          sendHeartbeat: vi.fn(async () => ({
            success: true,
            serverTime: new Date().toISOString(),
            terminalId: 'term-x2008',
            terminalName: 'Main Gate X2008',
            status: 'ONLINE',
          })),
          submitPunches: vi.fn(),
          syncUsers: vi.fn(),
        },
        adapterFactory: () => ({
          protocolName: 'mock-zk',
          connect: vi.fn(async () => undefined),
          getDeviceInfo: vi.fn(async () => ({
            serialNumber: 'NFZ8252800275',
            platform: 'ZLM60_TFT',
            fingerprintAlgorithm: 'VX10.0',
            firmwareVersion: 'Ver 6.60',
            deviceName: 'X2008',
            oemVendor: 'eSSL',
          })),
          getAttendanceLogs: vi.fn(async () => []),
          disconnect: vi.fn(async () => undefined),
        }),
      });

      const serverA = new BridgeHealthServer({
        host: '127.0.0.1',
        port: 0,
        runner: blockedRunner,
        logger: new BridgeLogger({ level: 'error', logDir: blockedCfg.logDir }),
      });

      await blockedRunner.start();
      await serverA.start();
      await new Promise((r) => setTimeout(r, 60));

      try {
        const portA = ((serverA as any).server.address() as net.AddressInfo).port;
        const respA = await fetch(`http://127.0.0.1:${portA}/health`);
        const bodyA = await respA.json();
        expect(respA.status).toBe(503);
        expect(bodyA.healthState).toBe('Blocked');
        expect(bodyA.status).toBe('blocked');
        expect(bodyA.punchPollingEnabled).toBe(false);
        expect(bodyA.punchSyncBlockedCount).toBe(1);
      } finally {
        await blockedRunner.stop();
        await serverA.stop();
      }

      // Case B: FULL mode with valid checkpoint + connected bridge & device -> HTTP 200 Healthy
      const tmpDirB = makeTempDir();
      tempDirs.push(tmpDirB);
      const healthyCfg = createBaseBridgeConfig(tmpDirB, 'FULL');
      seedValidCheckpoint(healthyCfg.dataDir, 'term-x2008', 'NFZ8252800275', '2026-12-01T18:30:00.000Z');
      let lastHeartbeatPayload: HeartbeatPayload | null = null;

      const healthyRunner = new BiometricBridgeRunner({
        config: healthyCfg,
        logger: new BridgeLogger({ level: 'error', logDir: healthyCfg.logDir }),
        checkpointStore: new CheckpointStore(healthyCfg.dataDir),
        coreErpClient: {
          sendHeartbeat: vi.fn(async (_k, _sn, payload) => {
            lastHeartbeatPayload = payload;
            return {
              success: true,
              serverTime: new Date().toISOString(),
              terminalId: 'term-x2008',
              terminalName: 'Main Gate X2008',
              status: 'ONLINE',
            };
          }),
          submitPunches: vi.fn(async () => ({
            success: true,
            totalReceived: 0,
            inserted: 0,
            duplicates: 0,
            unmappedEmployees: 0,
            terminalId: 'term-x2008',
            terminalName: 'Main Gate X2008',
          })),
          syncUsers: vi.fn(),
        },
        adapterFactory: () => ({
          protocolName: 'mock-zk',
          connect: vi.fn(async () => undefined),
          getDeviceInfo: vi.fn(async () => ({
            serialNumber: 'NFZ8252800275',
            platform: 'ZLM60_TFT',
            fingerprintAlgorithm: 'VX10.0',
            firmwareVersion: 'Ver 6.60',
            deviceName: 'X2008',
            oemVendor: 'eSSL',
          })),
          getAttendanceLogs: vi.fn(async () => []),
          disconnect: vi.fn(async () => undefined),
        }),
        nowProvider: () => new Date('2026-12-02T06:00:00.000Z'),
      });

      const serverB = new BridgeHealthServer({
        host: '127.0.0.1',
        port: 0,
        runner: healthyRunner,
        logger: new BridgeLogger({ level: 'error', logDir: healthyCfg.logDir }),
      });

      await healthyRunner.start();
      await serverB.start();
      await new Promise((r) => setTimeout(r, 80));

      try {
        const portB = ((serverB as any).server.address() as net.AddressInfo).port;
        const respB = await fetch(`http://127.0.0.1:${portB}/health`);
        const bodyB = await respB.json();
        expect(respB.status).toBe(200);
        expect(bodyB.status).toBe('ok');
        expect(bodyB.healthState).toBe('Healthy');
        expect(bodyB.punchPollingEnabled).toBe(true);
        expect(lastHeartbeatPayload?.syncMode).toBe('FULL');
        expect(lastHeartbeatPayload?.punchSyncBlocked).toBe(false);
      } finally {
        await healthyRunner.stop();
        await serverB.stop();
      }
    });
  });

  describe('3. Backend Automatic Scoped Reconciliation on Ingestion (Zero Historical Leakage)', () => {
    const companyId = 'comp-auto-rec';
    const terminalId = 'term-auto-rec';
    const mockTerminal = {
      id: terminalId,
      companyId,
      name: 'Main Gate X2008',
      deviceSerialNumber: 'NFZ8252800275',
      registeredByUserId: 'admin-1',
      isActive: true,
    };

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-02T14:00:00.000Z')); // 19:30 IST on 2026-12-02
    });

    it('automatically reconciles ONLY exact newly inserted current-day punch IDs chronologically and NEVER touches unrelated or historical PENDING rows', async () => {
      vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({ timezone: 'Asia/Kolkata' } as any);
      vi.spyOn(BiometricMappingService, 'resolveBatchForTerminal').mockResolvedValue(
        new Map([['101', 'emp-101']])
      );
      vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.companySetting, 'upsert').mockResolvedValue({} as any);
      vi.spyOn(AuditService, 'log').mockResolvedValue(undefined);

      // In-memory store containing 2 historical/unrelated PENDING rows + newly inserted current-day rows
      const rawLogs: Array<{
        id: string;
        companyId: string;
        terminalId: string;
        userEnrollmentId: string;
        punchTime: Date;
        inOutMode: string;
        verifyType: string;
        syncStatus: string;
        errorMessage: string | null;
        idempotencyKey: string;
        matchedEmployeeId: string | null;
        createdAt: Date;
      }> = [
        {
          id: 'historical-pending-1',
          companyId,
          terminalId,
          userEnrollmentId: '101',
          punchTime: new Date('2026-11-23T03:30:00.000Z'), // Historical (9 days ago)
          inOutMode: 'CHECK_IN',
          verifyType: 'FINGERPRINT',
          syncStatus: 'PENDING',
          errorMessage: null,
          idempotencyKey: 'hist-key-1',
          matchedEmployeeId: 'emp-101',
          createdAt: new Date('2026-11-23T03:30:00.000Z'),
        },
        {
          id: 'unrelated-today-pending-other',
          companyId,
          terminalId,
          userEnrollmentId: '202',
          punchTime: new Date('2026-12-02T03:45:00.000Z'), // Today, but NOT inserted by this request
          inOutMode: 'CHECK_IN',
          verifyType: 'FINGERPRINT',
          syncStatus: 'PENDING',
          errorMessage: null,
          idempotencyKey: 'unrelated-today-key',
          matchedEmployeeId: 'emp-202',
          createdAt: new Date('2026-12-02T03:45:00.000Z'),
        },
      ];

      let nextId = 1;
      vi.spyOn(prisma.rawPunchLog, 'findMany').mockImplementation((async (args: any) => {
        const where = args?.where || {};
        return rawLogs
          .filter((r) => {
            if (where.companyId && r.companyId !== where.companyId) return false;
            if (where.terminalId && r.terminalId !== where.terminalId) return false;
            if (where.syncStatus && r.syncStatus !== where.syncStatus) return false;
            if (where.id?.in && !where.id.in.includes(r.id)) return false;
            if (where.idempotencyKey?.in && !where.idempotencyKey.in.includes(r.idempotencyKey)) {
              return false;
            }
            if (where.punchTime?.gte && r.punchTime < where.punchTime.gte) return false;
            if (where.punchTime?.lte && r.punchTime > where.punchTime.lte) return false;
            return true;
          })
          .sort((a, b) => a.punchTime.getTime() - b.punchTime.getTime());
      }) as any);

      const reconciledIds: string[] = [];
      const reconcilePunchSpy = vi
        .spyOn(PunchReconciliationService, 'reconcilePunch')
        .mockImplementation(async (punchId: string) => {
          reconciledIds.push(punchId);
          const row = rawLogs.find((r) => r.id === punchId)!;
          row.syncStatus = 'PROCESSED';
          return {
            punchId,
            userEnrollmentId: row.userEnrollmentId,
            matchedEmployeeId: row.matchedEmployeeId,
            workDate: '2026-12-02',
            status: 'PROCESSED',
            message: 'Reconciled chronologically.',
          };
        });

      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) =>
        cb({
          rawPunchLog: {
            createManyAndReturn: vi.fn(async ({ data }: any) => {
              const inserted: Array<{ id: string }> = [];
              for (const item of data) {
                const id = `new-today-${nextId++}`;
                rawLogs.push({
                  id,
                  companyId: item.companyId,
                  terminalId: item.terminalId,
                  userEnrollmentId: item.userEnrollmentId,
                  punchTime: item.punchTime,
                  inOutMode: item.inOutMode,
                  verifyType: item.verifyType,
                  syncStatus: item.syncStatus,
                  errorMessage: null,
                  idempotencyKey: item.idempotencyKey,
                  matchedEmployeeId: item.matchedEmployeeId,
                  createdAt: new Date(),
                });
                inserted.push({ id });
              }
              return inserted;
            }),
          },
          biometricTerminal: { update: vi.fn().mockResolvedValue({}) },
        })
      );

      // Submit out-of-order current-day punches (12:30 IST before 09:00 IST) + 1 historical punch
      const res = await BiometricService.ingestPunches(mockTerminal, {
        punches: [
          {
            devicePunchId: 'p-old-nov',
            userEnrollmentId: '101',
            punchTime: '2026-11-23T04:00:00.000Z', // Historical -> rejected before DB
            inOutMode: 'CHECK_IN',
          },
          {
            devicePunchId: 'p-today-2',
            userEnrollmentId: '101',
            punchTime: '2026-12-02T07:00:00.000Z', // 12:30 IST (2nd punch)
            inOutMode: 'CHECK_IN',
          },
          {
            devicePunchId: 'p-today-1',
            userEnrollmentId: '101',
            punchTime: '2026-12-02T03:30:00.000Z', // 09:00 IST (1st punch)
            inOutMode: 'CHECK_IN',
          },
        ],
      });

      expect(res.success).toBe(true);
      expect(res.rejectedHistorical).toBe(1);
      expect(res.inserted).toBe(2);
      expect(res.reconciliation).toMatchObject({
        attempted: 2,
        processed: 2,
        pending: 0,
        errors: 0,
        failed: false,
      });

      // Verified chronological reconciliation order (09:00 IST before 12:30 IST)
      expect(reconcilePunchSpy).toHaveBeenCalledTimes(2);
      expect(reconciledIds).toEqual(['new-today-2', 'new-today-1']);

      // Verified ZERO leakage to historical or unrelated PENDING rows
      expect(rawLogs.find((r) => r.id === 'historical-pending-1')?.syncStatus).toBe('PENDING');
      expect(rawLogs.find((r) => r.id === 'unrelated-today-pending-other')?.syncStatus).toBe('PENDING');
    });

    it('preserves persisted raw punches and ACKs ingestion when reconciliation fails transiently, and supports bounded current-day retry', async () => {
      vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({ timezone: 'Asia/Kolkata' } as any);
      vi.spyOn(prisma.rawPunchLog, 'findMany').mockResolvedValue([]);
      vi.spyOn(BiometricMappingService, 'resolveBatchForTerminal').mockResolvedValue(
        new Map([['101', 'emp-101']])
      );
      vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.companySetting, 'upsert').mockResolvedValue({} as any);
      vi.spyOn(AuditService, 'log').mockResolvedValue(undefined);

      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) =>
        cb({
          rawPunchLog: {
            createManyAndReturn: vi.fn().mockResolvedValue([{ id: 'new-punch-err' }]),
          },
          biometricTerminal: { update: vi.fn().mockResolvedValue({}) },
        })
      );

      vi.spyOn(PunchReconciliationService, 'reconcileIngestedPunchesByIds').mockRejectedValueOnce(
        new Error('Transient database serialization failure')
      );

      const res = await BiometricService.ingestPunches(mockTerminal, {
        punches: [
          {
            devicePunchId: 'p-transient-1',
            userEnrollmentId: '101',
            punchTime: '2026-12-02T03:30:00.000Z',
          },
        ],
      });

      // Raw punch is preserved & ACKed; failure is surfaced cleanly in reconciliation summary
      expect(res.success).toBe(true);
      expect(res.inserted).toBe(1);
      expect(res.reconciliation).toMatchObject({
        attempted: 1,
        processed: 0,
        errors: 1,
        failed: true,
        errorMessage: 'Transient database serialization failure',
      });

      // Bounded current-day retry recovers strictly within today's cutoff
      vi.spyOn(prisma.rawPunchLog, 'count').mockResolvedValueOnce(1);
      const retrySpy = vi
        .spyOn(PunchReconciliationService, 'retryCurrentDayPendingForTerminal')
        .mockResolvedValueOnce({
          success: true,
          totalEvaluated: 1,
          processed: 1,
          pending: 0,
          ignored: 0,
          errors: 0,
          effectiveCutoffIso: '2026-12-01T18:30:00.000Z',
          effectiveToIso: '2026-12-02T14:05:00.000Z',
          companyTimezone: 'Asia/Kolkata',
          historicalMode: false,
          results: [],
        });

      await BiometricService.maybeRunCurrentDayReconciliationRetry(companyId, terminalId);
      expect(retrySpy).toHaveBeenCalledWith(companyId, terminalId, undefined, 50);
    });
  });

  describe('4. Auto-Checkout Scheduler Status & GET /api/biometric/health Diagnostics', () => {
    it('tracks AutoCheckoutScheduler.getStatus() across lifecycle and cycle execution cleanly', async () => {
      vi.spyOn(AutoCheckoutService, 'runScheduledCycle').mockResolvedValueOnce({
        evaluatedCompanies: 2,
        dueCompanies: 1,
        recoveredCompanyDates: 1,
        skippedAlreadyRan: 0,
        skippedInvalidTimezone: 0,
        totalAutoCheckedOut: 3,
        totalSkipped: 0,
        companyResults: [],
        errors: [],
      });

      const scheduler = new AutoCheckoutScheduler({
        pollIntervalMs: 30_000,
        nowProvider: () => new Date('2026-12-02T18:25:00.000Z'),
        dbReachabilityCheck: async () => true,
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      });

      expect(scheduler.getStatus().running).toBe(false);
      await scheduler.tick(new Date('2026-12-02T18:25:00.000Z'));

      const status = scheduler.getStatus();
      expect(status.lastTickAt).toBe('2026-12-02T18:25:00.000Z');
      expect(status.lastSuccessfulCycleAt).toBe('2026-12-02T18:25:00.000Z');
      expect(status.lastError).toBeNull();
      expect(status.dbUnavailable).toBe(false);
      expect(status.lastCycleSummary).toEqual({
        evaluatedCompanies: 2,
        dueCompanies: 1,
        recoveredCompanyDates: 1,
        totalAutoCheckedOut: 3,
        totalSkipped: 0,
        errorCount: 0,
      });
    });

    it('derives Blocked, Reconciliation Failed, and Healthy states in getBiometricHealthDiagnostics without leaking secrets', async () => {
      const now = new Date('2026-12-02T09:00:00.000Z');
      vi.useFakeTimers();
      vi.setSystemTime(now);

      const baseTerminal = {
        id: 'term-1',
        companyId: 'comp-1',
        deviceSerialNumber: 'NFZ8252800275',
        name: 'Main Gate X2008',
        terminalModel: 'eSSL-X2008',
        ipAddress: '192.168.1.201',
        port: 4370,
        location: 'HQ',
        apiKeyPrefix: 'bio_live_123',
        apiKeyHash: 'SUPER_SECRET_HASH_MUST_NOT_LEAK',
        status: 'ONLINE',
        lastHeartbeatAt: now,
        lastSyncAt: now,
        firmwareVersion: 'Ver 6.60',
        registeredByUserId: 'admin-1',
        registeredByUser: { fullName: 'Admin' },
        isActive: true,
        notes: null,
        createdAt: now,
        updatedAt: now,
      };

      vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({ timezone: 'Asia/Kolkata' } as any);
      vi.spyOn(prisma.biometricTerminal, 'findMany').mockResolvedValue([baseTerminal] as any);
      vi.spyOn(prisma.rawPunchLog, 'findMany').mockResolvedValue([]);

      // Scenario 1: Bridge in USER_SYNC_ONLY -> overallHealthState === 'Blocked'
      vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValueOnce({
        value: JSON.stringify({
          'term-1': {
            bridgeConnected: true,
            deviceReachable: true,
            lastBridgeHeartbeatAt: now.toISOString(),
            syncMode: 'USER_SYNC_ONLY',
            punchSyncBlocked: true,
            punchSyncBlockReason: 'Bridge syncMode is USER_SYNC_ONLY; punch polling is disabled.',
          },
        }),
      } as any);
      vi.spyOn(prisma.rawPunchLog, 'count')
        .mockResolvedValueOnce(2226) // historicalPendingIgnoredCount
        .mockResolvedValueOnce(0) // tPending
        .mockResolvedValueOnce(0) // tPendingMapped
        .mockResolvedValueOnce(0) // tErrors
        .mockResolvedValueOnce(0); // tProcessed

      const diagActor = {
        id: 'sa-1',
        userId: 'sa-1',
        companyId: 'comp-1',
        email: 'sa@test.local',
        fullName: 'Super Admin',
        role: 'SUPER_ADMIN' as const,
        isActive: true,
        tokenVersion: 1,
      };

      const blockedReport = await BiometricService.getBiometricHealthDiagnostics('comp-1', diagActor);
      expect(blockedReport.overallHealthState).toBe('Blocked');
      expect(blockedReport.summary.historicalPendingIgnoredCount).toBe(2226);
      expect(blockedReport.terminals[0].punchPollingEnabled).toBe(false);
      expect(JSON.stringify(blockedReport)).not.toContain('SUPER_SECRET_HASH_MUST_NOT_LEAK');

      // Scenario 2: FULL mode + reconciliation error today -> overallHealthState === 'Reconciliation Failed'
      vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValueOnce({
        value: JSON.stringify({
          'term-1': {
            bridgeConnected: true,
            deviceReachable: true,
            lastBridgeHeartbeatAt: now.toISOString(),
            syncMode: 'FULL',
            punchSyncBlocked: false,
            pendingQueueSize: 0,
            lastAutoReconcileError: 'Transient error with bio_live_secret_token_999',
          },
        }),
      } as any);
      vi.spyOn(prisma.rawPunchLog, 'count')
        .mockResolvedValueOnce(2226)
        .mockResolvedValueOnce(0)
        .mockResolvedValueOnce(0)
        .mockResolvedValueOnce(1) // tErrors = 1
        .mockResolvedValueOnce(2); // tProcessed = 2

      const failedReport = await BiometricService.getBiometricHealthDiagnostics('comp-1', diagActor);
      expect(failedReport.overallHealthState).toBe('Reconciliation Failed');
      expect(failedReport.summary.currentDayRawPunchesErrors).toBe(1);

      // Scenario 3: FULL mode, connected, 0 errors, 0 pending -> overallHealthState === 'Healthy'
      vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValueOnce({
        value: JSON.stringify({
          'term-1': {
            bridgeConnected: true,
            deviceReachable: true,
            lastBridgeHeartbeatAt: now.toISOString(),
            syncMode: 'FULL',
            punchSyncBlocked: false,
            pendingQueueSize: 0,
            lastPulledRecordCount: 2228,
            lastUploadedPunchCount: 2,
          },
        }),
      } as any);
      vi.spyOn(prisma.rawPunchLog, 'count')
        .mockResolvedValueOnce(2226)
        .mockResolvedValueOnce(0)
        .mockResolvedValueOnce(0)
        .mockResolvedValueOnce(0)
        .mockResolvedValueOnce(2);

      const healthyReport = await BiometricService.getBiometricHealthDiagnostics('comp-1', diagActor);
      expect(healthyReport.overallHealthState).toBe('Healthy');
      expect(healthyReport.summary.healthyTerminals).toBe(1);
      expect(healthyReport.autoCheckoutScheduler).toBeDefined();
    });
  });

  describe('5. Confirmed Audit Defect Fixes (2A–2H) Regression Coverage', () => {
    it('2A: reassembles multi-frame CMD_DATA when first chunk is an exact 40-byte multiple AND executes getDeviceInfo commands strictly sequentially', async () => {
      // Build 20 records (800 bytes body -> 4-byte LE header 800 + 800 = 804 bytes total).
      // Split across 2 CMD_DATA frames where frame #1 is EXACTLY 400 bytes (a multiple of 40!)
      // and frame #2 is 404 bytes, followed by trailing CMD_ACK_OK.
      const records: Buffer[] = [];
      for (let i = 0; i < 20; i++) {
        records.push(
          build40ByteAttendanceRecord({
            uid: i + 1,
            userId: String(100 + i),
            year: 2026,
            month: 12,
            day: 2,
            hour: 9,
            minute: i,
            second: 0,
          })
        );
      }
      const fullBody = Buffer.concat(records);
      const fullPayload = Buffer.alloc(4 + fullBody.length);
      fullPayload.writeUInt32LE(fullBody.length, 0);
      fullBody.copy(fullPayload, 4);

      const chunk1 = fullPayload.subarray(0, 400); // Exact 40-byte multiple!
      const chunk2 = fullPayload.subarray(400);

      let maxConcurrentCommands = 0;
      let activeCommands = 0;

      const server = net.createServer((socket) => {
        let rxBuf: Buffer = Buffer.alloc(0);
        const sessionId = 5151;

        socket.on('data', (chunk) => {
          rxBuf = Buffer.concat([rxBuf, chunk]);
          const { frames, remaining } = extractZkTcpFrames(rxBuf);
          rxBuf = remaining;

          for (const frame of frames) {
            activeCommands += 1;
            if (activeCommands > maxConcurrentCommands) {
              maxConcurrentCommands = activeCommands;
            }

            if (frame.command === ZK_CMD.CONNECT) {
              socket.write(buildZkTcpFrame(ZK_CMD.ACK_OK, sessionId, frame.replyId));
              activeCommands -= 1;
            } else if (frame.command === ZK_CMD.GET_VERSION) {
              setTimeout(() => {
                socket.write(buildZkTcpFrame(ZK_CMD.ACK_OK, sessionId, frame.replyId, Buffer.from('Ver 6.60\0')));
                activeCommands -= 1;
              }, 8);
            } else if (frame.command === ZK_CMD.OPTIONS_RRQ) {
              const key = frame.payload.toString('ascii').replace(/\0+$/, '');
              const val = key === '~SerialNumber' ? '~SerialNumber=NFZ8252800275\0' : `${key}=OK\0`;
              setTimeout(() => {
                socket.write(buildZkTcpFrame(ZK_CMD.ACK_OK, sessionId, frame.replyId, Buffer.from(val)));
                activeCommands -= 1;
              }, 5);
            } else if (frame.command === ZK_CMD.GET_FREE_SIZES) {
              const buf = Buffer.alloc(80, 0);
              buf.writeInt32LE(20, 32);
              socket.write(buildZkTcpFrame(ZK_CMD.ACK_OK, sessionId, frame.replyId, buf));
              activeCommands -= 1;
            } else if (frame.command === ZK_CMD.ATTLOG_RRQ) {
              socket.write(buildZkTcpFrame(ZK_CMD.DATA, sessionId, frame.replyId, chunk1));
              setTimeout(() => {
                socket.write(buildZkTcpFrame(ZK_CMD.DATA, sessionId, frame.replyId, chunk2));
                socket.write(buildZkTcpFrame(ZK_CMD.ACK_OK, sessionId, frame.replyId));
                activeCommands -= 1;
              }, 10);
            } else if (frame.command === ZK_CMD.EXIT) {
              socket.write(buildZkTcpFrame(ZK_CMD.ACK_OK, sessionId, frame.replyId));
              activeCommands -= 1;
            } else {
              socket.write(buildZkTcpFrame(ZK_CMD.ACK_OK, sessionId, frame.replyId));
              activeCommands -= 1;
            }
          }
        });
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address() as net.AddressInfo;

      try {
        const adapter = new ZKTecoTcpAdapter();
        await adapter.connect({ host: '127.0.0.1', port: addr.port, timeoutMs: 2000 });

        const info = await adapter.getDeviceInfo();
        expect(info.serialNumber).toBe('NFZ8252800275');
        expect(info.firmwareVersion).toBe('Ver 6.60');
        // Commands were strictly serialized — never overlapped on socket
        expect(maxConcurrentCommands).toBe(1);

        const logs = await adapter.getAttendanceLogs();
        expect(logs).toHaveLength(20);
        expect(logs[0].userEnrollmentId).toBe('100');
        expect(logs[19].userEnrollmentId).toBe('119');
        expect(logs[19].localDateTime.minute).toBe(19);

        await adapter.disconnect();
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('2B: acquires inFlightUserSync before claimUserSyncJob so concurrent punch poll defers cleanly and runs after User Sync completes', async () => {
      const tmpDir = makeTempDir();
      tempDirs.push(tmpDir);
      const cfg = createBaseBridgeConfig(tmpDir, 'FULL');
      seedValidCheckpoint(cfg.dataDir, 'term-x2008', 'NFZ8252800275', '2026-12-01T18:30:00.000Z');

      let releaseClaim!: (v: any) => void;
      const claimEntered = new Promise<void>((resolve) => {
        // resolved inside claimUserSyncJob
        (cfg as any)._resolveClaimEntered = resolve;
      });
      const eventsOrder: string[] = [];

      const mockClient: ICoreErpClient = {
        sendHeartbeat: vi.fn(async () => ({
          success: true,
          serverTime: '2026-12-02T06:00:00.000Z',
          terminalId: 'term-x2008',
          terminalName: 'Main Gate X2008',
          status: 'ONLINE',
        })),
        submitPunches: vi.fn(async () => ({
          success: true,
          totalReceived: 0,
          inserted: 0,
          duplicates: 0,
          unmappedEmployees: 0,
          terminalId: 'term-x2008',
          terminalName: 'Main Gate X2008',
        })),
        syncUsers: vi.fn(async () => {
          eventsOrder.push('user_sync_uploaded');
          return {
            success: true,
            terminalId: 'term-x2008',
            terminalName: 'Main Gate X2008',
            discoveredCount: 1,
            syncedCount: 1,
            syncedAt: '2026-12-02T06:00:01.000Z',
          };
        }),
        claimUserSyncJob: vi.fn(async () => {
          eventsOrder.push('claim_started');
          (cfg as any)._resolveClaimEntered();
          return await new Promise<any>((resolve) => {
            releaseClaim = resolve;
          });
        }),
      };

      const adapterFactory = (): IBiometricProtocolAdapter => ({
        protocolName: 'mock-zk',
        connect: vi.fn(async () => undefined),
        getDeviceInfo: vi.fn(async () => ({
          serialNumber: 'NFZ8252800275',
          platform: 'ZLM60_TFT',
          fingerprintAlgorithm: 'VX10.0',
          firmwareVersion: 'Ver 6.60',
          deviceName: 'X2008',
          oemVendor: 'eSSL',
        })),
        getAttendanceLogs: vi.fn(async () => {
          eventsOrder.push('punch_poll_executed');
          return [];
        }),
        getUsers: vi.fn(async () => [{ uid: 1, enrollmentId: '101', name: 'Alice', cardNo: null }]),
        disconnect: vi.fn(async () => undefined),
      });

      const runner = new BiometricBridgeRunner({
        config: cfg,
        logger: new BridgeLogger({ level: 'error', logDir: cfg.logDir }),
        checkpointStore: new CheckpointStore(cfg.dataDir),
        coreErpClient: mockClient,
        adapterFactory,
        nowProvider: () => new Date('2026-12-02T06:00:00.000Z'),
      });

      // Mark runner active so deferred punch poll drains cleanly once User Sync completes
      (runner as any).running = true;

      // Start pollPendingUserSyncJob which pauses while awaiting claimUserSyncJob
      const jobPollPromise = (runner as any).pollPendingUserSyncJob('term-x2008');
      await claimEntered;

      // While claimUserSyncJob is STILL pending, fire a punch poll cycle:
      // It MUST see inFlightUserSync===true and defer instead of starting a concurrent sync!
      const ctrl = (runner as any).controllers.get('term-x2008');
      expect(ctrl.inFlightUserSync).toBe(true);
      await (runner as any).runTerminalPollCycle('term-x2008');
      expect(ctrl.deferredPunchSyncPending).toBe(true);
      expect(eventsOrder).not.toContain('punch_poll_executed');

      // Now resolve claim with a real job -> User Sync executes first, then deferred punch poll drains cleanly
      releaseClaim({
        success: true,
        claimed: true,
        terminalId: 'term-x2008',
        job: {
          jobId: 'job-race-1',
          companyId: 'comp-1',
          terminalId: 'term-x2008',
          status: 'RUNNING',
          requestedAt: '2026-12-02T06:00:00.000Z',
          startedAt: '2026-12-02T06:00:00.000Z',
          completedAt: null,
        },
      });

      await jobPollPromise;
      await new Promise((r) => setTimeout(r, 80));

      expect(eventsOrder.slice(0, 3)).toEqual([
        'claim_started',
        'user_sync_uploaded',
        'punch_poll_executed',
      ]);
      expect(ctrl.inFlightUserSync).toBe(false);
      expect(ctrl.deferredPunchSyncPending).toBe(false);
      await runner.stop();
    });

    it('2C: prevents unmapped PENDING rows from starving mapped current-day retry AND computes exact unmappedEmployees under concurrent duplicate race', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-02T12:00:00.000Z'));

      // 1. Verify retryCurrentDayPendingForTerminal queries strictly with matchedEmployeeId: { not: null }
      vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({ timezone: 'Asia/Kolkata' } as any);
      const findManySpy = vi.spyOn(prisma.rawPunchLog, 'findMany').mockResolvedValueOnce([
        { id: 'mapped-punch-1' },
      ] as any);
      const recSpy = vi.spyOn(PunchReconciliationService, 'reconcilePunch').mockResolvedValueOnce({
        punchId: 'mapped-punch-1',
        userEnrollmentId: '101',
        matchedEmployeeId: 'emp-101',
        workDate: '2026-12-02',
        status: 'PROCESSED',
        message: 'Reconciled',
      });

      const retryRes = await PunchReconciliationService.retryCurrentDayPendingForTerminal(
        'comp-2c',
        'term-2c',
        undefined,
        50
      );
      expect(findManySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            matchedEmployeeId: { not: null },
            syncStatus: { in: ['PENDING', 'ERROR'] },
          }),
        })
      );
      expect(recSpy).toHaveBeenCalledWith(
        'mapped-punch-1',
        undefined,
        expect.objectContaining({ expectedCompanyId: 'comp-2c' })
      );
      expect(retryRes.processed).toBe(1);

      // 2. Verify concurrent duplicate ingestion where 1 of 2 unmapped rows was concurrently inserted
      //    (skipDuplicates returns only 1 row) reports unmappedEmployees=1, NOT inflated 2
      vi.spyOn(prisma.rawPunchLog, 'findMany').mockResolvedValueOnce([]); // pre-tx saw 0 existing
      vi.spyOn(BiometricMappingService, 'resolveBatchForTerminal').mockResolvedValueOnce(new Map());
      vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.companySetting, 'upsert').mockResolvedValue({} as any);
      vi.spyOn(AuditService, 'log').mockResolvedValue(undefined);
      vi.spyOn(PunchReconciliationService, 'reconcileIngestedPunchesByIds').mockResolvedValueOnce({
        success: true,
        totalEvaluated: 1,
        processed: 0,
        pending: 1,
        ignored: 0,
        errors: 0,
        results: [],
      });

      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) =>
        cb({
          rawPunchLog: {
            // Only 1 row survived skipDuplicates (the other collided concurrently)
            createManyAndReturn: vi.fn().mockResolvedValue([
              { id: 'surviving-unmapped-1', matchedEmployeeId: null },
            ]),
          },
          biometricTerminal: { update: vi.fn().mockResolvedValue({}) },
        })
      );

      const ingestRes = await BiometricService.ingestPunches(
        { id: 'term-2c', companyId: 'comp-2c', name: 'Gate', deviceSerialNumber: 'SN-1' },
        {
          punches: [
            { devicePunchId: 'u-1', userEnrollmentId: '999', punchTime: '2026-12-02T04:00:00.000Z' },
            { devicePunchId: 'u-2', userEnrollmentId: '998', punchTime: '2026-12-02T04:05:00.000Z' },
          ],
        }
      );

      expect(ingestRes.inserted).toBe(1);
      expect(ingestRes.duplicates).toBe(1);
      expect(ingestRes.unmappedEmployees).toBe(1);
    });

    it('2D: redacts secrets from AutoCheckoutScheduler & health diagnostics AND returns accurate HTTP 503/200 codes on GET /api/biometric/health', async () => {
      // 1. AutoCheckoutScheduler redacts sensitive strings in lastError (both thrown & company errors)
      vi.spyOn(AutoCheckoutService, 'runScheduledCycle').mockResolvedValueOnce({
        evaluatedCompanies: 1,
        dueCompanies: 1,
        recoveredCompanyDates: 0,
        skippedAlreadyRan: 0,
        skippedInvalidTimezone: 0,
        totalAutoCheckedOut: 0,
        totalSkipped: 0,
        companyResults: [],
        errors: [
          {
            companyId: 'comp-1',
            message:
              'Failed calling postgresql://admin:SuperSecretDbPass@localhost:5432/erp with bio_live_secret_token_abc123 and Authorization: Bearer jwt_secret_xyz',
          },
        ],
      });

      const scheduler = new AutoCheckoutScheduler({
        dbReachabilityCheck: async () => true,
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      });
      await scheduler.tick(new Date('2026-12-02T18:25:00.000Z'));
      const schedStatus = scheduler.getStatus();
      expect(schedStatus.lastError).not.toContain('SuperSecretDbPass');
      expect(schedStatus.lastError).not.toContain('bio_live_secret_token_abc123');
      expect(schedStatus.lastError).not.toContain('jwt_secret_xyz');

      // 2. BiometricController.getHealth returns 503 for Blocked/Disconnected/Degraded/Reconciliation Failed and 200 for Healthy/Reconciliation Pending
      const mockActor = { companyId: 'comp-1', userId: 'u-1', role: 'ADMIN' };
      const callHealth = async (state: string) => {
        vi.spyOn(BiometricService, 'getBiometricHealthDiagnostics').mockResolvedValueOnce({
          overallHealthState: state,
          autoCheckoutScheduler: { lastError: null },
        } as any);
        let statusCode = 0;
        let payload: any = null;
        await BiometricController.getHealth(
          { user: mockActor } as any,
          {
            status(code: number) {
              statusCode = code;
              return this;
            },
            json(body: any) {
              payload = body;
              return this;
            },
          } as any
        );
        return { statusCode, payload };
      };

      expect((await callHealth('Blocked')).statusCode).toBe(503);
      expect((await callHealth('Disconnected')).statusCode).toBe(503);
      expect((await callHealth('Degraded')).statusCode).toBe(503);
      expect((await callHealth('Reconciliation Failed')).statusCode).toBe(503);
      expect((await callHealth('Healthy')).statusCode).toBe(200);
      expect((await callHealth('Reconciliation Pending')).statusCode).toBe(200);
    });

    it('2E–2H: loads UTF-8 BOM bridge.config.json & .env cleanly and verifies hardened Windows PowerShell scripts', () => {
      // 1. UTF-8 BOM stripping in loadBridgeConfig()
      const tmpDir = makeTempDir();
      tempDirs.push(tmpDir);
      const bomEnv = '\uFEFFBRIDGE_SYNC_MODE=FULL\nCOREERP_BASE_URL=http://127.0.0.1:3000\nALLOW_INSECURE_HTTP=true\n';
      const bomJson =
        '\uFEFF' +
        JSON.stringify({
          coreErpBaseUrl: 'http://127.0.0.1:3000',
          allowInsecureHttp: true,
          syncMode: 'FULL',
          terminals: [
            {
              id: 'term-bom',
              name: 'BOM Terminal',
              serialNumber: 'SN-BOM-1',
              ipAddress: '192.168.1.201',
              port: 4370,
              deviceTimezone: 'Asia/Kolkata',
              apiKey: 'bio_live_bom_test_key_123456',
              enabled: true,
            },
          ],
        });
      fs.writeFileSync(path.join(tmpDir, '.env'), bomEnv, 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'bridge.config.json'), bomJson, 'utf8');

      const loaded = loadBridgeConfig(tmpDir);
      expect(loaded.syncMode).toBe('FULL');
      expect(loaded.terminals).toHaveLength(1);
      expect(loaded.terminals[0].id).toBe('term-bom');

      // 2. Verify Windows PowerShell script fixes are present in source
      const scriptsDir = path.resolve(process.cwd(), 'bridges/essl-x2008-bridge/scripts');
      const repairPs1 = fs.readFileSync(path.join(scriptsDir, 'install-or-repair-bridge.ps1'), 'utf8');
      expect(repairPs1).toContain('System.Text.UTF8Encoding($false)');
      expect(repairPs1).toContain('Push-Location $BridgeRoot');
      expect(repairPs1).toContain('BRIDGE_WORK_DIR');

      const taskPs1 = fs.readFileSync(path.join(scriptsDir, 'install-task-scheduler.ps1'), 'utf8');
      expect(taskPs1).toContain('$storeMeta.scope');
      expect(taskPs1).toContain('Push-Location');
      expect(taskPs1).toContain('BRIDGE_WORK_DIR');

      const stopPs1 = fs.readFileSync(path.join(scriptsDir, 'stop-bridge.ps1'), 'utf8');
      expect(stopPs1).toContain('supervisor.stop');
      expect(stopPs1).toContain('supervisor.pid.json');
      expect(stopPs1).toContain('Test-IsBridgeProcess');

      const supervisorPs1 = fs.readFileSync(path.join(scriptsDir, 'run-bridge-supervised.ps1'), 'utf8');
      expect(supervisorPs1).toContain('supervisor.pid.json');
      expect(supervisorPs1).toContain('supervisor.stop');

      const nssmPs1 = fs.readFileSync(path.join(scriptsDir, 'install-nssm-service.ps1'), 'utf8');
      expect(nssmPs1).toContain('LocalSystem');
      expect(nssmPs1).toContain('CurrentUser');
      expect(nssmPs1).toContain('BRIDGE_WORK_DIR');
    });
  });
});
