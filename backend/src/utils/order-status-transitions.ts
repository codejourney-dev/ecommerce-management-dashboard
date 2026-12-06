import {
    FulfillmentType,
    OrderStatus,
} from "../../generated/prisma/client.js";

/**
 * Central order-state graph.
 * REQUIRES_REVIEW is used for verified late payments and other reconciliation
 * cases; it must not be treated as a successful fulfillment confirmation.
 */
export const ORDER_STATUS_TRANSITIONS: Record<
    OrderStatus,
    readonly OrderStatus[]
> = {
    [OrderStatus.PENDING]: [
        OrderStatus.CONFIRMED,
        OrderStatus.CANCELLED,
        OrderStatus.REQUIRES_REVIEW,
    ],

    [OrderStatus.CONFIRMED]: [
        OrderStatus.PROCESSING,
        OrderStatus.CANCELLED,
        OrderStatus.REQUIRES_REVIEW,
    ],

    [OrderStatus.PROCESSING]: [
        OrderStatus.SHIPPED,
        OrderStatus.DELIVERED,
        OrderStatus.CANCELLED,
        OrderStatus.REQUIRES_REVIEW,
    ],

    [OrderStatus.REQUIRES_REVIEW]: [
        OrderStatus.CONFIRMED,
        OrderStatus.CANCELLED,
        OrderStatus.REFUNDED,
    ],

    [OrderStatus.SHIPPED]: [
        OrderStatus.DELIVERED,
    ],

    [OrderStatus.DELIVERED]: [
        OrderStatus.REFUNDED,
    ],

    [OrderStatus.CANCELLED]: [
        OrderStatus.REFUNDED,
        OrderStatus.REQUIRES_REVIEW,
    ],

    [OrderStatus.REFUNDED]: [],
};

export function canTransitionOrderStatus(
    currentStatus: OrderStatus,
    nextStatus: OrderStatus,
    fulfillmentType: FulfillmentType,
): boolean {
    const allowedTransitions = ORDER_STATUS_TRANSITIONS[currentStatus];

    if (!allowedTransitions?.includes(nextStatus)) {
        return false;
    }

    // Shipping orders must be shipped before delivery.
    if (
        fulfillmentType === FulfillmentType.SHIP &&
        currentStatus === OrderStatus.PROCESSING &&
        nextStatus === OrderStatus.DELIVERED
    ) {
        return false;
    }

    // Pickup and in-store orders do not use the SHIPPED status.
    if (
        fulfillmentType !== FulfillmentType.SHIP &&
        nextStatus === OrderStatus.SHIPPED
    ) {
        return false;
    }

    return true;
}
