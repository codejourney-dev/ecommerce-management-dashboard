import {
  BankAccountStatus,
  PaymentAttemptStatus,
  PaymentStatus,
  Prisma,
  RefundMethod,
  RefundStatus,
} from "../../generated/prisma/client.js";

import { prisma } from "../config/prisma.js";

// -----------------------------------------------------------------------------
// Errors
// -----------------------------------------------------------------------------

export class RefundServiceError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = "RefundServiceError";
  }
}

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

export interface CreateRefundInput {
  paymentId: string;
  amountRial: bigint;
  reason: string;
  method: RefundMethod;
  paymentAttemptId?: string;
  returnRequestId?: string;
  bankAccountId?: string;
  createdByAdminId?: string;
}

export interface RefundListQuery {
  page?: number;
  limit?: number;
  search?: string;
  status?: RefundStatus;
  paymentId?: string;
  orderId?: string;
}

export interface RefundActorInput {
  refundId: string;
  processedByAdminId?: string;
}

export interface RecordGatewayRefundReferenceInput extends RefundActorInput {
  gatewayRefundId: string;
}

export interface CompleteRefundInput extends RefundActorInput {
  gatewayRefundId?: string;
  bankTransferReference?: string;

  /**
   * @deprecated Compatibility alias for existing callers.
   * New callers must use gatewayRefundId or bankTransferReference.
   */
  transactionId?: string;
}

export interface FailRefundInput extends RefundActorInput {
  failureCode?: string;
  failureMessage?: string;
}

export interface MarkRefundRequiresReviewInput extends RefundActorInput {
  failureCode?: string;
  failureMessage?: string;
}

const RESERVED_REFUND_STATUSES: readonly RefundStatus[] = [
  RefundStatus.PENDING,
  RefundStatus.PROCESSING,
  RefundStatus.SUCCEEDED,
  RefundStatus.REQUIRES_REVIEW,
];

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function normalizeRequiredText(
  value: string | undefined,
  field: string,
): string {
  const normalized = value?.trim();

  if (!normalized) {
    throw new RefundServiceError(
      `${field} is required.`,
      `${field.toUpperCase().replaceAll(" ", "_")}_REQUIRED`,
      400,
    );
  }

  return normalized;
}

function normalizeOptionalText(value?: string): string | undefined {
  const normalized = value?.trim();
  return normalized || undefined;
}

function isKnownRequestError(
  error: unknown,
  code: string,
): error is Prisma.PrismaClientKnownRequestError {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === code
  );
}

function validateRefundStatus(status: RefundStatus): void {
  if (!Object.values(RefundStatus).includes(status)) {
    throw new RefundServiceError(
      "Invalid refund status.",
      "INVALID_REFUND_STATUS",
      400,
    );
  }
}

function validatePagination(page: number, limit: number): void {
  if (!Number.isInteger(page) || page < 1) {
    throw new RefundServiceError(
      "Page must be a positive integer.",
      "INVALID_PAGE",
      400,
    );
  }

  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new RefundServiceError(
      "Limit must be between 1 and 100.",
      "INVALID_LIMIT",
      400,
    );
  }
}

/**
 * bankIbanSnapshot contains encrypted IBAN ciphertext. It must never be
 * returned by service methods or serialized by API controllers.
 */
function omitEncryptedBankSnapshot<
  T extends { bankIbanSnapshot: string | null },
>(refund: T) {
  const { bankIbanSnapshot, ...safeRefund } = refund;
  void bankIbanSnapshot;
  return safeRefund;
}

/**
 * Locks the payment row for the duration of the transaction.
 *
 * This serializes refund creation/processing for the same payment, so
 * concurrent requests cannot reserve more than the remaining refundable
 * amount.
 */
async function lockPayment(
  tx: Prisma.TransactionClient,
  paymentId: string,
): Promise<void> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id
    FROM payments
    WHERE id = ${paymentId}::uuid
    FOR UPDATE
  `;

  if (rows.length === 0) {
    throw new RefundServiceError(
      "Payment not found.",
      "PAYMENT_NOT_FOUND",
      404,
    );
  }
}

async function getReservedRefundAmount(
  tx: Prisma.TransactionClient,
  paymentId: string,
): Promise<bigint> {
  const aggregate = await tx.refund.aggregate({
    where: {
      paymentId,
      status: {
        in: [...RESERVED_REFUND_STATUSES],
      },
    },
    _sum: {
      amountRial: true,
    },
  });

  return aggregate._sum.amountRial ?? 0n;
}

async function getPaymentForRefund(
  tx: Prisma.TransactionClient,
  paymentId: string,
) {
  const payment = await tx.payment.findUnique({
    where: { id: paymentId },
    select: {
      id: true,
      orderId: true,
      amountRial: true,
      status: true,
      orders: {
        select: {
          customerId: true,
        },
      },
    },
  });

  if (!payment) {
    throw new RefundServiceError(
      "Payment not found.",
      "PAYMENT_NOT_FOUND",
      404,
    );
  }

  if (
    payment.status !== PaymentStatus.SUCCEEDED &&
    payment.status !== PaymentStatus.PARTIALLY_REFUNDED
  ) {
    throw new RefundServiceError(
      "Only successful payments can be refunded.",
      "PAYMENT_NOT_REFUNDABLE",
      409,
    );
  }

  if (payment.amountRial <= 0n) {
    throw new RefundServiceError(
      "Payment amount must be greater than zero.",
      "INVALID_PAYMENT_AMOUNT",
      400,
    );
  }

  return payment;
}

function mapConcurrencyError(error: unknown): never {
  if (isKnownRequestError(error, "P2034")) {
    throw new RefundServiceError(
      "A concurrent operation prevented the refund from being processed. Please retry.",
      "REFUND_CONCURRENCY_CONFLICT",
      409,
    );
  }

  throw error;
}

function validateReferenceLength(value: string, field: string): void {
  if (value.length > 150) {
    throw new RefundServiceError(
      `${field} cannot exceed 150 characters.`,
      "REFUND_REFERENCE_TOO_LONG",
      400,
    );
  }
}

function validateFailureDetails(
  failureCode: string | undefined,
  failureMessage: string | undefined,
): void {
  if (!failureCode && !failureMessage) {
    throw new RefundServiceError(
      "A failure code or failure message is required.",
      "REFUND_FAILURE_DETAILS_REQUIRED",
      400,
    );
  }

  if (failureCode && failureCode.length > 100) {
    throw new RefundServiceError(
      "Failure code cannot exceed 100 characters.",
      "REFUND_FAILURE_CODE_TOO_LONG",
      400,
    );
  }
}

// -----------------------------------------------------------------------------
// Create Refund
// -----------------------------------------------------------------------------

/**
 * Creates an internal refund record and reserves its amount.
 *
 * GATEWAY:
 * - Requires a successful PaymentAttempt.
 * - Requires the related provider to support refunds.
 *
 * BANK_TRANSFER:
 * - Requires a verified, non-deleted bank account owned by the order customer.
 * - Copies the account's already-encrypted IBAN ciphertext and account-holder
 *   name into immutable refund snapshots.
 *
 * This function does not initiate a gateway refund or execute a bank transfer.
 */
export async function createRefund(input: CreateRefundInput) {
  const paymentId = normalizeRequiredText(input.paymentId, "Payment ID");
  const reason = normalizeRequiredText(input.reason, "Reason");
  const paymentAttemptId = normalizeOptionalText(input.paymentAttemptId);
  const returnRequestId = normalizeOptionalText(input.returnRequestId);
  const bankAccountId = normalizeOptionalText(input.bankAccountId);
  const createdByAdminId = normalizeOptionalText(input.createdByAdminId);

  if (!Object.values(RefundMethod).includes(input.method)) {
    throw new RefundServiceError(
      "A valid refund method is required.",
      "INVALID_REFUND_METHOD",
      400,
    );
  }

  if (typeof input.amountRial !== "bigint" || input.amountRial <= 0n) {
    throw new RefundServiceError(
      "Refund amount must be a positive integer amount in Rial.",
      "INVALID_REFUND_AMOUNT",
      400,
    );
  }

  if (input.method === RefundMethod.GATEWAY) {
    if (!paymentAttemptId) {
      throw new RefundServiceError(
        "A successful payment attempt is required for gateway refunds.",
        "PAYMENT_ATTEMPT_REQUIRED_FOR_GATEWAY_REFUND",
        400,
      );
    }

    if (bankAccountId) {
      throw new RefundServiceError(
        "A bank account cannot be specified for a gateway refund.",
        "BANK_ACCOUNT_NOT_ALLOWED_FOR_GATEWAY_REFUND",
        400,
      );
    }
  }

  if (input.method === RefundMethod.BANK_TRANSFER && !bankAccountId) {
    throw new RefundServiceError(
      "A verified customer bank account is required for bank-transfer refunds.",
      "BANK_ACCOUNT_REQUIRED_FOR_BANK_TRANSFER",
      400,
    );
  }

  try {
    return await prisma.$transaction(
      async (tx) => {
        await lockPayment(tx, paymentId);

        const payment = await getPaymentForRefund(tx, paymentId);

        if (paymentAttemptId) {
          const attempt = await tx.paymentAttempt.findUnique({
            where: { id: paymentAttemptId },
            select: {
              id: true,
              paymentId: true,
              orderId: true,
              status: true,
              paymentProvider: {
                select: {
                  id: true,
                  supportsRefund: true,
                },
              },
            },
          });

          if (!attempt) {
            throw new RefundServiceError(
              "Payment attempt not found.",
              "PAYMENT_ATTEMPT_NOT_FOUND",
              404,
            );
          }

          if (
            attempt.paymentId !== payment.id ||
            attempt.orderId !== payment.orderId
          ) {
            throw new RefundServiceError(
              "Payment attempt does not belong to this payment.",
              "PAYMENT_ATTEMPT_PAYMENT_MISMATCH",
              409,
            );
          }

          if (attempt.status !== PaymentAttemptStatus.SUCCEEDED) {
            throw new RefundServiceError(
              "Only a successful payment attempt can be associated with a refund.",
              "PAYMENT_ATTEMPT_NOT_SUCCEEDED",
              409,
            );
          }

          if (
            input.method === RefundMethod.GATEWAY &&
            !attempt.paymentProvider.supportsRefund
          ) {
            throw new RefundServiceError(
              "The payment provider does not support refunds.",
              "PAYMENT_PROVIDER_REFUND_NOT_SUPPORTED",
              409,
            );
          }
        }

        if (returnRequestId) {
          const returnRequest = await tx.returnRequest.findUnique({
            where: { id: returnRequestId },
            select: {
              id: true,
              orderId: true,
              customerId: true,
            },
          });

          if (!returnRequest) {
            throw new RefundServiceError(
              "Return request not found.",
              "RETURN_REQUEST_NOT_FOUND",
              404,
            );
          }

          if (
            returnRequest.orderId !== payment.orderId ||
            returnRequest.customerId !== payment.orders.customerId
          ) {
            throw new RefundServiceError(
              "Return request does not belong to this payment's customer and order.",
              "RETURN_REQUEST_ORDER_MISMATCH",
              409,
            );
          }
        }

        let bankSnapshot:
          | {
              id: string;
              encryptedIban: string;
              accountHolder: string;
            }
          | undefined;

        if (input.method === RefundMethod.BANK_TRANSFER && bankAccountId) {
          const bankAccount = await tx.customerBankAccount.findUnique({
            where: { id: bankAccountId },
            select: {
              id: true,
              customerId: true,
              accountHolder: true,
              ibanEncrypted: true,
              status: true,
              deletedAt: true,
            },
          });

          if (!bankAccount || bankAccount.deletedAt) {
            throw new RefundServiceError(
              "Bank account not found.",
              "BANK_ACCOUNT_NOT_FOUND",
              404,
            );
          }

          if (bankAccount.customerId !== payment.orders.customerId) {
            throw new RefundServiceError(
              "Bank account does not belong to the customer who placed this order.",
              "BANK_ACCOUNT_CUSTOMER_MISMATCH",
              409,
            );
          }

          if (bankAccount.status !== BankAccountStatus.VERIFIED) {
            throw new RefundServiceError(
              "Only verified bank accounts can receive refunds.",
              "BANK_ACCOUNT_NOT_VERIFIED",
              409,
            );
          }

          bankSnapshot = {
            id: bankAccount.id,
            // Copy ciphertext, never decrypt or expose the IBAN in this service.
            encryptedIban: bankAccount.ibanEncrypted,
            accountHolder: bankAccount.accountHolder,
          };
        }

        const reservedAmount = await getReservedRefundAmount(tx, payment.id);
        const refundableAmount = payment.amountRial - reservedAmount;

        if (input.amountRial > refundableAmount) {
          throw new RefundServiceError(
            "Refund amount exceeds the remaining refundable amount.",
            "REFUND_AMOUNT_EXCEEDS_REMAINING_BALANCE",
            409,
          );
        }

        const refund = await tx.refund.create({
          data: {
            paymentId: payment.id,
            orderId: payment.orderId,
            amountRial: input.amountRial,
            reason,
            method: input.method,
            ...(paymentAttemptId && { paymentAttemptId }),
            ...(returnRequestId && { returnRequestId }),
            ...(createdByAdminId && { createdByAdminId }),
            ...(bankSnapshot && {
              bankAccountId: bankSnapshot.id,
              bankIbanSnapshot: bankSnapshot.encryptedIban,
              bankAccountHolderSnapshot: bankSnapshot.accountHolder,
            }),
            status: RefundStatus.PENDING,
          },
        });

        return omitEncryptedBankSnapshot(refund);
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      },
    );
  } catch (error) {
    if (error instanceof RefundServiceError) {
      throw error;
    }

    mapConcurrencyError(error);
  }
}

// -----------------------------------------------------------------------------
// Get Refund By ID
// -----------------------------------------------------------------------------

export async function getRefundById(id: string) {
  const refundId = normalizeRequiredText(id, "Refund ID");

  const refund = await prisma.refund.findUnique({
    where: { id: refundId },
    include: {
      payment: {
        select: {
          id: true,
          orderId: true,
          amountRial: true,
          status: true,
          method: true,
        },
      },
      paymentAttempt: {
        select: {
          id: true,
          providerId: true,
          authority: true,
          providerTransactionId: true,
          status: true,
        },
      },
      returnRequest: {
        select: {
          id: true,
          returnNumber: true,
          status: true,
        },
      },
      bankAccount: {
        select: {
          id: true,
          bankName: true,
          accountHolder: true,
          lastFour: true,
          status: true,
        },
      },
    },
  });

  if (!refund) {
    throw new RefundServiceError(
      "Refund not found.",
      "REFUND_NOT_FOUND",
      404,
    );
  }

  return omitEncryptedBankSnapshot(refund);
}

// -----------------------------------------------------------------------------
// Get Refunds
// -----------------------------------------------------------------------------

export async function getRefunds(query: RefundListQuery = {}) {
  const page = query.page ?? 1;
  const limit = query.limit ?? 25;

  validatePagination(page, limit);

  if (query.status !== undefined) {
    validateRefundStatus(query.status);
  }

  const paymentId = normalizeOptionalText(query.paymentId);
  const orderId = normalizeOptionalText(query.orderId);
  const search = normalizeOptionalText(query.search);

  const where: Prisma.RefundWhereInput = {
    ...(query.status !== undefined && { status: query.status }),
    ...(paymentId && { paymentId }),
    ...(orderId && { orderId }),
    ...(search && {
      OR: [
        {
          reason: {
            contains: search,
            mode: "insensitive",
          },
        },
        {
          transactionId: {
            contains: search,
            mode: "insensitive",
          },
        },
        {
          gatewayRefundId: {
            contains: search,
            mode: "insensitive",
          },
        },
        {
          bankTransferReference: {
            contains: search,
            mode: "insensitive",
          },
        },
        {
          failureCode: {
            contains: search,
            mode: "insensitive",
          },
        },
      ],
    }),
  };

  const skip = (page - 1) * limit;

  const [refunds, total] = await prisma.$transaction([
    prisma.refund.findMany({
      where,
      skip,
      take: limit,
      orderBy: {
        createdAt: "desc",
      },
      include: {
        payment: {
          select: {
            id: true,
            orderId: true,
            amountRial: true,
            status: true,
          },
        },
        bankAccount: {
          select: {
            id: true,
            bankName: true,
            accountHolder: true,
            lastFour: true,
            status: true,
          },
        },
      },
    }),
    prisma.refund.count({ where }),
  ]);

  return {
    refunds: refunds.map(omitEncryptedBankSnapshot),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
}

// -----------------------------------------------------------------------------
// Get Refundable Amount
// -----------------------------------------------------------------------------

/**
 * Informational read only. createRefund() repeats the calculation while
 * holding a payment-row lock, so this result must not be used as the sole
 * validation before creating a refund.
 */
export async function getRefundableAmount(paymentId: string) {
  const normalizedPaymentId = normalizeRequiredText(paymentId, "Payment ID");

  const payment = await prisma.payment.findUnique({
    where: { id: normalizedPaymentId },
    select: {
      id: true,
      amountRial: true,
      status: true,
    },
  });

  if (!payment) {
    throw new RefundServiceError(
      "Payment not found.",
      "PAYMENT_NOT_FOUND",
      404,
    );
  }

  if (
    payment.status !== PaymentStatus.SUCCEEDED &&
    payment.status !== PaymentStatus.PARTIALLY_REFUNDED
  ) {
    throw new RefundServiceError(
      "Only successful payments can be refunded.",
      "PAYMENT_NOT_REFUNDABLE",
      409,
    );
  }

  const aggregate = await prisma.refund.aggregate({
    where: {
      paymentId: payment.id,
      status: {
        in: [...RESERVED_REFUND_STATUSES],
      },
    },
    _sum: {
      amountRial: true,
    },
  });

  const reservedAmountRial = aggregate._sum.amountRial ?? 0n;

  return {
    paymentId: payment.id,
    paidAmountRial: payment.amountRial,
    reservedAmountRial,
    refundableAmountRial:
      payment.amountRial > reservedAmountRial
        ? payment.amountRial - reservedAmountRial
        : 0n,
  };
}

// -----------------------------------------------------------------------------
// Mark Refund As Processing
// -----------------------------------------------------------------------------

/**
 * Moves a pending refund into execution.
 *
 * For GATEWAY this means the gateway refund request is about to be initiated.
 * For BANK_TRANSFER this means the admin/manual transfer process is starting.
 */
export async function markRefundProcessing(input: RefundActorInput) {
  const refundId = normalizeRequiredText(input.refundId, "Refund ID");
  const processedByAdminId = normalizeOptionalText(input.processedByAdminId);

  try {
    return await prisma.$transaction(
      async (tx) => {
        const currentRefund = await tx.refund.findUnique({
          where: { id: refundId },
          select: {
            id: true,
            paymentId: true,
            status: true,
          },
        });

        if (!currentRefund) {
          throw new RefundServiceError(
            "Refund not found.",
            "REFUND_NOT_FOUND",
            404,
          );
        }

        await lockPayment(tx, currentRefund.paymentId);

        if (currentRefund.status !== RefundStatus.PENDING) {
          throw new RefundServiceError(
            "Only pending refunds can be moved to processing.",
            "REFUND_NOT_PENDING",
            409,
          );
        }

        const result = await tx.refund.updateMany({
          where: {
            id: refundId,
            status: RefundStatus.PENDING,
          },
          data: {
            status: RefundStatus.PROCESSING,
            initiatedAt: new Date(),
            failureCode: null,
            failureMessage: null,
            ...(processedByAdminId && { processedByAdminId }),
          },
        });

        if (result.count !== 1) {
          throw new RefundServiceError(
            "Refund status was changed by another operation. Please retry.",
            "REFUND_STATUS_CONFLICT",
            409,
          );
        }

        const updated = await tx.refund.findUniqueOrThrow({
          where: { id: refundId },
        });

        return omitEncryptedBankSnapshot(updated);
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      },
    );
  } catch (error) {
    if (error instanceof RefundServiceError) {
      throw error;
    }

    mapConcurrencyError(error);
  }
}

// -----------------------------------------------------------------------------
// Record Gateway Refund Reference
// -----------------------------------------------------------------------------

/**
 * Persists a provider refund reference while the external operation is still
 * pending. This does not change the refund status or release its reservation.
 *
 * Repeating the same reference is idempotent. A different reference for the
 * same internal refund is treated as a conflict and requires reconciliation.
 */
export async function recordGatewayRefundReference(
  input: RecordGatewayRefundReferenceInput,
) {
  const refundId = normalizeRequiredText(input.refundId, "Refund ID");
  const gatewayRefundId = normalizeRequiredText(
    input.gatewayRefundId,
    "Gateway refund ID",
  );
  const processedByAdminId = normalizeOptionalText(input.processedByAdminId);

  validateReferenceLength(gatewayRefundId, "Gateway refund ID");

  try {
    return await prisma.$transaction(
      async (tx) => {
        const initialRefund = await tx.refund.findUnique({
          where: { id: refundId },
          select: {
            id: true,
            paymentId: true,
          },
        });

        if (!initialRefund) {
          throw new RefundServiceError(
            "Refund not found.",
            "REFUND_NOT_FOUND",
            404,
          );
        }

        await lockPayment(tx, initialRefund.paymentId);

        const currentRefund = await tx.refund.findUnique({
          where: { id: refundId },
          select: {
            id: true,
            method: true,
            status: true,
            gatewayRefundId: true,
          },
        });

        if (!currentRefund) {
          throw new RefundServiceError(
            "Refund not found.",
            "REFUND_NOT_FOUND",
            404,
          );
        }

        if (currentRefund.method !== RefundMethod.GATEWAY) {
          throw new RefundServiceError(
            "A gateway refund reference can only be recorded for gateway refunds.",
            "REFUND_METHOD_NOT_GATEWAY",
            409,
          );
        }

        if (
          currentRefund.status !== RefundStatus.PROCESSING &&
          currentRefund.status !== RefundStatus.REQUIRES_REVIEW
        ) {
          throw new RefundServiceError(
            "Gateway refund references can only be recorded for processing or review-required refunds.",
            "REFUND_NOT_PROCESSING",
            409,
          );
        }

        if (currentRefund.gatewayRefundId) {
          if (currentRefund.gatewayRefundId !== gatewayRefundId) {
            throw new RefundServiceError(
              "A different gateway refund reference is already recorded.",
              "GATEWAY_REFUND_REFERENCE_CONFLICT",
              409,
            );
          }

          const unchanged = await tx.refund.findUniqueOrThrow({
            where: { id: refundId },
          });

          return omitEncryptedBankSnapshot(unchanged);
        }

        const result = await tx.refund.updateMany({
          where: {
            id: refundId,
            method: RefundMethod.GATEWAY,
            status: {
              in: [RefundStatus.PROCESSING, RefundStatus.REQUIRES_REVIEW],
            },
            gatewayRefundId: null,
          },
          data: {
            gatewayRefundId,
            ...(processedByAdminId && { processedByAdminId }),
          },
        });

        if (result.count !== 1) {
          const latestRefund = await tx.refund.findUnique({
            where: { id: refundId },
          });

          if (latestRefund?.gatewayRefundId === gatewayRefundId) {
            return omitEncryptedBankSnapshot(latestRefund);
          }

          throw new RefundServiceError(
            "Gateway refund reference could not be recorded because the refund changed. Please reconcile it.",
            "GATEWAY_REFUND_REFERENCE_CONFLICT",
            409,
          );
        }

        const updated = await tx.refund.findUniqueOrThrow({
          where: { id: refundId },
        });

        return omitEncryptedBankSnapshot(updated);
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      },
    );
  } catch (error) {
    if (error instanceof RefundServiceError) {
      throw error;
    }

    mapConcurrencyError(error);
  }
}

// -----------------------------------------------------------------------------
// Mark Refund As Requiring Review
// -----------------------------------------------------------------------------

/**
 * Use when a gateway/bank operation has an unknown outcome (for example,
 * timeout after sending the request). This status keeps the amount reserved.
 * It must not be treated as a definitive failure.
 */
export async function markRefundRequiresReview(
  input: MarkRefundRequiresReviewInput,
) {
  const refundId = normalizeRequiredText(input.refundId, "Refund ID");
  const processedByAdminId = normalizeOptionalText(input.processedByAdminId);
  const failureCode = normalizeOptionalText(input.failureCode);
  const failureMessage = normalizeOptionalText(input.failureMessage);

  validateFailureDetails(failureCode, failureMessage);

  try {
    return await prisma.$transaction(
      async (tx) => {
        const currentRefund = await tx.refund.findUnique({
          where: { id: refundId },
          select: {
            id: true,
            paymentId: true,
            status: true,
          },
        });

        if (!currentRefund) {
          throw new RefundServiceError(
            "Refund not found.",
            "REFUND_NOT_FOUND",
            404,
          );
        }

        await lockPayment(tx, currentRefund.paymentId);

        if (currentRefund.status !== RefundStatus.PROCESSING) {
          throw new RefundServiceError(
            "Only processing refunds can be moved to review.",
            "REFUND_NOT_PROCESSING",
            409,
          );
        }

        const result = await tx.refund.updateMany({
          where: {
            id: refundId,
            status: RefundStatus.PROCESSING,
          },
          data: {
            status: RefundStatus.REQUIRES_REVIEW,
            ...(failureCode && { failureCode }),
            ...(failureMessage && { failureMessage }),
            ...(processedByAdminId && { processedByAdminId }),
          },
        });

        if (result.count !== 1) {
          throw new RefundServiceError(
            "Refund status was changed by another operation. Please retry.",
            "REFUND_STATUS_CONFLICT",
            409,
          );
        }

        const updated = await tx.refund.findUniqueOrThrow({
          where: { id: refundId },
        });

        return omitEncryptedBankSnapshot(updated);
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      },
    );
  } catch (error) {
    if (error instanceof RefundServiceError) {
      throw error;
    }

    mapConcurrencyError(error);
  }
}

// -----------------------------------------------------------------------------
// Complete Refund
// -----------------------------------------------------------------------------

/**
 * Marks a refund as successful only after the external provider/bank confirms
 * that the money was returned.
 *
 * Gateway refunds must supply gatewayRefundId.
 * Bank-transfer refunds must supply bankTransferReference.
 *
 * transactionId remains accepted as a deprecated compatibility alias, but
 * new integrations should use the method-specific fields.
 */
export async function completeRefund(input: CompleteRefundInput) {
  const refundId = normalizeRequiredText(input.refundId, "Refund ID");
  const gatewayRefundId =
    normalizeOptionalText(input.gatewayRefundId) ??
    normalizeOptionalText(input.transactionId);
  const bankTransferReference =
    normalizeOptionalText(input.bankTransferReference) ??
    normalizeOptionalText(input.transactionId);
  const processedByAdminId = normalizeOptionalText(input.processedByAdminId);

  if (gatewayRefundId) {
    validateReferenceLength(gatewayRefundId, "Gateway refund ID");
  }

  if (bankTransferReference) {
    validateReferenceLength(
      bankTransferReference,
      "Bank transfer reference",
    );
  }

  try {
    return await prisma.$transaction(
      async (tx) => {
        const currentRefund = await tx.refund.findUnique({
          where: { id: refundId },
          select: {
            id: true,
            paymentId: true,
            amountRial: true,
            status: true,
            method: true,
            gatewayRefundId: true,
            bankTransferReference: true,
          },
        });

        if (!currentRefund) {
          throw new RefundServiceError(
            "Refund not found.",
            "REFUND_NOT_FOUND",
            404,
          );
        }

        const completionReference =
          currentRefund.method === RefundMethod.GATEWAY
            ? gatewayRefundId
            : bankTransferReference;

        if (!completionReference) {
          throw new RefundServiceError(
            currentRefund.method === RefundMethod.GATEWAY
              ? "Gateway refund ID is required to complete this refund."
              : "Bank transfer reference is required to complete this refund.",
            currentRefund.method === RefundMethod.GATEWAY
              ? "GATEWAY_REFUND_ID_REQUIRED"
              : "BANK_TRANSFER_REFERENCE_REQUIRED",
            400,
          );
        }

        await lockPayment(tx, currentRefund.paymentId);

        // A repeated identical completion request is idempotent.
        if (currentRefund.status === RefundStatus.SUCCEEDED) {
          const existingReference =
            currentRefund.method === RefundMethod.GATEWAY
              ? currentRefund.gatewayRefundId
              : currentRefund.bankTransferReference;

          if (existingReference !== completionReference) {
            throw new RefundServiceError(
              "Refund has already been completed with another reference.",
              "REFUND_ALREADY_COMPLETED",
              409,
            );
          }

          const existing = await tx.refund.findUniqueOrThrow({
            where: { id: refundId },
          });

          return omitEncryptedBankSnapshot(existing);
        }

        if (
          currentRefund.status !== RefundStatus.PROCESSING &&
          currentRefund.status !== RefundStatus.REQUIRES_REVIEW
        ) {
          throw new RefundServiceError(
            "Only processing or review-required refunds can be completed.",
            "REFUND_NOT_PROCESSING",
            409,
          );
        }

        const updateResult = await tx.refund.updateMany({
          where: {
            id: refundId,
            status: {
              in: [
                RefundStatus.PROCESSING,
                RefundStatus.REQUIRES_REVIEW,
              ],
            },
          },
          data: {
            status: RefundStatus.SUCCEEDED,
            ...(currentRefund.method === RefundMethod.GATEWAY && {
              gatewayRefundId: completionReference,
            }),
            ...(currentRefund.method === RefundMethod.BANK_TRANSFER && {
              bankTransferReference: completionReference,
            }),
            failureCode: null,
            failureMessage: null,
            processedAt: new Date(),
            ...(processedByAdminId && { processedByAdminId }),
          },
        });

        if (updateResult.count !== 1) {
          throw new RefundServiceError(
            "Refund status was changed by another operation. Please retry.",
            "REFUND_STATUS_CONFLICT",
            409,
          );
        }

        const payment = await tx.payment.findUnique({
          where: { id: currentRefund.paymentId },
          select: {
            id: true,
            amountRial: true,
            status: true,
          },
        });

        if (!payment) {
          throw new RefundServiceError(
            "Payment not found.",
            "PAYMENT_NOT_FOUND",
            404,
          );
        }

        if (
          payment.status !== PaymentStatus.SUCCEEDED &&
          payment.status !== PaymentStatus.PARTIALLY_REFUNDED &&
          payment.status !== PaymentStatus.REFUNDED
        ) {
          throw new RefundServiceError(
            "Payment is not in a refundable status.",
            "PAYMENT_NOT_REFUNDABLE",
            409,
          );
        }

        const successfulAggregate = await tx.refund.aggregate({
          where: {
            paymentId: payment.id,
            status: RefundStatus.SUCCEEDED,
          },
          _sum: {
            amountRial: true,
          },
        });

        const successfullyRefundedAmount =
          successfulAggregate._sum.amountRial ?? 0n;

        if (successfullyRefundedAmount > payment.amountRial) {
          throw new RefundServiceError(
            "Total successful refunds exceed the original payment amount.",
            "REFUND_TOTAL_EXCEEDS_PAYMENT",
            409,
          );
        }

        const nextPaymentStatus =
          successfullyRefundedAmount === payment.amountRial
            ? PaymentStatus.REFUNDED
            : PaymentStatus.PARTIALLY_REFUNDED;

        const paymentUpdate = await tx.payment.updateMany({
          where: {
            id: payment.id,
            status: {
              in: [
                PaymentStatus.SUCCEEDED,
                PaymentStatus.PARTIALLY_REFUNDED,
                PaymentStatus.REFUNDED,
              ],
            },
          },
          data: {
            status: nextPaymentStatus,
          },
        });

        if (paymentUpdate.count !== 1) {
          throw new RefundServiceError(
            "Payment status was changed by another operation. Please retry.",
            "PAYMENT_STATUS_CONFLICT",
            409,
          );
        }

        const completed = await tx.refund.findUniqueOrThrow({
          where: { id: refundId },
        });

        return omitEncryptedBankSnapshot(completed);
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      },
    );
  } catch (error) {
    if (error instanceof RefundServiceError) {
      throw error;
    }

    mapConcurrencyError(error);
  }
}

// -----------------------------------------------------------------------------
// Fail Refund
// -----------------------------------------------------------------------------

/**
 * Marks a refund as definitively failed.
 *
 * REQUIRES_REVIEW can be failed only after an operator/provider reconciliation
 * establishes that no refund was executed. Do not call this for a timeout or
 * unknown provider response.
 */
export async function failRefund(input: FailRefundInput) {
  const refundId = normalizeRequiredText(input.refundId, "Refund ID");
  const processedByAdminId = normalizeOptionalText(input.processedByAdminId);
  const failureCode = normalizeOptionalText(input.failureCode);
  const failureMessage = normalizeOptionalText(input.failureMessage);

  if (failureCode && failureCode.length > 100) {
    throw new RefundServiceError(
      "Failure code cannot exceed 100 characters.",
      "REFUND_FAILURE_CODE_TOO_LONG",
      400,
    );
  }

  try {
    return await prisma.$transaction(
      async (tx) => {
        const currentRefund = await tx.refund.findUnique({
          where: { id: refundId },
          select: {
            id: true,
            paymentId: true,
            status: true,
          },
        });

        if (!currentRefund) {
          throw new RefundServiceError(
            "Refund not found.",
            "REFUND_NOT_FOUND",
            404,
          );
        }

        await lockPayment(tx, currentRefund.paymentId);

        if (
          currentRefund.status !== RefundStatus.PROCESSING &&
          currentRefund.status !== RefundStatus.REQUIRES_REVIEW
        ) {
          throw new RefundServiceError(
            "Only processing or reconciled review-required refunds can be marked as failed.",
            "REFUND_NOT_PROCESSING",
            409,
          );
        }

        const result = await tx.refund.updateMany({
          where: {
            id: refundId,
            status: {
              in: [
                RefundStatus.PROCESSING,
                RefundStatus.REQUIRES_REVIEW,
              ],
            },
          },
          data: {
            status: RefundStatus.FAILED,
            ...(failureCode && { failureCode }),
            ...(failureMessage && { failureMessage }),
            processedAt: new Date(),
            ...(processedByAdminId && { processedByAdminId }),
          },
        });

        if (result.count !== 1) {
          throw new RefundServiceError(
            "Refund status was changed by another operation. Please retry.",
            "REFUND_STATUS_CONFLICT",
            409,
          );
        }

        const failed = await tx.refund.findUniqueOrThrow({
          where: { id: refundId },
        });

        return omitEncryptedBankSnapshot(failed);
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      },
    );
  } catch (error) {
    if (error instanceof RefundServiceError) {
      throw error;
    }

    mapConcurrencyError(error);
  }
}
