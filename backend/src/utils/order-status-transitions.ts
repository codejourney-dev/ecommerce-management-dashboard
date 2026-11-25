
import {
    FulfillmentType,
    OrderStatus,
} from "../../generated/prisma/client.js";

// Allowed Order Status Transitions

export const ORDER_STATUS_TRANSITIONS: Record<
    OrderStatus,
    readonly OrderStatus[]
> = {
    [OrderStatus.PENDING]: [
        OrderStatus.CONFIRMED,
        OrderStatus.CANCELLED,
    ],

    [OrderStatus.CONFIRMED]: [
        OrderStatus.PROCESSING,
        OrderStatus.CANCELLED,
    ],

    [OrderStatus.PROCESSING]: [
        OrderStatus.SHIPPED,
        OrderStatus.DELIVERED,
        OrderStatus.CANCELLED,
    ],

    [OrderStatus.SHIPPED]: [
        OrderStatus.DELIVERED,
    ],

    [OrderStatus.DELIVERED]: [
        OrderStatus.REFUNDED,
    ],

    [OrderStatus.CANCELLED]: [
        OrderStatus.REFUNDED,
    ],

    [OrderStatus.REFUNDED]: [],
};

// Check Whether an Order Status Transition Is Allowed

export function canTransitionOrderStatus(
    currentStatus: OrderStatus,
    nextStatus: OrderStatus,
    fulfillmentType: FulfillmentType
): boolean {
    const allowedTransitions =
        ORDER_STATUS_TRANSITIONS[currentStatus];

    if (!allowedTransitions.includes(nextStatus)) {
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
