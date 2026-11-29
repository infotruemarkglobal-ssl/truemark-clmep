-- Truvera link, slices 2-4: scheme versions and personnel authorisations pushed by Truvera,
-- and the outgoing event queue. Additive only: no existing table or column changes.

-- CreateTable
CREATE TABLE "truvera_scheme_versions" (
    "id" TEXT NOT NULL,
    "code" VARCHAR(50) NOT NULL,
    "version" VARCHAR(40) NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "status" VARCHAR(20) NOT NULL,
    "approvalId" VARCHAR(100) NOT NULL,
    "approvedAt" TIMESTAMP(3) NOT NULL,
    "content" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "truvera_scheme_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "truvera_personnel" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" VARCHAR(20) NOT NULL,
    "status" VARCHAR(20) NOT NULL,
    "schemeCodes" TEXT NOT NULL,
    "validTo" TIMESTAMP(3),
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "truvera_personnel_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "truvera_events" (
    "id" VARCHAR(120) NOT NULL,
    "type" VARCHAR(40) NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,

    CONSTRAINT "truvera_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "truvera_scheme_versions_code_status_idx" ON "truvera_scheme_versions"("code", "status");

-- CreateIndex
CREATE UNIQUE INDEX "truvera_scheme_versions_code_version_key" ON "truvera_scheme_versions"("code", "version");

-- CreateIndex
CREATE INDEX "truvera_personnel_role_status_idx" ON "truvera_personnel"("role", "status");

-- CreateIndex
CREATE UNIQUE INDEX "truvera_personnel_userId_role_key" ON "truvera_personnel"("userId", "role");

-- CreateIndex
CREATE INDEX "truvera_events_sentAt_attempts_idx" ON "truvera_events"("sentAt", "attempts");

-- AddForeignKey
ALTER TABLE "truvera_personnel" ADD CONSTRAINT "truvera_personnel_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

