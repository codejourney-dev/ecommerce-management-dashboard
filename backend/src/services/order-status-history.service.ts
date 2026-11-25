
import {
    OrderStatus,
    Prisma,
} from "../../generated/prisma/client.js";

import { prisma } from "../config/prisma.js";

// Types

type DbClient = typeof prisma | Prisma.TransactionClient;

export interface CreateOrderStatusHistoryInput {
    orderId: string;
    oldStatus: OrderStatus | null;
    newStatus: OrderStatus;
    changedBy?: string | null;
    note?: string | null;
}

// Create Order Status History

export async function createOrderStatusHistory(
    input: CreateOrderStatusHistoryInput,
    db: DbClient = prisma
) {
    return db.orderStatusHistory.create({
        data: {
            orderId: input.orderId,
            oldStatus: input.oldStatus,
            newStatus: input.newStatus,
            changedBy: input.changedBy ?? null,
            note: input.note ?? null,
        },
    });
}

// Get Order Status History

export async function getOrderStatusHistory(
    orderId: string,
    db: DbClient = prisma
) {
    return db.orderStatusHistory.findMany({
        where: {
            orderId,
        },
        orderBy: [
            { createdAt: "desc" },
            { id: "desc" },
        ],
        include: {
            adminUsers: {
                select: {
                    id: true,
                    name: true,
                },
            },
        },
    });
}
