
import {
  PaymentMethod,
  PaymentStatus,
  Prisma,
} from "../../generated/prisma/client.js";

import {prisma} from "../config/prisma.js";

export class PaymentServiceError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = "PaymentServiceError";
  }
}

export interface CreatePaymentInput {
  orderId: string;
  method: PaymentMethod;
  referenceCode?: string;
  cardLastFour?: string;
  note?: string;
  recordedByAdminId?: string;
}

export interface PaymentListQuery {
  page?: number;
  limit?: number;
  search?: string;
  status?: PaymentStatus;
  method?: PaymentMethod;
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

function normalizeOptionalText(value?: string): string | undefined {
  const normalized = value?.trim();
  return normalized || undefined;
}

function validatePaymentMethod(method: PaymentMethod): void {
  if (!Object.values(PaymentMethod).includes(method)) {
    throw new PaymentServiceError(
      "Invalid payment method.",
      "INVALID_PAYMENT_METHOD",
      400,
    );
  }
}

function validatePaymentStatus(status: PaymentStatus): void {
  if (!Object.values(PaymentStatus).includes(status)) {
    throw new PaymentServiceError(
      "Invalid payment status.",
      "INVALID_PAYMENT_STATUS",
      400,
    );
  }
}

/**
 * Creates a payment for an existing order.
 * Payment amount is always taken from the order's grand total.
 */
export async function createPayment(input: CreatePaymentInput) {
  const orderId = input.orderId?.trim();

  if (!orderId) {
    throw new PaymentServiceError(
      "Order ID is required.",
      "ORDER_ID_REQUIRED",
      400,
    );
  }

  validatePaymentMethod(input.method);

  const referenceCode = normalizeOptionalText(input.referenceCode);
  const note = normalizeOptionalText(input.note);
  const cardLastFour = normalizeOptionalText(input.cardLastFour);
  const recordedByAdminId = normalizeOptionalText(
    input.recordedByAdminId,
  );

  if (cardLastFour && !/^\d{4}$/.test(cardLastFour)) {
    throw new PaymentServiceError(
      "Card last four digits must contain exactly 4 digits.",
      "INVALID_CARD_LAST_FOUR",
      400,
    );
  }

  try {
    return await prisma.$transaction(async (tx) => {
      const order = await tx.order.findUnique({
        where: { id: orderId },
        select: {
          id: true,
          grandTotalRial: true,
          payment: {
            select: { id: true },
          },
        },
      });

      if (!order) {
        throw new PaymentServiceError(
          "Order not found.",
          "ORDER_NOT_FOUND",
          404,
        );
      }

      if (order.payment) {
        throw new PaymentServiceError(
          "A payment already exists for this order.",
          "PAYMENT_ALREADY_EXISTS",
          409,
        );
      }

      if (order.grandTotalRial <= 0n) {
        throw new PaymentServiceError(
          "Order total must be greater than zero.",
          "INVALID_ORDER_TOTAL",
          400,
        );
      }

      return tx.payment.create({
        data: {
          orderId: order.id,
          method: input.method,
          amountRial: order.grandTotalRial,
          status: PaymentStatus.PENDING,
          referenceCode,
          cardLastFour,
          note,
          recordedByAdminId,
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
  } catch (error) {
    if (error instanceof PaymentServiceError) {
      throw error;
    }

    // Handles concurrent attempts to create a payment
    // for the same order.
    if (isKnownRequestError(error, "P2002")) {
      throw new PaymentServiceError(
        "A payment already exists for this order.",
        "PAYMENT_ALREADY_EXISTS",
        409,
      );
    }

    throw error;
  }
}

/**
 * Returns a paginated list of payments.
 */
export async function getPayments(query: PaymentListQuery = {}) {
  const page = query.page ?? 1;
  const limit = query.limit ?? 25;

  if (!Number.isInteger(page) || page < 1) {
    throw new PaymentServiceError(
      "Page must be a positive integer.",
      "INVALID_PAGE",
      400,
    );
  }

  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new PaymentServiceError(
      "Limit must be between 1 and 100.",
      "INVALID_LIMIT",
      400,
    );
  }

  if (query.status !== undefined) {
    validatePaymentStatus(query.status);
  }

  if (query.method !== undefined) {
    validatePaymentMethod(query.method);
  }

  const search = normalizeOptionalText(query.search);

  const where: Prisma.PaymentWhereInput = {
    ...(query.status !== undefined && {
      status: query.status,
    }),

    ...(query.method !== undefined && {
      method: query.method,
    }),

    ...(search && {
        OR: [
            {
            referenceCode: {
                contains: search,
                mode: "insensitive",
            },
            },
            {
            orders: {
                is: {
                orderNumber: {
                    contains: search,
                    mode: "insensitive",
                },
                },
            },
            },
        ],
    }),
  };

  const skip = (page - 1) * limit;

  const [payments, total] = await prisma.$transaction([
    prisma.payment.findMany({
      where,
      skip,
      take: limit,
      orderBy: {
        createdAt: "desc",
      },
      include: {
        orders: {
          select: {
            orderNumber: true,
          },
        },
      },
    }),

    prisma.payment.count({ where }),
  ]);

  return {
    payments,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
}

/**
 * Returns a payment by its ID.
 */
export async function getPaymentById(id: string) {
  const paymentId = id?.trim();

  if (!paymentId) {
    throw new PaymentServiceError(
      "Payment ID is required.",
      "PAYMENT_ID_REQUIRED",
      400,
    );
  }

  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: {
      orders: {
        select: {
          orderNumber: true,
          grandTotalRial: true,
        },
      },
    },
  });

  if (!payment) {
    throw new PaymentServiceError(
      "Payment not found.",
      "PAYMENT_NOT_FOUND",
      404,
    );
  }

  return payment;
}

/**
 * Returns the payment associated with an order.
 */
export async function getPaymentByOrderId(orderId: string) {
  const normalizedOrderId = orderId?.trim();

  if (!normalizedOrderId) {
    throw new PaymentServiceError(
      "Order ID is required.",
      "ORDER_ID_REQUIRED",
      400,
    );
  }

  const payment = await prisma.payment.findUnique({
    where: {
      orderId: normalizedOrderId,
    },
    include: {
      orders: {
        select: {
          orderNumber: true,
          grandTotalRial: true,
        },
      },
    },
  });

  if (!payment) {
    throw new PaymentServiceError(
      "Payment not found for this order.",
      "PAYMENT_NOT_FOUND",
      404,
    );
  }

  return payment;
}
