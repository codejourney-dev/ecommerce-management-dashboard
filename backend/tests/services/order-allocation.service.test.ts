import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  InventoryAllocationStatus,
  OrderFulfillmentStatus,
  OrderStatus,
} from "../../generated/prisma/client.js";

const {
  confirmInventoryReservationInTransaction,
  releaseInventoryInTransaction,
  reserveInventoryInTransaction,
  returnStockInTransaction,
  createOrderAllocationHistoryInTransaction,
  createFulfillmentPickingSlipDocumentInTransaction,
  invalidateCurrentOrderDocumentInTransaction,
  transaction,
} = vi.hoisted(() => ({
  confirmInventoryReservationInTransaction: vi.fn(),
  releaseInventoryInTransaction: vi.fn(),
  reserveInventoryInTransaction: vi.fn(),
  returnStockInTransaction: vi.fn(),
  createOrderAllocationHistoryInTransaction: vi.fn(),
  createFulfillmentPickingSlipDocumentInTransaction: vi.fn(),
  invalidateCurrentOrderDocumentInTransaction: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("../../src/config/prisma.js", () => ({
  prisma: { $transaction: transaction },
}));

vi.mock("../../src/services/inventory-operations.service.js", () => ({
  confirmInventoryReservationInTransaction,
  releaseInventoryInTransaction,
  reserveInventoryInTransaction,
  returnStockInTransaction,
}));

vi.mock("../../src/services/order-allocation-history.service.js", () => ({
  createOrderAllocationHistoryInTransaction,
}));

vi.mock("../../src/services/order-document.service.js", () => ({
  createFulfillmentPickingSlipDocumentInTransaction,
  invalidateCurrentOrderDocumentInTransaction,
}));

import {
  confirmOrderAllocationsInTransaction,
  getOrderAllocations,
  updateOrderItemAllocationInTransaction,
} from "../../src/services/order-allocation.service.js";

const orderId = "550e8400-e29b-41d4-a716-446655440001";
const itemId = "550e8400-e29b-41d4-a716-446655440002";
const variantId = "550e8400-e29b-41d4-a716-446655440003";
const adminId = "550e8400-e29b-41d4-a716-446655440004";

function createConfirmTx(order: any) {
  const tx = {
    order: {
      findUnique: vi.fn().mockResolvedValue(order),
      update: vi.fn().mockResolvedValue({ id: orderId }),
    },
    orderItemWarehouseAllocation: {
      update: vi.fn().mockImplementation(({ data }: any) =>
        Promise.resolve({ id: "allocation-1", ...data }),
      ),
    },
  };
  return tx;
}

describe("Order Allocation Service", () => {
  beforeEach(() => {
    confirmInventoryReservationInTransaction.mockReset().mockResolvedValue(undefined);
    releaseInventoryInTransaction.mockReset().mockResolvedValue(undefined);
    reserveInventoryInTransaction.mockReset().mockResolvedValue(undefined);
    returnStockInTransaction.mockReset().mockResolvedValue(undefined);
    createOrderAllocationHistoryInTransaction.mockReset().mockResolvedValue(undefined);
    createFulfillmentPickingSlipDocumentInTransaction.mockReset().mockResolvedValue({
      id: "picking-slip-1",
    });
    invalidateCurrentOrderDocumentInTransaction.mockReset().mockResolvedValue(undefined);
    transaction.mockReset();
  });

  it("returns the allocation details for all order items", async () => {
    const rows = [{ id: itemId, warehouseAllocations: [] }];
    const findMany = vi.fn().mockResolvedValue(rows);
    const db = { orderItem: { findMany } };

    await expect(getOrderAllocations(orderId, db as never)).resolves.toBe(rows);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { orderId },
      orderBy: [{ id: "asc" }],
    }));
  });

  it("rejects allocation quantities that do not equal the order item quantity", async () => {
    const tx = {
      orderItem: {
        findUnique: vi.fn().mockResolvedValue({
          id: itemId,
          orderId,
          variantId,
          quantity: 5,
          orders: { id: orderId, status: OrderStatus.PENDING, fulfillmentStatus: OrderFulfillmentStatus.ALLOCATED },
        }),
      },
      orderItemWarehouseAllocation: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      inventory: {
        findMany: vi.fn(),
      },
    };

    await expect(
      updateOrderItemAllocationInTransaction(tx as never, {
        orderItemId: itemId,
        allocations: [{ warehouseId: "warehouse-a", quantity: 4 }],
        changedByAdminId: adminId,
        note: "Rebalance stock",
      }),
    ).rejects.toMatchObject({
      name: "OrderAllocationServiceError",
      code: "ORDER_ALLOCATION_QUANTITY_MISMATCH",
      statusCode: 409,
    });

    expect(tx.inventory.findMany).not.toHaveBeenCalled();
  });

  it("rejects duplicate warehouse entries in an allocation", async () => {
    const tx = {
      orderItem: {
        findUnique: vi.fn().mockResolvedValue({
          id: itemId,
          orderId,
          variantId,
          quantity: 5,
          orders: { id: orderId, status: OrderStatus.PENDING, fulfillmentStatus: OrderFulfillmentStatus.ALLOCATED },
        }),
      },
      orderItemWarehouseAllocation: {
        findMany: vi.fn().mockResolvedValue([]),
      },
    };

    await expect(
      updateOrderItemAllocationInTransaction(tx as never, {
        orderItemId: itemId,
        allocations: [
          { warehouseId: "warehouse-a", quantity: 2 },
          { warehouseId: "warehouse-a", quantity: 3 },
        ],
        changedByAdminId: adminId,
        note: "Duplicate should fail",
      }),
    ).rejects.toMatchObject({
      code: "DUPLICATE_WAREHOUSE_ALLOCATION",
    });
  });

  it("does not physically confirm stock while the order is still pending", async () => {
    const tx = createConfirmTx({
      id: orderId,
      status: OrderStatus.PENDING,
      fulfillmentStatus: OrderFulfillmentStatus.ALLOCATED,
      items: [{
        id: itemId,
        variantId,
        quantity: 2,
        warehouseAllocations: [{
          id: "allocation-1",
          quantity: 2,
          status: InventoryAllocationStatus.RESERVED,
          updatedAt: new Date("2026-12-01T10:00:00.000Z"),
          inventory: { warehouseId: "warehouse-a" },
        }],
      }],
    });

    await expect(
      confirmOrderAllocationsInTransaction(tx as never, {
        orderId,
        confirmedByAdminId: adminId,
      }),
    ).rejects.toMatchObject({
      code: "ORDER_NOT_READY_FOR_FULFILLMENT",
      statusCode: 409,
    });

    expect(confirmInventoryReservationInTransaction).not.toHaveBeenCalled();
  });

  it("physically confirms reserved stock only after payment is confirmed", async () => {
    const tx = createConfirmTx({
      id: orderId,
      status: OrderStatus.CONFIRMED,
      fulfillmentStatus: OrderFulfillmentStatus.ALLOCATED,
      items: [{
        id: itemId,
        variantId,
        quantity: 2,
        warehouseAllocations: [{
          id: "allocation-1",
          quantity: 2,
          status: InventoryAllocationStatus.RESERVED,
          updatedAt: new Date("2026-12-01T10:00:00.000Z"),
          inventory: { warehouseId: "warehouse-a" },
        }],
      }],
    });

    const result = await confirmOrderAllocationsInTransaction(tx as never, {
      orderId,
      confirmedByAdminId: adminId,
      note: "Approved for fulfillment",
    });

    expect(confirmInventoryReservationInTransaction).toHaveBeenCalledOnce();
    expect(confirmInventoryReservationInTransaction).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        variantId,
        warehouseId: "warehouse-a",
        quantity: 2,
        orderId,
      }),
    );
    expect(tx.orderItemWarehouseAllocation.update).toHaveBeenCalledWith({
      where: { id: "allocation-1" },
      data: expect.objectContaining({
        status: InventoryAllocationStatus.CONFIRMED,
        confirmedByAdminId: adminId,
      }),
    });
    expect(tx.order.update).toHaveBeenCalledWith({
      where: { id: orderId },
      data: { fulfillmentStatus: OrderFulfillmentStatus.CONFIRMED },
    });
    expect(createFulfillmentPickingSlipDocumentInTransaction).toHaveBeenCalledWith(
      tx,
      orderId,
      adminId,
    );
    expect(result.alreadyConfirmed).toBe(false);
  });

  it("returns idempotently when every allocation is already confirmed", async () => {
    const tx = createConfirmTx({
      id: orderId,
      status: OrderStatus.CONFIRMED,
      fulfillmentStatus: OrderFulfillmentStatus.CONFIRMED,
      items: [{
        id: itemId,
        variantId,
        quantity: 2,
        warehouseAllocations: [{
          id: "allocation-1",
          quantity: 2,
          status: InventoryAllocationStatus.CONFIRMED,
          updatedAt: new Date("2026-12-01T10:00:00.000Z"),
          inventory: { warehouseId: "warehouse-a" },
        }],
      }],
    });

    const result = await confirmOrderAllocationsInTransaction(tx as never, {
      orderId,
      confirmedByAdminId: adminId,
    });

    expect(result.alreadyConfirmed).toBe(true);
    expect(confirmInventoryReservationInTransaction).not.toHaveBeenCalled();
    expect(createFulfillmentPickingSlipDocumentInTransaction).not.toHaveBeenCalled();
  });
});
