-- CoreERP Phase 12B Batch 1: Unified Persistent In-App Notifications
-- Non-destructive additive DDL:
--   1. Adds NotificationAudience enum ('ADMIN_ONLY', 'TARGET_USER')
--   2. Extends Notification with audience (default 'ADMIN_ONLY') and nullable targetUserId
--   3. Enforces composite tenant-safe FK (targetUserId, companyId) -> User(id, companyId)
--   4. Enforces Notification_audience_target_chk invariant
--   5. Adds tenant-scoped audience and targetUserId query indexes

SET lock_timeout = '3s';

-- 1. Create NotificationAudience enum idempotently
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'NotificationAudience') THEN
        CREATE TYPE "NotificationAudience" AS ENUM ('ADMIN_ONLY', 'TARGET_USER');
    END IF;
END $$;

-- 2. Ensure prerequisite composite unique index on User(id, companyId) exists
CREATE UNIQUE INDEX IF NOT EXISTS "User_id_companyId_key"
    ON "User"("id", "companyId");

-- 3. Add additive columns to Notification (existing rows default safely to ADMIN_ONLY with NULL targetUserId)
ALTER TABLE "Notification"
    ADD COLUMN IF NOT EXISTS "audience" "NotificationAudience" NOT NULL DEFAULT 'ADMIN_ONLY';

ALTER TABLE "Notification"
    ADD COLUMN IF NOT EXISTS "targetUserId" UUID;

-- 4. Add composite tenant-safe foreign key to User(id, companyId)
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'Notification_targetUserId_companyId_fkey'
    ) THEN
        ALTER TABLE "Notification"
            ADD CONSTRAINT "Notification_targetUserId_companyId_fkey"
            FOREIGN KEY ("targetUserId", "companyId")
            REFERENCES "User"("id", "companyId")
            ON DELETE CASCADE
            ON UPDATE CASCADE;
    END IF;
END $$;

-- 5. Enforce audience/targetUserId integrity invariant at database level
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'Notification_audience_target_chk'
    ) THEN
        ALTER TABLE "Notification"
            ADD CONSTRAINT "Notification_audience_target_chk"
            CHECK (
                ("audience" = 'ADMIN_ONLY' AND "targetUserId" IS NULL)
                OR ("audience" = 'TARGET_USER' AND "targetUserId" IS NOT NULL)
            );
    END IF;
END $$;

-- 6. Add tenant-scoped indexes for admin and employee inbox queries
CREATE INDEX IF NOT EXISTS "Notification_companyId_audience_status_createdAt_idx"
    ON "Notification"("companyId", "audience", "status", "createdAt");

CREATE INDEX IF NOT EXISTS "Notification_companyId_targetUserId_status_createdAt_idx"
    ON "Notification"("companyId", "targetUserId", "status", "createdAt");

RESET lock_timeout;
