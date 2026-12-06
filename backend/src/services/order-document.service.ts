import {
    InventoryAllocationStatus,
    OrderDocumentType,
    Prisma,
} from "../../generated/prisma/client.js";

import { prisma } from "../config/prisma.js";

type DbClient = typeof prisma | Prisma.TransactionClient;

export class OrderDocumentServiceError extends Error {
    constructor(
        message: string,
        public readonly code: string,
        public readonly statusCode = 400,
    ) {
        super(message);
        this.name = "OrderDocumentServiceError";
    }
}

export interface CreateOrderDocumentInput {
    orderId: string;
    documentType: OrderDocumentType;
    generatedByAdminId?: string | null;
    snapshot?: Prisma.InputJsonValue;
}

async function buildCustomerReceiptSnapshot(
    db: DbClient,
    orderId: string,
): Promise<Prisma.InputJsonValue> {
    const order = await db.order.findUnique({
        where: { id: orderId },
        select: {
            id: true,
            orderNumber: true,
            source: true,
            fulfillmentType: true,
            status: true,
            placedAt: true,
            customerNote: true,
            guestCustomerName: true,
            guestCustomerPhone: true,
            subtotalRial: true,
            itemDiscountTotalRial: true,
            couponDiscountRial: true,
            discountTotalRial: true,
            shippingCostRial: true,
            taxTotalRial: true,
            grandTotalRial: true,
            shippingAddressSnapshot: true,
            billingAddressSnapshot: true,
            customer: {
                select: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    phone: true,
                    email: true,
                },
            },
            items: {
                orderBy: [{ id: "asc" }],
                select: {
                    id: true,
                    variantId: true,
                    productName: true,
                    variantTitle: true,
                    sku: true,
                    unitPriceRial: true,
                    quantity: true,
                    discountAmountRial: true,
                    couponDiscountAmountRial: true,
                    totalPriceRial: true,
                },
            },
        },
    });

    if (!order) {
        throw new OrderDocumentServiceError(
            "Order not found.",
            "ORDER_NOT_FOUND",
            404,
        );
    }

    return {
        documentType: OrderDocumentType.CUSTOMER_RECEIPT,
        orderId: order.id,
        orderNumber: order.orderNumber,
        source: order.source,
        fulfillmentType: order.fulfillmentType,
        statusAtGeneration: order.status,
        placedAt: order.placedAt.toISOString(),
        customer: order.customer
            ? {
                id: order.customer.id,
                fullName: `${order.customer.firstName} ${order.customer.lastName}`.trim(),
                phone: order.customer.phone,
                email: order.customer.email,
            }
            : {
                id: null,
                fullName: order.guestCustomerName,
                phone: order.guestCustomerPhone,
                email: null,
            },
        items: order.items.map((item) => ({
            orderItemId: item.id,
            variantId: item.variantId,
            productName: item.productName,
            variantTitle: item.variantTitle,
            sku: item.sku,
            unitPriceRial: item.unitPriceRial.toString(),
            quantity: item.quantity,
            discountAmountRial: item.discountAmountRial.toString(),
            couponDiscountAmountRial: item.couponDiscountAmountRial.toString(),
            totalPriceRial: item.totalPriceRial.toString(),
        })),
        totals: {
            subtotalRial: order.subtotalRial.toString(),
            itemDiscountTotalRial: order.itemDiscountTotalRial.toString(),
            couponDiscountRial: order.couponDiscountRial.toString(),
            discountTotalRial: order.discountTotalRial.toString(),
            shippingCostRial: order.shippingCostRial.toString(),
            taxTotalRial: order.taxTotalRial.toString(),
            grandTotalRial: order.grandTotalRial.toString(),
        },
        shippingAddress: order.shippingAddressSnapshot,
        billingAddress: order.billingAddressSnapshot,
        customerNote: order.customerNote,
    } as Prisma.InputJsonValue;
}

async function buildFulfillmentPickingSlipSnapshot(
    db: DbClient,
    orderId: string,
): Promise<Prisma.InputJsonValue> {
    const order = await db.order.findUnique({
        where: { id: orderId },
        select: {
            id: true,
            orderNumber: true,
            fulfillmentType: true,
            placedAt: true,
            items: {
                orderBy: [{ id: "asc" }],
                select: {
                    id: true,
                    productName: true,
                    variantTitle: true,
                    sku: true,
                    quantity: true,
                    warehouseAllocations: {
                        where: { status: InventoryAllocationStatus.CONFIRMED },
                        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
                        select: {
                            id: true,
                            quantity: true,
                            inventory: {
                                select: {
                                    warehouses: {
                                        select: {
                                            id: true,
                                            name: true,
                                            code: true,
                                            address: true,
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            },
        },
    });

    if (!order) {
        throw new OrderDocumentServiceError(
            "Order not found.",
            "ORDER_NOT_FOUND",
            404,
        );
    }

    const items = order.items.map((item) => {
        const allocatedQuantity = item.warehouseAllocations.reduce(
            (sum, allocation) => sum + allocation.quantity,
            0,
        );

        if (allocatedQuantity !== item.quantity) {
            throw new OrderDocumentServiceError(
                `Confirmed warehouse allocation is incomplete for order item ${item.id}.`,
                "ORDER_ALLOCATION_INCOMPLETE",
                409,
            );
        }

        return {
            orderItemId: item.id,
            productName: item.productName,
            variantTitle: item.variantTitle,
            sku: item.sku,
            quantity: item.quantity,
            warehouses: item.warehouseAllocations.map((allocation) => ({
                allocationId: allocation.id,
                warehouseId: allocation.inventory.warehouses.id,
                warehouseName: allocation.inventory.warehouses.name,
                warehouseCode: allocation.inventory.warehouses.code,
                warehouseAddress: allocation.inventory.warehouses.address,
                quantity: allocation.quantity,
            })),
        };
    });

    return {
        documentType: OrderDocumentType.FULFILLMENT_PICKING_SLIP,
        orderId: order.id,
        orderNumber: order.orderNumber,
        fulfillmentType: order.fulfillmentType,
        placedAt: order.placedAt.toISOString(),
        items,
    } as Prisma.InputJsonValue;
}

export async function invalidateCurrentOrderDocumentInTransaction(
    tx: Prisma.TransactionClient,
    orderId: string,
    documentType: OrderDocumentType,
) {
    return tx.orderDocument.updateMany({
        where: { orderId, documentType, isCurrent: true },
        data: { isCurrent: false },
    });
}

/** Stores a versioned immutable JSON snapshot. PDF rendering is intentionally separate/on-demand. */
export async function createOrderDocumentInTransaction(
    tx: Prisma.TransactionClient,
    input: CreateOrderDocumentInput,
) {
    const snapshot = input.snapshot ?? (
        input.documentType === OrderDocumentType.CUSTOMER_RECEIPT
            ? await buildCustomerReceiptSnapshot(tx, input.orderId)
            : await buildFulfillmentPickingSlipSnapshot(tx, input.orderId)
    );

    const latest = await tx.orderDocument.findFirst({
        where: {
            orderId: input.orderId,
            documentType: input.documentType,
        },
        orderBy: [{ version: "desc" }],
        select: { version: true },
    });

    await invalidateCurrentOrderDocumentInTransaction(
        tx,
        input.orderId,
        input.documentType,
    );

    return tx.orderDocument.create({
        data: {
            orderId: input.orderId,
            documentType: input.documentType,
            version: (latest?.version ?? 0) + 1,
            isCurrent: true,
            snapshot,
            generatedByAdminId: input.generatedByAdminId ?? null,
        },
    });
}

export async function createCustomerReceiptDocumentInTransaction(
    tx: Prisma.TransactionClient,
    orderId: string,
    generatedByAdminId?: string | null,
) {
    return createOrderDocumentInTransaction(tx, {
        orderId,
        documentType: OrderDocumentType.CUSTOMER_RECEIPT,
        generatedByAdminId,
    });
}

export async function createFulfillmentPickingSlipDocumentInTransaction(
    tx: Prisma.TransactionClient,
    orderId: string,
    generatedByAdminId?: string | null,
) {
    return createOrderDocumentInTransaction(tx, {
        orderId,
        documentType: OrderDocumentType.FULFILLMENT_PICKING_SLIP,
        generatedByAdminId,
    });
}

export async function getCurrentOrderDocument(
    orderId: string,
    documentType: OrderDocumentType,
    db: DbClient = prisma,
) {
    return db.orderDocument.findFirst({
        where: { orderId, documentType, isCurrent: true },
        orderBy: [{ version: "desc" }],
        include: {
            generatedBy: {
                select: { id: true, name: true },
            },
        },
    });
}

export async function listOrderDocuments(
    orderId: string,
    documentType?: OrderDocumentType,
    db: DbClient = prisma,
) {
    return db.orderDocument.findMany({
        where: {
            orderId,
            ...(documentType ? { documentType } : {}),
        },
        orderBy: [
            { documentType: "asc" },
            { version: "desc" },
        ],
        include: {
            generatedBy: {
                select: { id: true, name: true },
            },
        },
    });
}

export async function createOrderDocument(
    input: CreateOrderDocumentInput,
) {
    return prisma.$transaction(
        (tx) => createOrderDocumentInTransaction(tx, input),
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
}
