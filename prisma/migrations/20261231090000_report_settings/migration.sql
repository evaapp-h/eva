-- CreateTable
CREATE TABLE IF NOT EXISTS "ReportSettings" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "recipients" TEXT NOT NULL DEFAULT '',
    "senderInboxId" TEXT,
    "sendTime" TEXT NOT NULL DEFAULT '09:00',
    "lastReportDate" TEXT,
    "lastAttemptAt" TIMESTAMP(3),
    "lastError" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReportSettings_pkey" PRIMARY KEY ("id")
);
