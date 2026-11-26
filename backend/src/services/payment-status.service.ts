
import {
  PaymentMethod,
  PaymentStatus,
} from "../../generated/prisma/client.js";

import {prisma} from "../config/prisma.js";

import { canTransitionPaymentStatus } from "../utils/payment-status-transitions.js";

export class PaymentStatusServiceError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = "PaymentStatusServiceError";
  }
}

export type PaymentStatusActor =
  | {
      type: "ADMIN";
      adminId: string;
    }
  | {
      type: "SYSTEM";
    };

export interface UpdatePaymentStatusInput {
  paymentId: string;
  nextStatus: PaymentStatus;
  actor: PaymentStatusActor;
}

const MANUAL_PAYMENT_METHODS: readonly PaymentMethod[] = [
  PaymentMethod.CASH,
  PaymentMethod.BANK_TRANSFER,
  PaymentMethod.POS,
];

function isManualPaymentMethod(method: PaymentMethod): boolean {
  return MANUAL_PAYMENT_METHODS.includes(method);
}

function validateActor(actor: PaymentStatusActor): void {
  if (!actor || !["ADMIN", "SYSTEM"].includes(actor.type)) {
    throw new PaymentStatusServiceError(
      "Invalid payment status actor.",
      "INVALID_ACTOR",
      400,
    );
  }

  if (
    actor.type === "ADMIN" &&
    (!actor.adminId || !actor.adminId.trim())
  ) {
    throw new PaymentStatusServiceError(
      "Admin ID is required.",
      "ADMIN_ID_REQUIRED",
      400,
    );
  }
}

/**
 * Updates the status of a payment.
 *
 * Uses a transaction and a conditional update to prevent
 * concurrent requests from overwriting each other's changes.
 */
export async function updatePaymentStatus(
  input: UpdatePaymentStatusInput,
) {
  const paymentId = input.paymentId?.trim();

  if (!paymentId) {
    throw new PaymentStatusServiceError(
      "Payment ID is required.",
      "PAYMENT_ID_REQUIRED",
      400,
    );
  }

  if (!Object.values(PaymentStatus).includes(input.nextStatus)) {
    throw new PaymentStatusServiceError(
      "Invalid payment status.",
      "INVALID_PAYMENT_STATUS",
      400,
    );
  }

  validateActor(input.actor);

  // Refund statuses must be managed by the Refund service.
  if (
    input.nextStatus === PaymentStatus.PARTIALLY_REFUNDED ||
    input.nextStatus === PaymentStatus.REFUNDED
  ) {
    throw new PaymentStatusServiceError(
      "Refund statuses must be managed through the refund service.",
      "REFUND_STATUS_REQUIRES_REFUND_SERVICE",
      400,
    );
  }

  return prisma.$transaction(async (tx) => {
    const payment = await tx.payment.findUnique({
      where: {
        id: paymentId,
      },
    });

    if (!payment) {
      throw new PaymentStatusServiceError(
        "Payment not found.",
        "PAYMENT_NOT_FOUND",
        404,
      );
    }

    const currentStatus = payment.status;
    const nextStatus = input.nextStatus;

    if (!canTransitionPaymentStatus(currentStatus, nextStatus)) {
      throw new PaymentStatusServiceError(
        `Payment cannot transition from ${currentStatus} to ${nextStatus}.`,
        "INVALID_PAYMENT_STATUS_TRANSITION",
        400,
      );
    }

    // Only online payments can enter PROCESSING.
    if (
      nextStatus === PaymentStatus.PROCESSING &&
      payment.method !== PaymentMethod.ONLINE
    ) {
      throw new PaymentStatusServiceError(
        "Only online payments can enter processing status.",
        "INVALID_PAYMENT_PROCESSING_METHOD",
        400,
      );
    }

    // A failed payment can only be retried if it is online.
    // if (
    //   currentStatus === PaymentStatus.FAILED &&
    //   nextStatus === PaymentStatus.PROCESSING &&
    //   payment.method !== PaymentMethod.ONLINE
    // ) {
    //   throw new PaymentStatusServiceError(
    //     "Only online payments can be retried.",
    //     "PAYMENT_RETRY_NOT_ALLOWED",
    //     400,
    //   );
    // }

    const isManualPayment = isManualPaymentMethod(payment.method);

    const isSuccessfulTransition =
      nextStatus === PaymentStatus.SUCCEEDED;

    if (isSuccessfulTransition) {
      if (isManualPayment) {
        if (
          currentStatus !== PaymentStatus.PENDING ||
          input.actor.type !== "ADMIN"
        ) {
          throw new PaymentStatusServiceError(
            "Manual payments must be confirmed by an admin while pending.",
            "MANUAL_PAYMENT_CONFIRMATION_REQUIRED",
            403,
          );
        }
      } else {
        if (
          currentStatus !== PaymentStatus.PROCESSING ||
          input.actor.type !== "SYSTEM"
        ) {
          throw new PaymentStatusServiceError(
            "Online payments can only be confirmed by the system after processing.",
            "ONLINE_PAYMENT_VERIFICATION_REQUIRED",
            403,
          );
        }
      }
    }

    const now = new Date();

    const updateData = {
      status: nextStatus,

      ...(isSuccessfulTransition && {
        paidAt: now,
      }),

      ...(isSuccessfulTransition &&
        isManualPayment &&
        input.actor.type === "ADMIN" && {
          confirmedByAdminId: input.actor.adminId,
          confirmedAt: now,
        }),
    };

    const updateResult = await tx.payment.updateMany({
      where: {
        id: paymentId,
        status: currentStatus,
      },
      data: updateData,
    });

    if (updateResult.count !== 1) {
      throw new PaymentStatusServiceError(
        "Payment status was changed by another operation. Please retry.",
        "PAYMENT_STATUS_CONFLICT",
        409,
      );
    }

    return tx.payment.findUnique({
      where: {
        id: paymentId,
      },
      include: {
        orders: {
          select: {
            orderNumber: true,
          },
        },
      },
    });
  });
}
