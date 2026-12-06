import {
    InventoryAllocationStatus,
    OrderStatus,
    Prisma,
} from "../../generated/prisma/client.js";

import { prisma } from "../config/prisma.js";
import { canTransitionOrderStatus } from "../utils/order-status-transitions.js";
import { createOrderStatusHistory } from "./order-status-history.service.js";
import {
    OrderReservationServiceError,
    releaseOrderInventoryInTransaction,
} from "./order-reservation.service.js";

export class OrderStatusServiceError extends Error {
    constructor(
        message: string,
        public readonly code: string,
        public readonly statusCode: number = 400,
    ) {
        super(message);
        this.name = "OrderStatusServiceError";
    }
}

export interface UpdateOrderStatusInput {
    orderId: string;
    newStatus: OrderStatus;
    changedBy?: string | null;
    note?: string | null;
}

/** Update status and all status-coupled inventory work atomically. */
export async function updateOrderStatusInTransaction(
    tx: Prisma.TransactionClient,
    input: UpdateOrderStatusInput,
) {
    const order = await tx.order.findUnique({
        where: { id: input.orderId },
        select: {
            id: true,
            status: true,
            fulfillmentType: true,
            fulfillmentStatus: true,
            items: { select: { id: true } },
        },
    });

    if (!order) {
        throw new OrderStatusServiceError(
            "Order not found.",
            "ORDER_NOT_FOUND",
            404,
        );
    }

    if (!canTransitionOrderStatus(order.status, input.newStatus, order.fulfillmentType)) {
        throw new OrderStatusServiceError(
            `Cannot change order status from ${order.status} to ${input.newStatus}.`,
            "INVALID_ORDER_STATUS_TRANSITION",
        );
    }

    // A cancellation may release reservations, but it must not silently put
    // physically confirmed stock back into inventory. That requires a return.
    if (input.newStatus === OrderStatus.CANCELLED) {
        const itemIds = order.items.map((item) => item.id);
        const confirmedAllocationCount = itemIds.length === 0
            ? 0
            : await tx.orderItemWarehouseAllocation.count({
                where: {
                    orderItemId: { in: itemIds },
                    status: InventoryAllocationStatus.CONFIRMED,
                },
            });

        if (confirmedAllocationCount > 0) {
            throw new OrderStatusServiceError(
                "This order has physically confirmed inventory. Process a return/restock workflow before cancelling it.",
                "ORDER_FULFILLMENT_ALREADY_CONFIRMED",
                409,
            );
        }

        try {
            await releaseOrderInventoryInTransaction(tx, {
                orderId: order.id,
                changedByAdminId: input.changedBy ?? null,
                note: input.note?.trim() || "Order cancelled; outstanding inventory reservations released.",
            });
        } catch (error) {
            if (error instanceof OrderReservationServiceError) {
                throw new OrderStatusServiceError(
                    error.message,
                    error.code,
                    error.statusCode,
                );
            }
            throw error;
        }
    }

    const updateResult = await tx.order.updateMany({
        where: {
            id: order.id,
            status: order.status,
        },
        data: { status: input.newStatus },
    });

    if (updateResult.count !== 1) {
        throw new OrderStatusServiceError(
            "Order status was modified by another request.",
            "ORDER_STATUS_CONFLICT",
            409,
        );
    }

    await createOrderStatusHistory(
        {
            orderId: order.id,
            oldStatus: order.status,
            newStatus: input.newStatus,
            changedBy: input.changedBy,
            note: input.note,
        },
        tx,
    );

    return tx.order.findUniqueOrThrow({
        where: { id: order.id },
    });
}

export async function updateOrderStatus(input: UpdateOrderStatusInput) {
    return prisma.$transaction(
        (tx) => updateOrderStatusInTransaction(tx, input),
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
}
