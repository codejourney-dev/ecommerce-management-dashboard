import { beforeEach, describe, expect, it, vi } from "vitest";

import {
    FulfillmentType,
    OrderStatus,
} from "../../generated/prisma/client.js";

const { transaction } = vi.hoisted(() => ({
    transaction: vi.fn(),
}));

vi.mock("../../src/config/prisma.js", () => ({
    prisma: {
        $transaction: transaction,
    },
}));

import {
    OrderStatusServiceError,
    updateOrderStatus,
} from "../../src/services/order-status.service.js";

describe("Order Status Service", () => {
    const orderId = "550e8400-e29b-41d4-a716-446655440001";
    const adminId = "550e8400-e29b-41d4-a716-446655440002";

    type TestOrder = {
        id: string;
        status: OrderStatus;
        fulfillmentType: FulfillmentType;
    };

    const existingOrder: TestOrder = {
        id: orderId,
        status: OrderStatus.PENDING,
        fulfillmentType: FulfillmentType.SHIP,
    };

    function createTransactionDb(options?: {
        order?: TestOrder | null;
        updateCount?: number;
        updatedOrder?: Record<string, unknown>;
        historyError?: Error;
    }) {
        const order = options?.order === undefined
            ? existingOrder
            : options.order;

        const findUnique = vi.fn().mockResolvedValue(order);
        const updateMany = vi.fn().mockResolvedValue({
            count: options?.updateCount ?? 1,
        });
        const updatedOrder = options?.updatedOrder ?? {
            ...existingOrder,
            status: OrderStatus.CONFIRMED,
        };
        const findUniqueOrThrow = vi.fn().mockResolvedValue(updatedOrder);
        const createHistory = options?.historyError
            ? vi.fn().mockRejectedValue(options.historyError)
            : vi.fn().mockResolvedValue({
                id: "history-1",
                orderId,
                oldStatus: OrderStatus.PENDING,
                newStatus: OrderStatus.CONFIRMED,
            });

        const tx = {
            order: {
                findUnique,
                updateMany,
                findUniqueOrThrow,
            },
            orderStatusHistory: {
                create: createHistory,
            },
        };

        return {
            tx,
            findUnique,
            updateMany,
            findUniqueOrThrow,
            createHistory,
        };
    }

    beforeEach(() => {
        transaction.mockReset();
    });

    it("updates the order status and creates history in the same transaction", async () => {
        const mocks = createTransactionDb();

        transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => {
            return callback(mocks.tx);
        });

        const result = await updateOrderStatus({
            orderId,
            newStatus: OrderStatus.CONFIRMED,
            changedBy: adminId,
            note: "Payment verified.",
        });

        expect(transaction).toHaveBeenCalledOnce();
        expect(mocks.findUnique).toHaveBeenCalledWith({
            where: { id: orderId },
            select: {
                id: true,
                status: true,
                fulfillmentType: true,
            },
        });
        expect(mocks.updateMany).toHaveBeenCalledWith({
            where: {
                id: orderId,
                status: OrderStatus.PENDING,
            },
            data: {
                status: OrderStatus.CONFIRMED,
            },
        });
        expect(mocks.createHistory).toHaveBeenCalledWith({
            data: {
                orderId,
                oldStatus: OrderStatus.PENDING,
                newStatus: OrderStatus.CONFIRMED,
                changedBy: adminId,
                note: "Payment verified.",
            },
        });
        expect(mocks.findUniqueOrThrow).toHaveBeenCalledWith({
            where: { id: orderId },
        });
        expect(result).toEqual({
            ...existingOrder,
            status: OrderStatus.CONFIRMED,
        });
    });

    it("throws ORDER_NOT_FOUND when the order does not exist", async () => {
        const mocks = createTransactionDb({ order: null });

        transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => {
            return callback(mocks.tx);
        });

        await expect(
            updateOrderStatus({
                orderId,
                newStatus: OrderStatus.CONFIRMED,
            }),
        ).rejects.toMatchObject({
            name: "OrderStatusServiceError",
            code: "ORDER_NOT_FOUND",
            statusCode: 404,
        });

        expect(mocks.updateMany).not.toHaveBeenCalled();
        expect(mocks.createHistory).not.toHaveBeenCalled();
    });

    it("throws INVALID_ORDER_STATUS_TRANSITION for a disallowed transition", async () => {
        const mocks = createTransactionDb();

        transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => {
            return callback(mocks.tx);
        });

        await expect(
            updateOrderStatus({
                orderId,
                newStatus: OrderStatus.DELIVERED,
            }),
        ).rejects.toMatchObject({
            name: "OrderStatusServiceError",
            code: "INVALID_ORDER_STATUS_TRANSITION",
            statusCode: 400,
        });

        expect(mocks.updateMany).not.toHaveBeenCalled();
        expect(mocks.createHistory).not.toHaveBeenCalled();
    });

    it("throws ORDER_STATUS_CONFLICT when another request changed the status", async () => {
        const mocks = createTransactionDb({ updateCount: 0 });

        transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => {
            return callback(mocks.tx);
        });

        await expect(
            updateOrderStatus({
                orderId,
                newStatus: OrderStatus.CONFIRMED,
            }),
        ).rejects.toMatchObject({
            name: "OrderStatusServiceError",
            code: "ORDER_STATUS_CONFLICT",
            statusCode: 409,
        });

        expect(mocks.createHistory).not.toHaveBeenCalled();
        expect(mocks.findUniqueOrThrow).not.toHaveBeenCalled();
    });

    it("does not allow a SHIP order to move directly from PROCESSING to DELIVERED", async () => {
        const processingOrder = {
            ...existingOrder,
            status: OrderStatus.PROCESSING,
            fulfillmentType: FulfillmentType.SHIP,
        };
        const mocks = createTransactionDb({ order: processingOrder });

        transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => {
            return callback(mocks.tx);
        });

        await expect(
            updateOrderStatus({
                orderId,
                newStatus: OrderStatus.DELIVERED,
            }),
        ).rejects.toMatchObject({
            code: "INVALID_ORDER_STATUS_TRANSITION",
        });

        expect(mocks.updateMany).not.toHaveBeenCalled();
    });

    it("does not allow a non-SHIP order to move to SHIPPED", async () => {
        const pickupOrder = {
            ...existingOrder,
            status: OrderStatus.PROCESSING,
            fulfillmentType: FulfillmentType.PICKUP,
        };
        const mocks = createTransactionDb({ order: pickupOrder });

        transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => {
            return callback(mocks.tx);
        });

        await expect(
            updateOrderStatus({
                orderId,
                newStatus: OrderStatus.SHIPPED,
            }),
        ).rejects.toMatchObject({
            code: "INVALID_ORDER_STATUS_TRANSITION",
        });

        expect(mocks.updateMany).not.toHaveBeenCalled();
    });

    it("propagates history creation errors so the transaction can roll back", async () => {
        const historyError = new Error("History insert failed.");
        const mocks = createTransactionDb({ historyError });

        transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => {
            return callback(mocks.tx);
        });

        await expect(
            updateOrderStatus({
                orderId,
                newStatus: OrderStatus.CONFIRMED,
            }),
        ).rejects.toBe(historyError);

        expect(mocks.updateMany).toHaveBeenCalledOnce();
        expect(mocks.createHistory).toHaveBeenCalledOnce();
        expect(mocks.findUniqueOrThrow).not.toHaveBeenCalled();
    });

    it("passes null values for omitted changedBy and note to the history record", async () => {
        const mocks = createTransactionDb();

        transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => {
            return callback(mocks.tx);
        });

        await updateOrderStatus({
            orderId,
            newStatus: OrderStatus.CONFIRMED,
        });

        expect(mocks.createHistory).toHaveBeenCalledWith({
            data: {
                orderId,
                oldStatus: OrderStatus.PENDING,
                newStatus: OrderStatus.CONFIRMED,
                changedBy: null,
                note: null,
            },
        });
    });
});
