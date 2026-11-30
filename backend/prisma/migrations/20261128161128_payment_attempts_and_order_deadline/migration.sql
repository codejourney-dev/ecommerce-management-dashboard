/*
  Warnings:

  - A unique constraint covering the columns `[provider_id,authority]` on the table `payment_attempts` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[provider_id,provider_transaction_id]` on the table `payment_attempts` will be added. If there are existing duplicate values, this will fail.

*/
-- DropIndex
DROP INDEX "payment_attempts_payment_id_idx";

-- DropIndex
DROP INDEX "payment_attempts_provider_id_idx";

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "payment_deadline_at" TIMESTAMPTZ(6);

-- AlterTable
ALTER TABLE "payment_attempts" ADD COLUMN     "completed_at" TIMESTAMPTZ(6),
ADD COLUMN     "expires_at" TIMESTAMPTZ(6),
ADD COLUMN     "initiated_at" TIMESTAMPTZ(6),
ADD COLUMN     "payment_url" TEXT;

-- AlterTable
ALTER TABLE "store_settings" ADD COLUMN     "max_unpaid_orders_per_customer" INTEGER NOT NULL DEFAULT 3,
ADD COLUMN     "payment_deadline_minutes" INTEGER NOT NULL DEFAULT 15;

-- CreateIndex
CREATE INDEX "orders_status_payment_deadline_at_idx" ON "orders"("status", "payment_deadline_at");

-- CreateIndex
CREATE INDEX "orders_customer_id_status_created_at_idx" ON "orders"("customer_id", "status", "created_at");

-- CreateIndex
CREATE INDEX "payment_attempts_payment_id_created_at_idx" ON "payment_attempts"("payment_id", "created_at");

-- CreateIndex
CREATE INDEX "payment_attempts_provider_id_created_at_idx" ON "payment_attempts"("provider_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "payment_attempts_provider_id_authority_key" ON "payment_attempts"("provider_id", "authority");

-- CreateIndex
CREATE UNIQUE INDEX "payment_attempts_provider_id_provider_transaction_id_key" ON "payment_attempts"("provider_id", "provider_transaction_id");

-- CreateIndex
CREATE INDEX "payments_status_created_at_idx" ON "payments"("status", "created_at");


-- =========================================================
-- 10.06 — Payment Attempts & Gateway Integration
-- =========================================================

-- A payment may have only one active attempt at a time.
-- PENDING and INITIATED are considered active.
-- This complements, but does not replace, service-level concurrency control.
CREATE UNIQUE INDEX "payment_attempts_one_active_per_payment"
ON "payment_attempts" ("payment_id")
WHERE "status" IN ('PENDING', 'INITIATED');


-- =========================================================
-- 10.07 — Order Payment Deadline & Attempt Integrity
-- =========================================================

-- Backfill existing customer orders before enforcing the deadline rule.
-- Use the configured deadline when available; otherwise use 15 minutes.
UPDATE "orders" AS o
SET "payment_deadline_at" =
    o."placed_at" + make_interval(
        mins => COALESCE(
            (SELECT ss."payment_deadline_minutes"
             FROM "store_settings" AS ss
             WHERE ss."key" = 'default'),
            15
        )
    )
WHERE o."source" = 'CUSTOMER'
  AND o."payment_deadline_at" IS NULL;

-- Every customer-originated order must have a payment deadline.
ALTER TABLE "orders"
ADD CONSTRAINT "orders_customer_payment_deadline_required"
CHECK (
    "source" <> 'CUSTOMER'
    OR "payment_deadline_at" IS NOT NULL
);

-- A payment deadline cannot precede the order placement time.
ALTER TABLE "orders"
ADD CONSTRAINT "orders_payment_deadline_check"
CHECK (
    "payment_deadline_at" IS NULL
    OR "payment_deadline_at" >= "placed_at"
);

-- Payment policy settings must be positive.
ALTER TABLE "store_settings"
ADD CONSTRAINT "store_settings_payment_policy_check"
CHECK (
    "payment_deadline_minutes" > 0
    AND "max_unpaid_orders_per_customer" > 0
);
