
import { beforeEach, describe, expect, it, vi } from "vitest";

import { prisma } from "../../src/config/prisma.js";

import {
  createPaymentAttempt,
  getPaymentAttemptById,
  getPaymentAttemptByIdempotencyKey,
  getPaymentAttemptsByPaymentId,
  PaymentAttemptServiceError,
} from "../../src/services/payment-attempt.service.js";

import {
  PaymentAttemptStatus,
  PaymentMethod,
  PaymentStatus,
} from "../../generated/prisma/client.js";

// -----------------------------------------------------------------------------
// Mocks
// -----------------------------------------------------------------------------

vi.mock("../../src/config/prisma.js", () => ({
  prisma: {
    $transaction: vi.fn(),
    paymentAttempt: {
        findUnique: vi.fn(),
        findFirst: vi.fn(),
        findMany: vi.fn(),
        create: vi.fn(),
    },
  },
}));

const mockedPrisma = prisma as unknown as {
  $transaction: ReturnType<typeof vi.fn>;
  paymentAttempt: {
    findUnique: ReturnType<typeof vi.fn>;
    findFirst: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
  };
};

const txMock = {
  paymentAttempt: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
  },
  payment: {
    findUnique: vi.fn(),
  },
  paymentProvider: {
    findUnique: vi.fn(),
  },
};

function setupTransaction() {
  mockedPrisma.$transaction.mockImplementation(
    async (
      callback: (tx: typeof txMock) => Promise<unknown>,
    ) => {
      return callback(txMock);
    },
  );
}

// -----------------------------------------------------------------------------
// Test Data
// -----------------------------------------------------------------------------

const paymentId = "payment-uuid-123";
const orderId = "order-uuid-123";
const providerId = "provider-uuid-123";
const attemptId = "attempt-uuid-123";

const idempotencyKey = "payment-attempt-key-123";

const createPayment = (
  overrides: Record<string, unknown> = {},
) => ({
  id: paymentId,
  orderId,
  method: PaymentMethod.ONLINE,
  amountRial: 5000000n,
  status: PaymentStatus.PENDING,
  ...overrides,
});

const createProvider = (
  overrides: Record<string, unknown> = {},
) => ({
  id: providerId,
  isActive: true,
  ...overrides,
});

const createAttempt = (
  overrides: Record<string, unknown> = {},
) => ({
  id: attemptId,
  paymentId,
  orderId,
  providerId,
  amountRial: 5000000n,
  idempotencyKey,
  status: PaymentAttemptStatus.PENDING,
  ...overrides,
});

// -----------------------------------------------------------------------------
// Tests
// -----------------------------------------------------------------------------

describe("PaymentAttemptService", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    setupTransaction();

    // Default transaction responses
    txMock.paymentAttempt.findUnique.mockResolvedValue(null);

    txMock.payment.findUnique.mockResolvedValue(
      createPayment(),
    );

    txMock.paymentProvider.findUnique.mockResolvedValue(
      createProvider(),
    );

    txMock.paymentAttempt.findFirst.mockResolvedValue(null);

    txMock.paymentAttempt.create.mockResolvedValue(
      createAttempt(),
    );

    // Default global Prisma responses
    mockedPrisma.paymentAttempt.findUnique.mockResolvedValue(null);
  });

  // ---------------------------------------------------------------------------
  // Create Payment Attempt - Successful cases
  // ---------------------------------------------------------------------------

  describe("createPaymentAttempt - successful creation", () => {
    it("should create a payment attempt successfully", async () => {
      const result = await createPaymentAttempt({
        paymentId,
        providerId,
        idempotencyKey,
      });

      expect(result).toEqual(createAttempt());

      expect(txMock.paymentAttempt.create).toHaveBeenCalledOnce();
    });

    it("should use the payment amount instead of an input amount", async () => {
      const payment = createPayment({
        amountRial: 7500000n,
      });

      txMock.payment.findUnique.mockResolvedValue(payment);

      await createPaymentAttempt({
        paymentId,
        providerId,
        idempotencyKey,
      });

      expect(txMock.paymentAttempt.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            amountRial: 7500000n,
          }),
        }),
      );
    });

    it("should create an attempt with the correct payment and provider IDs", async () => {
      await createPaymentAttempt({
        paymentId,
        providerId,
        idempotencyKey,
      });

      expect(txMock.paymentAttempt.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            paymentId,
            orderId,
            providerId,
            idempotencyKey,
          }),
        }),
      );
    });

    it("should allow creating a new attempt for a FAILED payment", async () => {
      txMock.payment.findUnique.mockResolvedValue(
        createPayment({
          status: PaymentStatus.FAILED,
        }),
      );

      const result = await createPaymentAttempt({
        paymentId,
        providerId,
        idempotencyKey,
      });

      expect(result).toEqual(createAttempt());
      expect(txMock.paymentAttempt.create).toHaveBeenCalledOnce();
    });

    it("should include payment provider information in the result", async () => {
      await createPaymentAttempt({
        paymentId,
        providerId,
        idempotencyKey,
      });

      expect(txMock.paymentAttempt.create).toHaveBeenCalledWith(
        expect.objectContaining({
          include: {
            paymentProvider: {
              select: {
                id: true,
                name: true,
                code: true,
              },
            },
          },
        }),
      );
    });
  });

  // ---------------------------------------------------------------------------
  // Input Validation
  // ---------------------------------------------------------------------------

  describe("input validation", () => {
    it("should reject an empty payment ID", async () => {
      await expect(
        createPaymentAttempt({
          paymentId: "   ",
          providerId,
          idempotencyKey,
        }),
      ).rejects.toMatchObject({
        code: "PAYMENT_ID_REQUIRED",
        statusCode: 400,
      });

      expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    });

    it("should reject an empty provider ID", async () => {
      await expect(
        createPaymentAttempt({
          paymentId,
          providerId: "   ",
          idempotencyKey,
        }),
      ).rejects.toMatchObject({
        code: "PROVIDER_ID_REQUIRED",
        statusCode: 400,
      });

      expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    });

    it("should reject an empty idempotency key", async () => {
      await expect(
        createPaymentAttempt({
          paymentId,
          providerId,
          idempotencyKey: "   ",
        }),
      ).rejects.toMatchObject({
        code: "IDEMPOTENCY_KEY_REQUIRED",
        statusCode: 400,
      });

      expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    });

    it("should reject an idempotency key longer than 100 characters", async () => {
      await expect(
        createPaymentAttempt({
          paymentId,
          providerId,
          idempotencyKey: "a".repeat(101),
        }),
      ).rejects.toMatchObject({
        code: "IDEMPOTENCY_KEY_TOO_LONG",
        statusCode: 400,
      });

      expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    });

    it("should trim payment ID, provider ID and idempotency key", async () => {
      await createPaymentAttempt({
        paymentId: `  ${paymentId}  `,
        providerId: `  ${providerId}  `,
        idempotencyKey: `  ${idempotencyKey}  `,
      });

      expect(txMock.paymentAttempt.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            idempotencyKey,
          },
        }),
      );

      expect(txMock.payment.findUnique).toHaveBeenCalledWith({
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
    });
  });

  // ---------------------------------------------------------------------------
  // Payment Validation
  // ---------------------------------------------------------------------------

  describe("payment validation", () => {
    it("should throw when payment does not exist", async () => {
      txMock.payment.findUnique.mockResolvedValue(null);

      await expect(
        createPaymentAttempt({
          paymentId,
          providerId,
          idempotencyKey,
        }),
      ).rejects.toMatchObject({
        code: "PAYMENT_NOT_FOUND",
        statusCode: 404,
      });

      expect(txMock.paymentAttempt.create).not.toHaveBeenCalled();
    });

    it("should reject a payment with a non-ONLINE method", async () => {
      txMock.payment.findUnique.mockResolvedValue(
        createPayment({
          method: PaymentMethod.CASH,
        }),
      );

      await expect(
        createPaymentAttempt({
          paymentId,
          providerId,
          idempotencyKey,
        }),
      ).rejects.toMatchObject({
        code: "ONLINE_PAYMENT_REQUIRED",
        statusCode: 400,
      });

      expect(txMock.paymentAttempt.create).not.toHaveBeenCalled();
    });

    it("should reject a payment with PROCESSING status", async () => {
      txMock.payment.findUnique.mockResolvedValue(
        createPayment({
          status: PaymentStatus.PROCESSING,
        }),
      );

      await expect(
        createPaymentAttempt({
          paymentId,
          providerId,
          idempotencyKey,
        }),
      ).rejects.toMatchObject({
        code: "PAYMENT_NOT_PAYABLE",
        statusCode: 409,
      });
    });

    it("should reject a payment with SUCCEEDED status", async () => {
      txMock.payment.findUnique.mockResolvedValue(
        createPayment({
          status: PaymentStatus.SUCCEEDED,
        }),
      );

      await expect(
        createPaymentAttempt({
          paymentId,
          providerId,
          idempotencyKey,
        }),
      ).rejects.toMatchObject({
        code: "PAYMENT_NOT_PAYABLE",
        statusCode: 409,
      });
    });

    it("should reject a payment with CANCELLED status", async () => {
      txMock.payment.findUnique.mockResolvedValue(
        createPayment({
          status: PaymentStatus.CANCELLED,
        }),
      );

      await expect(
        createPaymentAttempt({
          paymentId,
          providerId,
          idempotencyKey,
        }),
      ).rejects.toMatchObject({
        code: "PAYMENT_NOT_PAYABLE",
        statusCode: 409,
      });
    });

    it("should reject a payment with zero amount", async () => {
      txMock.payment.findUnique.mockResolvedValue(
        createPayment({
          amountRial: 0n,
        }),
      );

      await expect(
        createPaymentAttempt({
          paymentId,
          providerId,
          idempotencyKey,
        }),
      ).rejects.toMatchObject({
        code: "INVALID_PAYMENT_AMOUNT",
        statusCode: 400,
      });
    });

    it("should reject a payment with a negative amount", async () => {
      txMock.payment.findUnique.mockResolvedValue(
        createPayment({
          amountRial: -100n,
        }),
      );

      await expect(
        createPaymentAttempt({
          paymentId,
          providerId,
          idempotencyKey,
        }),
      ).rejects.toMatchObject({
        code: "INVALID_PAYMENT_AMOUNT",
        statusCode: 400,
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Payment Provider Validation
  // ---------------------------------------------------------------------------

  describe("payment provider validation", () => {
    it("should throw when payment provider does not exist", async () => {
      txMock.paymentProvider.findUnique.mockResolvedValue(null);

      await expect(
        createPaymentAttempt({
          paymentId,
          providerId,
          idempotencyKey,
        }),
      ).rejects.toMatchObject({
        code: "PAYMENT_PROVIDER_NOT_FOUND",
        statusCode: 404,
      });

      expect(txMock.paymentAttempt.create).not.toHaveBeenCalled();
    });

    it("should reject an inactive payment provider", async () => {
      txMock.paymentProvider.findUnique.mockResolvedValue(
        createProvider({
          isActive: false,
        }),
      );

      await expect(
        createPaymentAttempt({
          paymentId,
          providerId,
          idempotencyKey,
        }),
      ).rejects.toMatchObject({
        code: "PAYMENT_PROVIDER_INACTIVE",
        statusCode: 409,
      });

      expect(txMock.paymentAttempt.create).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // Idempotency
  // ---------------------------------------------------------------------------

  describe("idempotency", () => {
    it("should return an existing attempt for the same idempotency key", async () => {
      const existingAttempt = createAttempt();

      txMock.paymentAttempt.findUnique.mockResolvedValue(
        existingAttempt,
      );

      const result = await createPaymentAttempt({
        paymentId,
        providerId,
        idempotencyKey,
      });

      expect(result).toEqual(existingAttempt);

      expect(txMock.payment.findUnique).not.toHaveBeenCalled();
      expect(txMock.paymentAttempt.create).not.toHaveBeenCalled();
    });

    it("should reject an idempotency key used for another payment", async () => {
      txMock.paymentAttempt.findUnique.mockResolvedValue(
        createAttempt({
          paymentId: "another-payment-id",
        }),
      );

      await expect(
        createPaymentAttempt({
          paymentId,
          providerId,
          idempotencyKey,
        }),
      ).rejects.toMatchObject({
        code: "IDEMPOTENCY_KEY_CONFLICT",
        statusCode: 409,
      });

      expect(txMock.paymentAttempt.create).not.toHaveBeenCalled();
    });

    it("should reject an idempotency key used with another provider", async () => {
      txMock.paymentAttempt.findUnique.mockResolvedValue(
        createAttempt({
          providerId: "another-provider-id",
        }),
      );

      await expect(
        createPaymentAttempt({
          paymentId,
          providerId,
          idempotencyKey,
        }),
      ).rejects.toMatchObject({
        code: "IDEMPOTENCY_KEY_CONFLICT",
        statusCode: 409,
      });

      expect(txMock.paymentAttempt.create).not.toHaveBeenCalled();
    });

    it("should return the existing attempt after a concurrent unique constraint conflict", async () => {
      const existingAttempt = createAttempt();

      txMock.paymentAttempt.create.mockRejectedValue({
        code: "P2002",
      });

      mockedPrisma.paymentAttempt.findUnique.mockResolvedValue(
        existingAttempt,
      );

      const result = await createPaymentAttempt({
        paymentId,
        providerId,
        idempotencyKey,
      });

      expect(result).toEqual(existingAttempt);

      expect(mockedPrisma.paymentAttempt.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            idempotencyKey,
          },
        }),
      );
    });

    it("should reject when a concurrent unique constraint conflict belongs to another payment", async () => {
      txMock.paymentAttempt.create.mockRejectedValue({
        code: "P2002",
      });

      mockedPrisma.paymentAttempt.findUnique.mockResolvedValue(
        createAttempt({
          paymentId: "another-payment-id",
        }),
      );

      await expect(
        createPaymentAttempt({
          paymentId,
          providerId,
          idempotencyKey,
        }),
      ).rejects.toMatchObject({
        code: "IDEMPOTENCY_KEY_CONFLICT",
        statusCode: 409,
      });
    });

    it("should throw when a unique constraint conflict cannot be resolved", async () => {
      txMock.paymentAttempt.create.mockRejectedValue({
        code: "P2002",
      });

      mockedPrisma.paymentAttempt.findUnique.mockResolvedValue(null);

      await expect(
        createPaymentAttempt({
          paymentId,
          providerId,
          idempotencyKey,
        }),
      ).rejects.toMatchObject({
        code: "PAYMENT_ATTEMPT_ALREADY_EXISTS",
        statusCode: 409,
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Active Attempt Validation
  // ---------------------------------------------------------------------------

  describe("active attempt validation", () => {
    it("should reject creation when another PENDING attempt exists", async () => {
      txMock.paymentAttempt.findFirst.mockResolvedValue({
        id: "active-attempt-id",
      });

      await expect(
        createPaymentAttempt({
          paymentId,
          providerId,
          idempotencyKey,
        }),
      ).rejects.toMatchObject({
        code: "PAYMENT_ATTEMPT_IN_PROGRESS",
        statusCode: 409,
      });

      expect(txMock.paymentAttempt.create).not.toHaveBeenCalled();
    });

    it("should check both PENDING and INITIATED attempts", async () => {
      await createPaymentAttempt({
        paymentId,
        providerId,
        idempotencyKey,
      });

      expect(txMock.paymentAttempt.findFirst).toHaveBeenCalledWith({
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
    });
  });

  // ---------------------------------------------------------------------------
  // Get Payment Attempt By ID
  // ---------------------------------------------------------------------------

  describe("getPaymentAttemptById", () => {
    it("should return a payment attempt by ID", async () => {
      const attempt = createAttempt();

      mockedPrisma.paymentAttempt.findUnique.mockResolvedValue(
        attempt,
      );

      const result = await getPaymentAttemptById(attemptId);

      expect(result).toEqual(attempt);

      expect(mockedPrisma.paymentAttempt.findUnique).toHaveBeenCalledWith({
        where: {
          id: attemptId,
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
    });

    it("should reject an empty attempt ID", async () => {
      await expect(
        getPaymentAttemptById("   "),
      ).rejects.toMatchObject({
        code: "PAYMENT_ATTEMPT_ID_REQUIRED",
        statusCode: 400,
      });

      expect(mockedPrisma.paymentAttempt.findUnique).not.toHaveBeenCalled();
    });

    it("should throw when attempt does not exist", async () => {
      mockedPrisma.paymentAttempt.findUnique.mockResolvedValue(null);

      await expect(
        getPaymentAttemptById(attemptId),
      ).rejects.toMatchObject({
        code: "PAYMENT_ATTEMPT_NOT_FOUND",
        statusCode: 404,
      });
    });

    it("should trim the attempt ID", async () => {
      mockedPrisma.paymentAttempt.findUnique.mockResolvedValue(
        createAttempt(),
      );

      await getPaymentAttemptById(`  ${attemptId}  `);

      expect(mockedPrisma.paymentAttempt.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: attemptId,
          },
        }),
      );
    });
  });

  // ---------------------------------------------------------------------------
  // Get Payment Attempt By Idempotency Key
  // ---------------------------------------------------------------------------

  describe("getPaymentAttemptByIdempotencyKey", () => {
    it("should return an attempt by idempotency key", async () => {
      const attempt = createAttempt();

      mockedPrisma.paymentAttempt.findUnique.mockResolvedValue(
        attempt,
      );

      const result =
        await getPaymentAttemptByIdempotencyKey(idempotencyKey);

      expect(result).toEqual(attempt);

      expect(mockedPrisma.paymentAttempt.findUnique).toHaveBeenCalledWith({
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
    });

    it("should reject an empty idempotency key", async () => {
      await expect(
        getPaymentAttemptByIdempotencyKey("   "),
      ).rejects.toMatchObject({
        code: "IDEMPOTENCY_KEY_REQUIRED",
        statusCode: 400,
      });

      expect(mockedPrisma.paymentAttempt.findUnique).not.toHaveBeenCalled();
    });

    it("should throw when attempt does not exist", async () => {
      mockedPrisma.paymentAttempt.findUnique.mockResolvedValue(null);

      await expect(
        getPaymentAttemptByIdempotencyKey(idempotencyKey),
      ).rejects.toMatchObject({
        code: "PAYMENT_ATTEMPT_NOT_FOUND",
        statusCode: 404,
      });
    });

    it("should trim the idempotency key", async () => {
      mockedPrisma.paymentAttempt.findUnique.mockResolvedValue(
        createAttempt(),
      );

      await getPaymentAttemptByIdempotencyKey(
        `  ${idempotencyKey}  `,
      );

      expect(mockedPrisma.paymentAttempt.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            idempotencyKey,
          },
        }),
      );
    });
  });

  // ---------------------------------------------------------------------------
  // Get Payment Attempts By Payment ID
  // ---------------------------------------------------------------------------

  describe("getPaymentAttemptsByPaymentId", () => {
    it("should return all attempts for a payment", async () => {
      const attempts = [
        createAttempt(),
        createAttempt({
          id: "another-attempt-id",
          idempotencyKey: "another-idempotency-key",
        }),
      ];

      //txMock.paymentAttempt.findMany = vi.fn();
      mockedPrisma.paymentAttempt.findMany.mockResolvedValue([]);

      // This method uses the root Prisma client, not a transaction.
      const findManyMock = vi.fn().mockResolvedValue(attempts);

      (
        prisma as unknown as {
          paymentAttempt: {
            findMany: ReturnType<typeof vi.fn>;
          };
        }
      ).paymentAttempt.findMany = findManyMock;

      const result = await getPaymentAttemptsByPaymentId(paymentId);

      expect(result).toEqual(attempts);

      expect(findManyMock).toHaveBeenCalledWith({
        where: {
          paymentId,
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
    });

    it("should return an empty array when no attempts exist", async () => {
      const findManyMock = vi.fn().mockResolvedValue([]);

      (
        prisma as unknown as {
          paymentAttempt: {
            findMany: ReturnType<typeof vi.fn>;
          };
        }
      ).paymentAttempt.findMany = findManyMock;

      const result = await getPaymentAttemptsByPaymentId(paymentId);

      expect(result).toEqual([]);
    });

    it("should reject an empty payment ID", async () => {
      await expect(
        getPaymentAttemptsByPaymentId("   "),
      ).rejects.toMatchObject({
        code: "PAYMENT_ID_REQUIRED",
        statusCode: 400,
      });
    });

    it("should trim the payment ID", async () => {
      const findManyMock = vi.fn().mockResolvedValue([]);

      (
        prisma as unknown as {
          paymentAttempt: {
            findMany: ReturnType<typeof vi.fn>;
          };
        }
      ).paymentAttempt.findMany = findManyMock;

      await getPaymentAttemptsByPaymentId(`  ${paymentId}  `);

      expect(findManyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            paymentId,
          },
        }),
      );
    });
  });

  // ---------------------------------------------------------------------------
  // Transaction and Database Errors
  // ---------------------------------------------------------------------------

  describe("transaction and database behavior", () => {
    it("should use a database transaction when creating an attempt", async () => {
      await createPaymentAttempt({
        paymentId,
        providerId,
        idempotencyKey,
      });

      expect(mockedPrisma.$transaction).toHaveBeenCalledOnce();
    });

    it("should use Serializable transaction isolation", async () => {
      await createPaymentAttempt({
        paymentId,
        providerId,
        idempotencyKey,
      });

      expect(mockedPrisma.$transaction).toHaveBeenCalledWith(
        expect.any(Function),
        {
          isolationLevel: "Serializable",
        },
      );
    });

    it("should map a serialization conflict to a concurrency error", async () => {
      mockedPrisma.$transaction.mockRejectedValue({
        code: "P2034",
      });

      await expect(
        createPaymentAttempt({
          paymentId,
          providerId,
          idempotencyKey,
        }),
      ).rejects.toMatchObject({
        code: "PAYMENT_ATTEMPT_CONCURRENCY_CONFLICT",
        statusCode: 409,
      });
    });

    it("should propagate payment lookup database errors", async () => {
      const databaseError = new Error("Database connection failed");

      txMock.payment.findUnique.mockRejectedValue(databaseError);

      await expect(
        createPaymentAttempt({
          paymentId,
          providerId,
          idempotencyKey,
        }),
      ).rejects.toThrow("Database connection failed");
    });

    it("should propagate provider lookup database errors", async () => {
      const databaseError = new Error("Provider lookup failed");

      txMock.paymentProvider.findUnique.mockRejectedValue(
        databaseError,
      );

      await expect(
        createPaymentAttempt({
          paymentId,
          providerId,
          idempotencyKey,
        }),
      ).rejects.toThrow("Provider lookup failed");
    });

    it("should propagate active attempt lookup database errors", async () => {
      const databaseError = new Error("Attempt lookup failed");

      txMock.paymentAttempt.findFirst.mockRejectedValue(
        databaseError,
      );

      await expect(
        createPaymentAttempt({
          paymentId,
          providerId,
          idempotencyKey,
        }),
      ).rejects.toThrow("Attempt lookup failed");
    });

    it("should propagate attempt creation database errors", async () => {
      const databaseError = new Error("Attempt creation failed");

      txMock.paymentAttempt.create.mockRejectedValue(
        databaseError,
      );

      await expect(
        createPaymentAttempt({
          paymentId,
          providerId,
          idempotencyKey,
        }),
      ).rejects.toThrow("Attempt creation failed");
    });

    it("should propagate payment attempt lookup errors", async () => {
      const databaseError = new Error("Attempt lookup failed");

      mockedPrisma.paymentAttempt.findUnique.mockRejectedValue(
        databaseError,
      );

      await expect(
        getPaymentAttemptById(attemptId),
      ).rejects.toThrow("Attempt lookup failed");
    });

    it("should propagate errors when listing payment attempts", async () => {
      const databaseError = new Error("Attempt list failed");

      const findManyMock = vi.fn().mockRejectedValue(databaseError);

      (
        prisma as unknown as {
          paymentAttempt: {
            findMany: ReturnType<typeof vi.fn>;
          };
        }
      ).paymentAttempt.findMany = findManyMock;

      await expect(
        getPaymentAttemptsByPaymentId(paymentId),
      ).rejects.toThrow("Attempt list failed");
    });
  });
});
