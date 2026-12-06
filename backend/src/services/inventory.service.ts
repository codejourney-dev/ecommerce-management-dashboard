import { randomUUID } from "node:crypto";
import {
    InventoryReferenceType,
    Prisma,
    MovementType,
} from "../../generated/prisma/client.js";
import { prisma } from "../config/prisma.js";
import {
    InventoryServiceError,
    stockInInTransaction,
    stockOutInTransaction,
    adjustInventoryInTransaction,
    returnStockInTransaction,
    reserveInventoryInTransaction,
    releaseInventoryInTransaction,
    transferInventoryInTransaction,
} from "./inventory-operations.service.js";

export { InventoryServiceError };

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_NOTE_LENGTH = 5000;
const MAX_REFERENCE_TYPE_LENGTH = 30;

const UUID_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface InventoryListQuery {
    page?: number;
    limit?: number;
    search?: string;
    warehouseId?: string;
    variantId?: string;
    productId?: string;
    lowStock?: boolean;
    isWarehouseActive?: boolean;
}

export interface InventoryMovementListQuery {
    page?: number;
    limit?: number;
    variantId?: string;
    warehouseId?: string;
    movementType?: MovementType;
    referenceType?: string;
    referenceId?: string;
    orderId?: string;
    createdBy?: string;
    from?: Date | string;
    to?: Date | string;
}

export interface InventoryOperationInput {
    variantId: string;
    warehouseId: string;
    quantity: number;
    note?: string;
    referenceType?: string;
    referenceId?: string;
    createdBy?: string;
}

export interface InventoryAdjustmentInput {
    variantId: string;
    warehouseId: string;
    quantityDelta: number;
    note: string;
    referenceType?: string;
    referenceId?: string;
    createdBy?: string;
}

export interface InventoryTransferInput {
    variantId: string;
    sourceWarehouseId: string;
    destinationWarehouseId: string;
    quantity: number;
    note?: string;
    referenceId?: string;
    createdBy?: string;
}

export interface UpdateReorderLevelInput {
    reorderLevel: number;
}

interface PaginationInput {
    page?: number;
    limit?: number;
}

function normalizeUuid(value: unknown, fieldName: string): string {
    if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
        throw new InventoryServiceError(
            `${fieldName} must be a valid UUID.`,
            "INVALID_UUID",
            400
        );
    }

    return value;
}

function normalizePositiveInteger(
    value: unknown,
    fieldName: string
): number {
    if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value <= 0 ||
        value > 2_147_483_647
    ) {
        throw new InventoryServiceError(
            `${fieldName} must be a positive safe integer.`,
            `INVALID_${fieldName.replace(/([A-Z])/g, "_$1").toUpperCase()}`,
            400
        );
    }

    return value;
}

function normalizeNonNegativeInteger(
    value: unknown,
    fieldName: string
): number {
    if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < 0 ||
        value > 2_147_483_647
    ) {
        throw new InventoryServiceError(
            `${fieldName} must be a non-negative safe integer.`,
            `INVALID_${fieldName.replace(/([A-Z])/g, "_$1").toUpperCase()}`,
            400
        );
    }

    return value;
}

function normalizeText(
    value: unknown,
    fieldName: string,
    options: {
        required?: boolean;
        maxLength?: number;
        defaultValue?: string;
    } = {}
): string {
    const {
        required = false,
        maxLength = MAX_NOTE_LENGTH,
        defaultValue = "",
    } = options;

    if (value === undefined || value === null) {
        if (required) {
            throw new InventoryServiceError(
                `${fieldName} is required.`,
                `INVALID_${fieldName.replace(/([A-Z])/g, "_$1").toUpperCase()}`,
                400
            );
        }

        return defaultValue;
    }

    if (typeof value !== "string") {
        throw new InventoryServiceError(
            `${fieldName} must be a string.`,
            `INVALID_${fieldName.replace(/([A-Z])/g, "_$1").toUpperCase()}`,
            400
        );
    }

    const normalized = value.trim();

    if (required && normalized.length === 0) {
        throw new InventoryServiceError(
            `${fieldName} cannot be empty.`,
            `INVALID_${fieldName.replace(/([A-Z])/g, "_$1").toUpperCase()}`,
            400
        );
    }

    if (normalized.length > maxLength) {
        throw new InventoryServiceError(
            `${fieldName} cannot exceed ${maxLength} characters.`,
            `INVALID_${fieldName.replace(/([A-Z])/g, "_$1").toUpperCase()}`,
            400
        );
    }

    return normalized;
}

function normalizeOptionalUuid(
    value: unknown,
    fieldName: string
): string | undefined {
    if (value === undefined || value === null || value === "") {
        return undefined;
    }

    return normalizeUuid(value, fieldName);
}

function normalizePagination(query: PaginationInput) {
    const page = query.page ?? DEFAULT_PAGE;
    const requestedLimit = query.limit ?? DEFAULT_LIMIT;

    if (!Number.isSafeInteger(page) || page < 1) {
        throw new InventoryServiceError(
            "page must be a positive integer.",
            "INVALID_PAGE",
            400
        );
    }

    if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) {
        throw new InventoryServiceError(
            "limit must be a positive integer.",
            "INVALID_LIMIT",
            400
        );
    }

    return {
        page,
        limit: Math.min(requestedLimit, MAX_LIMIT),
        skip: (page - 1) * Math.min(requestedLimit, MAX_LIMIT),
    };
}

function normalizeDate(value: Date | string | undefined, fieldName: string) {
    if (value === undefined) return undefined;

    const date = value instanceof Date ? value : new Date(value);

    if (Number.isNaN(date.getTime())) {
        throw new InventoryServiceError(
            `${fieldName} must be a valid date.`,
            `INVALID_${fieldName.toUpperCase()}`,
            400
        );
    }

    return date;
}

function normalizeMovementMetadata(input: {
    note?: string;
    referenceType?: string;
    referenceId?: string;
    createdBy?: string;
}) {
    const referenceTypeValue = normalizeText(
        input.referenceType ?? InventoryReferenceType.MANUAL,
        "referenceType",
        {
            required: true,
            maxLength: MAX_REFERENCE_TYPE_LENGTH,
        }
    );

    if (
        !Object.values(InventoryReferenceType).includes(
            referenceTypeValue as InventoryReferenceType
        )
    ) {
        throw new InventoryServiceError(
            "referenceType is invalid.",
            "INVALID_REFERENCE_TYPE",
            400
        );
    }

    const referenceType = referenceTypeValue as InventoryReferenceType;
    // Reservation is a movement action, not a source category in the
    // InventoryReferenceType enum; manual reserve/release records use MANUAL.
    const referenceId = normalizeOptionalUuid(
        input.referenceId,
        "referenceId"
    );

    // Order movements are created only by order-aware transaction services,
    // which must also provide orderId. Public/manual inventory endpoints
    // cannot safely create an ORDER movement.
    if (referenceType === InventoryReferenceType.ORDER) {
        throw new InventoryServiceError(
            "ORDER movements must be created by an order transaction.",
            "INVALID_MOVEMENT_REFERENCE",
            400
        );
    }

    if (
        referenceType !== InventoryReferenceType.MANUAL &&
        !referenceId
    ) {
        throw new InventoryServiceError(
            "referenceId is required for this movement reference type.",
            "INVALID_MOVEMENT_REFERENCE",
            400
        );
    }

    return {
        note: normalizeText(input.note, "note", {
            required: false,
            maxLength: MAX_NOTE_LENGTH,
        }),
        referenceType,
        referenceId,
        createdBy: normalizeOptionalUuid(input.createdBy, "createdBy"),
    };
}

function throwPrismaError(error: unknown): never {
    if (error instanceof InventoryServiceError) {
        throw error;
    }

    if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === "P2002") {
            throw new InventoryServiceError(
                "A conflicting inventory record already exists.",
                "INVENTORY_CONFLICT",
                409
            );
        }

        if (error.code === "P2003") {
            throw new InventoryServiceError(
                "The operation references a related record that does not exist or cannot be changed.",
                "INVENTORY_RELATION_CONFLICT",
                409
            );
        }

        if (error.code === "P2025") {
            throw new InventoryServiceError(
                "The requested inventory record was not found.",
                "INVENTORY_NOT_FOUND",
                404
            );
        }

        if (error.code === "P2034") {
            throw new InventoryServiceError(
                "The inventory changed during this operation. Please retry the request.",
                "INVENTORY_CONCURRENT_MODIFICATION",
                409
            );
        }
    }

    throw error;
}

export async function listInventory(query: InventoryListQuery = {}) {
    try {
        const { page, limit, skip } = normalizePagination(query);

        const warehouseId = normalizeOptionalUuid(
            query.warehouseId,
            "warehouseId"
        );
        const variantId = normalizeOptionalUuid(
            query.variantId,
            "variantId"
        );
        const productId = normalizeOptionalUuid(
            query.productId,
            "productId"
        );

        const search =
            typeof query.search === "string" ? query.search.trim() : "";

        if (search.length > 150) {
            throw new InventoryServiceError(
                "search cannot exceed 150 characters.",
                "INVALID_SEARCH",
                400
            );
        }

        const where: Prisma.InventoryWhereInput = {
            ...(warehouseId ? { warehouseId } : {}),
            ...(variantId ? { variantId } : {}),
            ...(productId
                ? {
                      productVariants: {
                          is: {
                              productId,
                          },
                      },
                  }
                : {}),
            ...(query.isWarehouseActive !== undefined
                ? {
                      warehouses: {
                          is: {
                              isActive: query.isWarehouseActive,
                          },
                      },
                  }
                : {}),
            ...(query.lowStock
                ? {
                      id: {
                          in: [],
                      },
                  }
                : {}),
            ...(search
                ? {
                      OR: [
                          {
                              productVariants: {
                                  is: {
                                      sku: {
                                          contains: search,
                                          mode: "insensitive",
                                      },
                                  },
                              },
                          },
                          {
                              productVariants: {
                                  is: {
                                      title: {
                                          contains: search,
                                          mode: "insensitive",
                                      },
                                  },
                              },
                          },
                          {
                              productVariants: {
                                  is: {
                                      product: {
                                          is: {
                                              name: {
                                                  contains: search,
                                                  mode: "insensitive",
                                              },
                                          },
                                      },
                                  },
                              },
                          },
                          {
                              warehouses: {
                                  is: {
                                      name: {
                                          contains: search,
                                          mode: "insensitive",
                                      },
                                  },
                              },
                          },
                          {
                              warehouses: {
                                  is: {
                                      code: {
                                          contains: search,
                                          mode: "insensitive",
                                      },
                                  },
                              },
                          },
                      ],
                  }
                : {}),
        };

        if (query.lowStock) {
            const lowStockRows = await prisma.$queryRaw<Array<{ id: string }>>(
                Prisma.sql`
                    SELECT id
                    FROM inventory
                    WHERE quantity_on_hand <= reorder_level
                `
            );

            where.id = {
                in: lowStockRows.map((row) => row.id),
            };
        }

        const [items, total] = await prisma.$transaction([
            prisma.inventory.findMany({
                where,
                include: {
                    productVariants: {
                        include: {
                            product: {
                                select: {
                                    id: true,
                                    name: true,
                                    slug: true,
                                    status: true,
                                },
                            },
                        },
                    },
                    warehouses: true,
                },
                orderBy: [
                    { updatedAt: "desc" },
                    { id: "asc" },
                ],
                skip,
                take: limit,
            }),
            prisma.inventory.count({ where }),
        ]);

        const data = items.map((item) => ({
            ...item,
            quantityAvailable:
                item.quantityOnHand - item.quantityReserved,
            isLowStock: item.quantityOnHand <= item.reorderLevel,
        }));

        return {
            data,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit),
                hasNextPage: page * limit < total,
                hasPreviousPage: page > 1,
            },
        };
    } catch (error) {
        throwPrismaError(error);
    }
}

export async function getInventoryById(id: string) {
    try {
        const inventoryId = normalizeUuid(id, "inventoryId");

        const inventory = await prisma.inventory.findUnique({
            where: { id: inventoryId },
            include: {
                productVariants: {
                    include: {
                        product: true,
                        attributeValues: {
                            include: {
                                categoryAttribute: {
                                    include: {
                                        attribute: true,
                                    },
                                },
                                option: true,
                                selectedOptions: {
                                    include: {
                                        option: true,
                                    },
                                },
                            },
                        },
                    },
                },
                warehouses: true,
            },
        });

        if (!inventory) {
            throw new InventoryServiceError(
                "The inventory record was not found.",
                "INVENTORY_NOT_FOUND",
                404
            );
        }

        return {
            ...inventory,
            quantityAvailable:
                inventory.quantityOnHand - inventory.quantityReserved,
            isLowStock:
                inventory.quantityOnHand <= inventory.reorderLevel,
        };
    } catch (error) {
        throwPrismaError(error);
    }
}

export async function getVariantInventory(variantId: string) {
    try {
        const normalizedVariantId = normalizeUuid(
            variantId,
            "variantId"
        );

        const variant = await prisma.productVariant.findFirst({
            where: {
                id: normalizedVariantId,
                product: {
                    is: {
                        deletedAt: null,
                    },
                },
            },
            include: {
                product: {
                    select: {
                        id: true,
                        name: true,
                        slug: true,
                        status: true,
                    },
                },
            },
        });

        if (!variant) {
            throw new InventoryServiceError(
                "The product variant was not found.",
                "VARIANT_NOT_FOUND",
                404
            );
        }

        const records = await prisma.inventory.findMany({
            where: {
                variantId: normalizedVariantId,
            },
            include: {
                warehouses: true,
            },
            orderBy: {
                warehouses: {
                    name: "asc",
                },
            },
        });

        const inventory = records.map((record) => ({
            ...record,
            quantityAvailable:
                record.quantityOnHand - record.quantityReserved,
            isLowStock: record.quantityOnHand <= record.reorderLevel,
        }));

        return {
            variant,
            inventory,
            totals: {
                quantityOnHand: inventory.reduce(
                    (sum, item) => sum + item.quantityOnHand,
                    0
                ),
                quantityReserved: inventory.reduce(
                    (sum, item) => sum + item.quantityReserved,
                    0
                ),
                quantityAvailable: inventory.reduce(
                    (sum, item) => sum + item.quantityAvailable,
                    0
                ),
            },
        };
    } catch (error) {
        throwPrismaError(error);
    }
}

export async function updateReorderLevel(
    id: string,
    input: UpdateReorderLevelInput
) {
    try {
        const inventoryId = normalizeUuid(id, "inventoryId");
        const reorderLevel = normalizeNonNegativeInteger(
            input.reorderLevel,
            "reorderLevel"
        );

        const updated = await prisma.inventory.update({
            where: { id: inventoryId },
            data: { reorderLevel },
            include: {
                productVariants: true,
                warehouses: true,
            },
        });

        return {
            message: "Inventory reorder level updated successfully.",
            data: {
                ...updated,
                quantityAvailable:
                    updated.quantityOnHand - updated.quantityReserved,
                isLowStock:
                    updated.quantityOnHand <= updated.reorderLevel,
            },
        };
    } catch (error) {
        throwPrismaError(error);
    }
}

async function runInventoryTransaction<T>(
    operation: (tx: Prisma.TransactionClient) => Promise<T>
): Promise<T> {
    try {
        return await prisma.$transaction(operation, {
            isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        });
    } catch (error) {
        throwPrismaError(error);
    }
}

function normalizeAdjustmentDelta(value: unknown): number {
    if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value === 0 ||
        Math.abs(value) > 2_147_483_647
    ) {
        throw new InventoryServiceError(
            "quantityDelta must be a non-zero safe integer.",
            "INVALID_QUANTITY_DELTA",
            400
        );
    }

    return value;
}

export async function stockIn(input: InventoryOperationInput) {
    const variantId = normalizeUuid(input.variantId, "variantId");
    const warehouseId = normalizeUuid(input.warehouseId, "warehouseId");
    const quantity = normalizePositiveInteger(input.quantity, "quantity");
    const metadata = normalizeMovementMetadata(input);

    return runInventoryTransaction(async (tx) => {
        const result = await stockInInTransaction(tx, {
            variantId,
            warehouseId,
            quantity,
            ...metadata,
        });

        return {
            message: "Stock received successfully.",
            data: result,
        };
    });
}

export async function stockOut(input: InventoryOperationInput) {
    const variantId = normalizeUuid(input.variantId, "variantId");
    const warehouseId = normalizeUuid(input.warehouseId, "warehouseId");
    const quantity = normalizePositiveInteger(input.quantity, "quantity");
    const metadata = normalizeMovementMetadata(input);

    return runInventoryTransaction(async (tx) => {
        const result = await stockOutInTransaction(tx, {
            variantId,
            warehouseId,
            quantity,
            ...metadata,
        });

        return {
            message: "Stock dispatched successfully.",
            data: result,
        };
    });
}

export async function adjustInventory(input: InventoryAdjustmentInput) {
    const variantId = normalizeUuid(input.variantId, "variantId");
    const warehouseId = normalizeUuid(input.warehouseId, "warehouseId");
    const quantityDelta = normalizeAdjustmentDelta(input.quantityDelta);
    const metadata = normalizeMovementMetadata(input);

    return runInventoryTransaction(async (tx) => {
        const result = await adjustInventoryInTransaction(tx, {
            variantId,
            warehouseId,
            quantityDelta,
            ...metadata,
        });

        return {
            message: "Inventory adjusted successfully.",
            data: result,
        };
    });
}

export async function returnStock(input: InventoryOperationInput) {
    const variantId = normalizeUuid(input.variantId, "variantId");
    const warehouseId = normalizeUuid(input.warehouseId, "warehouseId");
    const quantity = normalizePositiveInteger(input.quantity, "quantity");
    const metadata = normalizeMovementMetadata({
        ...input,
        referenceType: input.referenceType ?? InventoryReferenceType.RETURN,
        referenceId: input.referenceId ?? randomUUID(),
    });

    return runInventoryTransaction(async (tx) => {
        const result = await returnStockInTransaction(tx, {
            variantId,
            warehouseId,
            quantity,
            ...metadata,
            referenceId: metadata.referenceId ?? randomUUID(),
        });

        return {
            message: "Returned stock recorded successfully.",
            data: result,
        };
    });
}

export async function reserveInventory(input: InventoryOperationInput) {
    const variantId = normalizeUuid(input.variantId, "variantId");
    const warehouseId = normalizeUuid(input.warehouseId, "warehouseId");
    const quantity = normalizePositiveInteger(input.quantity, "quantity");
    const metadata = normalizeMovementMetadata(input);

    return runInventoryTransaction(async (tx) => {
        const result = await reserveInventoryInTransaction(tx, {
            variantId,
            warehouseId,
            quantity,
            ...metadata,
        });

        return {
            message: "Inventory reserved successfully.",
            data: result,
        };
    });
}

export async function releaseInventory(input: InventoryOperationInput) {
    const variantId = normalizeUuid(input.variantId, "variantId");
    const warehouseId = normalizeUuid(input.warehouseId, "warehouseId");
    const quantity = normalizePositiveInteger(input.quantity, "quantity");
    const metadata = normalizeMovementMetadata(input);

    return runInventoryTransaction(async (tx) => {
        const result = await releaseInventoryInTransaction(tx, {
            variantId,
            warehouseId,
            quantity,
            ...metadata,
        });

        return {
            message: "Inventory reservation released successfully.",
            data: result,
        };
    });
}

export async function transferInventory(input: InventoryTransferInput) {
    const variantId = normalizeUuid(input.variantId, "variantId");
    const sourceWarehouseId = normalizeUuid(
        input.sourceWarehouseId,
        "sourceWarehouseId"
    );
    const destinationWarehouseId = normalizeUuid(
        input.destinationWarehouseId,
        "destinationWarehouseId"
    );
    const quantity = normalizePositiveInteger(input.quantity, "quantity");

    if (sourceWarehouseId === destinationWarehouseId) {
        throw new InventoryServiceError(
            "Source and destination warehouses must be different.",
            "INVALID_TRANSFER_WAREHOUSES",
            400
        );
    }

    const metadata = normalizeMovementMetadata({
        ...input,
        referenceType: InventoryReferenceType.TRANSFER,
        referenceId: input.referenceId ?? randomUUID(),
    });
    const transferReferenceId = metadata.referenceId!;

    return runInventoryTransaction(async (tx) => {
        const result = await transferInventoryInTransaction(tx, {
            variantId,
            sourceWarehouseId,
            destinationWarehouseId,
            quantity,
            ...metadata,
            referenceId: transferReferenceId,
        });

        return {
            message: "Inventory transferred successfully.",
            data: result,
        };
    });
}

export async function listInventoryMovements(
    query: InventoryMovementListQuery = {}
) {
    try {
        const { page, limit, skip } = normalizePagination(query);

        const variantId = normalizeOptionalUuid(
            query.variantId,
            "variantId"
        );
        const warehouseId = normalizeOptionalUuid(
            query.warehouseId,
            "warehouseId"
        );
        const referenceId = normalizeOptionalUuid(
            query.referenceId,
            "referenceId"
        );
        const orderId = normalizeOptionalUuid(query.orderId, "orderId");
        const createdBy = normalizeOptionalUuid(
            query.createdBy,
            "createdBy"
        );

        const referenceType = (() => {
            if (query.referenceType === undefined) return undefined;

            const value = normalizeText(query.referenceType, "referenceType", {
                required: true,
                maxLength: MAX_REFERENCE_TYPE_LENGTH,
            });

            if (
                !Object.values(InventoryReferenceType).includes(
                    value as InventoryReferenceType
                )
            ) {
                throw new InventoryServiceError(
                    "referenceType is invalid.",
                    "INVALID_REFERENCE_TYPE",
                    400
                );
            }

            return value as InventoryReferenceType;
        })();

        const from = normalizeDate(query.from, "from");
        const to = normalizeDate(query.to, "to");

        if (from && to && from > to) {
            throw new InventoryServiceError(
                "from must be earlier than or equal to to.",
                "INVALID_DATE_RANGE",
                400
            );
        }

        const where: Prisma.InventoryMovementWhereInput = {
            ...(variantId ? { variantId } : {}),
            ...(warehouseId ? { warehouseId } : {}),
            ...(query.movementType
                ? { movementType: query.movementType }
                : {}),
            ...(referenceType ? { referenceType } : {}),
            ...(referenceId ? { referenceId } : {}),
            ...(orderId ? { orderId } : {}),
            ...(createdBy ? { createdBy } : {}),
            ...(from || to
                ? {
                      createdAt: {
                          ...(from ? { gte: from } : {}),
                          ...(to ? { lte: to } : {}),
                      },
                  }
                : {}),
        };

        const [items, total] = await prisma.$transaction([
            prisma.inventoryMovement.findMany({
                where,
                include: {
                    productVariants: {
                        include: {
                            product: {
                                select: {
                                    id: true,
                                    name: true,
                                    slug: true,
                                },
                            },
                        },
                    },
                    warehouses: true,
                    adminUsers: {
                        select: {
                            id: true,
                            name: true,
                            email: true,
                        },
                    },
                },
                orderBy: [
                    { createdAt: "desc" },
                    { id: "desc" },
                ],
                skip,
                take: limit,
            }),
            prisma.inventoryMovement.count({ where }),
        ]);

        return {
            data: items,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit),
                hasNextPage: page * limit < total,
                hasPreviousPage: page > 1,
            },
        };
    } catch (error) {
        throwPrismaError(error);
    }
}

export async function getInventoryMovementById(id: string) {
    try {
        const movementId = normalizeUuid(id, "movementId");

        const movement = await prisma.inventoryMovement.findUnique({
            where: { id: movementId },
            include: {
                productVariants: {
                    include: {
                        product: true,
                    },
                },
                warehouses: true,
                adminUsers: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                    },
                },
            },
        });

        if (!movement) {
            throw new InventoryServiceError(
                "The inventory movement was not found.",
                "INVENTORY_MOVEMENT_NOT_FOUND",
                404
            );
        }

        return movement;
    } catch (error) {
        throwPrismaError(error);
    }
}
