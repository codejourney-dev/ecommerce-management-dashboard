/*
  Warnings:

  - A unique constraint covering the columns `[operation_key]` on the table `inventory_movements` will be added. If there are existing duplicate values, this will fail.
  - Changed the type of `reference_type` on the `inventory_movements` table. No cast exists, the column would be dropped and recreated, which cannot be done if there is data, since the column is required.
  - Made the column `payment_deadline_at` on table `orders` required. This step will fail if there are existing NULL values in that column.

*/
-- CreateEnum
CREATE TYPE "inventory_reference_type" AS ENUM ('MANUAL', 'ORDER', 'TRANSFER', 'RETURN', 'PURCHASE_RECEIPT', 'STOCKTAKE', 'INVENTORY_ADJUSTMENT', 'PRODUCTION_ORDER');

-- AlterTable
ALTER TABLE "inventory_movements" ADD COLUMN     "operation_key" VARCHAR(150),
ADD COLUMN     "order_id" UUID,
DROP COLUMN "reference_type",
ADD COLUMN     "reference_type" "inventory_reference_type" NOT NULL;

-- AlterTable
ALTER TABLE "orders" ALTER COLUMN "payment_deadline_at" SET NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "inventory_movements_operation_key_key" ON "inventory_movements"("operation_key");

-- CreateIndex
CREATE INDEX "inventory_movements_order_id_idx" ON "inventory_movements"("order_id");

-- AddForeignKey
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- =========================================================
-- Start of Inventory & Order Integration custom constraints
-- =========================================================
-- Add these statements to the generated Prisma migration.sql
-- after the inventory_movements and orders tables/columns exist.
-- Do not execute this file separately before the Prisma migration.

-- All order sources require a payment deadline. The column is made NOT NULL
-- by the Prisma-generated migration. Replace the previous customer-only rule.
ALTER TABLE "orders"
DROP CONSTRAINT IF EXISTS "orders_customer_payment_deadline_required";

ALTER TABLE "orders"
DROP CONSTRAINT IF EXISTS "orders_payment_deadline_check";

ALTER TABLE "orders"
ADD CONSTRAINT "orders_payment_deadline_check"
CHECK ("payment_deadline_at" >= "placed_at");

-- An ORDER movement is linked through order_id only.
-- Other source types use reference_id; MANUAL may omit it.
ALTER TABLE "inventory_movements"
ADD CONSTRAINT "inventory_movements_reference_integrity_check"
CHECK (
    (
        "reference_type" = 'ORDER'
        AND "order_id" IS NOT NULL
        AND "reference_id" IS NULL
    )
    OR
    (
        "reference_type" = 'MANUAL'
        AND "order_id" IS NULL
    )
    OR
    (
        "reference_type" NOT IN ('ORDER', 'MANUAL')
        AND "order_id" IS NULL
        AND "reference_id" IS NOT NULL
    )
);

-- quantity_delta is signed according to the movement type.
ALTER TABLE "inventory_movements"
ADD CONSTRAINT "inventory_movements_quantity_delta_check"
CHECK (
    (
        "movement_type" IN ('STOCKIN', 'RETURN', 'RESERVATION')
        AND "quantity_delta" > 0
    )
    OR
    (
        "movement_type" IN (
            'STOCKOUT',
            'RESERVATION_CONFIRMATION',
            'RESERVATION_RELEASE'
        )
        AND "quantity_delta" < 0
    )
    OR
    (
        "movement_type" = 'ADJUSTMENT'
        AND "quantity_delta" <> 0
    )
);


-- =========================================================
-- End of Inventory & Order Integration custom constraints
-- =========================================================