# CoreERP — Linux VPS / Dedicated Server Deployment Guide

This guide supports both **Docker Compose** (recommended) and **bare-metal `systemd`** deployment using the exact same release and PostgreSQL 16 schema as Windows Server.

## Option A — Docker Compose (Recommended)
1. Ensure Docker Engine + Compose v2, UFW firewall, and `chrony`/`systemd-timesyncd` (UTC NTP) are enabled.
2. Create an external `.env.production` (`chmod 600 .env.production`) with production variable names listed in `.env.example` (never commit real secrets).
3. Build the unified image (frontend `dist/` + server `dist-server/server.js`):
   ```bash
   docker compose --env-file .env.production build app
   ```
4. Start PostgreSQL 16 (internal bridge network only — never exposed externally):
   ```bash
   docker compose --env-file .env.production up -d postgres
   ```
5. Run explicit one-shot migrations before starting/updating the app:
   ```bash
   docker compose --env-file .env.production --profile migration run --rm migration
   ```
6. Start the non-root app container (PID 1 runs `node dist-server/server.js`, healthcheck probes `/api/ready`):
   ```bash
   docker compose --env-file .env.production up -d app
   docker compose --env-file .env.production ps
   ```
7. Put Nginx/Caddy in front with TLS (see `nginx-coreerp.conf.example`).

## Option B — Bare-Metal `systemd`
1. Install Node.js 22 LTS and PostgreSQL 16 (listening on `127.0.0.1:5432` only).
2. Create dedicated non-root user and directories:
   ```bash
   sudo useradd --system --home /opt/coreerp --shell /usr/sbin/nologin coreerp
   sudo mkdir -p /var/lib/coreerp/storage/{receipts,branding,backups,.restore-journal,.backup-uploads}
   sudo chown -R coreerp:coreerp /var/lib/coreerp/storage
   sudo chmod -R 750 /var/lib/coreerp/storage
   ```
3. Deploy code to `/opt/coreerp`, create `/etc/coreerp/coreerp.env` (`chmod 600`), then build & migrate:
   ```bash
   npm ci
   npm run build
   npx prisma migrate deploy
   ```
4. Install and start `deploy/linux/coreerp.service`:
   ```bash
   sudo cp deploy/linux/coreerp.service /etc/systemd/system/coreerp.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now coreerp
   ```
5. Verify journald cap (`SystemMaxUse=500M` in `/etc/systemd/journald.conf`).

## Firewall, Monitoring & Backups
- **UFW:** `ufw allow 22/tcp`, `ufw allow 80/tcp`, `ufw allow 443/tcp`; deny direct `3000` and `5432`.
- **Health vs Readiness:** use `/api/health` for liveness restarts and `/api/ready` for load-balancer / deploy readiness (`200` only when DB, restore reconciliation, and upload staging are ready).
- **Disk monitoring:** alert at 75% warning / 85% critical for `/var/lib/coreerp/storage` and PostgreSQL data volume.
- **Off-server backups:** schedule daily `pg_dump -Fc` + encrypted archive sync off-server; vault `BANK_ENCRYPTION_KEY` (+ `BANK_HISTORICAL_KEYS`) separately.

## Upgrade & Rollback
1. **Before upgrade:** capture encrypted CoreERP backup per company + full `pg_dump -Fc` off-server.
2. **Upgrade:** rebuild image / pull release → run `prisma migrate deploy` explicitly → restart app → verify `/api/ready` returns `200`.
3. **Rollback:** stop app → deploy previous image/release tag → if schema/data failed, restore pre-upgrade `pg_dump` (or encrypted CoreERP backup via fresh-install recovery) into a **clean database** → start previous release → verify `/api/ready` = `200`.
