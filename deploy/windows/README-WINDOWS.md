# CoreERP — Windows Server Deployment Guide

This guide deploys the **exact same CoreERP release and PostgreSQL 16 schema** used on Linux. Replace drive letters (`D:\`) and hostnames to match your server.

> **Important:** Automated CI currently validates CoreERP on Linux (`ubuntu-latest`). Execute the validation checklist at the end of this guide on your actual Windows Server staging environment before production cutover.

## 1. Prerequisites
- Windows Server 2019 / 2022 / 2025 (64-bit)
- **Node.js 22 LTS** (`node -v` must match `>=22 <23`)
- **PostgreSQL 16** installed as Windows service `postgresql-x64-16` listening on `127.0.0.1:5432` only
- Reverse proxy with valid TLS certificate (Caddy for Windows, Nginx for Windows, or IIS with ARR + URL Rewrite)
- WinSW (`v2.12+` / `v3.x`) or NSSM service wrapper

## 2. Directories & Dedicated Least-Privilege Service Account
Create separate directories for code and persistent data (uppercase drive letters throughout):
- App root: `D:\CoreERP`
- Unified storage: `D:\CoreERP-Data\storage` (`receipts`, `branding`, `backups`, `.restore-journal`, `.backup-uploads`)
- Logs: `D:\CoreERP-Data\logs`

Create dedicated local account `svc_coreerp` (no Administrator privileges, never use `LocalSystem`), grant **"Log on as a service"**, and restrict **NTFS ACLs** (POSIX `0o600`/`0o700` modes do not replace NTFS ACLs):

```powershell
# Restrict persistent storage and logs strictly to Administrators, SYSTEM, and svc_coreerp
icacls "D:\CoreERP-Data" /inheritance:r /grant:r "Administrators:(OI)(CI)F" "SYSTEM:(OI)(CI)F" "svc_coreerp:(OI)(CI)M"

# Restrict app folder (read/execute for service account)
icacls "D:\CoreERP" /inheritance:r /grant:r "Administrators:(OI)(CI)F" "SYSTEM:(OI)(CI)F" "svc_coreerp:(OI)(CI)RX"

# Restrict .env file strictly (if stored on disk instead of service manager env)
icacls "D:\CoreERP\.env" /inheritance:r /grant:r "Administrators:F" "SYSTEM:F" "svc_coreerp:R"
```

## 3. Build, Migrate & Install Service
From an elevated PowerShell prompt inside `D:\CoreERP`:

```powershell
# 1. Clean install strictly from authoritative package-lock.json
#    (Full dependencies are needed because prisma CLI executes migrations/generate.)
npm ci

# 2. Build frontend (dist/) and compiled server (dist-server/server.js)
npm run build

# 3. Apply pending migrations explicitly BEFORE starting/updating the service
#    (Ensure DATABASE_URL is configured securely in the environment)
npx prisma migrate deploy

# 4. Install and start WinSW service (copy coreerp-winsw.xml -> D:\CoreERP\service\CoreERP.xml)
D:\CoreERP\service\CoreERP.exe install
D:\CoreERP\service\CoreERP.exe start
```

> **NSSM alternative:** Set Application = `C:\Program Files\nodejs\node.exe`, Arguments = `dist-server\server.js`, Startup directory = `D:\CoreERP`, stdout/stderr rotation = 20 MiB, AppStopMethodSkip = 0 (sends Ctrl+C/Break cleanly before terminate).

## 4. PostgreSQL 16 Service Configuration
- Verify `listen_addresses = '127.0.0.1'` in `postgresql.conf`.
- Set `timezone = 'UTC'` and `log_timezone = 'UTC'`.
- Restrict `pg_hba.conf` to `scram-sha-256` on `127.0.0.1/32`.
- Size `max_connections` appropriately (leave headroom for migrations and `pg_dump`).
- Add a scheduled Task Scheduler job running `pg_dump -Fc` daily and syncing both DB dumps and `D:\CoreERP-Data\storage` (encrypted) off-server.

## 5. Reverse Proxy, TLS & Firewall
- **Windows Defender Firewall:** allow inbound TCP `443` (and `80` for HTTP→HTTPS redirect only). **Block** direct external inbound access to TCP `3000` and TCP `5432`.
- **Reverse Proxy:** terminate TLS, forward `Host` and `X-Forwarded-Proto: https`, allow request body size `>= BACKUP_MAX_UPLOAD_MB` (default `512m`), disable request/response buffering on `/api/backups/*`, and set read/write timeouts `>= 300s`.
- **Keep-Alive:** set proxy upstream keep-alive timeout `< 65s` (app uses `65s`/`66s`).

## 6. Antivirus & Time Synchronization
- **NTP (`w32time`):** verify Windows Time service is running and synchronized (`w32tm /query /status`) so session expiries, payroll schedulers, and durable upload lease timestamps remain accurate.
- **Antivirus (`EBUSY`/`EACCES`):** CoreERP retries transient NTFS rename/unlink locks automatically, but real-time scanning on PostgreSQL data directories can degrade throughput; follow PostgreSQL vendor guidance for DB exclusions. Do **not** blindly exclude `.backup-uploads` unless approved by your security team.

## 7. Upgrade & Rollback Procedure
1. **Before upgrade:** take an encrypted CoreERP backup per company AND a full `pg_dump -Fc` backup, verify off-server copy, and confirm `BANK_ENCRYPTION_KEY` (+ `BANK_HISTORICAL_KEYS`) are vaulted separately.
2. **Upgrade:** stop `CoreERP` service → deploy release → `npm ci` → `npm run build` → `npx prisma migrate deploy` → start `CoreERP` service → verify `GET https://<domain>/api/ready` returns `200` (`postgres: connected`, `restoreReconciliation: ready`, `uploadStaging: ready`).
3. **Rollback:** stop `CoreERP` service → restore previous release folder (and restore pre-upgrade DB dump into a clean database if a migration caused regression) → start service → verify `/api/ready` = `200`. Never delete files in `.restore-journal\` manually while reconciliation is unresolved.

## 8. Mandatory Windows Server Staging Verification Checklist
- [ ] `node -v` is Node 22 LTS and `npm start` starts cleanly without `tsx`.
- [ ] Service runs under `svc_coreerp` with `D:\CoreERP` Working Directory and denies access to unauthorized local users.
- [ ] `GET /api/health` and `GET /api/ready` both return `200`.
- [ ] Service stop/restart completes cleanly without hanging connections or leaving orphan `.lease.json` files.
- [ ] Upload, verify, download (desktop + mobile browsers), and restore a `.coreerp-backup` archive.
- [ ] Fresh-install recovery succeeds on a clean PostgreSQL 16 test database.
- [ ] PDF/DOCX export renders Kannada/Latin Unicode fonts properly.
- [ ] Log rotation caps disk usage and Windows Task Scheduler off-server backups execute cleanly.
