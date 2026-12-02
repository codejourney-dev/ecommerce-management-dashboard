/*
  Warnings:

  - Added the required column `method` to the `refunds` table without a default value. This is not possible if the table is not empty.
  - Added the required column `updated_at` to the `refunds` table without a default value. This is not possible if the table is not empty.

*/
-- CreateEnum
CREATE TYPE "bank_account_status" AS ENUM ('PENDING_VERIFICATION', 'VERIFIED', 'REJECTED');

-- CreateEnum
CREATE TYPE "refund_method" AS ENUM ('GATEWAY', 'BANK_TRANSFER');

-- AlterEnum
ALTER TYPE "refund_status" ADD VALUE 'REQUIRES_REVIEW';

-- AlterTable
ALTER TABLE "refunds" ADD COLUMN     "bank_account_holder_snapshot" VARCHAR(200),
ADD COLUMN     "bank_account_id" UUID,
ADD COLUMN     "bank_iban_snapshot" TEXT,
ADD COLUMN     "bank_transfer_reference" VARCHAR(150),
ADD COLUMN     "failure_code" VARCHAR(100),
ADD COLUMN     "failure_message" TEXT,
ADD COLUMN     "gateway_refund_id" VARCHAR(150),
ADD COLUMN     "initiated_at" TIMESTAMPTZ(6),
ADD COLUMN     "method" "refund_method" NOT NULL,
ADD COLUMN     "updated_at" TIMESTAMPTZ(6) NOT NULL;

-- CreateTable
CREATE TABLE "customer_bank_accounts" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "bank_name" VARCHAR(100),
    "account_holder" VARCHAR(200) NOT NULL,
    "iban_encrypted" TEXT NOT NULL,
    "iban_hash" VARCHAR(64) NOT NULL,
    "last_four" VARCHAR(4) NOT NULL,
    "status" "bank_account_status" NOT NULL DEFAULT 'PENDING_VERIFICATION',
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "verified_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "customer_bank_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "return_request_attachments" (
    "id" UUID NOT NULL,
    "return_request_id" UUID NOT NULL,
    "file_url" TEXT NOT NULL,
    "file_name" VARCHAR(255) NOT NULL,
    "mime_type" VARCHAR(100) NOT NULL,
    "file_size_bytes" BIGINT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "return_request_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "customer_bank_accounts_customer_id_status_idx" ON "customer_bank_accounts"("customer_id", "status");

-- CreateIndex
CREATE INDEX "return_request_attachments_return_request_id_created_at_idx" ON "return_request_attachments"("return_request_id", "created_at");

-- CreateIndex
CREATE INDEX "refunds_bank_account_id_idx" ON "refunds"("bank_account_id");

-- CreateIndex
CREATE INDEX "refunds_status_created_at_idx" ON "refunds"("status", "created_at");

-- AddForeignKey
ALTER TABLE "customer_bank_accounts" ADD CONSTRAINT "customer_bank_accounts_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_bank_account_id_fkey" FOREIGN KEY ("bank_account_id") REFERENCES "customer_bank_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "return_request_attachments" ADD CONSTRAINT "return_request_attachments_return_request_id_fkey" FOREIGN KEY ("return_request_id") REFERENCES "return_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- =========================================================
-- Start of Refund Management custom constraints
-- =========================================================

-- Only one default account per customer.
CREATE UNIQUE INDEX
"customer_bank_accounts_one_default_per_customer"
ON "customer_bank_accounts" ("customer_id")
WHERE "is_default" = TRUE
  AND "deleted_at" IS NULL;

-- The default account must be verified
ALTER TABLE "customer_bank_accounts"
ADD CONSTRAINT "customer_bank_accounts_default_verified_check"
CHECK (
    NOT "is_default"
    OR "status" = 'VERIFIED'
);
-- Check Account Verification Status
ALTER TABLE "customer_bank_accounts"
ADD CONSTRAINT "customer_bank_accounts_verification_check"
CHECK (
    (
        "status" = 'VERIFIED'
        AND "verified_at" IS NOT NULL
    )
    OR
    (
        "status" <> 'VERIFIED'
        AND "verified_at" IS NULL
    )
);

-- Unique IBANs only for active (non-deleted) accounts
CREATE UNIQUE INDEX "customer_bank_accounts_active_iban_unique"
ON "customer_bank_accounts" ("customer_id", "iban_hash")
WHERE "deleted_at" IS NULL;

-- Refund Method Limitations
ALTER TABLE "refunds"
ADD CONSTRAINT "refunds_method_destination_check"
CHECK (
    "method" IS NULL

    OR (
        "method" = 'GATEWAY'
        AND "bank_account_id" IS NULL
        AND "bank_iban_snapshot" IS NULL
        AND "bank_account_holder_snapshot" IS NULL
        AND "bank_transfer_reference" IS NULL
    )

    OR (
        "method" = 'BANK_TRANSFER'
        AND "bank_account_id" IS NOT NULL
        AND "bank_iban_snapshot" IS NOT NULL
        AND "bank_account_holder_snapshot" IS NOT NULL
        AND "gateway_refund_id" IS NULL
    )
);

-- A successful refund via the gateway must include a refund ID
ALTER TABLE "refunds"
ADD CONSTRAINT "refunds_gateway_reference_check"
CHECK (
    "status" <> 'SUCCEEDED'
    OR "method" <> 'GATEWAY'
    OR "gateway_refund_id" IS NOT NULL
);
-- In the case of a successful refund of the BANK_TRANSFER type, the bank transfer tracking ID must be recorded.
ALTER TABLE "refunds"
ADD CONSTRAINT "refunds_bank_transfer_reference_check"
CHECK (
    "status" <> 'SUCCEEDED'
    OR "method" <> 'BANK_TRANSFER'
    OR "bank_transfer_reference" IS NOT NULL
);

ALTER TABLE "refunds"
ADD CONSTRAINT "refunds_gateway_payment_attempt_check"
CHECK (
    "method" <> 'GATEWAY'
    OR "payment_attempt_id" IS NOT NULL
);

ALTER TABLE "return_request_attachments"
ADD CONSTRAINT "return_request_attachments_file_size_check"
CHECK ("file_size_bytes" > 0);


-- =========================================================
-- End of Refund Management custom constraints
-- =========================================================