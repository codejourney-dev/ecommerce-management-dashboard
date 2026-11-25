
import {
    OrderStatus,
    Prisma,
} from "../../generated/prisma/client.js";

import { prisma } from "../config/prisma.js";

import {
    canTransitionOrderStatus,
} from "../utils/order-status-transitions.js";

import {
    createOrderStatusHistory,
} from "./order-status-history.service.js";

// Errors

export class OrderStatusServiceError extends Error {
    constructor(
        message: string,
        public readonly code: string,
        public readonly statusCode: number = 400
    ) {
        super(message);
        this.name = "OrderStatusServiceError";
    }
}

// Types

export interface UpdateOrderStatusInput {
    orderId: string;
    newStatus: OrderStatus;
    changedBy?: string | null;
    note?: string | null;
}

// Update Order Status

export async function updateOrderStatus(
    input: UpdateOrderStatusInput
) {
    return prisma.$transaction(async (tx) => {
        // Find Order

        const order = await tx.order.findUnique({
            where: {
                id: input.orderId,
            },
            select: {
                id: true,
                status: true,
                fulfillmentType: true,
            },
        });

        if (!order) {
            throw new OrderStatusServiceError(
                "Order not found.",
                "ORDER_NOT_FOUND",
                404
            );
        }

        // Validate Status Transition

        const isAllowed = canTransitionOrderStatus(
            order.status,
            input.newStatus,
            order.fulfillmentType
        );

        if (!isAllowed) {
            throw new OrderStatusServiceError(
                `Cannot change order status from ${order.status} to ${input.newStatus}.`,
                "INVALID_ORDER_STATUS_TRANSITION"
            );
        }

        // Update Order Status

        const updateResult = await tx.order.updateMany({
            where: {
                id: order.id,
                status: order.status,
            },
            data: {
                status: input.newStatus,
            },
        });

        if (updateResult.count !== 1) {
            throw new OrderStatusServiceError(
                "Order status was modified by another request.",
                "ORDER_STATUS_CONFLICT",
                409
            );
        }

        // Create Status History

        await createOrderStatusHistory(
            {
                orderId: order.id,
                oldStatus: order.status,
                newStatus: input.newStatus,
                changedBy: input.changedBy,
                note: input.note,
            },
            tx
        );

        // Return Updated Order

        return tx.order.findUniqueOrThrow({
            where: {
                id: order.id,
            },
        });
    });
}
