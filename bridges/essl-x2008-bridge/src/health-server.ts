import http from 'http';
import { BiometricBridgeRunner } from './bridge-runner.js';
import { BridgeLogger } from './logger.js';

export class BridgeHealthServer {
  private server: http.Server | null = null;
  private readonly host: string;
  private readonly port: number;
  private readonly runner: BiometricBridgeRunner;
  private readonly logger: BridgeLogger;

  constructor(options: {
    host: string;
    port: number;
    runner: BiometricBridgeRunner;
    logger: BridgeLogger;
  }) {
    this.host = options.host;
    this.port = options.port;
    this.runner = options.runner;
    this.logger = options.logger;
  }

  async start(): Promise<void> {
    if (this.server) return;

    this.server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      const snapshot = this.runner.getStatusSnapshot();

      if (req.method === 'GET' && urlPath === '/health') {
        const anyAuthError = snapshot.terminals.some((t) => t.authError);
        const blockedCount = snapshot.terminals.filter((t) => t.punchSyncBlocked).length;
        const disconnectedCount = snapshot.terminals.filter(
          (t) => !t.bridgeConnected || !t.deviceReachable
        ).length;
        const pendingQueueTotal = snapshot.terminals.reduce(
          (acc, t) => acc + (t.pendingQueueSize || 0),
          0
        );
        const healthState = snapshot.healthState;
        const isHealthy = snapshot.running && !anyAuthError && healthState === 'Healthy';
        const statusCode = isHealthy ? 200 : 503;
        const statusLabel =
          healthState === 'Healthy'
            ? 'ok'
            : healthState === 'Blocked'
            ? 'blocked'
            : healthState === 'Disconnected'
            ? 'disconnected'
            : 'degraded';

        res.writeHead(statusCode, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: statusLabel,
            healthState,
            running: snapshot.running,
            syncMode: snapshot.syncMode,
            punchPollingEnabled:
              snapshot.syncMode === 'FULL' && blockedCount === 0 && snapshot.terminals.length > 0,
            pid: snapshot.pid,
            uptimeSeconds: snapshot.uptimeSeconds,
            terminalCount: snapshot.terminals.length,
            bridgeConnectedCount: snapshot.terminals.filter((t) => t.bridgeConnected).length,
            deviceConnectedCount: snapshot.terminals.filter((t) => t.deviceReachable).length,
            onlineCount: snapshot.terminals.filter((t) => t.bridgeConnected && t.deviceReachable).length,
            punchSyncBlockedCount: blockedCount,
            disconnectedCount,
            pendingQueueTotal,
            terminals: snapshot.terminals.map((t) => ({
              id: t.id,
              serialNumber: t.serialNumber,
              healthState: t.healthState,
              syncMode: t.syncMode,
              punchPollingEnabled: t.punchPollingEnabled,
              punchSyncBlocked: t.punchSyncBlocked,
              punchSyncBlockReason: t.punchSyncBlockReason,
              bridgeConnected: t.bridgeConnected,
              deviceReachable: t.deviceReachable,
              pendingQueueSize: t.pendingQueueSize,
              lastError: t.lastError,
            })),
          })
        );
        return;
      }

      if (req.method === 'GET' && urlPath === '/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(snapshot, null, 2));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found. Available endpoints: GET /health, GET /status' }));
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.port, this.host, () => {
        this.logger.info('health_server_listening', {
          host: this.host,
          port: this.port,
        });
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }
}
