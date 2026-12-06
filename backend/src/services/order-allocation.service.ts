import { randomUUID } from "node:crypto";
import {
    InventoryAllocationStatus,
    InventoryReferenceType,
    OrderAllocationAction,
    OrderDocumentType,
    OrderFulfillmentStatus,
    OrderStatus,
    Prisma,
} from "../../generated/prisma/client.js";

import { prisma } from "../config/prisma.js";
import {
    confirmInventoryReservationInTransaction,
    releaseInventoryInTransaction,
    reserveInventoryInTransaction,
    returnStockInTransaction,
} from "./inventory-operations.service.js";
import { createOrderAllocationHistoryInTransaction } from "./order-allocation-history.service.js";
import {
    createFulfillmentPickingSlipDocumentInTransaction,
    invalidateCurrentOrderDocumentInTransaction,
} from "./order-document.service.js";

type DbClient = typeof prisma | Prisma.TransactionClient;
type TransactionClient = Prisma.TransactionClient;

export class OrderAllocationServiceError extends Error {
    constructor(
        message: string,
        public readonly code: string,
        public readonly statusCode = 400,
    ) {
        super(message);
        this.name = "OrderAllocationServiceError";
    }
}

export interface WarehouseAllocationInput {
    warehouseId: string;
    quantity: number;
}

export interface UpdateOrderItemAllocationInput {
    orderItemId: string;
    allocations: WarehouseAllocationInput[];
    changedByAdminId: string;
    note: string;
}

export interface ConfirmOrderAllocationsInput {
    orderId: string;
    confirmedByAdminId: string;
    note?: string;
}

export interface ReopenOrderAllocationsInput {
    orderId: string;
    changedByAdminId: string;
    note: string;
}

function validateAllocationInput(
    allocations: WarehouseAllocationInput[],
    expectedQuantity: number,
): void {
    if (!Array.isArray(allocations) || allocations.length === 0) {
        throw new OrderAllocationServiceError(
            "At least one warehouse allocation is required.",
            "ORDER_ALLOCATION_REQUIRED",
        );
    }

    const seen = new Set<string>();
    let total = 0;

    for (const allocation of allocations) {
        if (
            !allocation ||
            typeof allocation.warehouseId !== "string" ||
            !allocation.warehouseId.trim()
        ) {
            throw new OrderAllocationServiceError(
                "Invalid warehouse ID in allocation.",
                "INVALID_WAREHOUSE_ID",
            );
        }

        if (seen.has(allocation.warehouseId)) {
            throw new OrderAllocationServiceError(
                "A warehouse may appear only once in an order-item allocation.",
                "DUPLICATE_WAREHOUSE_ALLOCATION",
            );
        }
        seen.add(allocation.warehouseId);

        if (!Number.isSafeInteger(allocation.quantity) || allocation.quantity <= 0) {
            throw new OrderAllocationServiceError(
                "Allocation quantity must be a positive integer.",
                "INVALID_ALLOCATION_QUANTITY",
            );
        }

        total += allocation.quantity;
    }

    if (total !== expectedQuantity) {
        throw new OrderAllocationServiceError(
            `Allocated quantity (${total}) must equal order item quantity (${expectedQuantity}).`,
            "ORDER_ALLOCATION_QUANTITY_MISMATCH",
            409,
        );
    }
}

export async function getOrderAllocations(
    orderId: string,
    db: DbClient = prisma,
) {
    return db.orderItem.findMany({
        where: { orderId },
        orderBy: [{ id: "asc" }],
        include: {
            warehouseAllocations: {
                orderBy: [{ createdAt: "asc" }, { id: "asc" }],
                include: {
                    inventory: {
                        include: {
                            warehouses: {
                                select: {
                                    id: true,
                                    name: true,
                                    code: true,
                                    address: true,
                                    priority: true,
                                    isActive: true,
                                },
                            },
                        },
                    },
                    confirmedByAdmin: {
                        select: { id: true, name: true },
                    },
                },
            },
        },
    });
}

/**
 * Admin edits the internal proposal. The full item quantity must remain
 * reserved, but its split between active warehouses may be changed.
 */
export async function updateOrderItemAllocationInTransaction(
    tx: TransactionClient,
    input: UpdateOrderItemAllocationInput,
) {
    const note = input.note.trim();
    if (!note) {
        throw new OrderAllocationServiceError(
            "A note is required when changing warehouse allocation.",
            "ALLOCATION_NOTE_REQUIRED",
        );
    }

    const item = await tx.orderItem.findUnique({
        where: { id: input.orderItemId },
        select: {
            id: true,
            orderId: true,
            variantId: true,
            quantity: true,
            productName: true,
            variantTitle: true,
            sku: true,
            orders: {
                select: {
                    id: true,
                    status: true,
                    fulfillmentStatus: true,
                },
            },
        },
    });

    if (!item) {
        throw new OrderAllocationServiceError(
            "Order item not found.",
            "ORDER_ITEM_NOT_FOUND",
            404,
        );
    }

    const nonEditableOrderStatuses: OrderStatus[] = [
        OrderStatus.CANCELLED,
        OrderStatus.REFUNDED,
        OrderStatus.SHIPPED,
        OrderStatus.DELIVERED,
    ];
    if (nonEditableOrderStatuses.includes(item.orders.status)) {
        throw new OrderAllocationServiceError(
            "Warehouse allocation cannot be changed for a cancelled, refunded, or dispatched order.",
            "ORDER_ALLOCATION_NOT_EDITABLE",
            409,
        );
    }

    const existing = await tx.orderItemWarehouseAllocation.findMany({
        where: { orderItemId: item.id },
        orderBy: [{ id: "asc" }],
        include: {
            inventory: {
                select: {
                    id: true,
                    warehouseId: true,
                    quantityOnHand: true,
                    quantityReserved: true,
                    warehouses: {
                        select: { id: true, name: true, isActive: true },
                    },
                },
            },
        },
    });

    if (existing.some((allocation) => allocation.status === InventoryAllocationStatus.CONFIRMED)) {
        throw new OrderAllocationServiceError(
            "Confirmed physical allocations must be reopened before they can be edited.",
            "ORDER_ALLOCATION_REOPEN_REQUIRED",
            409,
        );
    }

    validateAllocationInput(input.allocations, item.quantity);

    const currentDistribution = existing
        .filter((allocation) => allocation.status === InventoryAllocationStatus.RESERVED)
        .map((allocation) => ({
            warehouseId: allocation.inventory.warehouseId,
            quantity: allocation.quantity,
        }))
        .sort((a, b) => a.warehouseId.localeCompare(b.warehouseId));
    const desiredDistribution = input.allocations
        .map((allocation) => ({
            warehouseId: allocation.warehouseId,
            quantity: allocation.quantity,
        }))
        .sort((a, b) => a.warehouseId.localeCompare(b.warehouseId));

    if (
        currentDistribution.length === desiredDistribution.length &&
        currentDistribution.every((allocation, index) => {
            const desired = desiredDistribution[index];
            return desired !== undefined &&
                allocation.warehouseId === desired.warehouseId &&
                allocation.quantity === desired.quantity;
        })
    ) {
        return {
            orderItemId: item.id,
            orderId: item.orderId,
            quantity: item.quantity,
            allocations: currentDistribution,
            unchanged: true,
        };
    }

    const desiredWarehouseIds = input.allocations.map((allocation) => allocation.warehouseId);
    const desiredInventories = await tx.inventory.findMany({
        where: {
            variantId: item.variantId,
            warehouseId: { in: desiredWarehouseIds },
            warehouses: { is: { isActive: true } },
        },
        select: {
            id: true,
            warehouseId: true,
            quantityOnHand: true,
            quantityReserved: true,
            warehouses: { select: { id: true, name: true } },
        },
    });

    const inventoryByWarehouseId = new Map(
        desiredInventories.map((inventory) => [inventory.warehouseId, inventory]),
    );
    const existingReservedByInventoryId = new Map(
        existing
            .filter((allocation) => allocation.status === InventoryAllocationStatus.RESERVED)
            .map((allocation) => [allocation.inventoryId, allocation.quantity]),
    );

    for (const desired of input.allocations) {
        const inventory = inventoryByWarehouseId.get(desired.warehouseId);
        if (!inventory) {
            throw new OrderAllocationServiceError(
                `No active inventory record exists for warehouse ${desired.warehouseId}.`,
                "WAREHOUSE_INVENTORY_NOT_FOUND",
                404,
            );
        }

        const ownReserved = existingReservedByInventoryId.get(inventory.id) ?? 0;
        const effectiveAvailable = inventory.quantityOnHand - inventory.quantityReserved + ownReserved;

        if (effectiveAvailable < desired.quantity) {
            throw new OrderAllocationServiceError(
                `Insufficient stock in warehouse ${inventory.warehouses.name}. Available after accounting for this order's current reservation: ${effectiveAvailable}, requested: ${desired.quantity}.`,
                "INSUFFICIENT_STOCK",
                409,
            );
        }
    }

    const oldSnapshot = existing.map((allocation) => ({
        allocationId: allocation.id,
        inventoryId: allocation.inventoryId,
        warehouseId: allocation.inventory.warehouseId,
        quantity: allocation.quantity,
        status: allocation.status,
    }));

    for (const allocation of existing) {
        if (allocation.status !== InventoryAllocationStatus.RESERVED) continue;

        await releaseInventoryInTransaction(tx, {
            variantId: item.variantId,
            warehouseId: allocation.inventory.warehouseId,
            quantity: allocation.quantity,
            referenceType: InventoryReferenceType.ORDER,
            orderId: item.orderId,
            operationKey: `order:${item.orderId}:item:${item.id}:admin-edit-release:${randomUUID()}`,
            note: `Admin changed warehouse allocation: ${note}`,
            createdBy: input.changedByAdminId,
        });

        await tx.orderItemWarehouseAllocation.update({
            where: { id: allocation.id },
            data: { status: InventoryAllocationStatus.RELEASED },
        });
    }

    const newSnapshot = [];

    for (const desired of input.allocations) {
        const inventory = inventoryByWarehouseId.get(desired.warehouseId)!;

        await reserveInventoryInTransaction(tx, {
            variantId: item.variantId,
            warehouseId: desired.warehouseId,
            quantity: desired.quantity,
            referenceType: InventoryReferenceType.ORDER,
            orderId: item.orderId,
            operationKey: `order:${item.orderId}:item:${item.id}:admin-edit-reserve:${randomUUID()}`,
            note: `Admin updated warehouse allocation: ${note}`,
            createdBy: input.changedByAdminId,
        });

        const prior = existing.find((allocation) => allocation.inventoryId === inventory.id);
        const allocation = prior
            ? await tx.orderItemWarehouseAllocation.update({
                where: { id: prior.id },
                data: {
                    quantity: desired.quantity,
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
                    quantity: desired.quantity,
                    status: InventoryAllocationStatus.RESERVED,
                },
            });

        const snapshot = {
            allocationId: allocation.id,
            inventoryId: inventory.id,
            warehouseId: desired.warehouseId,
            warehouseName: inventory.warehouses.name,
            quantity: desired.quantity,
            status: InventoryAllocationStatus.RESERVED,
        };
        newSnapshot.push(snapshot);

        await createOrderAllocationHistoryInTransaction(tx, {
            orderId: item.orderId,
            orderItemId: item.id,
            allocationId: allocation.id,
            action: OrderAllocationAction.ADMIN_UPDATED,
            previousData: oldSnapshot as unknown as Prisma.InputJsonValue,
            newData: snapshot,
            note,
            changedByAdminId: input.changedByAdminId,
        });
    }

    await tx.order.update({
        where: { id: item.orderId },
        data: { fulfillmentStatus: OrderFulfillmentStatus.ALLOCATED },
    });

    return {
        orderItemId: item.id,
        orderId: item.orderId,
        quantity: item.quantity,
        allocations: newSnapshot,
    };
}

export async function updateOrderItemAllocation(
    input: UpdateOrderItemAllocationInput,
) {
    return prisma.$transaction(
        (tx) => updateOrderItemAllocationInTransaction(tx, input),
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
}

/**
 * Admin approval is the only operation that turns a reservation into physical
 * stock-out. Payment success alone must never call this function.
 */
export async function confirmOrderAllocationsInTransaction(
    tx: TransactionClient,
    input: ConfirmOrderAllocationsInput,
) {
    const order = await tx.order.findUnique({
        where: { id: input.orderId },
        select: {
            id: true,
            status: true,
            fulfillmentStatus: true,
            items: {
                orderBy: [{ id: "asc" }],
                select: {
                    id: true,
                    variantId: true,
                    quantity: true,
                    warehouseAllocations: {
                        orderBy: [{ id: "asc" }],
                        select: {
                            id: true,
                            quantity: true,
                            status: true,
                            updatedAt: true,
                            inventory: { select: { warehouseId: true } },
                        },
                    },
                },
            },
        },
    });

    if (!order) {
        throw new OrderAllocationServiceError(
            "Order not found.",
            "ORDER_NOT_FOUND",
            404,
        );
    }

    const fulfillmentEligibleStatuses: OrderStatus[] = [
        OrderStatus.CONFIRMED,
        OrderStatus.REQUIRES_REVIEW,
    ];
    if (!fulfillmentEligibleStatuses.includes(order.status)) {
        throw new OrderAllocationServiceError(
            "Inventory can be physically confirmed only after payment confirmation or manual reconciliation.",
            "ORDER_NOT_READY_FOR_FULFILLMENT",
            409,
        );
    }

    if (order.items.length === 0) {
        throw new OrderAllocationServiceError(
            "Order has no items.",
            "ORDER_ITEMS_REQUIRED",
            409,
        );
    }

    const allAllocations = order.items.flatMap((item) => {
        const total = item.warehouseAllocations.reduce((sum, allocation) => sum + allocation.quantity, 0);
        if (total !== item.quantity) {
            throw new OrderAllocationServiceError(
                `Warehouse allocation is incomplete for order item ${item.id}.`,
                "ORDER_ALLOCATION_INCOMPLETE",
                409,
            );
        }
        return item.warehouseAllocations.map((allocation) => ({
            ...allocation,
            orderItemId: item.id,
            variantId: item.variantId,
        }));
    });

    if (allAllocations.length === 0) {
        throw new OrderAllocationServiceError(
            "No warehouse allocations exist for this order.",
            "ORDER_ALLOCATION_REQUIRED",
            409,
        );
    }

    if (allAllocations.every((allocation) => allocation.status === InventoryAllocationStatus.CONFIRMED)) {
        return {
            orderId: order.id,
            fulfillmentStatus: order.fulfillmentStatus,
            allocations: allAllocations,
            alreadyConfirmed: true,
        };
    }

    if (allAllocations.some((allocation) => allocation.status !== InventoryAllocationStatus.RESERVED)) {
        throw new OrderAllocationServiceError(
            "Order allocations are in a mixed or released state and require reconciliation.",
            "ORDER_ALLOCATION_INCONSISTENT",
            409,
        );
    }

    const confirmedAllocations = [];
    const note = input.note?.trim() || "Warehouse allocation confirmed by admin.";

    for (const allocation of allAllocations) {
        const operationKey = `order:${order.id}:allocation:${allocation.id}:confirm:${allocation.updatedAt.getTime()}`;

        await confirmInventoryReservationInTransaction(tx, {
            variantId: allocation.variantId,
            warehouseId: allocation.inventory.warehouseId,
            quantity: allocation.quantity,
            referenceType: InventoryReferenceType.ORDER,
            orderId: order.id,
            operationKey,
            note,
            createdBy: input.confirmedByAdminId,
        });

        const updated = await tx.orderItemWarehouseAllocation.update({
            where: { id: allocation.id },
            data: {
                status: InventoryAllocationStatus.CONFIRMED,
                confirmedByAdminId: input.confirmedByAdminId,
                confirmedAt: new Date(),
            },
        });

        await createOrderAllocationHistoryInTransaction(tx, {
            orderId: order.id,
            orderItemId: allocation.orderItemId,
            allocationId: allocation.id,
            action: OrderAllocationAction.ADMIN_CONFIRMED,
            previousData: {
                quantity: allocation.quantity,
                warehouseId: allocation.inventory.warehouseId,
                status: InventoryAllocationStatus.RESERVED,
            },
            newData: {
                quantity: allocation.quantity,
                warehouseId: allocation.inventory.warehouseId,
                status: InventoryAllocationStatus.CONFIRMED,
                confirmedByAdminId: input.confirmedByAdminId,
            },
            note,
            changedByAdminId: input.confirmedByAdminId,
        });

        confirmedAllocations.push(updated);
    }

    await tx.order.update({
        where: { id: order.id },
        data: { fulfillmentStatus: OrderFulfillmentStatus.CONFIRMED },
    });

    const pickingSlip = await createFulfillmentPickingSlipDocumentInTransaction(
        tx,
        order.id,
        input.confirmedByAdminId,
    );

    return {
        orderId: order.id,
        fulfillmentStatus: OrderFulfillmentStatus.CONFIRMED,
        allocations: confirmedAllocations,
        pickingSlip,
        alreadyConfirmed: false,
    };
}

export async function confirmOrderAllocations(input: ConfirmOrderAllocationsInput) {
    return prisma.$transaction(
        (tx) => confirmOrderAllocationsInTransaction(tx, input),
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
}

/**
 * Controlled reopen before dispatch. Since confirmation has already removed
 * stock from on-hand, reopening first records a return to on-hand and then
 * reserves the same quantity again. Net available stock is unchanged.
 */
export async function reopenOrderAllocationsInTransaction(
    tx: TransactionClient,
    input: ReopenOrderAllocationsInput,
) {
    const note = input.note.trim();
    if (!note) {
        throw new OrderAllocationServiceError(
            "A note is required when reopening confirmed allocations.",
            "ALLOCATION_NOTE_REQUIRED",
        );
    }

    const order = await tx.order.findUnique({
        where: { id: input.orderId },
        select: {
            id: true,
            status: true,
            fulfillmentStatus: true,
            items: { select: { id: true } },
        },
    });

    if (!order) {
        throw new OrderAllocationServiceError(
            "Order not found.",
            "ORDER_NOT_FOUND",
            404,
        );
    }

    const reopenEligibleStatuses: OrderStatus[] = [
        OrderStatus.CONFIRMED,
        OrderStatus.PROCESSING,
    ];
    if (
        !reopenEligibleStatuses.includes(order.status) ||
        order.fulfillmentStatus !== OrderFulfillmentStatus.CONFIRMED
    ) {
        throw new OrderAllocationServiceError(
            "Only confirmed, not-yet-dispatched allocations can be reopened.",
            "ORDER_ALLOCATION_NOT_REOPENABLE",
            409,
        );
    }

    const shipmentCount = await tx.shipment.count({ where: { orderId: order.id } });
    if (shipmentCount > 0) {
        throw new OrderAllocationServiceError(
            "Allocations cannot be reopened after a shipment record has been created.",
            "ORDER_ALREADY_DISPATCHED",
            409,
        );
    }

    const itemIds = order.items.map((item) => item.id);
    const allocations = itemIds.length === 0
        ? []
        : await tx.orderItemWarehouseAllocation.findMany({
            where: {
                orderItemId: { in: itemIds },
                status: InventoryAllocationStatus.CONFIRMED,
            },
            orderBy: [{ orderItemId: "asc" }, { id: "asc" }],
            include: {
                orderItem: { select: { variantId: true } },
                inventory: { select: { warehouseId: true } },
            },
        });

    if (allocations.length === 0) {
        throw new OrderAllocationServiceError(
            "No confirmed allocations were found to reopen.",
            "ORDER_ALLOCATION_NOT_FOUND",
            409,
        );
    }

    for (const allocation of allocations) {
        const cycleKey = `${allocation.updatedAt.getTime()}:${randomUUID()}`;

        await returnStockInTransaction(tx, {
            variantId: allocation.orderItem.variantId,
            warehouseId: allocation.inventory.warehouseId,
            quantity: allocation.quantity,
            referenceType: InventoryReferenceType.RETURN,
            referenceId: allocation.id,
            operationKey: `alloc:${allocation.id}:reopen-return:${cycleKey}`,
            note: `Stock restored while reopening order allocation: ${note}`,
            createdBy: input.changedByAdminId,
        });

        await reserveInventoryInTransaction(tx, {
            variantId: allocation.orderItem.variantId,
            warehouseId: allocation.inventory.warehouseId,
            quantity: allocation.quantity,
            referenceType: InventoryReferenceType.ORDER,
            orderId: order.id,
            operationKey: `alloc:${allocation.id}:reopen-reserve:${cycleKey}`,
            note: `Reservation restored while reopening order allocation: ${note}`,
            createdBy: input.changedByAdminId,
        });

        await tx.orderItemWarehouseAllocation.update({
            where: { id: allocation.id },
            data: {
                status: InventoryAllocationStatus.RESERVED,
                confirmedByAdminId: null,
                confirmedAt: null,
            },
        });

        await createOrderAllocationHistoryInTransaction(tx, {
            orderId: order.id,
            orderItemId: allocation.orderItemId,
            allocationId: allocation.id,
            action: OrderAllocationAction.ADMIN_REOPENED,
            previousData: {
                quantity: allocation.quantity,
                warehouseId: allocation.inventory.warehouseId,
                status: InventoryAllocationStatus.CONFIRMED,
            },
            newData: {
                quantity: allocation.quantity,
                warehouseId: allocation.inventory.warehouseId,
                status: InventoryAllocationStatus.RESERVED,
            },
            note,
            changedByAdminId: input.changedByAdminId,
        });
    }

    await tx.order.update({
        where: { id: order.id },
        data: { fulfillmentStatus: OrderFulfillmentStatus.ALLOCATED },
    });

    await invalidateCurrentOrderDocumentInTransaction(
        tx,
        order.id,
        OrderDocumentType.FULFILLMENT_PICKING_SLIP,
    );

    return {
        orderId: order.id,
        reopenedAllocationCount: allocations.length,
        fulfillmentStatus: OrderFulfillmentStatus.ALLOCATED,
    };
}

export async function reopenOrderAllocations(input: ReopenOrderAllocationsInput) {
    return prisma.$transaction(
        (tx) => reopenOrderAllocationsInTransaction(tx, input),
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
}
