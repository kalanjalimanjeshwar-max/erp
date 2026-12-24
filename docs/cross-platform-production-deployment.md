# CoreERP — Unified Cross-Platform Production Reference

One `main` branch, one application bundle (`dist/` + `dist-server/server.js`), one PostgreSQL 16 schema, platform-specific deployment configs only.

## 1. Shared Production Runtime
- **Node.js:** `>=22 <23` (`package.json` `engines`, CI `node-version: '22'`, Docker `node:22-alpine`).
- **Package manager / lockfile policy:** `packageManager` is `npm@10.9.8` and CI/Docker use `npm ci` with `package-lock.json` as the authoritative lockfile. `bun.lock` is retained unmodified until repository owners explicitly confirm no local Bun workflow relies on it.
- **Build & Start:**
  - `npm run build` → builds React SPA (`dist/`) and compiled Node.js 22 ESM server (`dist-server/server.js` via `esbuild` with external npm packages).
  - `npm start` → executes `node dist-server/server.js` directly (**no `tsx` required at runtime**).
  - `npx prisma migrate deploy` → runs forward-only migrations explicitly (never automatically on server boot).
- **Note on `node_modules`:** Because `prisma` CLI is in `devDependencies` and `postinstall` runs `prisma generate`, run `npm ci` on the build host / migration runner. (The compiled `dist-server/server.js` itself does not need `tsx`.)

## 2. Unified Storage Layout (`STORAGE_ROOT`)
All persistent data lives under one configurable root (`STORAGE_ROOT`, defaulting to `<APP_ROOT>/storage`, never blindly trusting an arbitrary `process.cwd()`):
- `<STORAGE_ROOT>/receipts/<companyId>/`
- `<STORAGE_ROOT>/branding/<companyId>/`
- `<STORAGE_ROOT>/backups/<companyId>/` *(optional override: `BACKUP_STORAGE_DIR`)*
- `<STORAGE_ROOT>/.restore-journal/`
- `<STORAGE_ROOT>/.backup-uploads/` *(durable cross-process `.lease.json` + `.cleanup.lock`)*

## 3. Environment Variable Names & Descriptions (No Values)

| Variable | Required in Prod | Description |
|---|---|---|
| `NODE_ENV` | Yes | Must be `production` (enables strict secret checks, static `dist/`, disables preview mode). |
| `PORT` | Yes | HTTP listener port (default `3000`, bind behind TLS reverse proxy). |
| `DATABASE_URL` | Yes | PostgreSQL 16 connection URI (optional query params for SSL/pool sizing). |
| `SESSION_SECRET` | Yes | High-entropy session HMAC signing key (min 32 chars; 64 hex recommended). |
| `BANK_ENCRYPTION_KEY` | Yes | Exact 64-hex (256-bit) AES-GCM encryption key for corporate bank details. |
| `BANK_ACTIVE_KEY_ID` | Recommended | Active encryption key identifier embedded in ciphertexts (default `k1`). |
| `BANK_HISTORICAL_KEYS` | Recommended | JSON dictionary of retired `{ keyId: hexKey }` entries during rotation (`{}` if none). |
| `APP_ROOT` | Optional | Explicit install root override (auto-resolved from `dist-server/` otherwise). |
| `STORAGE_ROOT` | Recommended | Unified persistent directory for receipts, branding, backups, journals, and staging. |
| `APP_URL` | Recommended | Canonical public `https://` origin. |
| `ALLOWED_ORIGINS` | Recommended | Comma-separated exact allowed CORS origins (`https://...`). |
| `COOKIE_SECURE` | Recommended | Set `true` behind HTTPS reverse proxy; controls cookie `Secure` flag. HSTS is emitted strictly on verified TLS sockets or trusted `X-Forwarded-Proto: https` (never solely from `COOKIE_SECURE=true`). |
| `TRUST_PROXY_HOPS` | Recommended | Exact trusted proxy hop count (`0..5`; `0` disables proxy trust, unset defaults to `1`, invalid fails closed to `false`). Shared across Express `req.ip`, `req.protocol`, rate limiters, cookies, CSRF, and HSTS. |
| `CSP_MODE` | Optional | `report-only` (default), `enforce`, or `disabled`. |
| `LOG_FORMAT` | Optional | `json` (emits structured JSON lines from `server.ts` lifecycle logs) or `text` (local dev). Note: some lower-level service diagnostic warnings remain plain text. |
| `BACKUP_STORAGE_DIR` | Optional | Overrides only the backups subdirectory (`<STORAGE_ROOT>/backups`). |
| `BACKUP_MAX_ARCHIVE_MB` | Optional | Maximum encrypted backup archive size in MiB (default `512`). |
| `BACKUP_MAX_UPLOAD_MB` | Optional | Maximum uploaded backup size in MiB (defaults to `BACKUP_MAX_ARCHIVE_MB`). |
| `BACKUP_UPLOAD_LEASE_TTL_MS` | Optional | Cross-process upload lease TTL in ms (default `120000`). |
| `BACKUP_STALE_UPLOAD_MAX_AGE_MS` | Optional | Legacy orphan upload cleanup age cutoff in ms (default `3600000`). |
| `DISABLE_AUTO_CHECKOUT_SCHEDULER` | Optional | Set `true` to disable daily auto-checkout scheduler. |
| `DISABLE_PAYROLL_MONTH_END_SCHEDULER` | Optional | Set `true` to disable month-end payroll draft scheduler. |
| `PAYROLL_MONTH_END_POLL_INTERVAL_MS` | Optional | Payroll scheduler poll interval in ms (default `60000`). |
| `APP_BIND_PORT` | Docker only | Loopback host port bound by `docker-compose.yml` (`127.0.0.1:<port>:3000`). |
| `DATABASE_URL_EXTRA_PARAMS` | Docker only | Optional query parameters appended to Compose `DATABASE_URL` (e.g., SSL/pool params). |
| `POSTGRES_MEM_LIMIT`, `POSTGRES_CPUS` | Docker only | Optional Compose resource limits for the internal PostgreSQL 16 container. |
| `APP_MEM_LIMIT`, `APP_CPUS` | Docker only | Optional Compose resource limits for the CoreERP application container. |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | Docker only | Internal Compose PostgreSQL 16 container bootstrap vars. |

> **Legacy / Unused Template Variables:** `.env.example` also lists `BOOTSTRAP_SUPER_ADMIN_EMAIL`, `BOOTSTRAP_SUPER_ADMIN_PASSWORD`, `BOOTSTRAP_COMPANY_NAME`, `BOOTSTRAP_COMPANY_CODE`, `BIOMETRIC_BRIDGE_TOKEN`, and `GEMINI_API_KEY`. Current server runtime paths (`server.ts`, `src/server/`) do not read these variables; they remain reserved/documented only for template compatibility.

## 4. Health, Readiness, Headers & Durability
- **`GET /api/health`** — liveness probe (process alive, uptime, version).
- **`GET /api/ready`** — readiness probe (`200` only when PostgreSQL, restore crash-recovery reconciliation, and upload staging are all ready; `503` otherwise). Used by Docker `HEALTHCHECK`.
- **Single security header owner:** Express (`createSecurityHeadersMiddleware()`) owns `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, `Strict-Transport-Security`, and `Content-Security-Policy*`. The Nginx example template intentionally omits duplicate `add_header` directives.
- **Reverse-proxy sizing:** request body limit `>= BACKUP_MAX_UPLOAD_MB`, request/response buffering disabled for `/api/backups/*` and `/api/setup/recovery/*`, timeouts `>= 300s`, upstream keepalive `< 65s`.
- **Filesystem durability note (`fsyncDirectory`):** File contents are `fsync`ed before atomic promotion. Directory `fsync` runs on filesystems that support it (Linux ext4/xfs) and gracefully ignores `EINVAL`/`EBADF`/`EPERM`/`ENOENT` where unsupported (notably Windows NTFS). On Windows, transient `EBUSY`/`EACCES`/`EPERM` during rename/unlink retry with bounded backoff across upload staging, restore journal, restore file, backup storage, and branding asset operations.
- **Time & Disk:** enable NTP (UTC) on all hosts (mandatory for multi-process shared upload leases); monitor storage & Postgres volumes (warn 75%, critical 85%).
- **Platform configs:**
  - Windows Server: `deploy/windows/coreerp-winsw.xml`, `deploy/windows/README-WINDOWS.md`
  - Linux VPS: `Dockerfile`, `docker-compose.yml`, `deploy/linux/coreerp.service`, `deploy/linux/nginx-coreerp.conf.example`, `deploy/linux/logrotate-coreerp.example`, `deploy/linux/README-LINUX.md`
