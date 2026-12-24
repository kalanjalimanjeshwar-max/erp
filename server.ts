// 1. Initialize and validate environment configuration first
import { validateEnv, sanitizeDatabaseUrl } from './src/server/config/env.js';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import { createApp } from './src/server/app.js';
import { checkPostgresHealth } from './src/server/db/health.js';
import { getPrismaClient, verifyDatabaseUrlConsistency } from './src/server/db/client.js';
import { defaultAutoCheckoutScheduler } from './src/server/services/auto-checkout.scheduler.js';
import { defaultPayrollMonthEndScheduler } from './src/server/services/payroll-month-end.scheduler.js';
import { RestoreReconcilerService } from './src/server/services/restore-reconciler.service.js';
import { resolveAppRoot, resolveStorageRoot } from './src/server/config/runtime-paths.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const APP_ROOT = resolveAppRoot({ moduleDir: __dirname });

function logEvent(level: 'info' | 'warn' | 'error', message: string, fields?: Record<string, unknown>): void {
  if ((process.env.LOG_FORMAT || '').trim().toLowerCase() === 'json') {
    const line = JSON.stringify({
      timestamp: new Date().toISOString(),
      level,
      service: 'coreerp',
      message,
      ...(fields || {}),
    });
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
    return;
  }
  if (level === 'error') console.error(`[CoreERP] ${message}`);
  else if (level === 'warn') console.warn(`[CoreERP] ${message}`);
  else console.log(`[CoreERP] ${message}`);
}

async function startServer() {
  logEvent('info', 'Initializing CoreERP Platform...');

  // 1. Resolve port: check CLI args (--port 3000) or default to 3000 for AI Studio dev server
  const portArgIndex = process.argv.findIndex((arg) => arg === '--port' || arg === '-p');
  if (portArgIndex !== -1 && process.argv[portArgIndex + 1]) {
    process.env.PORT = process.argv[portArgIndex + 1];
  } else if (!process.env.PORT || process.env.NODE_ENV !== 'production') {
    process.env.PORT = '3000';
  }

  // Environment validation
  const config = validateEnv();
  const storageRoot = resolveStorageRoot();
  logEvent('info', `Environment: ${config.NODE_ENV}`, { env: config.NODE_ENV });
  logEvent('info', `Port: ${config.PORT}`, { port: config.PORT });
  logEvent('info', `Storage Root: ${storageRoot}`, { storageRoot });
  logEvent('info', `PostgreSQL Target: ${sanitizeDatabaseUrl(config.DATABASE_URL)}`);

  // Verify consistency between validated environment and application Prisma client
  const appPrisma = getPrismaClient();
  const consistency = verifyDatabaseUrlConsistency(config.DATABASE_URL, appPrisma);
  if (!consistency.consistent) {
    logEvent(
      'warn',
      `Target mismatch between validated environment and Prisma client (${consistency.mismatches.join(', ')}).`,
      { mismatches: consistency.mismatches }
    );
  }

  // 2. Create Express Application
  const app = createApp();

  // 3. Vite middleware in dev or static files in production
  const isProduction = config.NODE_ENV === 'production';
  let viteServer: { close: () => Promise<void> } | null = null;
  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      configFile: path.resolve(APP_ROOT, 'vite.config.ts'),
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    viteServer = vite;
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(APP_ROOT, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distPath, 'index.html'));
    });
  }

  // 4. Initialize fail-closed startup restore reconciliation lifecycle BEFORE opening business traffic.
  // Business HTTP routes return 503 and /api/ready returns 503 until reconciliation succeeds.
  // Background payroll and auto-checkout schedulers start ONLY inside `onReady` after successful
  // reconciliation (with automatic retry if PostgreSQL becomes available after server boot).
  let schedulersStarted = false;
  const startBackgroundSchedulersOnce = (): void => {
    if (schedulersStarted) {
      return;
    }
    schedulersStarted = true;
    if (
      config.NODE_ENV !== 'test' &&
      process.env.DISABLE_AUTO_CHECKOUT_SCHEDULER !== 'true'
    ) {
      defaultAutoCheckoutScheduler.start();
    }
    if (
      config.NODE_ENV !== 'test' &&
      process.env.DISABLE_PAYROLL_MONTH_END_SCHEDULER !== 'true'
    ) {
      defaultPayrollMonthEndScheduler.start();
    }
  };

  void RestoreReconcilerService.startStartupLifecycle({
    prismaClient: appPrisma,
    checkDbHealth: async () => {
      const dbHealth = await checkPostgresHealth({
        client: appPrisma,
        targetUrl: config.DATABASE_URL,
      });
      if (dbHealth.status === 'connected') {
        logEvent('info', `PostgreSQL Connected successfully (${dbHealth.latencyMs}ms).`, {
          latencyMs: dbHealth.latencyMs,
        });
      } else {
        logEvent(
          'warn',
          `PostgreSQL is currently not reachable (${dbHealth.error || 'Connection pending'}).`,
          { dbError: dbHealth.error || 'Connection pending' }
        );
        logEvent(
          'warn',
          'Business routes and schedulers remain paused until PostgreSQL connects and restore reconciliation succeeds.'
        );
      }
      return dbHealth;
    },
    onReady: () => {
      logEvent(
        'info',
        'Startup restore reconciliation succeeded; enabling business routes and background schedulers.'
      );
      startBackgroundSchedulersOnce();
    },
  }).then((status) => {
    if (!status.ready) {
      logEvent(
        'warn',
        `Startup restore reconciliation not ready (state=${status.state}, unresolved=${status.unresolvedJournalCount}, corrupt=${status.corruptJournalCount}).`,
        {
          state: status.state,
          unresolvedJournalCount: status.unresolvedJournalCount,
          corruptJournalCount: status.corruptJournalCount,
        }
      );
    }
  });

  // 5. Start listening on port 3000 (standard AI Studio upstream port)
  const port = config.PORT || 3000;
  const server = app.listen(port, '0.0.0.0', () => {
    logEvent('info', `Server running at http://0.0.0.0:${port}`, { port, host: '0.0.0.0' });
  });

  // Prevent premature keep-alive socket resets behind reverse proxies / pre-warmers
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      logEvent('error', `Port ${port} is already in use.`, { port, code: err.code });
      process.exit(1);
    } else {
      logEvent('error', `Server error: ${err.message}`, { code: err.code });
    }
  });

  // Graceful shutdown handling
  let isShuttingDown = false;
  const shutdown = async (signal: string) => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    logEvent('info', `Received ${signal}. Shutting down gracefully...`, { signal });
    RestoreReconcilerService.stopStartupLifecycle();
    defaultAutoCheckoutScheduler.stop();
    const schedulerStopped = defaultPayrollMonthEndScheduler.stop();

    const forceExitTimer = setTimeout(() => {
      logEvent('warn', 'Shutdown timed out waiting for connections; forcing exit.');
      server.closeAllConnections?.();
      process.exit(0);
    }, 10_000);
    forceExitTimer.unref?.();

    server.closeIdleConnections?.();
    server.close(async () => {
      clearTimeout(forceExitTimer);
      logEvent('info', 'HTTP server closed.');
      if (viteServer) {
        try {
          await viteServer.close();
        } catch {
          // Ignore Vite close errors during shutdown
        }
      }
      await schedulerStopped;
      try {
        const { prisma } = await import('./src/server/db/client.js');
        await prisma.$disconnect();
        logEvent('info', 'PostgreSQL connections closed.');
      } catch {
        // Disconnect error ignored during shutdown
      }
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  // Windows Service stop / console Ctrl+Break signal support
  process.on('SIGBREAK', () => void shutdown('SIGBREAK'));
  // Graceful IPC shutdown support for Windows Service wrappers (WinSW/NSSM/PM2)
  process.on('message', (msg: unknown) => {
    if (msg === 'shutdown') {
      void shutdown('IPC_SHUTDOWN');
    }
  });
}

startServer().catch((err) => {
  logEvent('error', `Fatal server startup failure: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
