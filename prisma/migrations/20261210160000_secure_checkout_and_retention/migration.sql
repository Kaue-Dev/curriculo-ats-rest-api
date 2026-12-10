ALTER TABLE "Analysis" ADD COLUMN "complete" BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX "Analysis_createdAt_idx" ON "Analysis"("createdAt");

-- Preserve ledger totals and retain one unlock reference for each historical analysis.
WITH duplicates AS (
    SELECT "id", ROW_NUMBER() OVER (
        PARTITION BY "sessionId", "analysisId" ORDER BY "createdAt", "id"
    ) AS sequence
    FROM "CreditUsage"
    WHERE "analysisId" IS NOT NULL
)
UPDATE "CreditUsage"
SET "analysisId" = NULL
FROM duplicates
WHERE "CreditUsage"."id" = duplicates."id" AND duplicates.sequence > 1;

CREATE UNIQUE INDEX "CreditUsage_sessionId_analysisId_key"
ON "CreditUsage"("sessionId", "analysisId");

CREATE TYPE "CheckoutStatus" AS ENUM ('creating', 'pending', 'failed', 'approved', 'refunded');

CREATE TABLE "CheckoutOrder" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "analysisId" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "credits" INTEGER NOT NULL,
    "status" "CheckoutStatus" NOT NULL DEFAULT 'creating',
    "preferenceId" TEXT,
    "paymentId" TEXT,
    "checkoutUrl" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CheckoutOrder_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CheckoutOrder_preferenceId_key" ON "CheckoutOrder"("preferenceId");
CREATE UNIQUE INDEX "CheckoutOrder_paymentId_key" ON "CheckoutOrder"("paymentId");
CREATE INDEX "CheckoutOrder_sessionId_analysisId_createdAt_idx"
ON "CheckoutOrder"("sessionId", "analysisId", "createdAt" DESC);

ALTER TABLE "CheckoutOrder" ADD CONSTRAINT "CheckoutOrder_sessionId_fkey"
FOREIGN KEY ("sessionId") REFERENCES "Session"("id") ON DELETE CASCADE ON UPDATE CASCADE;
