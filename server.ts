// 1. Initialize and validate environment configuration first
import { validateEnv, sanitizeDatabaseUrl } from './src/server/config/env.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import express, { Express, NextFunction, Request, Response } from 'express';
import { createApp } from './src/server/app.js';
import { checkPostgresHealth } from './src/server/db/health.js';
import { getPrismaClient, verifyDatabaseUrlConsistency } from './src/server/db/client.js';
import { defaultAutoCheckoutScheduler } from './src/server/services/auto-checkout.scheduler.js';
import { defaultPayrollMonthEndScheduler } from './src/server/services/payroll-month-end.scheduler.js';
import { RestoreReconcilerService } from './src/server/services/restore-reconciler.service.js';
import { resolveAppRoot, resolveStorageRoot } from './src/server/config/runtime-paths.js';
import {
  PushSubscriptionCryptoError,
  PushSubscriptionCryptoService,
} from './src/server/security/push-subscription-crypto.service.js';
import {
  WebPushDeliveryService,
  type WebPushShutdownDrainResult,
} from './src/server/services/web-push-delivery.service.js';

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
  // F-LOW-4: Eagerly initialize dedicated Push encryption key ring at startup when push is enabled
  initializePushEncryptionAtStartup(config);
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
    mountDevPwaHeaderGuards(app, path.resolve(APP_ROOT, 'public'));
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
    mountProductionStaticAssets(app, distPath);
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
      // F-LOW-1: Drain in-flight Web Push deliveries (bounded timeout) BEFORE disconnecting Prisma
      await drainWebPushBeforeDbDisconnect({ timeoutMs: 5000 });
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

/**
 * F-LOW-4: Eagerly initializes the dedicated PushSubscriptionCryptoService key ring
 * during application startup whenever Web Push notifications are enabled.
 * Fails fast with sanitized error details if encryption configuration is invalid.
 */
export function initializePushEncryptionAtStartup(config: {
  PUSH_NOTIFICATIONS_ENABLED?: string;
}): boolean {
  if (config.PUSH_NOTIFICATIONS_ENABLED !== 'true') {
    return false;
  }
  try {
    PushSubscriptionCryptoService.init();
    const activeKeyId = PushSubscriptionCryptoService.getActiveKeyId();
    logEvent('info', `Push subscription encryption initialized (activeKeyId=${activeKeyId}).`, {
      activeKeyId,
    });
    return true;
  } catch (err) {
    const code = err instanceof PushSubscriptionCryptoError ? err.code : 'PUSH_CRYPTO_INIT_FAILED';
    logEvent('error', `Push subscription encryption startup initialization failed (${code}).`, {
      code,
    });
    throw err;
  }
}

/**
 * F-LOW-1: Bounded graceful drain of in-flight Web Push deliveries before Prisma disconnects.
 * Never throws and enforces a hard upper bound so shutdown cannot hang indefinitely.
 */
export async function drainWebPushBeforeDbDisconnect(options?: {
  timeoutMs?: number;
  drainFn?: (timeoutMs?: number) => Promise<WebPushShutdownDrainResult>;
}): Promise<WebPushShutdownDrainResult> {
  const rawTimeout = options?.timeoutMs ?? 5000;
  const effectiveTimeoutMs =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)
      ? Math.min(Math.max(Math.trunc(rawTimeout), 0), 30_000)
      : 5000;
  const drainFn = options?.drainFn ?? ((ms?: number) => WebPushDeliveryService.drainForShutdown(ms));

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const drainPromise = Promise.resolve().then(() => drainFn(effectiveTimeoutMs));
    drainPromise.catch(() => undefined);

    const guardTimeoutPromise = new Promise<WebPushShutdownDrainResult>((resolve) => {
      timer = setTimeout(() => {
        resolve({
          drained: false,
          timedOut: true,
          remainingPending: 0,
          remainingActive: 0,
        });
      }, effectiveTimeoutMs + 250);
      timer.unref?.();
    });

    const result = await Promise.race([drainPromise, guardTimeoutPromise]);
    if (result.timedOut) {
      logEvent(
        'warn',
        `Web Push shutdown drain timed out after ${effectiveTimeoutMs}ms (remainingPending=${result.remainingPending}, remainingActive=${result.remainingActive}).`,
        {
          timeoutMs: effectiveTimeoutMs,
          remainingPending: result.remainingPending,
          remainingActive: result.remainingActive,
        }
      );
    } else if (!result.drained) {
      logEvent('warn', 'Web Push shutdown drain finished with remaining jobs.', {
        remainingPending: result.remainingPending,
        remainingActive: result.remainingActive,
      });
    }
    return result;
  } catch {
    logEvent('warn', 'Web Push shutdown drain encountered an error; continuing shutdown.');
    return {
      drained: false,
      timedOut: false,
      remainingPending: 0,
      remainingActive: 0,
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

if (process.env.VITEST !== 'true') {
  startServer().catch((err) => {
    logEvent('error', `Fatal server startup failure: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}

function sendAssetOr404(
  res: Response,
  filePath: string,
  headers: Record<string, string>,
  notFoundMessage: string
): void {
  if (!fs.existsSync(filePath)) {
    res.status(404).type('text/plain; charset=utf-8').send(notFoundMessage);
    return;
  }
  for (const [key, value] of Object.entries(headers)) {
    res.setHeader(key, value);
  }
  res.sendFile(filePath);
}

/**
 * Sets required non-caching & MIME headers on dev PWA static assets before Vite serves `public/`.
 */
export function mountDevPwaHeaderGuards(app: Express, publicDir: string): void {
  app.get('/sw.js', (_req: Request, res: Response) => {
    sendAssetOr404(
      res,
      path.resolve(publicDir, 'sw.js'),
      {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        Pragma: 'no-cache',
        'Service-Worker-Allowed': '/',
        'X-Content-Type-Options': 'nosniff',
      },
      'Service worker not found.'
    );
  });

  app.get('/manifest.webmanifest', (_req: Request, res: Response) => {
    sendAssetOr404(
      res,
      path.resolve(publicDir, 'manifest.webmanifest'),
      {
        'Content-Type': 'application/manifest+json; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      },
      'Web app manifest not found.'
    );
  });
}

/**
 * Mounts production static asset & PWA delivery with strict safeguards:
 * - `/sw.js`: always uncached (`no-cache, no-store, must-revalidate`) + `application/javascript`
 * - `/manifest.webmanifest`: `application/manifest+json; charset=utf-8`
 * - `/assets/*`: immutable cache for existing hashed bundles, genuine 404 for missing chunks
 * - Missing `.js/.css/.png/.svg/.webmanifest/...` or `/api/*` paths return genuine 404 instead of SPA `index.html`
 * - SPA `index.html` fallback served with `Cache-Control: no-cache`
 */
export function mountProductionStaticAssets(app: Express, distPath: string): void {
  const resolvedDist = path.resolve(distPath);

  app.get('/sw.js', (_req: Request, res: Response) => {
    sendAssetOr404(
      res,
      path.resolve(resolvedDist, 'sw.js'),
      {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        Pragma: 'no-cache',
        'Service-Worker-Allowed': '/',
        'X-Content-Type-Options': 'nosniff',
      },
      'Service worker not found.'
    );
  });

  app.get('/manifest.webmanifest', (_req: Request, res: Response) => {
    sendAssetOr404(
      res,
      path.resolve(resolvedDist, 'manifest.webmanifest'),
      {
        'Content-Type': 'application/manifest+json; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      },
      'Web app manifest not found.'
    );
  });

  app.use(
    '/assets',
    express.static(path.resolve(resolvedDist, 'assets'), {
      fallthrough: true,
      maxAge: '1y',
      immutable: true,
    })
  );
  app.use('/assets', (_req: Request, res: Response) => {
    res.status(404).type('text/plain; charset=utf-8').send('Static asset not found.');
  });

  app.use(
    express.static(resolvedDist, {
      index: false,
      setHeaders: (res, servedPath) => {
        const base = path.basename(servedPath);
        if (base === 'index.html' || base === 'offline.html') {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    })
  );

  app.get('*', (req: Request, res: Response, next: NextFunction) => {
    if (req.path === '/api' || req.path.startsWith('/api/')) {
      next();
      return;
    }

    // Never return SPA HTML for missing asset, worker, manifest, or static file URLs
    if (/\.[a-zA-Z0-9]{1,16}$/.test(req.path)) {
      res.status(404).type('text/plain; charset=utf-8').send('Static asset not found.');
      return;
    }

    const indexPath = path.resolve(resolvedDist, 'index.html');
    if (!fs.existsSync(indexPath)) {
      res.status(404).type('text/plain; charset=utf-8').send('Application entry not found.');
      return;
    }
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(indexPath);
  });
}
