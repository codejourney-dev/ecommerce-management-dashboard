import {
    InventoryAllocationStatus,
    InventoryReferenceType,
    OrderAllocationAction,
    OrderFulfillmentStatus,
    OrderStatus,
    Prisma,
} from "../../generated/prisma/client.js";

import { prisma } from "../config/prisma.js";
import {
    releaseInventoryInTransaction,
    reserveInventoryInTransaction,
} from "./inventory-operations.service.js";
import { createOrderAllocationHistoryInTransaction } from "./order-allocation-history.service.js";

type TransactionClient = Prisma.TransactionClient;

const DEFAULT_PAYMENT_DEADLINE_MINUTES = 15;
const MAX_DATABASE_INTEGER = 2_147_483_647;

export class OrderReservationServiceError extends Error {
    constructor(
        message: string,
        public readonly code: string,
        public readonly statusCode = 400,
    ) {
        super(message);
        this.name = "OrderReservationServiceError";
    }
}

export interface ReserveOrderInventoryInput {
    orderId: string;
    note?: string;
    allowRequiresReview?: boolean;
}

export interface ReleaseOrderInventoryInput {
    orderId: string;
    note?: string;
    changedByAdminId?: string | null;
}

export async function getPaymentDeadlineMinutes(
    tx: TransactionClient,
): Promise<number> {
    const setting = await tx.storeSetting.findUnique({
        where: { key: "default" },
        select: { paymentDeadlineMinutes: true },
    });

    const minutes = setting?.paymentDeadlineMinutes ?? DEFAULT_PAYMENT_DEADLINE_MINUTES;

    if (!Number.isSafeInteger(minutes) || minutes <= 0 || minutes > 7 * 24 * 60) {
        throw new OrderReservationServiceError(
            "Store payment deadline configuration is invalid.",
            "INVALID_PAYMENT_DEADLINE_CONFIGURATION",
            500,
        );
    }

    return minutes;
}

export async function calculateOrderPaymentDeadlineAt(
    tx: TransactionClient,
    placedAt = new Date(),
): Promise<Date> {
    if (!(placedAt instanceof Date) || Number.isNaN(placedAt.getTime())) {
        throw new OrderReservationServiceError(
            "Invalid order placement date.",
            "INVALID_ORDER_PLACED_AT",
            500,
        );
    }

    const minutes = await getPaymentDeadlineMinutes(tx);
    return new Date(placedAt.getTime() + minutes * 60_000);
}

function ensurePositiveQuantity(quantity: number): void {
    if (
        !Number.isSafeInteger(quantity) ||
        quantity <= 0 ||
        quantity > MAX_DATABASE_INTEGER
    ) {
        throw new OrderReservationServiceError(
            "Order item quantity is invalid.",
            "INVALID_ORDER_ITEM_QUANTITY",
            400,
        );
    }
}

/**
 * Creates the internal warehouse proposal for every order item and reserves
 * stock in the same transaction as the order creation. The customer never
 * chooses or sees the warehouse split.
 */
export async function reserveOrderInventoryInTransaction(
    tx: TransactionClient,
    input: ReserveOrderInventoryInput,
) {
    const order = await tx.order.findUnique({
        where: { id: input.orderId },
        select: {
            id: true,
            status: true,
            fulfillmentStatus: true,
            items: {
                orderBy: [{ id: "asc" }],
                select: { id: true, variantId: true, quantity: true },
            },
        },
    });

    if (!order) {
        throw new OrderReservationServiceError(
            "Order not found.",
            "ORDER_NOT_FOUND",
            404,
        );
    }

    if (order.items.length === 0) {
        throw new OrderReservationServiceError(
            "An order must contain at least one item before inventory can be reserved.",
            "ORDER_ITEMS_REQUIRED",
            409,
        );
    }

    const allowedStatuses: OrderStatus[] = input.allowRequiresReview
        ? [OrderStatus.PENDING, OrderStatus.CONFIRMED, OrderStatus.REQUIRES_REVIEW]
        : [OrderStatus.PENDING, OrderStatus.CONFIRMED];

    if (!allowedStatuses.includes(order.status)) {
        throw new OrderReservationServiceError(
            "Inventory cannot be reserved for an order in its current status.",
            "ORDER_STATUS_NOT_RESERVABLE",
            409,
        );
    }

    for (const item of order.items) ensurePositiveQuantity(item.quantity);

    const itemIds = order.items.map((item) => item.id);
    const existingAllocations = await tx.orderItemWarehouseAllocation.findMany({
        where: { orderItemId: { in: itemIds } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        include: {
            inventory: {
                include: {
                    warehouses: {
                        select: { id: true, name: true, priority: true, isActive: true },
                    },
                },
            },
        },
    });

    const activeAllocations = existingAllocations.filter(
        (allocation) => allocation.status !== InventoryAllocationStatus.RELEASED,
    );

    if (activeAllocations.length > 0) {
        const allItemsAlreadyReserved = order.items.every((item) => {
            const allocations = activeAllocations.filter(
                (allocation) => allocation.orderItemId === item.id,
            );
            const total = allocations.reduce((sum, allocation) => sum + allocation.quantity, 0);
            return (
                total === item.quantity &&
                allocations.every((allocation) => allocation.status === InventoryAllocationStatus.RESERVED)
            );
        });

        if (allItemsAlreadyReserved) {
            return activeAllocations;
        }

        const allItemsAlreadyConfirmed = order.items.every((item) => {
            const allocations = activeAllocations.filter(
                (allocation) => allocation.orderItemId === item.id,
            );
            const total = allocations.reduce((sum, allocation) => sum + allocation.quantity, 0);
            return (
                total === item.quantity &&
                allocations.every((allocation) => allocation.status === InventoryAllocationStatus.CONFIRMED)
            );
        });

        if (allItemsAlreadyConfirmed) {
            throw new OrderReservationServiceError(
                "This order's inventory has already been physically confirmed and cannot be reserved again.",
                "ORDER_INVENTORY_ALREADY_CONFIRMED",
                409,
            );
        }

        throw new OrderReservationServiceError(
            "The order has a partial or inconsistent inventory allocation. Manual reconciliation is required.",
            "ORDER_ALLOCATION_INCONSISTENT",
            409,
        );
    }

    const allocationsCreated = [];
    const note = input.note ?? "System-generated warehouse allocation proposal.";

    for (const item of order.items) {
        const inventories = await tx.inventory.findMany({
            where: {
                variantId: item.variantId,
                warehouses: { is: { isActive: true } },
            },
            select: {
                id: true,
                variantId: true,
                warehouseId: true,
                quantityOnHand: true,
                quantityReserved: true,
                warehouses: {
                    select: { id: true, name: true, priority: true },
                },
            },
        });

        inventories.sort((a, b) =>
            a.warehouses.priority - b.warehouses.priority ||
            a.warehouseId.localeCompare(b.warehouseId),
        );

        const aggregateAvailable = inventories.reduce(
            (sum, inventory) => sum + inventory.quantityOnHand - inventory.quantityReserved,
            0,
        );

        if (aggregateAvailable < item.quantity) {
            throw new OrderReservationServiceError(
                `Insufficient stock for order item ${item.id}. Available: ${aggregateAvailable}, requested: ${item.quantity}.`,
                "INSUFFICIENT_STOCK",
                409,
            );
        }

        let remaining = item.quantity;

        for (const inventory of inventories) {
            if (remaining === 0) break;

            const available = inventory.quantityOnHand - inventory.quantityReserved;
            if (available <= 0) continue;

            const quantity = Math.min(available, remaining);

            await reserveInventoryInTransaction(
                tx,
                {
                    variantId: item.variantId,
                    warehouseId: inventory.warehouseId,
                    quantity,
                    referenceType: InventoryReferenceType.ORDER,
                    orderId: order.id,
                    note,
                },
                { recordMovement: false },
            );

            const existing = await tx.orderItemWarehouseAllocation.findUnique({
                where: {
                    orderItemId_inventoryId: {
                        orderItemId: item.id,
                        inventoryId: inventory.id,
                    },
                },
            });

            const allocation = existing
                ? await tx.orderItemWarehouseAllocation.update({
                    where: { id: existing.id },
                    data: {
                        variantId: item.variantId,
                        quantity,
                        status: InventoryAllocationStatus.RESERVED,
                        confirmedByAdminId: null,
                        confirmedAt: null,
                    },
                })
                : await tx.orderItemWarehouseAllocation.create({
                    data: {
                        orderItemId: item.id,
                        variantId: item.variantId,
                        inventoryId: inventory.id,
                        quantity,
                        status: InventoryAllocationStatus.RESERVED,
                    },
                });

            await createOrderAllocationHistoryInTransaction(tx, {
                orderId: order.id,
                orderItemId: item.id,
                allocationId: allocation.id,
                action: OrderAllocationAction.SYSTEM_PROPOSED,
                newData: {
                    inventoryId: inventory.id,
                    warehouseId: inventory.warehouseId,
                    warehouseName: inventory.warehouses.name,
                    quantity,
                    status: InventoryAllocationStatus.RESERVED,
                },
                note,
            });

            allocationsCreated.push(allocation);
            remaining -= quantity;
        }

        if (remaining !== 0) {
            throw new OrderReservationServiceError(
                `Inventory allocation could not be completed for order item ${item.id}.`,
                "ORDER_ALLOCATION_FAILED",
                409,
            );
        }
    }

    await tx.order.update({
        where: { id: order.id },
        data: { fulfillmentStatus: OrderFulfillmentStatus.ALLOCATED },
    });

    return allocationsCreated;
}

/**
 * Releases only still-reserved allocations. Confirmed allocations represent
 * physical stock-out and must be handled by a return/restock workflow instead.
 */
export async function releaseOrderInventoryInTransaction(
    tx: TransactionClient,
    input: ReleaseOrderInventoryInput,
) {
    const order = await tx.order.findUnique({
        where: { id: input.orderId },
        select: {
            id: true,
            fulfillmentStatus: true,
            items: { select: { id: true } },
        },
    });

    if (!order) {
        throw new OrderReservationServiceError(
            "Order not found.",
            "ORDER_NOT_FOUND",
            404,
        );
    }

    const itemIds = order.items.map((item) => item.id);
    const allocations = itemIds.length === 0
        ? []
        : await tx.orderItemWarehouseAllocation.findMany({
            where: {
                orderItemId: { in: itemIds },
                status: InventoryAllocationStatus.RESERVED,
            },
            orderBy: [{ orderItemId: "asc" }, { id: "asc" }],
            include: {
                orderItem: { select: { variantId: true } },
                inventory: {
                    select: {
                        id: true,
                        warehouseId: true,
                    },
                },
            },
        });

    for (const allocation of allocations) {
        const operationKey = `order:${order.id}:allocation:${allocation.id}:release:${allocation.updatedAt.getTime()}`;

        await releaseInventoryInTransaction(tx, {
            variantId: allocation.orderItem.variantId,
            warehouseId: allocation.inventory.warehouseId,
            quantity: allocation.quantity,
            referenceType: InventoryReferenceType.ORDER,
            orderId: order.id,
            operationKey,
            note: input.note ?? "Order inventory reservation released.",
            createdBy: input.changedByAdminId ?? undefined,
        });

        await tx.orderItemWarehouseAllocation.update({
            where: { id: allocation.id },
            data: { status: InventoryAllocationStatus.RELEASED },
        });

        await createOrderAllocationHistoryInTransaction(tx, {
            orderId: order.id,
            orderItemId: allocation.orderItemId,
            allocationId: allocation.id,
            action: OrderAllocationAction.SYSTEM_RELEASED,
            previousData: {
                quantity: allocation.quantity,
                inventoryId: allocation.inventory.id,
                warehouseId: allocation.inventory.warehouseId,
                status: InventoryAllocationStatus.RESERVED,
            },
            newData: {
                quantity: allocation.quantity,
                status: InventoryAllocationStatus.RELEASED,
            },
            note: input.note ?? "Order inventory reservation released.",
            changedByAdminId: input.changedByAdminId,
        });
    }

    const confirmedCount = itemIds.length === 0
        ? 0
        : await tx.orderItemWarehouseAllocation.count({
            where: {
                orderItemId: { in: itemIds },
                status: InventoryAllocationStatus.CONFIRMED,
            },
        });

    if (confirmedCount === 0) {
        await tx.order.update({
            where: { id: order.id },
            data: { fulfillmentStatus: OrderFulfillmentStatus.CANCELLED },
        });
    }

    return {
        releasedAllocationCount: allocations.length,
        releasedQuantity: allocations.reduce((sum, allocation) => sum + allocation.quantity, 0),
        confirmedAllocationCount: confirmedCount,
    };
}

export async function reserveOrderInventory(input: ReserveOrderInventoryInput) {
    return prisma.$transaction(
        (tx) => reserveOrderInventoryInTransaction(tx, input),
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
}

export async function releaseOrderInventory(input: ReleaseOrderInventoryInput) {
    return prisma.$transaction(
        (tx) => releaseOrderInventoryInTransaction(tx, input),
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
}
