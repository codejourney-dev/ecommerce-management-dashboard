import {
    OrderAllocationAction,
    Prisma,
} from "../../generated/prisma/client.js";

import { prisma } from "../config/prisma.js";

type DbClient = typeof prisma | Prisma.TransactionClient;

export interface CreateOrderAllocationHistoryInput {
    orderId: string;
    orderItemId: string;
    allocationId?: string | null;
    action: OrderAllocationAction;
    previousData?: Prisma.InputJsonValue | null;
    newData?: Prisma.InputJsonValue | null;
    note?: string | null;
    changedByAdminId?: string | null;
}

/** Create an allocation audit event inside the caller's transaction. */
export async function createOrderAllocationHistoryInTransaction(
    tx: Prisma.TransactionClient,
    input: CreateOrderAllocationHistoryInput,
) {
    return tx.orderAllocationHistory.create({
        data: {
            orderId: input.orderId,
            orderItemId: input.orderItemId,
            allocationId: input.allocationId ?? null,
            action: input.action,
            ...(input.previousData !== undefined
                ? {
                    previousData: input.previousData === null
                        ? Prisma.DbNull
                        : input.previousData,
                }
                : {}),
            ...(input.newData !== undefined
                ? {
                    newData: input.newData === null
                        ? Prisma.DbNull
                        : input.newData,
                }
                : {}),
            note: input.note ?? null,
            changedByAdminId: input.changedByAdminId ?? null,
        },
    });
}

/** Convenience wrapper for callers that do not already own a transaction. */
export async function createOrderAllocationHistory(
    input: CreateOrderAllocationHistoryInput,
    db: DbClient = prisma,
) {
    return db.orderAllocationHistory.create({
        data: {
            orderId: input.orderId,
            orderItemId: input.orderItemId,
            allocationId: input.allocationId ?? null,
            action: input.action,
            ...(input.previousData !== undefined
                ? {
                    previousData: input.previousData === null
                        ? Prisma.DbNull
                        : input.previousData,
                }
                : {}),
            ...(input.newData !== undefined
                ? {
                    newData: input.newData === null
                        ? Prisma.DbNull
                        : input.newData,
                }
                : {}),
            note: input.note ?? null,
            changedByAdminId: input.changedByAdminId ?? null,
        },
    });
}

export async function getOrderAllocationHistory(
    orderId: string,
    db: DbClient = prisma,
) {
    return db.orderAllocationHistory.findMany({
        where: { orderId },
        orderBy: [
            { createdAt: "desc" },
            { id: "desc" },
        ],
        include: {
            changedBy: {
                select: { id: true, name: true },
            },
            orderItem: {
                select: {
                    id: true,
                    productName: true,
                    variantTitle: true,
                    sku: true,
                    variantId: true,
                },
            },
            allocation: {
                include: {
                    inventory: {
                        include: {
                            warehouses: {
                                select: { id: true, name: true, code: true },
                            },
                        },
                    },
                },
            },
        },
    });
}
