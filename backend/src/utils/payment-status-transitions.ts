
import { PaymentStatus } from "../../generated/prisma/client.js";

const PAYMENT_STATUS_TRANSITIONS: Record<
  PaymentStatus,
  readonly PaymentStatus[]
> = {
  [PaymentStatus.PENDING]: [
    PaymentStatus.PROCESSING,
    PaymentStatus.SUCCEEDED,
    PaymentStatus.FAILED,
    PaymentStatus.CANCELLED,
  ],

  [PaymentStatus.PROCESSING]: [
    PaymentStatus.SUCCEEDED,
    PaymentStatus.FAILED,
    PaymentStatus.CANCELLED,
  ],

  [PaymentStatus.SUCCEEDED]: [
    PaymentStatus.PARTIALLY_REFUNDED,
    PaymentStatus.REFUNDED,
  ],

  [PaymentStatus.FAILED]: [
    PaymentStatus.PROCESSING,
  ],

  [PaymentStatus.CANCELLED]: [],

  [PaymentStatus.PARTIALLY_REFUNDED]: [
    PaymentStatus.REFUNDED,
  ],

  [PaymentStatus.REFUNDED]: [],
};

/**
 * Checks whether a payment status transition is allowed.
 */
export function canTransitionPaymentStatus(
  currentStatus: PaymentStatus,
  nextStatus: PaymentStatus,
): boolean {
  return PAYMENT_STATUS_TRANSITIONS[currentStatus].includes(nextStatus);
}

/**
 * Returns all allowed next statuses for a given payment status.
 */
export function getAllowedPaymentStatusTransitions(
  currentStatus: PaymentStatus,
): readonly PaymentStatus[] {
  return PAYMENT_STATUS_TRANSITIONS[currentStatus];
}
