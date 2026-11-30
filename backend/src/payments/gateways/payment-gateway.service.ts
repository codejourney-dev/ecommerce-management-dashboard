
import { PaymentAttemptStatus } from "../../../generated/prisma/client.js";

import { prisma } from "../../config/prisma.js";

import {
  createPaymentAttempt,
} from "../../services/payment-attempt.service.js";

import {
  getPaymentProviderById,
} from "../../services/payment-provider.service.js";

import {
  PaymentGatewayRegistry,
  PaymentGatewayRegistryError,
} from "./payment-gateway.registry.js";

// -----------------------------------------------------------------------------
// Errors
// -----------------------------------------------------------------------------

export class PaymentGatewayServiceError extends Error {
  constructor(
    public readonly code: string,
    public readonly statusCode: number,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "PaymentGatewayServiceError";
  }
}

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

export interface StartOnlinePaymentInput {
  paymentId: string;
  providerId: string;
  idempotencyKey: string;

  /**
   * Must be supplied by trusted application configuration.
   * Never accept this URL directly from an untrusted client.
   */
  callbackUrl: string;

  description?: string;
  metadata?: Record<string, string>;
}

export interface StartOnlinePaymentResult {
  attemptId: string;
  authority: string;
  paymentUrl: string;
  expiresAt?: Date;
  provider: {
    id: string;
    name: string;
    code: string;
  };
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function normalizeRequiredText(
  value: string,
  fieldName: string,
): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new PaymentGatewayServiceError(
      `${fieldName.toUpperCase().replace(/\s+/g, "_")}_REQUIRED`,
      400,
      `${fieldName} is required.`,
    );
  }

  return value.trim();
}

function validateCallbackUrl(value: string): string {
  const callbackUrl = normalizeRequiredText(
    value,
    "Callback URL",
  );

  let parsedUrl: URL;

  try {
    parsedUrl = new URL(callbackUrl);
  } catch {
    throw new PaymentGatewayServiceError(
      "INVALID_CALLBACK_URL",
      400,
      "Callback URL must be a valid URL.",
    );
  }

  const isHttps = parsedUrl.protocol === "https:";
  const isLocalHttp =
    parsedUrl.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(
      parsedUrl.hostname,
    );

  if (!isHttps && !isLocalHttp) {
    throw new PaymentGatewayServiceError(
      "INVALID_CALLBACK_URL",
      400,
      "Callback URL must use HTTPS, except for localhost development.",
    );
  }

  return parsedUrl.toString();
}

function validateGatewayResponse(response: {
  authority: string;
  paymentUrl: string;
  expiresAt?: Date;
}): void {
  if (
    typeof response.authority !== "string" ||
    !response.authority.trim()
  ) {
    throw new Error("Gateway returned an invalid authority.");
  }

  if (
    typeof response.paymentUrl !== "string" ||
    !response.paymentUrl.trim()
  ) {
    throw new Error("Gateway returned an invalid payment URL.");
  }

  let paymentUrl: URL;

  try {
    paymentUrl = new URL(response.paymentUrl);
  } catch {
    throw new Error("Gateway returned an invalid payment URL.");
  }

  if (
    paymentUrl.protocol !== "https:" &&
    paymentUrl.protocol !== "http:"
  ) {
    throw new Error("Gateway returned an unsupported payment URL.");
  }

  if (
    response.expiresAt !== undefined &&
    (
      !(response.expiresAt instanceof Date) ||
      Number.isNaN(response.expiresAt.getTime())
    )
  ) {
    throw new Error("Gateway returned an invalid expiration date.");
  }
}

async function markAttemptAsFailed(
  attemptId: string,
  failureCode: string,
  failureMessage: string,
): Promise<void> {
  await prisma.paymentAttempt.updateMany({
    where: {
      id: attemptId,
      status: PaymentAttemptStatus.INITIATED,
    },
    data: {
      status: PaymentAttemptStatus.FAILED,
      failureCode,
      failureMessage,
      completedAt: new Date(),
    },
  });
}

function buildStartOnlinePaymentResult(
  attempt: {
    id: string;
    authority: string | null;
    paymentUrl: string | null;
    expiresAt: Date | null;
  },
  provider: {
    id: string;
    name: string;
    code: string;
  },
): StartOnlinePaymentResult {
  if (!attempt.authority || !attempt.paymentUrl) {
    throw new PaymentGatewayServiceError(
      "PAYMENT_ATTEMPT_RESPONSE_NOT_AVAILABLE",
      409,
      "The payment attempt has been started, but its gateway response is not available yet.",
    );
  }

  return {
    attemptId: attempt.id,
    authority: attempt.authority,
    paymentUrl: attempt.paymentUrl,
    ...(attempt.expiresAt
      ? { expiresAt: attempt.expiresAt }
      : {}),
    provider: {
      id: provider.id,
      name: provider.name,
      code: provider.code,
    },
  };
}

// -----------------------------------------------------------------------------
// Start Online Payment
// -----------------------------------------------------------------------------

export async function startOnlinePayment(
  input: StartOnlinePaymentInput,
  registry: PaymentGatewayRegistry,
): Promise<StartOnlinePaymentResult> {
  if (!input || typeof input !== "object") {
    throw new PaymentGatewayServiceError(
      "INVALID_INPUT",
      400,
      "A valid payment request is required.",
    );
  }

  const paymentId = normalizeRequiredText(
    input.paymentId,
    "Payment ID",
  );

  const providerId = normalizeRequiredText(
    input.providerId,
    "Provider ID",
  );

  const idempotencyKey = normalizeRequiredText(
    input.idempotencyKey,
    "Idempotency key",
  );

  const callbackUrl = validateCallbackUrl(input.callbackUrl);

  if (idempotencyKey.length > 100) {
    throw new PaymentGatewayServiceError(
      "IDEMPOTENCY_KEY_TOO_LONG",
      400,
      "Idempotency key cannot exceed 100 characters.",
    );
  }

  // Validate provider before creating an attempt.
  const provider = await getPaymentProviderById(providerId);

  if (!provider.isActive) {
    throw new PaymentGatewayServiceError(
      "PAYMENT_PROVIDER_INACTIVE",
      409,
      "Payment provider is inactive.",
    );
  }

  // Resolve the provider's gateway implementation.
  let gateway;

  try {
    gateway = registry.get(provider.code);
  } catch (error) {
    if (error instanceof PaymentGatewayRegistryError) {
      throw new PaymentGatewayServiceError(
        "PAYMENT_GATEWAY_NOT_REGISTERED",
        503,
        "No gateway implementation is registered for this provider.",
        { cause: error },
      );
    }

    throw error;
  }

  // Create or retrieve the idempotent payment attempt.
  const attempt = await createPaymentAttempt({
    paymentId,
    providerId,
    idempotencyKey,
  });

  // Recover an already initiated attempt when its gateway
  // response has been successfully persisted.
  if (attempt.status === PaymentAttemptStatus.INITIATED) {
    return buildStartOnlinePaymentResult(
      attempt,
      provider,
    );
  }

  // Only a new PENDING attempt can contact the gateway.
  if (attempt.status !== PaymentAttemptStatus.PENDING) {
    throw new PaymentGatewayServiceError(
      "PAYMENT_ATTEMPT_ALREADY_STARTED",
      409,
      "This payment attempt has already been started or processed.",
    );
  }

  // Retrieve the order number required by the gateway contract.
  const order = await prisma.order.findUnique({
    where: {
      id: attempt.orderId,
    },
    select: {
      orderNumber: true,
    },
  });

  if (!order) {
    throw new PaymentGatewayServiceError(
      "ORDER_NOT_FOUND",
      404,
      "The order associated with this payment was not found.",
    );
  }

  // Atomically claim the attempt before contacting the gateway.
  const initiatedAt = new Date();

  const claim = await prisma.paymentAttempt.updateMany({
    where: {
      id: attempt.id,
      status: PaymentAttemptStatus.PENDING,
    },
    data: {
      status: PaymentAttemptStatus.INITIATED,
      initiatedAt,
      failureCode: null,
      failureMessage: null,
    },
  });

  if (claim.count !== 1) {
    throw new PaymentGatewayServiceError(
      "PAYMENT_ATTEMPT_ALREADY_STARTED",
      409,
      "This payment attempt is already being processed.",
    );
  }

  let gatewayResponse;

  try {
    gatewayResponse = await gateway.createPayment({
      attemptId: attempt.id,
      orderId: attempt.orderId,
      orderNumber: order.orderNumber,
      amountRial: attempt.amountRial,
      callbackUrl,
      description: input.description,
      metadata: input.metadata,
    });

    validateGatewayResponse(gatewayResponse);
  } catch (error) {
    try {
      await markAttemptAsFailed(
        attempt.id,
        "GATEWAY_PAYMENT_REQUEST_FAILED",
        "The payment gateway could not create a payment request.",
      );
    } catch (updateError) {
      throw new PaymentGatewayServiceError(
        "PAYMENT_ATTEMPT_FAILURE_UPDATE_FAILED",
        500,
        "Gateway request failed and the attempt status could not be updated.",
        { cause: updateError },
      );
    }

    throw new PaymentGatewayServiceError(
      "GATEWAY_PAYMENT_REQUEST_FAILED",
      502,
      "The payment gateway could not create a payment request.",
      { cause: error },
    );
  }

  // Persist the complete gateway response atomically.
  // If persistence fails, keep the attempt INITIATED because
  // the gateway may already have created a valid payment session.
  try {
    const updateResult = await prisma.paymentAttempt.updateMany({
      where: {
        id: attempt.id,
        status: PaymentAttemptStatus.INITIATED,
      },
      data: {
        authority: gatewayResponse.authority.trim(),
        paymentUrl: gatewayResponse.paymentUrl.trim(),
        expiresAt: gatewayResponse.expiresAt ?? null,
      },
    });

    if (updateResult.count !== 1) {
      throw new Error(
        "Payment attempt state changed unexpectedly.",
      );
    }
  } catch (error) {
    throw new PaymentGatewayServiceError(
      "GATEWAY_RESPONSE_PERSISTENCE_FAILED",
      500,
      "The gateway created a payment request, but its response could not be saved.",
      { cause: error },
    );
  }

  return {
    attemptId: attempt.id,
    authority: gatewayResponse.authority.trim(),
    paymentUrl: gatewayResponse.paymentUrl.trim(),
    ...(gatewayResponse.expiresAt
      ? { expiresAt: gatewayResponse.expiresAt }
      : {}),
    provider: {
      id: provider.id,
      name: provider.name,
      code: provider.code,
    },
  };
}
