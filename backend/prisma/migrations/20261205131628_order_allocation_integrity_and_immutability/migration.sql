/*
  Warnings:

  - A unique constraint covering the columns `[id,variant_id]` on the table `inventory` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[id,variant_id]` on the table `order_items` will be added. If there are existing duplicate values, this will fail.

*/
-- CreateEnum
CREATE TYPE "order_fulfillment_status" AS ENUM ('NOT_ALLOCATED', 'ALLOCATED', 'CONFIRMED', 'PICKING', 'READY', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "inventory_allocation_status" AS ENUM ('RESERVED', 'CONFIRMED', 'RELEASED');

-- CreateEnum
CREATE TYPE "order_allocation_action" AS ENUM ('SYSTEM_PROPOSED', 'ADMIN_UPDATED', 'ADMIN_CONFIRMED', 'ADMIN_REOPENED', 'SYSTEM_RELEASED');

-- CreateEnum
CREATE TYPE "order_document_type" AS ENUM ('CUSTOMER_RECEIPT', 'FULFILLMENT_PICKING_SLIP');

-- DropIndex
DROP INDEX "order_items_variant_id_idx";

-- DropIndex
DROP INDEX "orders_customer_id_created_at_idx";

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "fulfillment_status" "order_fulfillment_status" NOT NULL DEFAULT 'NOT_ALLOCATED';

-- AlterTable
ALTER TABLE "product_variants" ADD COLUMN     "max_order_quantity" INTEGER,
ADD COLUMN     "max_quantity_per_customer" INTEGER,
ADD COLUMN     "min_order_quantity" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "purchase_limit_period_days" INTEGER;

-- AlterTable
ALTER TABLE "warehouses" ADD COLUMN     "priority" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "order_item_warehouse_allocations" (
    "id" UUID NOT NULL,
    "order_item_id" UUID NOT NULL,
    "variant_id" UUID NOT NULL,
    "inventory_id" UUID NOT NULL,
    "quantity" INTEGER NOT NULL,
    "status" "inventory_allocation_status" NOT NULL DEFAULT 'RESERVED',
    "confirmed_by_admin_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmed_at" TIMESTAMPTZ(6),
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_item_warehouse_allocations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_allocation_history" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "order_item_id" UUID NOT NULL,
    "allocation_id" UUID,
    "action" "order_allocation_action" NOT NULL,
    "previous_data" JSONB,
    "new_data" JSONB,
    "note" TEXT,
    "changed_by_admin_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_allocation_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_documents" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "document_type" "order_document_type" NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "is_current" BOOLEAN NOT NULL DEFAULT true,
    "snapshot" JSONB NOT NULL,
    "generated_by_admin_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_documents_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "order_item_warehouse_allocations_order_item_id_status_idx" ON "order_item_warehouse_allocations"("order_item_id", "status");

-- CreateIndex
CREATE INDEX "order_item_warehouse_allocations_inventory_id_status_idx" ON "order_item_warehouse_allocations"("inventory_id", "status");

-- CreateIndex
CREATE INDEX "order_item_warehouse_allocations_variant_id_status_idx" ON "order_item_warehouse_allocations"("variant_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "order_item_warehouse_allocations_order_item_id_inventory_id_key" ON "order_item_warehouse_allocations"("order_item_id", "inventory_id");

-- CreateIndex
CREATE UNIQUE INDEX "order_item_warehouse_allocations_id_order_item_id_key" ON "order_item_warehouse_allocations"("id", "order_item_id");

-- CreateIndex
CREATE INDEX "order_allocation_history_order_id_created_at_idx" ON "order_allocation_history"("order_id", "created_at");

-- CreateIndex
CREATE INDEX "order_allocation_history_order_item_id_created_at_idx" ON "order_allocation_history"("order_item_id", "created_at");

-- CreateIndex
CREATE INDEX "order_allocation_history_allocation_id_created_at_idx" ON "order_allocation_history"("allocation_id", "created_at");

-- CreateIndex
CREATE INDEX "order_allocation_history_changed_by_admin_id_created_at_idx" ON "order_allocation_history"("changed_by_admin_id", "created_at");

-- CreateIndex
CREATE INDEX "order_documents_order_id_document_type_is_current_idx" ON "order_documents"("order_id", "document_type", "is_current");

-- CreateIndex
CREATE UNIQUE INDEX "order_documents_order_id_document_type_version_key" ON "order_documents"("order_id", "document_type", "version");

-- CreateIndex
CREATE UNIQUE INDEX "inventory_id_variant_id_key" ON "inventory"("id", "variant_id");

-- CreateIndex
CREATE INDEX "order_items_variant_order_idx" ON "order_items"("variant_id", "order_id");

-- CreateIndex
CREATE UNIQUE INDEX "order_items_id_variant_id_key" ON "order_items"("id", "variant_id");

-- CreateIndex
CREATE INDEX "orders_customer_created_status_idx" ON "orders"("customer_id", "created_at", "status");

-- CreateIndex
CREATE INDEX "warehouses_active_priority_idx" ON "warehouses"("is_active", "priority");

-- AddForeignKey
ALTER TABLE "order_item_warehouse_allocations" ADD CONSTRAINT "order_item_warehouse_allocations_order_item_id_variant_id_fkey" FOREIGN KEY ("order_item_id", "variant_id") REFERENCES "order_items"("id", "variant_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_item_warehouse_allocations" ADD CONSTRAINT "order_item_warehouse_allocations_inventory_id_variant_id_fkey" FOREIGN KEY ("inventory_id", "variant_id") REFERENCES "inventory"("id", "variant_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_item_warehouse_allocations" ADD CONSTRAINT "order_item_warehouse_allocations_confirmed_by_admin_id_fkey" FOREIGN KEY ("confirmed_by_admin_id") REFERENCES "admin_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_allocation_history" ADD CONSTRAINT "order_allocation_history_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_allocation_history" ADD CONSTRAINT "order_allocation_history_order_item_id_order_id_fkey" FOREIGN KEY ("order_item_id", "order_id") REFERENCES "order_items"("id", "order_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_allocation_history" ADD CONSTRAINT "order_allocation_history_allocation_id_order_item_id_fkey" FOREIGN KEY ("allocation_id", "order_item_id") REFERENCES "order_item_warehouse_allocations"("id", "order_item_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_allocation_history" ADD CONSTRAINT "order_allocation_history_changed_by_admin_id_fkey" FOREIGN KEY ("changed_by_admin_id") REFERENCES "admin_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_documents" ADD CONSTRAINT "order_documents_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_documents" ADD CONSTRAINT "order_documents_generated_by_admin_id_fkey" FOREIGN KEY ("generated_by_admin_id") REFERENCES "admin_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- =========================================================
-- 10.08 — Inventory Allocation, Purchase Limits & Documents
-- =========================================================

ALTER TABLE "warehouses"
ADD CONSTRAINT "warehouses_priority_check"
CHECK ("priority" >= 0);

ALTER TABLE "product_variants"
ADD CONSTRAINT "product_variants_purchase_limits_check"
CHECK (
    "min_order_quantity" >= 1
    AND (
        "max_order_quantity" IS NULL
        OR "max_order_quantity" >= "min_order_quantity"
    )
    AND (
        (
            "max_quantity_per_customer" IS NULL
            AND "purchase_limit_period_days" IS NULL
        )
        OR
        (
            "max_quantity_per_customer" IS NOT NULL
            AND "max_quantity_per_customer" > 0
            AND "purchase_limit_period_days" IS NOT NULL
            AND "purchase_limit_period_days" > 0
            AND "max_quantity_per_customer" >= "min_order_quantity"
        )
    )
);

ALTER TABLE "order_item_warehouse_allocations"
ADD CONSTRAINT "order_item_warehouse_allocations_quantity_check"
CHECK ("quantity" > 0);

ALTER TABLE "order_item_warehouse_allocations"
ADD CONSTRAINT "order_item_warehouse_allocations_confirmation_check"
CHECK (
    "status" <> 'CONFIRMED'
    OR (
        "confirmed_by_admin_id" IS NOT NULL
        AND "confirmed_at" IS NOT NULL
    )
);

CREATE UNIQUE INDEX "order_documents_one_current_per_type"
ON "order_documents" ("order_id", "document_type")
WHERE "is_current" = TRUE;

ALTER TABLE "order_documents"
ADD CONSTRAINT "order_documents_version_check"
CHECK ("version" > 0);

CREATE OR REPLACE FUNCTION assert_order_item_allocation_totals(
    p_order_item_id UUID
)
RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
    v_item_quantity INTEGER;
    v_order_status order_status;
    v_fulfillment_status order_fulfillment_status;
    v_active_quantity BIGINT;
    v_reserved_quantity BIGINT;
    v_confirmed_quantity BIGINT;
BEGIN
    SELECT oi.quantity, o.status, o.fulfillment_status
    INTO v_item_quantity, v_order_status, v_fulfillment_status
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    WHERE oi.id = p_order_item_id;

    -- The order item may have been deleted in the same transaction.
    IF NOT FOUND THEN
        RETURN;
    END IF;

    SELECT
        COALESCE(SUM(a.quantity) FILTER (
            WHERE a.status IN ('RESERVED', 'CONFIRMED')
        ), 0),
        COALESCE(SUM(a.quantity) FILTER (
            WHERE a.status = 'RESERVED'
        ), 0),
        COALESCE(SUM(a.quantity) FILTER (
            WHERE a.status = 'CONFIRMED'
        ), 0)
    INTO v_active_quantity, v_reserved_quantity, v_confirmed_quantity
    FROM order_item_warehouse_allocations a
    WHERE a.order_item_id = p_order_item_id;

    IF v_active_quantity > v_item_quantity THEN
        RAISE EXCEPTION
            'Active warehouse allocations (%) exceed order item quantity (%) for order item %',
            v_active_quantity, v_item_quantity, p_order_item_id;
    END IF;

    -- ALLOCATED means the complete order-item quantity has a preliminary
    -- warehouse allocation (normally in RESERVED state).
    IF v_fulfillment_status = 'NOT_ALLOCATED'
       AND v_active_quantity <> 0 THEN
        RAISE EXCEPTION
            'NOT_ALLOCATED fulfillment cannot retain active warehouse allocations for order item %',
            p_order_item_id;
    END IF;

    IF v_fulfillment_status = 'ALLOCATED'
       AND (v_reserved_quantity <> v_item_quantity OR v_confirmed_quantity <> 0) THEN
        RAISE EXCEPTION
            'ALLOCATED fulfillment requires the full item quantity to be RESERVED for order item %',
            p_order_item_id;
    END IF;

    -- Once fulfillment is confirmed, all units must be confirmed allocations.
    IF v_fulfillment_status IN ('CONFIRMED', 'PICKING', 'READY', 'COMPLETED')
       AND v_confirmed_quantity <> v_item_quantity THEN
        RAISE EXCEPTION
            'Confirmed warehouse allocations (%) must equal order item quantity (%) for order item %',
            v_confirmed_quantity, v_item_quantity, p_order_item_id;
    END IF;

    -- A cancelled fulfillment must not retain reserved or confirmed allocations.
    IF (v_fulfillment_status = 'CANCELLED' OR v_order_status = 'CANCELLED')
       AND v_active_quantity <> 0 THEN
        RAISE EXCEPTION
            'Cancelled orders/fulfillment cannot retain active warehouse allocations for order item %',
            p_order_item_id;
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION check_order_item_allocation_totals()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        PERFORM assert_order_item_allocation_totals(NEW.order_item_id);
    ELSIF TG_OP = 'DELETE' THEN
        PERFORM assert_order_item_allocation_totals(OLD.order_item_id);
    ELSE
        PERFORM assert_order_item_allocation_totals(OLD.order_item_id);

        IF NEW.order_item_id IS DISTINCT FROM OLD.order_item_id THEN
            PERFORM assert_order_item_allocation_totals(NEW.order_item_id);
        END IF;
    END IF;

    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER "order_item_allocation_totals_check"
AFTER INSERT OR UPDATE OR DELETE
ON "order_item_warehouse_allocations"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION check_order_item_allocation_totals();

CREATE OR REPLACE FUNCTION check_order_item_row_allocation_totals()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN

        PERFORM assert_order_item_allocation_totals(
            NEW.id
        );

    ELSIF TG_OP = 'UPDATE' THEN

        PERFORM assert_order_item_allocation_totals(
            NEW.id
        );

    ELSIF TG_OP = 'DELETE' THEN

        PERFORM assert_order_item_allocation_totals(
            OLD.id
        );

    END IF;

    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER "order_item_row_allocation_totals_check"
AFTER INSERT OR UPDATE OF quantity, order_id OR DELETE
ON "order_items"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION check_order_item_row_allocation_totals();

CREATE OR REPLACE FUNCTION check_order_fulfillment_allocation_totals()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_order_item_id UUID;
    v_order_id UUID;
BEGIN
    IF TG_OP = 'INSERT' THEN
        v_order_id := NEW.id;

    ELSIF TG_OP = 'UPDATE' THEN
        IF NEW.fulfillment_status IS NOT DISTINCT FROM OLD.fulfillment_status
           AND NEW.status IS NOT DISTINCT FROM OLD.status THEN
            RETURN NULL;
        END IF;

        v_order_id := NEW.id;

    ELSE
        RETURN NULL;
    END IF;

    FOR v_order_item_id IN
        SELECT id
        FROM order_items
        WHERE order_id = v_order_id
    LOOP
        PERFORM assert_order_item_allocation_totals(v_order_item_id);
    END LOOP;

    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER "order_fulfillment_allocation_totals_check"
AFTER INSERT OR UPDATE OF status, fulfillment_status
ON "orders"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION check_order_fulfillment_allocation_totals();

CREATE OR REPLACE FUNCTION assert_inventory_reserved_allocations(
    p_inventory_id UUID
)
RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
    v_quantity_reserved INTEGER;
    v_allocated_reserved BIGINT;
BEGIN
    SELECT quantity_reserved
    INTO v_quantity_reserved
    FROM inventory
    WHERE id = p_inventory_id;

    IF NOT FOUND THEN
        RETURN;
    END IF;

    SELECT COALESCE(SUM(quantity), 0)
    INTO v_allocated_reserved
    FROM order_item_warehouse_allocations
    WHERE inventory_id = p_inventory_id
      AND status = 'RESERVED';

    IF v_allocated_reserved > v_quantity_reserved THEN
        RAISE EXCEPTION
            'Reserved allocations (%) exceed inventory.quantity_reserved (%) for inventory %',
            v_allocated_reserved, v_quantity_reserved, p_inventory_id;
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION check_inventory_reserved_allocations()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_TABLE_NAME = 'order_item_warehouse_allocations' THEN

        IF TG_OP = 'INSERT' THEN

            PERFORM assert_inventory_reserved_allocations(
                NEW.inventory_id
            );

        ELSIF TG_OP = 'DELETE' THEN

            PERFORM assert_inventory_reserved_allocations(
                OLD.inventory_id
            );

        ELSIF TG_OP = 'UPDATE' THEN

            PERFORM assert_inventory_reserved_allocations(
                OLD.inventory_id
            );

            IF NEW.inventory_id IS DISTINCT FROM OLD.inventory_id THEN
                PERFORM assert_inventory_reserved_allocations(
                    NEW.inventory_id
                );
            END IF;

        END IF;

    ELSIF TG_TABLE_NAME = 'inventory' THEN

        IF TG_OP = 'INSERT' OR TG_OP = 'UPDATE' THEN

            PERFORM assert_inventory_reserved_allocations(
                NEW.id
            );

        END IF;

    END IF;

    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER "allocation_inventory_reserved_total_check"
AFTER INSERT OR UPDATE OR DELETE
ON "order_item_warehouse_allocations"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION check_inventory_reserved_allocations();

CREATE CONSTRAINT TRIGGER "inventory_reserved_allocation_total_check"
AFTER INSERT OR UPDATE OF "quantity_reserved"
ON "inventory"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION check_inventory_reserved_allocations();

CREATE OR REPLACE FUNCTION prevent_order_allocation_history_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'order_allocation_history is append-only';
END;
$$;

CREATE TRIGGER "order_allocation_history_immutable"
BEFORE UPDATE OR DELETE
ON "order_allocation_history"
FOR EACH ROW
EXECUTE FUNCTION prevent_order_allocation_history_mutation();

ALTER TABLE "order_allocation_history"
ADD CONSTRAINT "order_allocation_history_actor_check"
CHECK (
    ("action" IN ('SYSTEM_PROPOSED', 'SYSTEM_RELEASED') AND "changed_by_admin_id" IS NULL)
    OR
    ("action" IN ('ADMIN_UPDATED', 'ADMIN_CONFIRMED', 'ADMIN_REOPENED') AND "changed_by_admin_id" IS NOT NULL)
);

CREATE OR REPLACE FUNCTION protect_order_document_snapshot()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'order_documents cannot be deleted';
    END IF;

    IF OLD.is_current IS DISTINCT FROM TRUE
       OR NEW.is_current IS DISTINCT FROM FALSE
       OR (to_jsonb(NEW) - 'is_current') IS DISTINCT FROM (to_jsonb(OLD) - 'is_current') THEN
        RAISE EXCEPTION 'order document snapshots are immutable; only current-to-retired is allowed';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER "order_documents_snapshot_immutable"
BEFORE UPDATE OR DELETE
ON "order_documents"
FOR EACH ROW
EXECUTE FUNCTION protect_order_document_snapshot();

-- =========================================================
-- End of 10.08 custom constraints
-- =========================================================