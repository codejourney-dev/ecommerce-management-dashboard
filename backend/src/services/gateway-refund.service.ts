import {
  RefundMethod,
  RefundStatus,
} from "../../generated/prisma/client.js";

import { prisma } from "../config/prisma.js";
import {
  completeRefund,
  failRefund,
  getRefundById,
  markRefundProcessing,
  markRefundRequiresReview,
  recordGatewayRefundReference,
} from "./refund.service.js";
import {
  PaymentGatewayRegistry,
  PaymentGatewayRegistryError,
} from "../payments/gateways/payment-gateway.registry.js";
import type {
  GatewayRefundResponse,
  GatewayRefundStatusResponse,
} from "../payments/gateways/payment-gateway.types.js";

// -----------------------------------------------------------------------------
// Errors
// -----------------------------------------------------------------------------

export class GatewayRefundServiceError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly statusCode: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "GatewayRefundServiceError";
  }
}

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

export interface GatewayRefundActorInput {
  refundId: string;
  processedByAdminId?: string;
}

export type GatewayRefundOperationResult =
  | {
      status: "SUCCEEDED";
      refund: Awaited<ReturnType<typeof getRefundById>> | Awaited<ReturnType<typeof completeRefund>>;
      gatewayRefundId: string;
      message?: string;
    }
  | {
      status: "FAILED";
      refund: Awaited<ReturnType<typeof failRefund>>;
      message?: string;
    }
  | {
      status: "PROCESSING" | "REQUIRES_REVIEW";
      refund:
        | Awaited<ReturnType<typeof getRefundById>>
        | Awaited<ReturnType<typeof markRefundRequiresReview>>
        | Awaited<ReturnType<typeof recordGatewayRefundReference>>;
      message?: string;
    };

interface RefundGatewayContext {
  refund: Awaited<ReturnType<typeof getRefundById>>;
  paymentAttempt: {
    id: string;
    status: string;
    authority: string | null;
    providerTransactionId: string | null;
    paymentProvider: {
      code: string;
      supportsRefund: boolean;
    };
  };
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function normalizeRequiredText(value: string, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new GatewayRefundServiceError(
      `${field} is required.`,
      `${field.toUpperCase().replaceAll(" ", "_")}_REQUIRED`,
      400,
    );
  }

  return value.trim();
}

function getGateway(
  registry: PaymentGatewayRegistry,
  providerCode: string,
) {
  try {
    return registry.get(providerCode);
  } catch (error) {
    if (error instanceof PaymentGatewayRegistryError) {
      throw new GatewayRefundServiceError(
        "No gateway implementation is registered for this payment provider.",
        "PAYMENT_GATEWAY_NOT_REGISTERED",
        503,
        { cause: error },
      );
    }

    throw error;
  }
}

async function getRefundGatewayContext(
  refundId: string,
): Promise<RefundGatewayContext> {
  const refund = await getRefundById(refundId);

  if (refund.method !== RefundMethod.GATEWAY) {
    throw new GatewayRefundServiceError(
      "Only gateway refunds can be processed by this service.",
      "REFUND_METHOD_NOT_GATEWAY",
      409,
    );
  }

  if (!refund.paymentAttemptId) {
    throw new GatewayRefundServiceError(
      "Gateway refund is missing its payment attempt.",
      "REFUND_PAYMENT_ATTEMPT_REQUIRED",
      409,
    );
  }

  const paymentAttempt = await prisma.paymentAttempt.findUnique({
    where: { id: refund.paymentAttemptId },
    select: {
      id: true,
      paymentId: true,
      orderId: true,
      status: true,
      authority: true,
      providerTransactionId: true,
      paymentProvider: {
        select: {
          code: true,
          supportsRefund: true,
        },
      },
    },
  });

  if (!paymentAttempt) {
    throw new GatewayRefundServiceError(
      "The payment attempt associated with this refund was not found.",
      "REFUND_PAYMENT_ATTEMPT_NOT_FOUND",
      404,
    );
  }

  if (
    paymentAttempt.paymentId !== refund.paymentId ||
    paymentAttempt.orderId !== refund.orderId
  ) {
    throw new GatewayRefundServiceError(
      "The payment attempt does not belong to this refund's payment and order.",
      "REFUND_PAYMENT_ATTEMPT_MISMATCH",
      409,
    );
  }

  if (paymentAttempt.status !== "SUCCEEDED") {
    throw new GatewayRefundServiceError(
      "Only a successful payment attempt can be refunded through a gateway.",
      "PAYMENT_ATTEMPT_NOT_SUCCEEDED",
      409,
    );
  }

  if (!paymentAttempt.paymentProvider.supportsRefund) {
    throw new GatewayRefundServiceError(
      "The payment provider does not support refunds.",
      "PAYMENT_PROVIDER_REFUND_NOT_SUPPORTED",
      409,
    );
  }

  if (
    !paymentAttempt.authority?.trim() &&
    !paymentAttempt.providerTransactionId?.trim()
  ) {
    throw new GatewayRefundServiceError(
      "The payment attempt has no provider authority or transaction reference.",
      "PAYMENT_ATTEMPT_GATEWAY_REFERENCE_MISSING",
      409,
    );
  }

  return {
    refund,
    paymentAttempt: {
      id: paymentAttempt.id,
      status: paymentAttempt.status,
      authority: paymentAttempt.authority,
      providerTransactionId: paymentAttempt.providerTransactionId,
      paymentProvider: paymentAttempt.paymentProvider,
    },
  };
}

function buildGatewayRefundRequest(context: RefundGatewayContext) {
  return {
    refundId: context.refund.id,
    paymentAttemptId: context.paymentAttempt.id,
    authority: context.paymentAttempt.authority ?? undefined,
    transactionId:
      context.paymentAttempt.providerTransactionId ?? undefined,
    amountRial: context.refund.amountRial,
    // The same internal Refund ID is reused for every retry/reconciliation.
    idempotencyKey: context.refund.id,
    reason: context.refund.reason,
    metadata: {
      orderId: context.refund.orderId,
      paymentId: context.refund.paymentId,
    },
  };
}

function getResponseMessage(
  response: GatewayRefundResponse | GatewayRefundStatusResponse,
): string | undefined {
  const message = response.message?.trim();
  return message || undefined;
}

async function moveToReviewIfProcessing(
  input: GatewayRefundActorInput,
  message: string,
  failureCode: string,
) {
  const currentRefund = await getRefundById(input.refundId);

  // markRefundRequiresReview intentionally accepts PROCESSING only.
  // Reconciliation may already be running for a REQUIRES_REVIEW refund.
  if (currentRefund.status === RefundStatus.REQUIRES_REVIEW) {
    return currentRefund;
  }

  if (currentRefund.status !== RefundStatus.PROCESSING) {
    throw new GatewayRefundServiceError(
      "Refund status changed before the gateway result could be recorded.",
      "REFUND_STATUS_CONFLICT",
      409,
    );
  }

  return markRefundRequiresReview({
    refundId: input.refundId,
    processedByAdminId: input.processedByAdminId,
    failureCode,
    failureMessage: message,
  });
}

async function applyGatewayRefundResult(
  input: GatewayRefundActorInput,
  response: GatewayRefundResponse | GatewayRefundStatusResponse,
): Promise<GatewayRefundOperationResult> {
  const message = getResponseMessage(response);

  switch (response.status) {
    case "SUCCEEDED": {
      const gatewayRefundId = response.gatewayRefundId?.trim();

      // The internal completion contract requires a provider reference.
      // Without it, do not assume the success can be safely reconciled.
      if (!gatewayRefundId) {
        const refund = await moveToReviewIfProcessing(
          input,
          message ??
            "The gateway reported success but did not provide a refund reference.",
          "GATEWAY_REFUND_REFERENCE_MISSING",
        );

        return {
          status: "REQUIRES_REVIEW",
          refund,
          message:
            message ??
            "Gateway success was reported without a refund reference.",
        };
      }

      const refund = await completeRefund({
        refundId: input.refundId,
        processedByAdminId: input.processedByAdminId,
        gatewayRefundId,
      });

      return {
        status: "SUCCEEDED",
        refund,
        gatewayRefundId,
        message,
      };
    }

    case "FAILED": {
      const refund = await failRefund({
        refundId: input.refundId,
        processedByAdminId: input.processedByAdminId,
        failureCode: "GATEWAY_REFUND_FAILED",
        failureMessage: message ?? "The payment gateway rejected the refund.",
      });

      return {
        status: "FAILED",
        refund,
        message,
      };
    }

    case "PENDING": {
      // The provider accepted the request, but has not confirmed its outcome.
      // Persist its reference when supplied so later status queries can use it.
      // Preserve the existing state: PROCESSING or REQUIRES_REVIEW.
      const gatewayRefundId = response.gatewayRefundId?.trim();
      const refund = gatewayRefundId
        ? await recordGatewayRefundReference({
            refundId: input.refundId,
            processedByAdminId: input.processedByAdminId,
            gatewayRefundId,
          })
        : await getRefundById(input.refundId);

      return {
        status:
          refund.status === RefundStatus.REQUIRES_REVIEW
            ? "REQUIRES_REVIEW"
            : "PROCESSING",
        refund,
        message,
      };
    }

    case "UNKNOWN": {
      const refund = await moveToReviewIfProcessing(
        input,
        message ??
          "The gateway refund outcome is unknown and requires reconciliation.",
        "GATEWAY_REFUND_OUTCOME_UNKNOWN",
      );

      return {
        status: "REQUIRES_REVIEW",
        refund,
        message,
      };
    }
  }
}

// -----------------------------------------------------------------------------
// Initiate Gateway Refund
// -----------------------------------------------------------------------------

/**
 * Initiates a gateway refund for an existing internal Refund record.
 *
 * Important:
 * - Only PENDING GATEWAY refunds can be initiated.
 * - The refund UUID is the stable idempotency key.
 * - A transport error after calling the provider is treated as UNKNOWN,
 *   because the provider may have executed the refund despite a timeout.
 * - PENDING provider responses remain PROCESSING and keep the amount reserved.
 */
export async function initiateGatewayRefund(
  input: GatewayRefundActorInput,
  registry: PaymentGatewayRegistry,
): Promise<GatewayRefundOperationResult> {
  if (!input || typeof input !== "object") {
    throw new GatewayRefundServiceError(
      "A valid gateway refund input is required.",
      "INVALID_INPUT",
      400,
    );
  }

  const refundId = normalizeRequiredText(input.refundId, "Refund ID");
  const actorInput = {
    refundId,
    processedByAdminId: input.processedByAdminId,
  };

  const context = await getRefundGatewayContext(refundId);

  if (context.refund.status !== RefundStatus.PENDING) {
    throw new GatewayRefundServiceError(
      "Only pending refunds can be initiated. Use status reconciliation for an already processing refund.",
      "REFUND_NOT_PENDING",
      409,
    );
  }

  const gateway = getGateway(
    registry,
    context.paymentAttempt.paymentProvider.code,
  );

  if (!gateway.refund) {
    throw new GatewayRefundServiceError(
      "The registered gateway implementation does not implement refunds.",
      "GATEWAY_REFUND_METHOD_NOT_IMPLEMENTED",
      501,
    );
  }

  // Persist PROCESSING before the external call. A crash/timeout after this
  // point must be reconciled; it must never trigger an unguarded second refund.
  await markRefundProcessing(actorInput);

  let response: GatewayRefundResponse;

  try {
    response = await gateway.refund(buildGatewayRefundRequest(context));
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "The gateway refund request failed with an unknown transport error.";

    const refund = await moveToReviewIfProcessing(
      actorInput,
      message,
      "GATEWAY_REFUND_REQUEST_OUTCOME_UNKNOWN",
    );

    return {
      status: "REQUIRES_REVIEW",
      refund,
      message:
        "The gateway request outcome could not be confirmed. The refund amount remains reserved.",
    };
  }

  return applyGatewayRefundResult(actorInput, response);
}

// -----------------------------------------------------------------------------
// Reconcile Gateway Refund
// -----------------------------------------------------------------------------

/**
 * Queries the provider for the current state of an already initiated refund.
 *
 * This function never starts a new refund request. It is safe to use for
 * PROCESSING and REQUIRES_REVIEW refunds when the provider supports queries.
 */
export async function reconcileGatewayRefund(
  input: GatewayRefundActorInput,
  registry: PaymentGatewayRegistry,
): Promise<GatewayRefundOperationResult> {
  if (!input || typeof input !== "object") {
    throw new GatewayRefundServiceError(
      "A valid gateway refund input is required.",
      "INVALID_INPUT",
      400,
    );
  }

  const refundId = normalizeRequiredText(input.refundId, "Refund ID");
  const actorInput = {
    refundId,
    processedByAdminId: input.processedByAdminId,
  };

  const context = await getRefundGatewayContext(refundId);

  if (
    context.refund.status !== RefundStatus.PROCESSING &&
    context.refund.status !== RefundStatus.REQUIRES_REVIEW
  ) {
    throw new GatewayRefundServiceError(
      "Only processing or review-required refunds can be reconciled.",
      "REFUND_NOT_RECONCILABLE",
      409,
    );
  }

  const gateway = getGateway(
    registry,
    context.paymentAttempt.paymentProvider.code,
  );

  if (!gateway.getRefundStatus) {
    if (context.refund.status === RefundStatus.PROCESSING) {
      const refund = await moveToReviewIfProcessing(
        actorInput,
        "This gateway does not support refund-status queries. Manual reconciliation is required.",
        "GATEWAY_REFUND_STATUS_QUERY_NOT_SUPPORTED",
      );

      return {
        status: "REQUIRES_REVIEW",
        refund,
        message:
          "The gateway does not support refund-status queries. Manual reconciliation is required.",
      };
    }

    return {
      status: "REQUIRES_REVIEW",
      refund: context.refund,
      message:
        "The gateway does not support refund-status queries. Manual reconciliation is required.",
    };
  }

  let response: GatewayRefundStatusResponse;

  try {
    response = await gateway.getRefundStatus({
      refundId: context.refund.id,
      paymentAttemptId: context.paymentAttempt.id,
      gatewayRefundId: context.refund.gatewayRefundId ?? undefined,
      idempotencyKey: context.refund.id,
      authority: context.paymentAttempt.authority ?? undefined,
      transactionId:
        context.paymentAttempt.providerTransactionId ?? undefined,
    });
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "The gateway refund status query failed.";

    if (context.refund.status === RefundStatus.PROCESSING) {
      const refund = await moveToReviewIfProcessing(
        actorInput,
        message,
        "GATEWAY_REFUND_STATUS_QUERY_FAILED",
      );

      return {
        status: "REQUIRES_REVIEW",
        refund,
        message:
          "The refund status could not be retrieved. The amount remains reserved.",
      };
    }

    // It is already under review; leave its reservation and status unchanged.
    return {
      status: "REQUIRES_REVIEW",
      refund: context.refund,
      message:
        "The refund status could not be retrieved. The amount remains reserved.",
    };
  }

  return applyGatewayRefundResult(actorInput, response);
}
