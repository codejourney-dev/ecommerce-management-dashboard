
import {
  PaymentAttemptStatus,
  PaymentMethod,
  PaymentStatus,
} from "../../generated/prisma/client.js";

import { prisma } from "../config/prisma.js";

// -----------------------------------------------------------------------------
// Errors
// -----------------------------------------------------------------------------

export class PaymentAttemptServiceError extends Error {
  constructor(
    public readonly code: string,
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "PaymentAttemptServiceError";
  }
}

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

export interface CreatePaymentAttemptInput {
  paymentId: string;
  providerId: string;
  idempotencyKey: string;
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "P2002"
  );
}

function validateExistingAttempt(
  attempt: {
    paymentId: string;
    providerId: string;
  },
  paymentId: string,
  providerId: string,
) {
  if (
    attempt.paymentId !== paymentId ||
    attempt.providerId !== providerId
  ) {
    throw new PaymentAttemptServiceError(
      "IDEMPOTENCY_KEY_CONFLICT",
      409,
      "This idempotency key has already been used for another payment attempt.",
    );
  }
}

// -----------------------------------------------------------------------------
// Create Payment Attempt
// -----------------------------------------------------------------------------

export async function createPaymentAttempt(
  input: CreatePaymentAttemptInput,
) {
  const paymentId = input.paymentId?.trim();
  const providerId = input.providerId?.trim();
  const idempotencyKey = input.idempotencyKey?.trim();

  if (!paymentId) {
    throw new PaymentAttemptServiceError(
      "PAYMENT_ID_REQUIRED",
      400,
      "Payment ID is required.",
    );
  }

  if (!providerId) {
    throw new PaymentAttemptServiceError(
      "PROVIDER_ID_REQUIRED",
      400,
      "Payment provider ID is required.",
    );
  }

  if (!idempotencyKey) {
    throw new PaymentAttemptServiceError(
      "IDEMPOTENCY_KEY_REQUIRED",
      400,
      "Idempotency key is required.",
    );
  }

  if (idempotencyKey.length > 100) {
    throw new PaymentAttemptServiceError(
      "IDEMPOTENCY_KEY_TOO_LONG",
      400,
      "Idempotency key cannot exceed 100 characters.",
    );
  }

  try {
    return await prisma.$transaction(async (tx) => {
      // Check whether this request has already been processed.
      const existingAttempt = await tx.paymentAttempt.findUnique({
        where: {
          idempotencyKey,
        },
        include: {
          paymentProvider: {
            select: {
              id: true,
              name: true,
              code: true,
            },
          },
        },
      });

      if (existingAttempt) {
        validateExistingAttempt(
          existingAttempt,
          paymentId,
          providerId,
        );

        return existingAttempt;
      }

      // Find the payment.
      const payment = await tx.payment.findUnique({
        where: {
          id: paymentId,
        },
        select: {
          id: true,
          orderId: true,
          method: true,
          amountRial: true,
          status: true,
        },
      });

      if (!payment) {
        throw new PaymentAttemptServiceError(
          "PAYMENT_NOT_FOUND",
          404,
          "Payment was not found.",
        );
      }

      if (payment.method !== PaymentMethod.ONLINE) {
        throw new PaymentAttemptServiceError(
          "ONLINE_PAYMENT_REQUIRED",
          400,
          "Payment attempts can only be created for online payments.",
        );
      }

      if (
        payment.status !== PaymentStatus.PENDING &&
        payment.status !== PaymentStatus.FAILED
      ) {
        throw new PaymentAttemptServiceError(
          "PAYMENT_NOT_PAYABLE",
          409,
          "Payment is not in a state that allows a new attempt.",
        );
      }

      if (payment.amountRial <= 0n) {
        throw new PaymentAttemptServiceError(
          "INVALID_PAYMENT_AMOUNT",
          400,
          "Payment amount must be greater than zero.",
        );
      }

      // Find and validate the payment provider.
      const provider = await tx.paymentProvider.findUnique({
        where: {
          id: providerId,
        },
        select: {
          id: true,
          isActive: true,
        },
      });

      if (!provider) {
        throw new PaymentAttemptServiceError(
          "PAYMENT_PROVIDER_NOT_FOUND",
          404,
          "Payment provider was not found.",
        );
      }

      if (!provider.isActive) {
        throw new PaymentAttemptServiceError(
          "PAYMENT_PROVIDER_INACTIVE",
          409,
          "Payment provider is inactive.",
        );
      }

      // Prevent multiple active attempts for the same payment.
      const activeAttempt = await tx.paymentAttempt.findFirst({
        where: {
          paymentId,
          status: {
            in: [
              PaymentAttemptStatus.PENDING,
              PaymentAttemptStatus.INITIATED,
            ],
          },
        },
        select: {
          id: true,
        },
      });

      if (activeAttempt) {
        throw new PaymentAttemptServiceError(
          "PAYMENT_ATTEMPT_IN_PROGRESS",
          409,
          "An active payment attempt already exists.",
        );
      }

      // Create the attempt using the payment's original amount.
      return tx.paymentAttempt.create({
        data: {
          paymentId: payment.id,
          orderId: payment.orderId,
          providerId: provider.id,
          amountRial: payment.amountRial,
          idempotencyKey,
        },
        include: {
          paymentProvider: {
            select: {
              id: true,
              name: true,
              code: true,
            },
          },
        },
      });
    }, {
      isolationLevel: "Serializable",
    });
  } catch (error) {
    if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "P2034"
    ) {
        throw new PaymentAttemptServiceError(
            "PAYMENT_ATTEMPT_CONCURRENCY_CONFLICT",
            409,
            "A concurrent operation prevented the payment attempt from being created. Please retry.",
        );
    }
    // Handle concurrent requests using the same unique idempotency key.
    if (isUniqueConstraintError(error)) {
      const existingAttempt = await prisma.paymentAttempt.findUnique({
        where: {
          idempotencyKey,
        },
        include: {
          paymentProvider: {
            select: {
              id: true,
              name: true,
              code: true,
            },
          },
        },
      });

      if (existingAttempt) {
        validateExistingAttempt(
          existingAttempt,
          paymentId,
          providerId,
        );

        return existingAttempt;
      }

      throw new PaymentAttemptServiceError(
        "PAYMENT_ATTEMPT_ALREADY_EXISTS",
        409,
        "A conflicting payment attempt already exists.",
      );
    }

    throw error;
  }
}

// -----------------------------------------------------------------------------
// Get Payment Attempt By ID
// -----------------------------------------------------------------------------

export async function getPaymentAttemptById(id: string) {
  const paymentAttemptId = id?.trim();

  if (!paymentAttemptId) {
    throw new PaymentAttemptServiceError(
      "PAYMENT_ATTEMPT_ID_REQUIRED",
      400,
      "Payment attempt ID is required.",
    );
  }

  const paymentAttempt = await prisma.paymentAttempt.findUnique({
    where: {
      id: paymentAttemptId,
    },
    include: {
      paymentProvider: {
        select: {
          id: true,
          name: true,
          code: true,
        },
      },
    },
  });

  if (!paymentAttempt) {
    throw new PaymentAttemptServiceError(
      "PAYMENT_ATTEMPT_NOT_FOUND",
      404,
      "Payment attempt was not found.",
    );
  }

  return paymentAttempt;
}

// -----------------------------------------------------------------------------
// Get Payment Attempt By Idempotency Key
// -----------------------------------------------------------------------------

export async function getPaymentAttemptByIdempotencyKey(
  key: string,
) {
  const idempotencyKey = key?.trim();

  if (!idempotencyKey) {
    throw new PaymentAttemptServiceError(
      "IDEMPOTENCY_KEY_REQUIRED",
      400,
      "Idempotency key is required.",
    );
  }

  const paymentAttempt = await prisma.paymentAttempt.findUnique({
    where: {
      idempotencyKey,
    },
    include: {
      paymentProvider: {
        select: {
          id: true,
          name: true,
          code: true,
        },
      },
    },
  });

  if (!paymentAttempt) {
    throw new PaymentAttemptServiceError(
      "PAYMENT_ATTEMPT_NOT_FOUND",
      404,
      "Payment attempt was not found.",
    );
  }

  return paymentAttempt;
}

// -----------------------------------------------------------------------------
// Get Payment Attempts By Payment ID
// -----------------------------------------------------------------------------

export async function getPaymentAttemptsByPaymentId(
  paymentId: string,
) {
  const normalizedPaymentId = paymentId?.trim();

  if (!normalizedPaymentId) {
    throw new PaymentAttemptServiceError(
      "PAYMENT_ID_REQUIRED",
      400,
      "Payment ID is required.",
    );
  }

  return prisma.paymentAttempt.findMany({
    where: {
      paymentId: normalizedPaymentId,
    },
    orderBy: {
      createdAt: "desc",
    },
    include: {
      paymentProvider: {
        select: {
          id: true,
          name: true,
          code: true,
        },
      },
    },
  });
}

// -----------------------------------------------------------------------------
// Get Payment Attempt By Provider ID And Authority
// -----------------------------------------------------------------------------

export async function getPaymentAttemptByProviderAndAuthority(
  providerId: string,
  authority: string,
) {
  const normalizedProviderId = providerId?.trim();
  const normalizedAuthority = authority?.trim();

  if (!normalizedProviderId) {
    throw new PaymentAttemptServiceError(
      "PROVIDER_ID_REQUIRED",
      400,
      "Payment provider ID is required.",
    );
  }

  if (!normalizedAuthority) {
    throw new PaymentAttemptServiceError(
      "PAYMENT_AUTHORITY_REQUIRED",
      400,
      "Payment authority is required.",
    );
  }

  return prisma.paymentAttempt.findFirst({
    where: {
      providerId: normalizedProviderId,
      authority: normalizedAuthority,
    },
    include: {
      paymentProvider: {
        select: {
          id: true,
          name: true,
          code: true,
        },
      },
      payment: {
        include: {
          orders: true,
        },
      },
    },
  });
}

