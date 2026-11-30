import {
  OrderStatus,
  PaymentAttemptStatus,
  PaymentMethod,
  PaymentStatus,
} from "../../generated/prisma/client.js";

import { prisma } from "../config/prisma.js";

import {
  updateOrderStatusInTransaction,
} from "./order-status.service.js";

import {
  getPaymentAttemptByProviderAndAuthority,
} from "./payment-attempt.service.js";

import {
  getPaymentProviderByCode,
} from "./payment-provider.service.js";

import {
  updatePaymentStatusInTransaction,
} from "./payment-status.service.js";

import type {
  PaymentGateway,
} from "../payments/gateways/payment-gateway.interface.js";

import type {
  GatewayCallbackInput,
} from "../payments/gateways/payment-gateway.types.js";

import {
  PaymentGatewayRegistry,
  PaymentGatewayRegistryError,
} from "../payments/gateways/payment-gateway.registry.js";

// -----------------------------------------------------------------------------
// Errors
// -----------------------------------------------------------------------------

export class PaymentCallbackServiceError extends Error {
  constructor(
    public readonly code: string,
    public readonly statusCode: number,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "PaymentCallbackServiceError";
  }
}

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

export interface ProcessPaymentCallbackInput {
  providerCode: string;
  callback: GatewayCallbackInput;
}

export type ProcessPaymentCallbackResult =
  | {
      status: "NOT_SUCCESSFUL";
      callbackStatus: string;
    }
  | {
      status: "VERIFICATION_FAILED";
      attemptId: string;
      paymentId: string;
    }
  | {
      status: "ALREADY_PROCESSED";
      attemptId: string;
      paymentId: string;
      orderId: string;
      requiresManualReconciliation: boolean;
    }
  | {
      status: "SUCCEEDED";
      attemptId: string;
      paymentId: string;
      orderId: string;
      requiresManualReconciliation: boolean;
      duplicatePayment: boolean;
    };

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function normalizeRequiredText(
  value: string,
  fieldName: string,
): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new PaymentCallbackServiceError(
      `${fieldName.toUpperCase().replace(/\s+/g, "_")}_REQUIRED`,
      400,
      `${fieldName} is required.`,
    );
  }

  return value.trim();
}

function getGateway(
  registry: PaymentGatewayRegistry,
  providerCode: string,
): PaymentGateway {
  try {
    return registry.get(providerCode);
  } catch (error) {
    if (error instanceof PaymentGatewayRegistryError) {
      throw new PaymentCallbackServiceError(
        "PAYMENT_GATEWAY_NOT_REGISTERED",
        503,
        "No gateway implementation is registered for this payment provider.",
        { cause: error },
      );
    }

    throw error;
  }
}

function isTerminalOrderStatus(status: OrderStatus): boolean {
  return (
    status === OrderStatus.CANCELLED ||
    status === OrderStatus.REFUNDED
  );
}

function isRefundedPaymentStatus(status: PaymentStatus): boolean {
  return (
    status === PaymentStatus.PARTIALLY_REFUNDED ||
    status === PaymentStatus.REFUNDED
  );
}

// -----------------------------------------------------------------------------
// Process Payment Callback
// -----------------------------------------------------------------------------

/**
 * Processes a browser callback from an online payment gateway.
 *
 * A callback claiming success is never trusted by itself. The gateway's
 * server-to-server verification endpoint must confirm the transaction before
 * any payment, attempt, or order state is changed.
 *
 * Non-success callback statuses are intentionally non-mutating. A browser
 * callback can be forged, and the current gateway contract does not provide a
 * separate authenticated failure-verification operation.
 */
export async function processPaymentCallback(
  input: ProcessPaymentCallbackInput,
  registry: PaymentGatewayRegistry,
): Promise<ProcessPaymentCallbackResult> {
  if (!input || typeof input !== "object") {
    throw new PaymentCallbackServiceError(
      "INVALID_INPUT",
      400,
      "A valid payment callback payload is required.",
    );
  }

  const providerCode = normalizeRequiredText(
    input.providerCode,
    "Provider code",
  );

  if (!input.callback || typeof input.callback !== "object") {
    throw new PaymentCallbackServiceError(
      "INVALID_CALLBACK_INPUT",
      400,
      "A valid gateway callback is required.",
    );
  }

  // Resolve the provider from the route code. Inactive providers are still
  // allowed to process callbacks for attempts created before deactivation.
  const provider = await getPaymentProviderByCode(providerCode);
  const gateway = getGateway(registry, provider.code);

  let callbackData;

  try {
    callbackData = await gateway.parseCallback(input.callback);
  } catch (error) {
    throw new PaymentCallbackServiceError(
      "PAYMENT_CALLBACK_PARSE_FAILED",
      400,
      "The payment gateway callback could not be parsed.",
      { cause: error },
    );
  }

  // Failure/cancel/unknown browser redirects are not sufficient proof that
  // the provider rejected the transaction. Do not mutate payment state here.
  if (callbackData.status !== "SUCCESS") {
    return {
      status: "NOT_SUCCESSFUL",
      callbackStatus: callbackData.status,
    };
  }

  const authority = normalizeRequiredText(
    callbackData.authority ?? "",
    "Payment authority",
  );

  const attempt = await getPaymentAttemptByProviderAndAuthority(
    provider.id,
    authority,
  );

  if (!attempt) {
    throw new PaymentCallbackServiceError(
      "PAYMENT_ATTEMPT_NOT_FOUND",
      404,
      "No payment attempt matches this provider and authority.",
    );
  }

  if (attempt.payment.method !== PaymentMethod.ONLINE) {
    throw new PaymentCallbackServiceError(
      "ONLINE_PAYMENT_REQUIRED",
      409,
      "The matched payment is not an online payment.",
    );
  }

  if (attempt.amountRial <= 0n || attempt.amountRial !== attempt.payment.amountRial) {
    throw new PaymentCallbackServiceError(
      "PAYMENT_ATTEMPT_AMOUNT_MISMATCH",
      409,
      "The payment attempt amount does not match the payment amount.",
    );
  }

  // A previously verified success is idempotent. Do not call the provider
  // again or repeat order transitions for a duplicate browser redirect.
  if (attempt.status === PaymentAttemptStatus.SUCCEEDED) {
    return {
      status: "ALREADY_PROCESSED",
      attemptId: attempt.id,
      paymentId: attempt.paymentId,
      orderId: attempt.orderId,
      requiresManualReconciliation:
        attempt.payment.status !== PaymentStatus.SUCCEEDED ||
        isTerminalOrderStatus(attempt.payment.orders.status),
    };
  }

  const verifiableAttemptStatuses: readonly PaymentAttemptStatus[] = [
    PaymentAttemptStatus.INITIATED,
    PaymentAttemptStatus.FAILED,
    PaymentAttemptStatus.CANCELLED,
    PaymentAttemptStatus.EXPIRED,
  ];

  if (!verifiableAttemptStatuses.includes(attempt.status)) {
    throw new PaymentCallbackServiceError(
      "PAYMENT_ATTEMPT_NOT_VERIFIABLE",
      409,
      "The payment attempt is not in a state that can be verified.",
    );
  }

  let verification;

  try {
    verification = await gateway.verifyPayment({
      attemptId: attempt.id,
      authority,
      amountRial: attempt.amountRial,
    });
  } catch (error) {
    throw new PaymentCallbackServiceError(
      "PAYMENT_GATEWAY_VERIFICATION_FAILED",
      502,
      "The payment gateway could not verify the transaction.",
      { cause: error },
    );
  }

  if (!verification.success) {
    return {
      status: "VERIFICATION_FAILED",
      attemptId: attempt.id,
      paymentId: attempt.paymentId,
    };
  }

  const transactionId = verification.transactionId?.trim() || undefined;
  const referenceCode =
    verification.referenceCode?.trim() || transactionId;
  const cardLastFour =
    verification.cardLastFour && /^\d{4}$/.test(verification.cardLastFour)
      ? verification.cardLastFour
      : undefined;

  try {
    return await prisma.$transaction(async (tx) => {
      // Re-read all mutable records inside the transaction. The first lookup
      // above is only used to identify the attempt and perform remote verify.
      const currentAttempt = await tx.paymentAttempt.findUnique({
        where: {
          id: attempt.id,
        },
        include: {
          payment: {
            include: {
              orders: true,
            },
          },
        },
      });

      if (!currentAttempt) {
        throw new PaymentCallbackServiceError(
          "PAYMENT_ATTEMPT_NOT_FOUND",
          404,
          "The payment attempt no longer exists.",
        );
      }

      if (
        currentAttempt.providerId !== provider.id ||
        currentAttempt.authority !== authority
      ) {
        throw new PaymentCallbackServiceError(
          "PAYMENT_ATTEMPT_IDENTITY_MISMATCH",
          409,
          "The payment attempt no longer matches this provider callback.",
        );
      }

      if (currentAttempt.status === PaymentAttemptStatus.SUCCEEDED) {
        return {
          status: "ALREADY_PROCESSED",
          attemptId: currentAttempt.id,
          paymentId: currentAttempt.paymentId,
          orderId: currentAttempt.orderId,
          requiresManualReconciliation:
            currentAttempt.payment.status !== PaymentStatus.SUCCEEDED ||
            isTerminalOrderStatus(currentAttempt.payment.orders.status),
        };
      }

      if (!verifiableAttemptStatuses.includes(currentAttempt.status)) {
        throw new PaymentCallbackServiceError(
          "PAYMENT_ATTEMPT_STATUS_CONFLICT",
          409,
          "The payment attempt changed while the transaction was being verified.",
        );
      }

      const payment = currentAttempt.payment;
      const order = payment.orders;
      const now = new Date();

      if (
        payment.method !== PaymentMethod.ONLINE ||
        currentAttempt.amountRial <= 0n ||
        currentAttempt.amountRial !== payment.amountRial
      ) {
        throw new PaymentCallbackServiceError(
          "PAYMENT_ATTEMPT_AMOUNT_MISMATCH",
          409,
          "The verified payment no longer matches the stored payment amount or method.",
        );
      }

      // Record the provider-confirmed attempt before changing the payment.
      // All changes remain inside this transaction and roll back together.
      const attemptUpdate = await tx.paymentAttempt.updateMany({
        where: {
          id: currentAttempt.id,
          status: currentAttempt.status,
        },
        data: {
          status: PaymentAttemptStatus.SUCCEEDED,
          ...(transactionId ? { providerTransactionId: transactionId } : {}),
          completedAt: now,
          failureCode: null,
          failureMessage: null,
        },
      });

      if (attemptUpdate.count !== 1) {
        throw new PaymentCallbackServiceError(
          "PAYMENT_ATTEMPT_STATUS_CONFLICT",
          409,
          "The payment attempt was updated by another callback.",
        );
      }

      let duplicatePayment = false;
      let requiresManualReconciliation = false;
      const paymentWasRefunded = isRefundedPaymentStatus(payment.status);
      const paymentWasCancelled = payment.status === PaymentStatus.CANCELLED;

      if (payment.status === PaymentStatus.SUCCEEDED) {
        // A different attempt may already have collected this payment. Keep
        // this verified attempt for financial traceability, but flag review.
        duplicatePayment = true;
        requiresManualReconciliation = true;
      } else if (paymentWasCancelled) {
        // A verified late success must not be discarded just because the order
        // deadline worker already cancelled the payment. This is an explicit
        // reconciliation exception to the normal payment transition graph.
        const note = [
          payment.note?.trim(),
          "A late online payment success was verified after payment cancellation. Manual reconciliation is required.",
        ]
          .filter(Boolean)
          .join("\n");

        const paymentUpdate = await tx.payment.updateMany({
          where: {
            id: payment.id,
            status: PaymentStatus.CANCELLED,
          },
          data: {
            status: PaymentStatus.SUCCEEDED,
            paidAt: now,
            ...(referenceCode && !payment.referenceCode
              ? { referenceCode }
              : {}),
            ...(cardLastFour && !payment.cardLastFour
              ? { cardLastFour }
              : {}),
            note,
          },
        });

        if (paymentUpdate.count !== 1) {
          throw new PaymentCallbackServiceError(
            "PAYMENT_STATUS_CONFLICT",
            409,
            "The cancelled payment was changed by another operation.",
          );
        }

        requiresManualReconciliation = true;
      } else if (paymentWasRefunded) {
        // Do not overwrite a refund state. The attempt still records the
        // verified provider transaction so it can be reconciled manually.
        requiresManualReconciliation = true;
      } else {
        if (
          payment.status === PaymentStatus.PENDING ||
          payment.status === PaymentStatus.FAILED
        ) {
          await updatePaymentStatusInTransaction(tx, {
            paymentId: payment.id,
            nextStatus: PaymentStatus.PROCESSING,
            actor: { type: "SYSTEM" },
          });
        } else if (payment.status !== PaymentStatus.PROCESSING) {
          throw new PaymentCallbackServiceError(
            "PAYMENT_STATUS_NOT_VERIFIABLE",
            409,
            "The payment is not in a state that can accept a verified gateway success.",
          );
        }

        await updatePaymentStatusInTransaction(tx, {
          paymentId: payment.id,
          nextStatus: PaymentStatus.SUCCEEDED,
          actor: { type: "SYSTEM" },
        });
      }

      // Persist provider reference details only when they are not already set.
      if (
        !paymentWasRefunded &&
        payment.status !== PaymentStatus.CANCELLED &&
        (referenceCode || cardLastFour)
      ) {
        await tx.payment.updateMany({
          where: {
            id: payment.id,
            status: PaymentStatus.SUCCEEDED,
          },
          data: {
            ...(referenceCode && !payment.referenceCode
              ? { referenceCode }
              : {}),
            ...(cardLastFour && !payment.cardLastFour
              ? { cardLastFour }
              : {}),
          },
        });
      }

      // Payment success confirms a still-valid pending order. A success after
      // the order deadline or after cancellation never reactivates the order.
      if (order.status === OrderStatus.PENDING) {
        const deadlinePassed =
          order.paymentDeadlineAt !== null &&
          order.paymentDeadlineAt.getTime() <= now.getTime();

        if (deadlinePassed) {
          await updateOrderStatusInTransaction(tx, {
            orderId: order.id,
            newStatus: OrderStatus.CANCELLED,
            changedBy: null,
            note: "Online payment was verified after the order payment deadline. Manual reconciliation is required.",
          });
          requiresManualReconciliation = true;
        } else if (!paymentWasRefunded && !paymentWasCancelled) {
          await updateOrderStatusInTransaction(tx, {
            orderId: order.id,
            newStatus: OrderStatus.CONFIRMED,
            changedBy: null,
            note: "Order confirmed after successful online payment verification.",
          });
        } else {
          requiresManualReconciliation = true;
        }
      } else if (isTerminalOrderStatus(order.status)) {
        // Never silently reactivate a cancelled or refunded order.
        requiresManualReconciliation = true;
      }

      return {
        status: "SUCCEEDED",
        attemptId: currentAttempt.id,
        paymentId: payment.id,
        orderId: order.id,
        requiresManualReconciliation,
        duplicatePayment,
      };
    });
  } catch (error) {
    if (error instanceof PaymentCallbackServiceError) {
      throw error;
    }

    // A provider transaction ID is unique per provider. A collision means
    // the same transaction has already been attached to another attempt.
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "P2002"
    ) {
      throw new PaymentCallbackServiceError(
        "PAYMENT_GATEWAY_TRANSACTION_ALREADY_RECORDED",
        409,
        "This provider transaction has already been recorded.",
        { cause: error },
      );
    }

    throw error;
  }
}
