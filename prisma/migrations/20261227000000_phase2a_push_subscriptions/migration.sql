-- CoreERP Phase 2A: Environment-Ephemeral Web Push Subscriptions
-- Non-destructive additive DDL:
--   1. Ensures prerequisite composite unique index on User(id, companyId)
--   2. Creates PushSubscription table for company-scoped, user-owned Web Push registrations
--   3. Adds globally unique endpointHash index and tenant-scoped query/FK indexes
--   4. Enforces tenant-safe composite FK (userId, companyId) -> User(id, companyId) ON DELETE CASCADE
--      and Company FK (companyId) -> Company(id) ON DELETE RESTRICT
--   5. Enforces DB-level integrity CHECK constraints (non-negative failure count, revoked state,
--      canonical SHA-256 hex digest, and versioned ciphertext envelopes on endpoint/p256dh/auth)

SET lock_timeout = '3s';

-- 1. Ensure prerequisite composite unique index on User(id, companyId) exists
CREATE UNIQUE INDEX IF NOT EXISTS "User_id_companyId_key"
    ON "User"("id", "companyId");

-- 2. Create PushSubscription table idempotently
CREATE TABLE IF NOT EXISTS "PushSubscription" (
    "id"                   UUID          NOT NULL,
    "companyId"            UUID          NOT NULL,
    "userId"               UUID          NOT NULL,
    "endpointHash"         VARCHAR(64)   NOT NULL,
    "endpoint"             TEXT          NOT NULL,
    "p256dhEncrypted"      TEXT          NOT NULL,
    "authEncrypted"        TEXT          NOT NULL,
    "encryptionKeyVersion" VARCHAR(32)   NOT NULL DEFAULT 'k1',
    "deviceLabel"          VARCHAR(120),
    "platform"             VARCHAR(32),
    "isActive"             BOOLEAN       NOT NULL DEFAULT true,
    "consecutiveFailures"  INTEGER       NOT NULL DEFAULT 0,
    "lastSuccessAt"        TIMESTAMPTZ(6),
    "lastFailureAt"        TIMESTAMPTZ(6),
    "lastFailureStatus"    SMALLINT,
    "revokedAt"            TIMESTAMPTZ(6),
    "revokedReason"        VARCHAR(64),
    "createdAt"            TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"            TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "PushSubscription_pkey" PRIMARY KEY ("id")
);

-- 3. Indexes
CREATE UNIQUE INDEX IF NOT EXISTS "PushSubscription_endpointHash_key"
    ON "PushSubscription"("endpointHash");

CREATE INDEX IF NOT EXISTS "PushSubscription_companyId_userId_isActive_idx"
    ON "PushSubscription"("companyId", "userId", "isActive");

CREATE INDEX IF NOT EXISTS "PushSubscription_companyId_isActive_updatedAt_idx"
    ON "PushSubscription"("companyId", "isActive", "updatedAt");

CREATE INDEX IF NOT EXISTS "PushSubscription_userId_companyId_idx"
    ON "PushSubscription"("userId", "companyId");

-- 4. Foreign keys (idempotent guards)
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'PushSubscription_companyId_fkey'
    ) THEN
        ALTER TABLE "PushSubscription"
            ADD CONSTRAINT "PushSubscription_companyId_fkey"
            FOREIGN KEY ("companyId")
            REFERENCES "Company"("id")
            ON DELETE RESTRICT
            ON UPDATE CASCADE;
    END IF;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'PushSubscription_userId_companyId_fkey'
    ) THEN
        ALTER TABLE "PushSubscription"
            ADD CONSTRAINT "PushSubscription_userId_companyId_fkey"
            FOREIGN KEY ("userId", "companyId")
            REFERENCES "User"("id", "companyId")
            ON DELETE CASCADE
            ON UPDATE CASCADE;
    END IF;
END $$;

-- 5. Integrity CHECK constraints (idempotent guards)
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'PushSubscription_consecutiveFailures_nonneg_chk'
    ) THEN
        ALTER TABLE "PushSubscription"
            ADD CONSTRAINT "PushSubscription_consecutiveFailures_nonneg_chk"
            CHECK ("consecutiveFailures" >= 0);
    END IF;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'PushSubscription_revoked_state_chk'
    ) THEN
        ALTER TABLE "PushSubscription"
            ADD CONSTRAINT "PushSubscription_revoked_state_chk"
            CHECK (("isActive" = true AND "revokedAt" IS NULL) OR ("isActive" = false));
    END IF;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'PushSubscription_endpointHash_hex64_chk'
    ) THEN
        ALTER TABLE "PushSubscription"
            ADD CONSTRAINT "PushSubscription_endpointHash_hex64_chk"
            CHECK ("endpointHash" ~ '^[0-9a-f]{64}$');
    END IF;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'PushSubscription_encrypted_envelopes_chk'
    ) THEN
        ALTER TABLE "PushSubscription"
            ADD CONSTRAINT "PushSubscription_encrypted_envelopes_chk"
            CHECK (
                "endpoint" ~ '^enc:v[0-9]+:[a-zA-Z0-9_-]{1,32}:[A-Za-z0-9+/=]+$'
                AND "p256dhEncrypted" ~ '^enc:v[0-9]+:[a-zA-Z0-9_-]{1,32}:[A-Za-z0-9+/=]+$'
                AND "authEncrypted" ~ '^enc:v[0-9]+:[a-zA-Z0-9_-]{1,32}:[A-Za-z0-9+/=]+$'
            );
    END IF;
END $$;

RESET lock_timeout;
