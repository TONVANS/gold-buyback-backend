-- AlterTable: add Notification.resolvedAt for auto-resolving completed approval alerts
ALTER TABLE "notifications"
  ADD COLUMN IF NOT EXISTS "resolvedAt" TIMESTAMP(3);

-- CreateTable: per-user read receipts (prevents shared-role readAt collisions)
CREATE TABLE IF NOT EXISTS "notification_reads" (
  "notificationId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "readAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "notification_reads_pkey" PRIMARY KEY ("notificationId", "userId")
);

-- Foreign keys (guarded for idempotency)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'notification_reads_notificationId_fkey'
  ) THEN
    ALTER TABLE "notification_reads"
      ADD CONSTRAINT "notification_reads_notificationId_fkey"
      FOREIGN KEY ("notificationId") REFERENCES "notifications"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'notification_reads_userId_fkey'
  ) THEN
    ALTER TABLE "notification_reads"
      ADD CONSTRAINT "notification_reads_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "users"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- Indexes
CREATE INDEX IF NOT EXISTS "notifications_recipientUserId_createdAt_idx"
  ON "notifications"("recipientUserId", "createdAt");

CREATE INDEX IF NOT EXISTS "notifications_recipientRole_createdAt_idx"
  ON "notifications"("recipientRole", "createdAt");

CREATE INDEX IF NOT EXISTS "notifications_refType_refId_resolvedAt_idx"
  ON "notifications"("refType", "refId", "resolvedAt");

CREATE INDEX IF NOT EXISTS "notification_reads_userId_readAt_idx"
  ON "notification_reads"("userId", "readAt");

-- Backfill existing direct-user read receipts
INSERT INTO "notification_reads" ("notificationId", "userId", "readAt")
SELECT "id", "recipientUserId", "readAt"
FROM "notifications"
WHERE "recipientUserId" IS NOT NULL
  AND "readAt" IS NOT NULL
ON CONFLICT ("notificationId", "userId") DO NOTHING;
