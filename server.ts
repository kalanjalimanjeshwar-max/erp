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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  console.log('\n[CoreERP] Initializing CoreERP Platform (Phase 1)...');

  // 1. Resolve port: check CLI args (--port 3000) or default to 3000 for AI Studio dev server
  const portArgIndex = process.argv.findIndex((arg) => arg === '--port' || arg === '-p');
  if (portArgIndex !== -1 && process.argv[portArgIndex + 1]) {
    process.env.PORT = process.argv[portArgIndex + 1];
  } else if (!process.env.PORT || process.env.NODE_ENV !== 'production') {
    process.env.PORT = '3000';
  }

  // Environment validation
  const config = validateEnv();
  console.log(`[CoreERP] Environment: ${config.NODE_ENV}`);
  console.log(`[CoreERP] Port: ${config.PORT}`);
  console.log(`[CoreERP] PostgreSQL Target: ${sanitizeDatabaseUrl(config.DATABASE_URL)}`);

  // Verify consistency between validated environment and application Prisma client
  const appPrisma = getPrismaClient();
  const consistency = verifyDatabaseUrlConsistency(config.DATABASE_URL, appPrisma);
  if (!consistency.consistent) {
    console.warn(
      `[CoreERP] Notice: Target mismatch between validated environment and Prisma client (${consistency.mismatches.join(', ')}).`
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
      configFile: path.resolve(__dirname, 'vite.config.ts'),
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    viteServer = vite;
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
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
        console.log(`[CoreERP] PostgreSQL Connected successfully (${dbHealth.latencyMs}ms).`);
      } else {
        console.warn(
          `[CoreERP] Notice: PostgreSQL is currently not reachable (${dbHealth.error || 'Connection pending'}).`
        );
        console.warn(
          `[CoreERP] Business routes and schedulers remain paused until PostgreSQL connects and restore reconciliation succeeds.`
        );
      }
      return dbHealth;
    },
    onReady: () => {
      console.log(
        '[CoreERP] Startup restore reconciliation succeeded; enabling business routes and background schedulers.'
      );
      startBackgroundSchedulersOnce();
    },
  }).then((status) => {
    if (!status.ready) {
      console.warn(
        `[CoreERP] Startup restore reconciliation not ready (state=${status.state}, unresolved=${status.unresolvedJournalCount}, corrupt=${status.corruptJournalCount}).`
      );
    }
  });

  // 5. Start listening on port 3000 (standard AI Studio upstream port)
  const port = config.PORT || 3000;
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`[CoreERP] Server running at http://0.0.0.0:${port}`);
  });

  // Prevent premature keep-alive socket resets behind reverse proxies / pre-warmers
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[CoreERP] Port ${port} is already in use.`);
      process.exit(1);
    } else {
      console.error('[CoreERP] Server error:', err);
    }
  });

  // Graceful shutdown handling
  let isShuttingDown = false;
  const shutdown = async (signal: string) => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    console.log(`\n[CoreERP] Received ${signal}. Shutting down gracefully...`);
    RestoreReconcilerService.stopStartupLifecycle();
    defaultAutoCheckoutScheduler.stop();
    const schedulerStopped = defaultPayrollMonthEndScheduler.stop();

    const forceExitTimer = setTimeout(() => {
      console.warn('[CoreERP] Shutdown timed out waiting for connections; forcing exit.');
      server.closeAllConnections?.();
      process.exit(0);
    }, 10_000);
    forceExitTimer.unref?.();

    server.closeIdleConnections?.();
    server.close(async () => {
      clearTimeout(forceExitTimer);
      console.log('[CoreERP] HTTP server closed.');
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
        console.log('[CoreERP] PostgreSQL connections closed.');
      } catch {
        // Disconnect error ignored during shutdown
      }
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

startServer().catch((err) => {
  console.error('[CoreERP] Fatal server startup failure:', err);
  process.exit(1);
});
