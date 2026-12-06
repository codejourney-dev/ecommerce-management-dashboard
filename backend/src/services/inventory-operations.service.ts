import { randomUUID } from "node:crypto";
import {
    InventoryReferenceType,
    MovementType,
    Prisma,
} from "../../generated/prisma/client.js";

type TransactionClient = Prisma.TransactionClient;

const MAX_DATABASE_INTEGER = 2_147_483_647;

export class InventoryServiceError extends Error {
    constructor(
        message: string,
        public readonly code: string,
        public readonly statusCode: number = 400
    ) {
        super(message);
        this.name = "InventoryServiceError";
    }
}

export interface InventoryMovementMetadata {
    referenceType: InventoryReferenceType;
    referenceId?: string;
    note: string;
    createdBy?: string;
    orderId?: string;
    operationKey?: string;
}

export interface InventoryTransactionInput extends InventoryMovementMetadata {
    variantId: string;
    warehouseId: string;
    quantity: number;
}

export interface InventoryAdjustmentTransactionInput
    extends InventoryMovementMetadata {
    variantId: string;
    warehouseId: string;
    quantityDelta: number;
}

export interface InventoryTransferTransactionInput
    extends Omit<InventoryMovementMetadata, "referenceType" | "referenceId"> {
    variantId: string;
    sourceWarehouseId: string;
    destinationWarehouseId: string;
    quantity: number;
    referenceId: string;
}

export interface ReserveInventoryOptions {
    /**
     * General/manual reservations keep their legacy movement record.
     * Order creation passes false: the order reservation is represented by
     * order allocation records and must not create a movement at this stage.
     */
    recordMovement?: boolean;
}

function ensureSafeQuantityResult(value: number, fieldName: string): void {
    if (
        !Number.isSafeInteger(value) ||
        value < 0 ||
        value > MAX_DATABASE_INTEGER
    ) {
        throw new InventoryServiceError(
            `${fieldName} would become invalid.`,
            "INVALID_INVENTORY_RESULT",
            409
        );
    }
}

function ensurePositiveQuantity(quantity: number): void {
    if (
        !Number.isSafeInteger(quantity) ||
        quantity <= 0 ||
        quantity > MAX_DATABASE_INTEGER
    ) {
        throw new InventoryServiceError(
            "quantity must be a positive safe integer.",
            "INVALID_QUANTITY",
            400
        );
    }
}

export async function assertVariantExists(
    tx: TransactionClient,
    variantId: string,
    requireActive = false
) {
    const variant = await tx.productVariant.findFirst({
        where: {
            id: variantId,
            product: {
                is: {
                    deletedAt: null,
                },
            },
        },
        select: {
            id: true,
            isActive: true,
            productId: true,
        },
    });

    if (!variant) {
        throw new InventoryServiceError(
            "The product variant was not found.",
            "VARIANT_NOT_FOUND",
            404
        );
    }

    if (requireActive && !variant.isActive) {
        throw new InventoryServiceError(
            "Inventory cannot be reserved or dispatched for an inactive variant.",
            "VARIANT_INACTIVE",
            409
        );
    }

    return variant;
}

export async function assertWarehouseExists(
    tx: TransactionClient,
    warehouseId: string,
    requireActive = true
) {
    const warehouse = await tx.warehouse.findUnique({
        where: { id: warehouseId },
        select: {
            id: true,
            isActive: true,
        },
    });

    if (!warehouse) {
        throw new InventoryServiceError(
            "The warehouse was not found.",
            "WAREHOUSE_NOT_FOUND",
            404
        );
    }

    if (requireActive && !warehouse.isActive) {
        throw new InventoryServiceError(
            "This warehouse is inactive and cannot receive new inventory operations.",
            "WAREHOUSE_INACTIVE",
            409
        );
    }

    return warehouse;
}

export async function getInventoryRecord(
    tx: TransactionClient,
    variantId: string,
    warehouseId: string
) {
    return tx.inventory.findUnique({
        where: {
            variantId_warehouseId: {
                variantId,
                warehouseId,
            },
        },
    });
}

export async function getOrCreateInventoryRecord(
    tx: TransactionClient,
    variantId: string,
    warehouseId: string
) {
    return tx.inventory.upsert({
        where: {
            variantId_warehouseId: {
                variantId,
                warehouseId,
            },
        },
        create: {
            variantId,
            warehouseId,
            quantityOnHand: 0,
            quantityReserved: 0,
            reorderLevel: 0,
        },
        update: {},
    });
}

export async function createInventoryMovement(
    tx: TransactionClient,
    input: {
        variantId: string;
        warehouseId: string;
        movementType: MovementType;
        quantityDelta: number;
    } & InventoryMovementMetadata
) {
    if (input.referenceType === InventoryReferenceType.ORDER) {
        if (!input.orderId || input.referenceId) {
            throw new InventoryServiceError(
                "ORDER movements require orderId and must not use referenceId.",
                "INVALID_MOVEMENT_REFERENCE",
                400
            );
        }
    } else if (input.orderId) {
        throw new InventoryServiceError(
            "Only ORDER movements may reference an order directly.",
            "INVALID_MOVEMENT_REFERENCE",
            400
        );
    } else if (
        input.referenceType !== InventoryReferenceType.MANUAL &&
        !input.referenceId
    ) {
        throw new InventoryServiceError(
            "This movement reference type requires referenceId.",
            "INVALID_MOVEMENT_REFERENCE",
            400
        );
    }

    if (
        input.operationKey !== undefined &&
        (input.operationKey.trim().length === 0 ||
            input.operationKey.length > 150)
    ) {
        throw new InventoryServiceError(
            "operationKey must contain between 1 and 150 characters.",
            "INVALID_OPERATION_KEY",
            400
        );
    }

    return tx.inventoryMovement.create({
        data: {
            variantId: input.variantId,
            warehouseId: input.warehouseId,
            movementType: input.movementType,
            quantityDelta: input.quantityDelta,
            referenceType: input.referenceType,
            referenceId: input.referenceId,
            operationKey: input.operationKey,
            orderId: input.orderId,
            note: input.note,
            createdBy: input.createdBy,
        },
    });
}

export function ensureAvailableStock(
    inventory: {
        quantityOnHand: number;
        quantityReserved: number;
    },
    quantity: number
): void {
    const available = inventory.quantityOnHand - inventory.quantityReserved;

    if (available < quantity) {
        throw new InventoryServiceError(
            `Insufficient available stock. Available: ${available}, requested: ${quantity}.`,
            "INSUFFICIENT_STOCK",
            409
        );
    }
}

function withAvailableQuantity<T extends {
    quantityOnHand: number;
    quantityReserved: number;
}>(inventory: T) {
    return {
        ...inventory,
        quantityAvailable: inventory.quantityOnHand - inventory.quantityReserved,
    };
}

async function updateInventoryWithGuard(
    tx: TransactionClient,
    input: {
        id: string;
        expectedQuantityOnHand?: number;
        expectedQuantityReserved?: number;
        quantityOnHandGte?: number;
        quantityReservedGte?: number;
    },
    data: Prisma.InventoryUpdateManyMutationInput
) {
    const result = await tx.inventory.updateMany({
        where: {
            id: input.id,
            AND: [
                ...(input.expectedQuantityOnHand !== undefined
                    ? [{ quantityOnHand: input.expectedQuantityOnHand }]
                    : []),
                ...(input.expectedQuantityReserved !== undefined
                    ? [{ quantityReserved: input.expectedQuantityReserved }]
                    : []),
                ...(input.quantityOnHandGte !== undefined
                    ? [{ quantityOnHand: { gte: input.quantityOnHandGte } }]
                    : []),
                ...(input.quantityReservedGte !== undefined
                    ? [{ quantityReserved: { gte: input.quantityReservedGte } }]
                    : []),
            ],
        },
        data,
    });

    if (result.count !== 1) {
        throw new InventoryServiceError(
            "The inventory changed while this operation was being processed. Please retry.",
            "INVENTORY_CONCURRENT_MODIFICATION",
            409
        );
    }

    return tx.inventory.findUniqueOrThrow({
        where: { id: input.id },
        include: {
            productVariants: true,
            warehouses: true,
        },
    });
}

export async function stockInInTransaction(
    tx: TransactionClient,
    input: InventoryTransactionInput
) {
    ensurePositiveQuantity(input.quantity);
    await assertVariantExists(tx, input.variantId, false);
    await assertWarehouseExists(tx, input.warehouseId, true);

    const inventory = await getOrCreateInventoryRecord(
        tx,
        input.variantId,
        input.warehouseId
    );

    ensureSafeQuantityResult(
        inventory.quantityOnHand + input.quantity,
        "quantityOnHand"
    );

    const updated = await updateInventoryWithGuard(
        tx,
        {
            id: inventory.id,
            expectedQuantityOnHand: inventory.quantityOnHand,
            expectedQuantityReserved: inventory.quantityReserved,
        },
        {
            quantityOnHand: { increment: input.quantity },
        }
    );

    const movement = await createInventoryMovement(tx, {
        ...input,
        movementType: MovementType.STOCKIN,
        quantityDelta: input.quantity,
    });

    return { inventory: withAvailableQuantity(updated), movement };
}

export async function stockOutInTransaction(
    tx: TransactionClient,
    input: InventoryTransactionInput
) {
    ensurePositiveQuantity(input.quantity);
    await assertVariantExists(tx, input.variantId, true);
    await assertWarehouseExists(tx, input.warehouseId, true);

    const inventory = await getInventoryRecord(
        tx,
        input.variantId,
        input.warehouseId
    );

    if (!inventory) {
        throw new InventoryServiceError(
            "No inventory record exists for this variant in the selected warehouse.",
            "INVENTORY_NOT_FOUND",
            404
        );
    }

    ensureAvailableStock(inventory, input.quantity);

    const updated = await updateInventoryWithGuard(
        tx,
        {
            id: inventory.id,
            expectedQuantityReserved: inventory.quantityReserved,
            quantityOnHandGte: inventory.quantityReserved + input.quantity,
        },
        {
            quantityOnHand: { decrement: input.quantity },
        }
    );

    const movement = await createInventoryMovement(tx, {
        ...input,
        movementType: MovementType.STOCKOUT,
        quantityDelta: -input.quantity,
    });

    return { inventory: withAvailableQuantity(updated), movement };
}

export async function adjustInventoryInTransaction(
    tx: TransactionClient,
    input: InventoryAdjustmentTransactionInput
) {
    if (
        !Number.isSafeInteger(input.quantityDelta) ||
        input.quantityDelta === 0 ||
        Math.abs(input.quantityDelta) > MAX_DATABASE_INTEGER
    ) {
        throw new InventoryServiceError(
            "quantityDelta must be a non-zero safe integer.",
            "INVALID_QUANTITY_DELTA",
            400
        );
    }

    await assertVariantExists(tx, input.variantId, false);
    await assertWarehouseExists(tx, input.warehouseId, true);

    const inventory = await getInventoryRecord(
        tx,
        input.variantId,
        input.warehouseId
    );

    if (!inventory) {
        throw new InventoryServiceError(
            "No inventory record exists for this variant in the selected warehouse.",
            "INVENTORY_NOT_FOUND",
            404
        );
    }

    const nextQuantity = inventory.quantityOnHand + input.quantityDelta;
    ensureSafeQuantityResult(nextQuantity, "quantityOnHand");

    if (nextQuantity < inventory.quantityReserved) {
        throw new InventoryServiceError(
            "The adjustment cannot reduce on-hand stock below the reserved quantity.",
            "ADJUSTMENT_BELOW_RESERVED_STOCK",
            409
        );
    }

    const updated = await updateInventoryWithGuard(
        tx,
        {
            id: inventory.id,
            expectedQuantityOnHand: inventory.quantityOnHand,
            expectedQuantityReserved: inventory.quantityReserved,
        },
        {
            quantityOnHand: { increment: input.quantityDelta },
        }
    );

    const movement = await createInventoryMovement(tx, {
        ...input,
        movementType: MovementType.ADJUSTMENT,
        quantityDelta: input.quantityDelta,
    });

    return { inventory: withAvailableQuantity(updated), movement };
}

export async function returnStockInTransaction(
    tx: TransactionClient,
    input: InventoryTransactionInput & { referenceId: string }
) {
    ensurePositiveQuantity(input.quantity);
    await assertVariantExists(tx, input.variantId, false);
    await assertWarehouseExists(tx, input.warehouseId, true);

    const inventory = await getOrCreateInventoryRecord(
        tx,
        input.variantId,
        input.warehouseId
    );

    ensureSafeQuantityResult(
        inventory.quantityOnHand + input.quantity,
        "quantityOnHand"
    );

    const updated = await updateInventoryWithGuard(
        tx,
        {
            id: inventory.id,
            expectedQuantityOnHand: inventory.quantityOnHand,
            expectedQuantityReserved: inventory.quantityReserved,
        },
        {
            quantityOnHand: { increment: input.quantity },
        }
    );

    const movement = await createInventoryMovement(tx, {
        ...input,
        movementType: MovementType.RETURN,
        quantityDelta: input.quantity,
    });

    return { inventory: withAvailableQuantity(updated), movement };
}

export async function reserveInventoryInTransaction(
    tx: TransactionClient,
    input: InventoryTransactionInput,
    options: ReserveInventoryOptions = {}
) {
    ensurePositiveQuantity(input.quantity);
    await assertVariantExists(tx, input.variantId, true);
    await assertWarehouseExists(tx, input.warehouseId, true);

    const inventory = await getInventoryRecord(
        tx,
        input.variantId,
        input.warehouseId
    );

    if (!inventory) {
        throw new InventoryServiceError(
            "No inventory record exists for this variant in the selected warehouse.",
            "INVENTORY_NOT_FOUND",
            404
        );
    }

    ensureAvailableStock(inventory, input.quantity);
    ensureSafeQuantityResult(
        inventory.quantityReserved + input.quantity,
        "quantityReserved"
    );

    const updated = await updateInventoryWithGuard(
        tx,
        {
            id: inventory.id,
            expectedQuantityReserved: inventory.quantityReserved,
            quantityOnHandGte: inventory.quantityReserved + input.quantity,
        },
        {
            quantityReserved: { increment: input.quantity },
        }
    );

    const movement = options.recordMovement === false
        ? null
        : await createInventoryMovement(tx, {
              ...input,
              movementType: MovementType.RESERVATION,
              quantityDelta: input.quantity,
          });

    return { inventory: withAvailableQuantity(updated), movement };
}

export async function releaseInventoryInTransaction(
    tx: TransactionClient,
    input: InventoryTransactionInput
) {
    ensurePositiveQuantity(input.quantity);
    await assertVariantExists(tx, input.variantId, false);
    await assertWarehouseExists(tx, input.warehouseId, false);

    const inventory = await getInventoryRecord(
        tx,
        input.variantId,
        input.warehouseId
    );

    if (!inventory) {
        throw new InventoryServiceError(
            "No inventory record exists for this variant in the selected warehouse.",
            "INVENTORY_NOT_FOUND",
            404
        );
    }

    if (inventory.quantityReserved < input.quantity) {
        throw new InventoryServiceError(
            "The release quantity exceeds the reserved quantity.",
            "INSUFFICIENT_RESERVED_STOCK",
            409
        );
    }

    const updated = await updateInventoryWithGuard(
        tx,
        {
            id: inventory.id,
            expectedQuantityReserved: inventory.quantityReserved,
            quantityReservedGte: input.quantity,
        },
        {
            quantityReserved: { decrement: input.quantity },
        }
    );

    const movement = await createInventoryMovement(tx, {
        ...input,
        movementType: MovementType.RESERVATION_RELEASE,
        quantityDelta: -input.quantity,
    });

    return { inventory: withAvailableQuantity(updated), movement };
}

/**
 * Confirms a previously reserved order quantity.
 *
 * The reserved and on-hand balances are both decremented exactly once.
 * Two audit movements are recorded: reservation confirmation and stock-out.
 * Use stable operation keys supplied by the caller so transaction retries
 * cannot create indistinguishable duplicate audit records.
 */
export async function confirmInventoryReservationInTransaction(
    tx: TransactionClient,
    input: InventoryTransactionInput & {
        orderId: string;
        operationKey: string;
    }
) {
    ensurePositiveQuantity(input.quantity);
    await assertVariantExists(tx, input.variantId, false);
    await assertWarehouseExists(tx, input.warehouseId, false);

    const inventory = await getInventoryRecord(
        tx,
        input.variantId,
        input.warehouseId
    );

    if (!inventory) {
        throw new InventoryServiceError(
            "No inventory record exists for this variant in the selected warehouse.",
            "INVENTORY_NOT_FOUND",
            404
        );
    }

    if (inventory.quantityReserved < input.quantity) {
        throw new InventoryServiceError(
            "The confirmation quantity exceeds the reserved quantity.",
            "INSUFFICIENT_RESERVED_STOCK",
            409
        );
    }

    if (inventory.quantityOnHand < input.quantity) {
        throw new InventoryServiceError(
            "On-hand stock is lower than the quantity being confirmed.",
            "INSUFFICIENT_ON_HAND_STOCK",
            409
        );
    }

    const updated = await updateInventoryWithGuard(
        tx,
        {
            id: inventory.id,
            expectedQuantityOnHand: inventory.quantityOnHand,
            expectedQuantityReserved: inventory.quantityReserved,
            quantityOnHandGte: input.quantity,
            quantityReservedGte: input.quantity,
        },
        {
            quantityReserved: { decrement: input.quantity },
            quantityOnHand: { decrement: input.quantity },
        }
    );

    const confirmationMovement = await createInventoryMovement(tx, {
        ...input,
        referenceType: InventoryReferenceType.ORDER,
        referenceId: undefined,
        movementType: MovementType.RESERVATION_CONFIRMATION,
        quantityDelta: -input.quantity,
        operationKey: `${input.operationKey}:reservation-confirmation`,
    });

    const stockOutMovement = await createInventoryMovement(tx, {
        ...input,
        referenceType: InventoryReferenceType.ORDER,
        referenceId: undefined,
        movementType: MovementType.STOCKOUT,
        quantityDelta: -input.quantity,
        operationKey: `${input.operationKey}:stockout`,
    });

    return {
        inventory: withAvailableQuantity(updated),
        movements: {
            reservationConfirmation: confirmationMovement,
            stockOut: stockOutMovement,
        },
    };
}

export async function transferInventoryInTransaction(
    tx: TransactionClient,
    input: InventoryTransferTransactionInput
) {
    ensurePositiveQuantity(input.quantity);

    if (input.sourceWarehouseId === input.destinationWarehouseId) {
        throw new InventoryServiceError(
            "Source and destination warehouses must be different.",
            "INVALID_TRANSFER_WAREHOUSES",
            400
        );
    }

    await assertVariantExists(tx, input.variantId, false);
    await assertWarehouseExists(tx, input.sourceWarehouseId, true);
    await assertWarehouseExists(tx, input.destinationWarehouseId, true);

    const sourceInventory = await getInventoryRecord(
        tx,
        input.variantId,
        input.sourceWarehouseId
    );

    if (!sourceInventory) {
        throw new InventoryServiceError(
            "No inventory record exists for this variant in the source warehouse.",
            "SOURCE_INVENTORY_NOT_FOUND",
            404
        );
    }

    ensureAvailableStock(sourceInventory, input.quantity);

    const destinationInventory = await getOrCreateInventoryRecord(
        tx,
        input.variantId,
        input.destinationWarehouseId
    );

    ensureSafeQuantityResult(
        destinationInventory.quantityOnHand + input.quantity,
        "quantityOnHand"
    );

    const updatedSource = await updateInventoryWithGuard(
        tx,
        {
            id: sourceInventory.id,
            expectedQuantityReserved: sourceInventory.quantityReserved,
            quantityOnHandGte:
                sourceInventory.quantityReserved + input.quantity,
        },
        {
            quantityOnHand: { decrement: input.quantity },
        }
    );

    const updatedDestination = await updateInventoryWithGuard(
        tx,
        {
            id: destinationInventory.id,
            expectedQuantityOnHand: destinationInventory.quantityOnHand,
            expectedQuantityReserved: destinationInventory.quantityReserved,
        },
        {
            quantityOnHand: { increment: input.quantity },
        }
    );

    const referenceId = input.referenceId || randomUUID();
    const sourceMovement = await createInventoryMovement(tx, {
        ...input,
        warehouseId: input.sourceWarehouseId,
        referenceType: InventoryReferenceType.TRANSFER,
        referenceId,
        movementType: MovementType.STOCKOUT,
        quantityDelta: -input.quantity,
        note: input.note || "Inventory transfer out.",
        operationKey: input.operationKey
            ? `${input.operationKey}:out`
            : undefined,
    });

    const destinationMovement = await createInventoryMovement(tx, {
        ...input,
        warehouseId: input.destinationWarehouseId,
        referenceType: InventoryReferenceType.TRANSFER,
        referenceId,
        movementType: MovementType.STOCKIN,
        quantityDelta: input.quantity,
        note: input.note || "Inventory transfer in.",
        operationKey: input.operationKey
            ? `${input.operationKey}:in`
            : undefined,
    });

    return {
        referenceId,
        source: {
            inventory: withAvailableQuantity(updatedSource),
            movement: sourceMovement,
        },
        destination: {
            inventory: withAvailableQuantity(updatedDestination),
            movement: destinationMovement,
        },
    };
}
