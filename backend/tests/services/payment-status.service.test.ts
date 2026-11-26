
import { beforeEach, describe, expect, it, vi } from "vitest";

import { prisma } from "../../src/config/prisma.js";

import {
  PaymentStatusServiceError,
  updatePaymentStatus,
} from "../../src/services/payment-status.service.js";

import {
  PaymentMethod,
  PaymentStatus,
} from "../../generated/prisma/client.js";

// -----------------------------------------------------------------------------
// Mocks
// -----------------------------------------------------------------------------

vi.mock("../../src/config/prisma.js", () => ({
  prisma: {
    $transaction: vi.fn(),
  },
}));

const mockedPrisma = prisma as unknown as {
  $transaction: ReturnType<typeof vi.fn>;
};

const txMock = {
  payment: {
    findUnique: vi.fn(),
    updateMany: vi.fn(),
  },
};

function setupTransaction() {
  mockedPrisma.$transaction.mockImplementation(
    async (callback: (tx: typeof txMock) => Promise<unknown>) => {
      return callback(txMock);
    },
  );
}

// -----------------------------------------------------------------------------
// Test data
// -----------------------------------------------------------------------------

const paymentId = "payment-uuid-123";
const adminId = "admin-uuid-123";

const createPayment = (
  overrides: Record<string, unknown> = {},
) => ({
  id: paymentId,
  orderId: "order-uuid-123",
  method: PaymentMethod.CASH,
  amountRial: 500000n,
  status: PaymentStatus.PENDING,
  referenceCode: null,
  cardLastFour: null,
  note: null,
  recordedByAdminId: null,
  confirmedByAdminId: null,
  confirmedAt: null,
  paidAt: null,
  createdAt: new Date("2026-01-01T10:00:00.000Z"),
  updatedAt: new Date("2026-01-01T10:00:00.000Z"),
  ...overrides,
});

// -----------------------------------------------------------------------------
// Tests
// -----------------------------------------------------------------------------

describe("PaymentStatusService", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    setupTransaction();

    txMock.payment.findUnique.mockResolvedValue(
      createPayment(),
    );

    txMock.payment.updateMany.mockResolvedValue({
      count: 1,
    });
  });

  // ---------------------------------------------------------------------------
  // Successful transitions
  // ---------------------------------------------------------------------------

  describe("updatePaymentStatus - successful transitions", () => {
    it("should confirm a manual CASH payment by admin", async () => {
      const payment = createPayment();

      txMock.payment.findUnique
        .mockResolvedValueOnce(payment)
        .mockResolvedValueOnce({
          ...payment,
          status: PaymentStatus.SUCCEEDED,
        });

      const result = await updatePaymentStatus({
        paymentId,
        nextStatus: PaymentStatus.SUCCEEDED,
        actor: {
          type: "ADMIN",
          adminId,
        },
      });

        expect(result).not.toBeNull();
        expect(result!.status).toBe(PaymentStatus.SUCCEEDED);

      expect(txMock.payment.updateMany).toHaveBeenCalledWith({
        where: {
          id: paymentId,
          status: PaymentStatus.PENDING,
        },
        data: expect.objectContaining({
          status: PaymentStatus.SUCCEEDED,
          paidAt: expect.any(Date),
          confirmedByAdminId: adminId,
          confirmedAt: expect.any(Date),
        }),
      });
    });

    it("should confirm a manual BANK_TRANSFER payment by admin", async () => {
      const payment = createPayment({
        method: PaymentMethod.BANK_TRANSFER,
      });

      txMock.payment.findUnique
        .mockResolvedValueOnce(payment)
        .mockResolvedValueOnce({
          ...payment,
          status: PaymentStatus.SUCCEEDED,
        });

      await updatePaymentStatus({
        paymentId,
        nextStatus: PaymentStatus.SUCCEEDED,
        actor: {
          type: "ADMIN",
          adminId,
        },
      });

      expect(txMock.payment.updateMany).toHaveBeenCalledOnce();
    });

    it("should confirm a manual POS payment by admin", async () => {
      const payment = createPayment({
        method: PaymentMethod.POS,
      });

      txMock.payment.findUnique
        .mockResolvedValueOnce(payment)
        .mockResolvedValueOnce({
          ...payment,
          status: PaymentStatus.SUCCEEDED,
        });

      await updatePaymentStatus({
        paymentId,
        nextStatus: PaymentStatus.SUCCEEDED,
        actor: {
          type: "ADMIN",
          adminId,
        },
      });

      expect(txMock.payment.updateMany).toHaveBeenCalledOnce();
    });

    it("should move an online payment from PENDING to PROCESSING", async () => {
      const payment = createPayment({
        method: PaymentMethod.ONLINE,
      });

      txMock.payment.findUnique
        .mockResolvedValueOnce(payment)
        .mockResolvedValueOnce({
          ...payment,
          status: PaymentStatus.PROCESSING,
        });

      const result = await updatePaymentStatus({
        paymentId,
        nextStatus: PaymentStatus.PROCESSING,
        actor: {
          type: "SYSTEM",
        },
      });

        expect(result).not.toBeNull();
        expect(result!.status).toBe(PaymentStatus.PROCESSING);

      expect(txMock.payment.updateMany).toHaveBeenCalledWith({
        where: {
          id: paymentId,
          status: PaymentStatus.PENDING,
        },
        data: {
          status: PaymentStatus.PROCESSING,
        },
      });
    });

    it("should retry a FAILED online payment", async () => {
      const payment = createPayment({
        method: PaymentMethod.ONLINE,
        status: PaymentStatus.FAILED,
      });

      txMock.payment.findUnique
        .mockResolvedValueOnce(payment)
        .mockResolvedValueOnce({
          ...payment,
          status: PaymentStatus.PROCESSING,
        });

      const result = await updatePaymentStatus({
        paymentId,
        nextStatus: PaymentStatus.PROCESSING,
        actor: {
          type: "SYSTEM",
        },
      });

        expect(result).not.toBeNull();
        expect(result!.status).toBe(PaymentStatus.PROCESSING);

      expect(txMock.payment.updateMany).toHaveBeenCalledWith({
        where: {
          id: paymentId,
          status: PaymentStatus.FAILED,
        },
        data: {
          status: PaymentStatus.PROCESSING,
        },
      });
    });

    it("should confirm an online payment by SYSTEM after PROCESSING", async () => {
      const payment = createPayment({
        method: PaymentMethod.ONLINE,
        status: PaymentStatus.PROCESSING,
      });

      txMock.payment.findUnique
        .mockResolvedValueOnce(payment)
        .mockResolvedValueOnce({
          ...payment,
          status: PaymentStatus.SUCCEEDED,
        });

      const result = await updatePaymentStatus({
        paymentId,
        nextStatus: PaymentStatus.SUCCEEDED,
        actor: {
          type: "SYSTEM",
        },
      });

        expect(result).not.toBeNull();
        expect(result!.status).toBe(PaymentStatus.SUCCEEDED);

      expect(txMock.payment.updateMany).toHaveBeenCalledWith({
        where: {
          id: paymentId,
          status: PaymentStatus.PROCESSING,
        },
        data: expect.objectContaining({
          status: PaymentStatus.SUCCEEDED,
          paidAt: expect.any(Date),
        }),
      });
    });

    it("should allow PENDING manual payment to be cancelled", async () => {
      const payment = createPayment();

      txMock.payment.findUnique
        .mockResolvedValueOnce(payment)
        .mockResolvedValueOnce({
          ...payment,
          status: PaymentStatus.CANCELLED,
        });

      const result = await updatePaymentStatus({
        paymentId,
        nextStatus: PaymentStatus.CANCELLED,
        actor: {
          type: "ADMIN",
          adminId,
        },
      });

        expect(result).not.toBeNull();
        expect(result!.status).toBe(PaymentStatus.CANCELLED);

      expect(txMock.payment.updateMany).toHaveBeenCalledWith({
        where: {
          id: paymentId,
          status: PaymentStatus.PENDING,
        },
        data: {
          status: PaymentStatus.CANCELLED,
        },
      });
    });

    it("should allow PROCESSING online payment to fail", async () => {
      const payment = createPayment({
        method: PaymentMethod.ONLINE,
        status: PaymentStatus.PROCESSING,
      });

      txMock.payment.findUnique
        .mockResolvedValueOnce(payment)
        .mockResolvedValueOnce({
          ...payment,
          status: PaymentStatus.FAILED,
        });

      const result = await updatePaymentStatus({
        paymentId,
        nextStatus: PaymentStatus.FAILED,
        actor: {
          type: "SYSTEM",
        },
      });

        expect(result).not.toBeNull();
        expect(result!.status).toBe(PaymentStatus.FAILED);
    });
  });

  // ---------------------------------------------------------------------------
  // Input validation
  // ---------------------------------------------------------------------------

  describe("input validation", () => {
    it("should reject an empty payment ID", async () => {
      await expect(
        updatePaymentStatus({
          paymentId: "   ",
          nextStatus: PaymentStatus.SUCCEEDED,
          actor: {
            type: "ADMIN",
            adminId,
          },
        }),
      ).rejects.toMatchObject({
        code: "PAYMENT_ID_REQUIRED",
        statusCode: 400,
      });

      expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    });

    it("should trim the payment ID", async () => {
      const payment = createPayment();

      txMock.payment.findUnique
        .mockResolvedValueOnce(payment)
        .mockResolvedValueOnce(payment);

      await updatePaymentStatus({
        paymentId: `  ${paymentId}  `,
        nextStatus: PaymentStatus.CANCELLED,
        actor: {
          type: "ADMIN",
          adminId,
        },
      });

      expect(txMock.payment.findUnique).toHaveBeenCalledWith({
        where: {
          id: paymentId,
        },
      });
    });

    it("should reject an invalid payment status", async () => {
      await expect(
        updatePaymentStatus({
          paymentId,
          nextStatus: "INVALID_STATUS" as PaymentStatus,
          actor: {
            type: "ADMIN",
            adminId,
          },
        }),
      ).rejects.toMatchObject({
        code: "INVALID_PAYMENT_STATUS",
        statusCode: 400,
      });

      expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    });

    it("should reject an invalid actor", async () => {
      await expect(
        updatePaymentStatus({
          paymentId,
          nextStatus: PaymentStatus.CANCELLED,
          actor: {
            type: "CUSTOMER",
          } as never,
        }),
      ).rejects.toMatchObject({
        code: "INVALID_ACTOR",
        statusCode: 400,
      });

      expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    });

    it("should reject an ADMIN actor without an admin ID", async () => {
      await expect(
        updatePaymentStatus({
          paymentId,
          nextStatus: PaymentStatus.CANCELLED,
          actor: {
            type: "ADMIN",
            adminId: "   ",
          },
        }),
      ).rejects.toMatchObject({
        code: "ADMIN_ID_REQUIRED",
        statusCode: 400,
      });

      expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // Payment lookup
  // ---------------------------------------------------------------------------

  describe("payment lookup", () => {
    it("should throw when payment does not exist", async () => {
      txMock.payment.findUnique.mockResolvedValue(null);

      await expect(
        updatePaymentStatus({
          paymentId,
          nextStatus: PaymentStatus.CANCELLED,
          actor: {
            type: "ADMIN",
            adminId,
          },
        }),
      ).rejects.toMatchObject({
        code: "PAYMENT_NOT_FOUND",
        statusCode: 404,
      });

      expect(txMock.payment.updateMany).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // Invalid transitions
  // ---------------------------------------------------------------------------

  describe("invalid transitions", () => {
    it("should allow a PENDING manual payment to be marked as FAILED by admin", async () => {
      const payment = createPayment();

      txMock.payment.findUnique
        .mockResolvedValueOnce(payment)
        .mockResolvedValueOnce({
          ...payment,
          status: PaymentStatus.FAILED,
        });

      const result = await updatePaymentStatus({
        paymentId,
        nextStatus: PaymentStatus.FAILED,
        actor: {
          type: "ADMIN",
          adminId,
        },
      });

      expect(result).not.toBeNull();
      expect(result!.status).toBe(PaymentStatus.FAILED);

      expect(txMock.payment.updateMany).toHaveBeenCalledWith({
        where: {
          id: paymentId,
          status: PaymentStatus.PENDING,
        },
        data: {
          status: PaymentStatus.FAILED,
        },
      });
    });

    it("should reject PENDING to PROCESSING for a manual payment", async () => {
      await expect(
        updatePaymentStatus({
          paymentId,
          nextStatus: PaymentStatus.PROCESSING,
          actor: {
            type: "ADMIN",
            adminId,
          },
        }),
      ).rejects.toMatchObject({
        code: "INVALID_PAYMENT_PROCESSING_METHOD",
        statusCode: 400,
      });

      expect(txMock.payment.updateMany).not.toHaveBeenCalled();
    });

    it("should reject PROCESSING for a manual payment", async () => {
      const payment = createPayment({
        status: PaymentStatus.FAILED,
      });

      txMock.payment.findUnique.mockResolvedValue(payment);

      await expect(
        updatePaymentStatus({
          paymentId,
          nextStatus: PaymentStatus.PROCESSING,
          actor: {
            type: "ADMIN",
            adminId,
          },
        }),
      ).rejects.toMatchObject({
        code: "INVALID_PAYMENT_PROCESSING_METHOD",
        statusCode: 400,
      });

      expect(txMock.payment.updateMany).not.toHaveBeenCalled();
    });

    it("should reject direct manual payment confirmation by SYSTEM", async () => {
      await expect(
        updatePaymentStatus({
          paymentId,
          nextStatus: PaymentStatus.SUCCEEDED,
          actor: {
            type: "SYSTEM",
          },
        }),
      ).rejects.toMatchObject({
        code: "MANUAL_PAYMENT_CONFIRMATION_REQUIRED",
        statusCode: 403,
      });

      expect(txMock.payment.updateMany).not.toHaveBeenCalled();
    });

    it("should reject online payment confirmation directly from PENDING", async () => {
      const payment = createPayment({
        method: PaymentMethod.ONLINE,
      });

      txMock.payment.findUnique.mockResolvedValue(payment);

      await expect(
        updatePaymentStatus({
          paymentId,
          nextStatus: PaymentStatus.SUCCEEDED,
          actor: {
            type: "SYSTEM",
          },
        }),
      ).rejects.toMatchObject({
        code: "ONLINE_PAYMENT_VERIFICATION_REQUIRED",
        statusCode: 403,
      });

      expect(txMock.payment.updateMany).not.toHaveBeenCalled();
    });

    it("should reject online payment confirmation by ADMIN", async () => {
      const payment = createPayment({
        method: PaymentMethod.ONLINE,
        status: PaymentStatus.PROCESSING,
      });

      txMock.payment.findUnique.mockResolvedValue(payment);

      await expect(
        updatePaymentStatus({
          paymentId,
          nextStatus: PaymentStatus.SUCCEEDED,
          actor: {
            type: "ADMIN",
            adminId,
          },
        }),
      ).rejects.toMatchObject({
        code: "ONLINE_PAYMENT_VERIFICATION_REQUIRED",
        statusCode: 403,
      });

      expect(txMock.payment.updateMany).not.toHaveBeenCalled();
    });

    it("should reject manual payment confirmation from a non-PENDING status", async () => {
      const payment = createPayment({
        status: PaymentStatus.FAILED,
      });

      txMock.payment.findUnique.mockResolvedValue(payment);

      await expect(
        updatePaymentStatus({
          paymentId,
          nextStatus: PaymentStatus.SUCCEEDED,
          actor: {
            type: "ADMIN",
            adminId,
          },
        }),
      ).rejects.toMatchObject({
        code: "INVALID_PAYMENT_STATUS_TRANSITION",
        statusCode: 400,
      });

      expect(txMock.payment.updateMany).not.toHaveBeenCalled();
    });

    it("should reject direct PARTIALLY_REFUNDED status updates", async () => {
      await expect(
        updatePaymentStatus({
          paymentId,
          nextStatus: PaymentStatus.PARTIALLY_REFUNDED,
          actor: {
            type: "ADMIN",
            adminId,
          },
        }),
      ).rejects.toMatchObject({
        code: "REFUND_STATUS_REQUIRES_REFUND_SERVICE",
        statusCode: 400,
      });

      expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    });

    it("should reject direct REFUNDED status updates", async () => {
      await expect(
        updatePaymentStatus({
          paymentId,
          nextStatus: PaymentStatus.REFUNDED,
          actor: {
            type: "ADMIN",
            adminId,
          },
        }),
      ).rejects.toMatchObject({
        code: "REFUND_STATUS_REQUIRES_REFUND_SERVICE",
        statusCode: 400,
      });

      expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    });

    it("should reject transitions from CANCELLED", async () => {
      const payment = createPayment({
        status: PaymentStatus.CANCELLED,
      });

      txMock.payment.findUnique.mockResolvedValue(payment);

      await expect(
        updatePaymentStatus({
          paymentId,
          nextStatus: PaymentStatus.PENDING,
          actor: {
            type: "ADMIN",
            adminId,
          },
        }),
      ).rejects.toMatchObject({
        code: "INVALID_PAYMENT_STATUS_TRANSITION",
        statusCode: 400,
      });

      expect(txMock.payment.updateMany).not.toHaveBeenCalled();
    });

    it("should reject transitions from REFUNDED", async () => {
      const payment = createPayment({
        status: PaymentStatus.REFUNDED,
      });

      txMock.payment.findUnique.mockResolvedValue(payment);

      await expect(
        updatePaymentStatus({
          paymentId,
          nextStatus: PaymentStatus.CANCELLED,
          actor: {
            type: "ADMIN",
            adminId,
          },
        }),
      ).rejects.toMatchObject({
        code: "INVALID_PAYMENT_STATUS_TRANSITION",
        statusCode: 400,
      });

      expect(txMock.payment.updateMany).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // Concurrency and database behavior
  // ---------------------------------------------------------------------------

  describe("concurrency and database behavior", () => {
    it("should throw a conflict when another operation changes the status", async () => {
      txMock.payment.updateMany.mockResolvedValue({
        count: 0,
      });

      await expect(
        updatePaymentStatus({
          paymentId,
          nextStatus: PaymentStatus.CANCELLED,
          actor: {
            type: "ADMIN",
            adminId,
          },
        }),
      ).rejects.toMatchObject({
        code: "PAYMENT_STATUS_CONFLICT",
        statusCode: 409,
      });

      expect(txMock.payment.updateMany).toHaveBeenCalledWith({
        where: {
          id: paymentId,
          status: PaymentStatus.PENDING,
        },
        data: {
          status: PaymentStatus.CANCELLED,
        },
      });

      // The updated payment must not be fetched after a conflict.
      expect(txMock.payment.findUnique).toHaveBeenCalledOnce();
    });

    it("should propagate database errors from payment lookup", async () => {
      const databaseError = new Error("Database connection failed");

      txMock.payment.findUnique.mockRejectedValue(databaseError);

      await expect(
        updatePaymentStatus({
          paymentId,
          nextStatus: PaymentStatus.CANCELLED,
          actor: {
            type: "ADMIN",
            adminId,
          },
        }),
      ).rejects.toThrow("Database connection failed");

      expect(txMock.payment.updateMany).not.toHaveBeenCalled();
    });

    it("should propagate database errors from updateMany", async () => {
      txMock.payment.updateMany.mockRejectedValue(
        new Error("Database update failed"),
      );

      await expect(
        updatePaymentStatus({
          paymentId,
          nextStatus: PaymentStatus.CANCELLED,
          actor: {
            type: "ADMIN",
            adminId,
          },
        }),
      ).rejects.toThrow("Database update failed");

      expect(txMock.payment.findUnique).toHaveBeenCalledOnce();
    });

    it("should propagate database errors from the final payment lookup", async () => {
      txMock.payment.findUnique
        .mockResolvedValueOnce(createPayment())
        .mockRejectedValueOnce(
          new Error("Failed to fetch updated payment"),
        );

      await expect(
        updatePaymentStatus({
          paymentId,
          nextStatus: PaymentStatus.CANCELLED,
          actor: {
            type: "ADMIN",
            adminId,
          },
        }),
      ).rejects.toThrow("Failed to fetch updated payment");

      expect(txMock.payment.updateMany).toHaveBeenCalledOnce();
    });

    it("should use a transaction for status updates", async () => {
      await updatePaymentStatus({
        paymentId,
        nextStatus: PaymentStatus.CANCELLED,
        actor: {
          type: "ADMIN",
          adminId,
        },
      });

      expect(mockedPrisma.$transaction).toHaveBeenCalledOnce();
      expect(txMock.payment.findUnique).toHaveBeenCalledTimes(2);
      expect(txMock.payment.updateMany).toHaveBeenCalledOnce();
    });
  });
});
