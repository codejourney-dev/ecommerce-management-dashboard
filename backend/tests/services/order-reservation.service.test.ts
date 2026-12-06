import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  InventoryAllocationStatus,
  OrderFulfillmentStatus,
  OrderStatus,
} from "../../generated/prisma/client.js";

const {
  reserveInventoryInTransaction,
  releaseInventoryInTransaction,
  createOrderAllocationHistoryInTransaction,
  transaction,
} = vi.hoisted(() => ({
  reserveInventoryInTransaction: vi.fn(),
  releaseInventoryInTransaction: vi.fn(),
  createOrderAllocationHistoryInTransaction: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("../../src/config/prisma.js", () => ({
  prisma: { $transaction: transaction },
}));

vi.mock("../../src/services/inventory-operations.service.js", () => ({
  reserveInventoryInTransaction,
  releaseInventoryInTransaction,
}));

vi.mock("../../src/services/order-allocation-history.service.js", () => ({
  createOrderAllocationHistoryInTransaction,
}));

import {
  calculateOrderPaymentDeadlineAt,
  getPaymentDeadlineMinutes,
  reserveOrderInventoryInTransaction,
  OrderReservationServiceError,
} from "../../src/services/order-reservation.service.js";

const orderId = "550e8400-e29b-41d4-a716-446655440001";
const itemId = "550e8400-e29b-41d4-a716-446655440002";
const variantId = "550e8400-e29b-41d4-a716-446655440003";

function createReservationTx(options?: {
  order?: any;
  existingAllocations?: any[];
  inventories?: any[];
}) {
  const order = options?.order ?? {
    id: orderId,
    status: OrderStatus.PENDING,
    fulfillmentStatus: OrderFulfillmentStatus.NOT_ALLOCATED,
    items: [{ id: itemId, variantId, quantity: 7 }],
  };
  const inventoryRows = options?.inventories ?? [
    {
      id: "inventory-b",
      variantId,
      warehouseId: "warehouse-b",
      quantityOnHand: 5,
      quantityReserved: 0,
      warehouses: { id: "warehouse-b", name: "Warehouse B", priority: 2 },
    },
    {
      id: "inventory-a",
      variantId,
      warehouseId: "warehouse-a",
      quantityOnHand: 3,
      quantityReserved: 0,
      warehouses: { id: "warehouse-a", name: "Warehouse A", priority: 1 },
    },
  ];

  const tx = {
    storeSetting: {
      findUnique: vi.fn().mockResolvedValue({ paymentDeadlineMinutes: 20 }),
    },
    order: {
      findUnique: vi.fn().mockResolvedValue(order),
      update: vi.fn().mockResolvedValue({ id: orderId }),
    },
    orderItemWarehouseAllocation: {
      findMany: vi.fn().mockResolvedValue(options?.existingAllocations ?? []),
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockImplementation(({ data }: any) =>
        Promise.resolve({ id: `allocation-${data.inventoryId}`, ...data }),
      ),
      update: vi.fn(),
    },
    inventory: {
      findMany: vi.fn().mockResolvedValue(inventoryRows),
    },
  };

  return tx;
}

describe("Order Reservation Service", () => {
  beforeEach(() => {
    reserveInventoryInTransaction.mockReset().mockResolvedValue(undefined);
    releaseInventoryInTransaction.mockReset().mockResolvedValue(undefined);
    createOrderAllocationHistoryInTransaction.mockReset().mockResolvedValue(undefined);
    transaction.mockReset();
  });

  it("uses the configured payment deadline", async () => {
    const tx = {
      storeSetting: {
        findUnique: vi.fn().mockResolvedValue({ paymentDeadlineMinutes: 25 }),
      },
    };

    await expect(getPaymentDeadlineMinutes(tx as never)).resolves.toBe(25);
    expect(tx.storeSetting.findUnique).toHaveBeenCalledWith({
      where: { key: "default" },
      select: { paymentDeadlineMinutes: true },
    });
  });

  it("falls back to 15 minutes when no store setting exists", async () => {
    const tx = {
      storeSetting: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
    };

    await expect(getPaymentDeadlineMinutes(tx as never)).resolves.toBe(15);
  });

  it("rejects an invalid configured payment deadline", async () => {
    const tx = {
      storeSetting: {
        findUnique: vi.fn().mockResolvedValue({ paymentDeadlineMinutes: 0 }),
      },
    };

    await expect(getPaymentDeadlineMinutes(tx as never)).rejects.toMatchObject({
      name: "OrderReservationServiceError",
      code: "INVALID_PAYMENT_DEADLINE_CONFIGURATION",
      statusCode: 500,
    });
  });

  it("calculates paymentDeadlineAt from placedAt and the configured minutes", async () => {
    const placedAt = new Date("2026-12-01T10:00:00.000Z");
    const tx = {
      storeSetting: {
        findUnique: vi.fn().mockResolvedValue({ paymentDeadlineMinutes: 20 }),
      },
    };

    await expect(
      calculateOrderPaymentDeadlineAt(tx as never, placedAt),
    ).resolves.toEqual(new Date("2026-12-01T10:20:00.000Z"));
  });

  it("splits reservation by warehouse priority and persists allocation history", async () => {
    const tx = createReservationTx();

    const result = await reserveOrderInventoryInTransaction(tx as never, { orderId });

    expect(reserveInventoryInTransaction).toHaveBeenCalledTimes(2);
    expect(reserveInventoryInTransaction).toHaveBeenNthCalledWith(
      1,
      tx,
      expect.objectContaining({
        variantId,
        warehouseId: "warehouse-a",
        quantity: 3,
        orderId,
      }),
      { recordMovement: false },
    );
    expect(reserveInventoryInTransaction).toHaveBeenNthCalledWith(
      2,
      tx,
      expect.objectContaining({
        variantId,
        warehouseId: "warehouse-b",
        quantity: 4,
        orderId,
      }),
      { recordMovement: false },
    );

    expect(result).toHaveLength(2);
    expect(createOrderAllocationHistoryInTransaction).toHaveBeenCalledTimes(2);
    expect(tx.order.update).toHaveBeenCalledWith({
      where: { id: orderId },
      data: { fulfillmentStatus: OrderFulfillmentStatus.ALLOCATED },
    });
  });

  it("does not reserve stock twice when all allocations are already reserved", async () => {
    const existing = [{
      id: "allocation-existing",
      orderItemId: itemId,
      quantity: 7,
      status: InventoryAllocationStatus.RESERVED,
    }];
    const tx = createReservationTx({
      existingAllocations: existing,
    });

    const result = await reserveOrderInventoryInTransaction(tx as never, { orderId });

    expect(result).toEqual(existing);
    expect(reserveInventoryInTransaction).not.toHaveBeenCalled();
    expect(tx.inventory.findMany).not.toHaveBeenCalled();
  });

  it("rejects insufficient aggregate stock without reserving any quantity", async () => {
    const tx = createReservationTx({
      inventories: [{
        id: "inventory-a",
        variantId,
        warehouseId: "warehouse-a",
        quantityOnHand: 6,
        quantityReserved: 0,
        warehouses: { id: "warehouse-a", name: "Warehouse A", priority: 1 },
      }],
    });

    await expect(
      reserveOrderInventoryInTransaction(tx as never, { orderId }),
    ).rejects.toMatchObject({
      name: "OrderReservationServiceError",
      code: "INSUFFICIENT_STOCK",
      statusCode: 409,
    });

    expect(reserveInventoryInTransaction).not.toHaveBeenCalled();
    expect(tx.orderItemWarehouseAllocation.create).not.toHaveBeenCalled();
  });

  it("rejects reservation for an order with no items", async () => {
    const tx = createReservationTx({
      order: {
        id: orderId,
        status: OrderStatus.PENDING,
        fulfillmentStatus: OrderFulfillmentStatus.NOT_ALLOCATED,
        items: [],
      },
    });

    await expect(
      reserveOrderInventoryInTransaction(tx as never, { orderId }),
    ).rejects.toBeInstanceOf(OrderReservationServiceError);
    expect(reserveInventoryInTransaction).not.toHaveBeenCalled();
  });
});
