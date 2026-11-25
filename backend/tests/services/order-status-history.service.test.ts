import { describe, expect, it, vi } from "vitest";

import {
    OrderStatus,
} from "../../generated/prisma/client.js";

import {
    createOrderStatusHistory,
    getOrderStatusHistory,
} from "../../src/services/order-status-history.service.js";

describe("Order Status History Service", () => {
    const orderId = "550e8400-e29b-41d4-a716-446655440001";
    const adminId = "550e8400-e29b-41d4-a716-446655440002";

    describe("createOrderStatusHistory", () => {
        it("creates a history record with all supplied fields", async () => {
            const create = vi.fn().mockResolvedValue({
                id: "history-1",
                orderId,
                oldStatus: OrderStatus.PENDING,
                newStatus: OrderStatus.CONFIRMED,
                changedBy: adminId,
                note: "Payment verified.",
            });

            const db = {
                orderStatusHistory: { create },
            };

            const result = await createOrderStatusHistory(
                {
                    orderId,
                    oldStatus: OrderStatus.PENDING,
                    newStatus: OrderStatus.CONFIRMED,
                    changedBy: adminId,
                    note: "Payment verified.",
                },
                db as never,
            );

            expect(create).toHaveBeenCalledOnce();
            expect(create).toHaveBeenCalledWith({
                data: {
                    orderId,
                    oldStatus: OrderStatus.PENDING,
                    newStatus: OrderStatus.CONFIRMED,
                    changedBy: adminId,
                    note: "Payment verified.",
                },
            });
            expect(result.newStatus).toBe(OrderStatus.CONFIRMED);
        });

        it("uses null for omitted changedBy and note", async () => {
            const create = vi.fn().mockResolvedValue({
                id: "history-2",
                orderId,
                oldStatus: null,
                newStatus: OrderStatus.PENDING,
                changedBy: null,
                note: null,
            });

            const db = {
                orderStatusHistory: { create },
            };

            await createOrderStatusHistory(
                {
                    orderId,
                    oldStatus: null,
                    newStatus: OrderStatus.PENDING,
                },
                db as never,
            );

            expect(create).toHaveBeenCalledWith({
                data: {
                    orderId,
                    oldStatus: null,
                    newStatus: OrderStatus.PENDING,
                    changedBy: null,
                    note: null,
                },
            });
        });

        it("passes explicit null values through to Prisma", async () => {
            const create = vi.fn().mockResolvedValue({});
            const db = {
                orderStatusHistory: { create },
            };

            await createOrderStatusHistory(
                {
                    orderId,
                    oldStatus: OrderStatus.PENDING,
                    newStatus: OrderStatus.CANCELLED,
                    changedBy: null,
                    note: null,
                },
                db as never,
            );

            expect(create).toHaveBeenCalledWith({
                data: {
                    orderId,
                    oldStatus: OrderStatus.PENDING,
                    newStatus: OrderStatus.CANCELLED,
                    changedBy: null,
                    note: null,
                },
            });
        });

        it("propagates database errors", async () => {
            const databaseError = new Error("Database write failed.");
            const create = vi.fn().mockRejectedValue(databaseError);
            const db = {
                orderStatusHistory: { create },
            };

            await expect(
                createOrderStatusHistory(
                    {
                        orderId,
                        oldStatus: null,
                        newStatus: OrderStatus.PENDING,
                    },
                    db as never,
                ),
            ).rejects.toBe(databaseError);
        });
    });

    describe("getOrderStatusHistory", () => {
        it("retrieves history for the requested order in descending order", async () => {
            const history = [
                {
                    id: "history-new",
                    orderId,
                    oldStatus: OrderStatus.PROCESSING,
                    newStatus: OrderStatus.SHIPPED,
                },
                {
                    id: "history-old",
                    orderId,
                    oldStatus: OrderStatus.PENDING,
                    newStatus: OrderStatus.CONFIRMED,
                },
            ];

            const findMany = vi.fn().mockResolvedValue(history);
            const db = {
                orderStatusHistory: { findMany },
            };

            const result = await getOrderStatusHistory(orderId, db as never);

            expect(findMany).toHaveBeenCalledOnce();
            expect(findMany).toHaveBeenCalledWith({
                where: { orderId },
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
            expect(result).toEqual(history);
        });

        it("returns an empty array when the order has no history", async () => {
            const findMany = vi.fn().mockResolvedValue([]);
            const db = {
                orderStatusHistory: { findMany },
            };

            const result = await getOrderStatusHistory(orderId, db as never);

            expect(result).toEqual([]);
        });

        it("propagates database errors", async () => {
            const databaseError = new Error("Database read failed.");
            const findMany = vi.fn().mockRejectedValue(databaseError);
            const db = {
                orderStatusHistory: { findMany },
            };

            await expect(
                getOrderStatusHistory(orderId, db as never),
            ).rejects.toBe(databaseError);
        });
    });
});
