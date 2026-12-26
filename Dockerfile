# ==============================================================================
# CoreERP Production Dockerfile (Multi-stage Build, Node.js 22, Non-root PID 1)
# ==============================================================================

# --- Stage 1: Build Frontend (dist/) & Server (dist-server/server.js) ---
FROM node:22-alpine AS builder

WORKDIR /app

# Install build dependencies
RUN apk add --no-cache libc6-compat openssl

# Copy package descriptors & Prisma schema
COPY package.json package-lock.json ./
COPY tsconfig.json ./
COPY vite.config.ts ./
COPY scripts ./scripts/
COPY prisma ./prisma/

# Install dependencies strictly from authoritative npm lockfile (triggers postinstall -> prisma generate)
RUN npm ci

# Explicit idempotent Prisma Client generation
RUN npx prisma generate

# Copy application source and public PWA assets
COPY index.html ./
COPY public ./public/
COPY src ./src/
COPY server.ts ./

# Compile frontend static bundle (dist/) and Node.js 22 server bundle (dist-server/server.js)
RUN npm run build

# --- Stage 2: Production Runtime ---
FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000
ENV TZ=UTC
ENV APP_ROOT=/app
ENV STORAGE_ROOT=/app/storage
ENV LOG_FORMAT=json

# Install runtime dependencies (OpenSSL required by Prisma query engine; curl for healthcheck)
RUN apk add --no-cache libc6-compat openssl curl

# Create non-root application user for container security
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 erpuser

# Copy compiled artifacts, Prisma schema/migrations (for one-shot migration profile), and node_modules
# Note: prisma CLI remains available for the explicit `--profile migration` service container.
COPY --chown=erpuser:nodejs --from=builder /app/package.json /app/package-lock.json ./
COPY --chown=erpuser:nodejs --from=builder /app/node_modules ./node_modules
COPY --chown=erpuser:nodejs --from=builder /app/prisma ./prisma
COPY --chown=erpuser:nodejs --from=builder /app/dist ./dist
COPY --chown=erpuser:nodejs --from=builder /app/dist-server ./dist-server

# Create persistent unified storage directories owned strictly by the non-root runtime user
RUN mkdir -p \
      /app/storage/branding \
      /app/storage/receipts \
      /app/storage/backups \
      /app/storage/.restore-journal \
      /app/storage/.backup-uploads && \
    chown -R erpuser:nodejs /app/storage && \
    chmod -R 750 /app/storage

USER erpuser

EXPOSE 3000

# Readiness probe: healthy only when PostgreSQL, restore reconciliation, and upload staging are ready
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/ready || exit 1

# Run compiled Node.js server directly as PID 1 for clean SIGTERM/SIGINT signal handling (no npm/tsx wrapper)
CMD ["node", "dist-server/server.js"]
