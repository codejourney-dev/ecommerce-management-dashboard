
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  OrderStatus,
  PaymentAttemptStatus,
  PaymentMethod,
  PaymentStatus,
} from "../../generated/prisma/client.js";

import { prisma } from "../../src/config/prisma.js";

import {
  updateOrderStatusInTransaction,
} from "../../src/services/order-status.service.js";

import {
  getPaymentAttemptByProviderAndAuthority,
} from "../../src/services/payment-attempt.service.js";

import {
  getPaymentProviderByCode,
} from "../../src/services/payment-provider.service.js";

import {
  updatePaymentStatusInTransaction,
} from "../../src/services/payment-status.service.js";

import {
  PaymentCallbackServiceError,
  processPaymentCallback,
} from "../../src/services/payment-callback.service.js";

import {
  PaymentGatewayRegistry,
} from "../../src/payments/gateways/payment-gateway.registry.js";

import type {
  PaymentGateway,
} from "../../src/payments/gateways/payment-gateway.interface.js";

// -----------------------------------------------------------------------------
// Mocks
// -----------------------------------------------------------------------------

vi.mock("../../src/config/prisma.js", () => ({
  prisma: {
    $transaction: vi.fn(),
  },
}));

vi.mock("../../src/services/order-status.service.js", () => ({
  updateOrderStatusInTransaction: vi.fn(),
}));

vi.mock("../../src/services/payment-attempt.service.js", () => ({
  getPaymentAttemptByProviderAndAuthority: vi.fn(),
}));

vi.mock("../../src/services/payment-provider.service.js", () => ({
  getPaymentProviderByCode: vi.fn(),
}));

vi.mock("../../src/services/payment-status.service.js", () => ({
  updatePaymentStatusInTransaction: vi.fn(),
}));

// -----------------------------------------------------------------------------
// Test Data
// -----------------------------------------------------------------------------

const provider = {
  id: "provider-1",
  name: "Mock Gateway",
  code: "MOCK",
  isActive: true,
  supportsRefund: false,
};

const order = {
  id: "order-1",
  orderNumber: "ORD-2026-0001",
  status: OrderStatus.PENDING,
  paymentDeadlineAt: new Date("2099-12-31T23:59:59.999Z"),
};

const payment = {
  id: "payment-1",
  orderId: order.id,
  method: PaymentMethod.ONLINE,
  amountRial: 500_000n,
  status: PaymentStatus.PROCESSING,
  referenceCode: null,
  cardLastFour: null,
  note: null,
  orders: order,
};

const attempt = {
  id: "attempt-1",
  paymentId: payment.id,
  orderId: order.id,
  providerId: provider.id,
  authority: "authority-123",
  amountRial: 500_000n,
  status: PaymentAttemptStatus.INITIATED,
  providerTransactionId: null,
  payment,
};

const callbackInput = {
  providerCode: "MOCK",
  callback: {
    query: {
      Authority: "authority-123",
      Status: "OK",
    },
    headers: {},
  },
};

const successfulCallback = {
  status: "SUCCESS" as const,
  authority: "authority-123",
};

const successfulVerification = {
  success: true,
  transactionId: "transaction-123",
  referenceCode: "reference-123",
  cardLastFour: "1234",
};

// -----------------------------------------------------------------------------
// Mock References
// -----------------------------------------------------------------------------

const mockedPrisma = vi.mocked(prisma, { deep: true });

const mockedGetPaymentProviderByCode = vi.mocked(
  getPaymentProviderByCode,
);

const mockedGetPaymentAttemptByProviderAndAuthority = vi.mocked(
  getPaymentAttemptByProviderAndAuthority,
);

const mockedUpdatePaymentStatus = vi.mocked(
  updatePaymentStatusInTransaction,
);

const mockedUpdateOrderStatus = vi.mocked(
  updateOrderStatusInTransaction,
);

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function createGateway(
  overrides: Partial<PaymentGateway> = {},
): PaymentGateway {
  return {
    code: "MOCK",
    createPayment: vi.fn(),
    parseCallback: vi.fn().mockResolvedValue(successfulCallback),
    verifyPayment: vi.fn().mockResolvedValue(successfulVerification),
    ...overrides,
  } as PaymentGateway;
}

function createRegistry(
  gateway: PaymentGateway = createGateway(),
): PaymentGatewayRegistry {
  const registry = new PaymentGatewayRegistry();
  registry.register(gateway);
  return registry;
}

function createTransactionMock() {
  return {
    paymentAttempt: {
      findUnique: vi.fn().mockResolvedValue(attempt),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    payment: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  };
}

function setupSuccessfulFlow(
  options: {
    gateway?: PaymentGateway;
    currentAttempt?: typeof attempt;
    initialAttempt?: typeof attempt;
  } = {},
) {
  const gateway = options.gateway ?? createGateway();
  const registry = createRegistry(gateway);
  const tx = createTransactionMock();

  const initialAttempt = options.initialAttempt ?? attempt;
  const currentAttempt = options.currentAttempt ?? attempt;

  mockedGetPaymentProviderByCode.mockResolvedValue(provider as never);

  mockedGetPaymentAttemptByProviderAndAuthority.mockResolvedValue(
    initialAttempt as never,
  );

  tx.paymentAttempt.findUnique.mockResolvedValue(
    currentAttempt as never,
  );

  mockedPrisma.$transaction.mockImplementation(
    (async (callback: unknown) => {
      return (callback as (transaction: unknown) => Promise<unknown>)(tx);
    }) as never,
  );

  return {
    gateway,
    registry,
    tx,
  };
}

// -----------------------------------------------------------------------------
// Tests
// -----------------------------------------------------------------------------

describe("Payment Callback Service", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  // ---------------------------------------------------------------------------
  // Input Validation
  // ---------------------------------------------------------------------------

  describe("Input Validation", () => {
    it("should reject an empty input", async () => {
      const registry = new PaymentGatewayRegistry();

      await expect(
        processPaymentCallback(
          null as never,
          registry,
        ),
      ).rejects.toMatchObject({
        code: "INVALID_INPUT",
        statusCode: 400,
      });

      expect(mockedGetPaymentProviderByCode).not.toHaveBeenCalled();
    });

    it("should reject an empty provider code", async () => {
      const registry = new PaymentGatewayRegistry();

      await expect(
        processPaymentCallback(
          {
            providerCode: " ",
            callback: callbackInput.callback,
          },
          registry,
        ),
      ).rejects.toMatchObject({
        code: "PROVIDER_CODE_REQUIRED",
        statusCode: 400,
      });
    });

    it("should reject a missing callback object", async () => {
      const registry = new PaymentGatewayRegistry();

      await expect(
        processPaymentCallback(
          {
            providerCode: "MOCK",
            callback: null as never,
          },
          registry,
        ),
      ).rejects.toMatchObject({
        code: "INVALID_CALLBACK_INPUT",
        statusCode: 400,
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Provider and Gateway
  // ---------------------------------------------------------------------------

  describe("Provider and Gateway", () => {
    it("should retrieve the provider by code", async () => {
      const { registry } = setupSuccessfulFlow();

      await processPaymentCallback(callbackInput, registry);

      expect(mockedGetPaymentProviderByCode).toHaveBeenCalledWith("MOCK");
    });

    it("should normalize the provider code", async () => {
      const { registry } = setupSuccessfulFlow();

      await processPaymentCallback(
        {
          ...callbackInput,
          providerCode: "  MOCK  ",
        },
        registry,
      );

      expect(mockedGetPaymentProviderByCode).toHaveBeenCalledWith("MOCK");
    });

    it("should reject an unregistered gateway", async () => {
      mockedGetPaymentProviderByCode.mockResolvedValue(provider as never);

      const registry = new PaymentGatewayRegistry();

      await expect(
        processPaymentCallback(callbackInput, registry),
      ).rejects.toMatchObject({
        code: "PAYMENT_GATEWAY_NOT_REGISTERED",
        statusCode: 503,
      });
    });

    it("should propagate provider lookup errors", async () => {
      const error = new Error("Provider lookup failed");

      mockedGetPaymentProviderByCode.mockRejectedValue(error);

      await expect(
        processPaymentCallback(
          callbackInput,
          new PaymentGatewayRegistry(),
        ),
      ).rejects.toBe(error);
    });
  });

  // ---------------------------------------------------------------------------
  // Callback Parsing
  // ---------------------------------------------------------------------------

  describe("Callback Parsing", () => {
    it("should parse the callback using the registered gateway", async () => {
      const gateway = createGateway();
      const { registry } = setupSuccessfulFlow({ gateway });

      await processPaymentCallback(callbackInput, registry);

      expect(gateway.parseCallback).toHaveBeenCalledWith(
        callbackInput.callback,
      );
    });

    it("should wrap gateway parsing errors", async () => {
      const gateway = createGateway({
        parseCallback: vi.fn().mockRejectedValue(
          new Error("Invalid callback"),
        ),
      });

      const { registry } = setupSuccessfulFlow({ gateway });

      await expect(
        processPaymentCallback(callbackInput, registry),
      ).rejects.toMatchObject({
        code: "PAYMENT_CALLBACK_PARSE_FAILED",
        statusCode: 400,
      });
    });

    it.each(["FAILED", "CANCELLED", "UNKNOWN"] as const)(
      "should not modify payment state for a %s callback",
      async (status) => {
        const gateway = createGateway({
          parseCallback: vi.fn().mockResolvedValue({
            status,
            authority: "authority-123",
          }),
        });

        const { registry } = setupSuccessfulFlow({ gateway });

        const result = await processPaymentCallback(
          callbackInput,
          registry,
        );

        expect(result).toEqual({
          status: "NOT_SUCCESSFUL",
          callbackStatus: status,
        });

        expect(gateway.verifyPayment).not.toHaveBeenCalled();
        expect(
          mockedGetPaymentAttemptByProviderAndAuthority,
        ).not.toHaveBeenCalled();

        expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
      },
    );
  });

  // ---------------------------------------------------------------------------
  // Attempt Lookup and Validation
  // ---------------------------------------------------------------------------

  describe("Attempt Lookup and Validation", () => {
    it("should reject a successful callback without authority", async () => {
      const gateway = createGateway({
        parseCallback: vi.fn().mockResolvedValue({
          status: "SUCCESS",
        }),
      });

      const { registry } = setupSuccessfulFlow({ gateway });

      await expect(
        processPaymentCallback(callbackInput, registry),
      ).rejects.toMatchObject({
        code: "PAYMENT_AUTHORITY_REQUIRED",
        statusCode: 400,
      });
    });

    it("should retrieve the attempt by provider and authority", async () => {
      const { registry } = setupSuccessfulFlow();

      await processPaymentCallback(callbackInput, registry);

      expect(
        mockedGetPaymentAttemptByProviderAndAuthority,
      ).toHaveBeenCalledWith(
        provider.id,
        "authority-123",
      );
    });

    it("should reject an unknown payment attempt", async () => {
      const { registry } = setupSuccessfulFlow();

      mockedGetPaymentAttemptByProviderAndAuthority.mockResolvedValue(
        null,
      );

      await expect(
        processPaymentCallback(callbackInput, registry),
      ).rejects.toMatchObject({
        code: "PAYMENT_ATTEMPT_NOT_FOUND",
        statusCode: 404,
      });
    });

    it("should reject a non-online payment", async () => {
      const invalidAttempt = {
        ...attempt,
        payment: {
          ...payment,
          method: PaymentMethod.CASH,
        },
      };

      const { registry } = setupSuccessfulFlow({
        initialAttempt: invalidAttempt as never,
      });

      await expect(
        processPaymentCallback(callbackInput, registry),
      ).rejects.toMatchObject({
        code: "ONLINE_PAYMENT_REQUIRED",
        statusCode: 409,
      });
    });

    it("should reject an attempt with a non-positive amount", async () => {
      const invalidAttempt = {
        ...attempt,
        amountRial: 0n,
      };

      const { registry } = setupSuccessfulFlow({
        initialAttempt: invalidAttempt as never,
      });

      await expect(
        processPaymentCallback(callbackInput, registry),
      ).rejects.toMatchObject({
        code: "PAYMENT_ATTEMPT_AMOUNT_MISMATCH",
        statusCode: 409,
      });
    });

    it("should reject an attempt amount that differs from payment amount", async () => {
      const invalidAttempt = {
        ...attempt,
        amountRial: 400_000n,
      };

      const { registry } = setupSuccessfulFlow({
        initialAttempt: invalidAttempt as never,
      });

      await expect(
        processPaymentCallback(callbackInput, registry),
      ).rejects.toMatchObject({
        code: "PAYMENT_ATTEMPT_AMOUNT_MISMATCH",
        statusCode: 409,
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Idempotency
  // ---------------------------------------------------------------------------

  describe("Idempotency", () => {
    it("should return ALREADY_PROCESSED for a successful attempt", async () => {
      const successfulAttempt = {
        ...attempt,
        status: PaymentAttemptStatus.SUCCEEDED,
        payment: {
          ...payment,
          status: PaymentStatus.SUCCEEDED,
        },
      };

      const gateway = createGateway();
      const { registry } = setupSuccessfulFlow({
        gateway,
        initialAttempt: successfulAttempt as never,
      });

      const result = await processPaymentCallback(
        callbackInput,
        registry,
      );

      expect(result).toEqual({
        status: "ALREADY_PROCESSED",
        attemptId: attempt.id,
        paymentId: payment.id,
        orderId: order.id,
        requiresManualReconciliation: false,
      });

      expect(gateway.verifyPayment).not.toHaveBeenCalled();
      expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    });

    it("should require reconciliation when a previously successful attempt belongs to a cancelled order", async () => {
      const successfulAttempt = {
        ...attempt,
        status: PaymentAttemptStatus.SUCCEEDED,
        payment: {
          ...payment,
          status: PaymentStatus.SUCCEEDED,
          orders: {
            ...order,
            status: OrderStatus.CANCELLED,
          },
        },
      };

      const { registry } = setupSuccessfulFlow({
        initialAttempt: successfulAttempt as never,
      });

      const result = await processPaymentCallback(
        callbackInput,
        registry,
      );

      expect(result).toMatchObject({
        status: "ALREADY_PROCESSED",
        requiresManualReconciliation: true,
      });
    });

    it("should reject an attempt that is not verifiable", async () => {
      const pendingAttempt = {
        ...attempt,
        status: PaymentAttemptStatus.PENDING,
      };

      const gateway = createGateway();
      const { registry } = setupSuccessfulFlow({
        gateway,
        initialAttempt: pendingAttempt as never,
      });

      await expect(
        processPaymentCallback(callbackInput, registry),
      ).rejects.toMatchObject({
        code: "PAYMENT_ATTEMPT_NOT_VERIFIABLE",
        statusCode: 409,
      });

      expect(gateway.verifyPayment).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // Gateway Verification
  // ---------------------------------------------------------------------------

  describe("Gateway Verification", () => {
    it("should verify the transaction using stored amount and authority", async () => {
      const gateway = createGateway();
      const { registry } = setupSuccessfulFlow({ gateway });

      await processPaymentCallback(callbackInput, registry);

      expect(gateway.verifyPayment).toHaveBeenCalledWith({
        attemptId: attempt.id,
        authority: attempt.authority,
        amountRial: attempt.amountRial,
      });
    });

    it("should wrap gateway verification errors", async () => {
      const gateway = createGateway({
        verifyPayment: vi.fn().mockRejectedValue(
          new Error("Gateway unavailable"),
        ),
      });

      const { registry } = setupSuccessfulFlow({ gateway });

      await expect(
        processPaymentCallback(callbackInput, registry),
      ).rejects.toMatchObject({
        code: "PAYMENT_GATEWAY_VERIFICATION_FAILED",
        statusCode: 502,
      });

      expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    });

    it("should return VERIFICATION_FAILED when the gateway rejects verification", async () => {
      const gateway = createGateway({
        verifyPayment: vi.fn().mockResolvedValue({
          success: false,
          message: "Transaction not found",
        }),
      });

      const { registry } = setupSuccessfulFlow({ gateway });

      const result = await processPaymentCallback(
        callbackInput,
        registry,
      );

      expect(result).toEqual({
        status: "VERIFICATION_FAILED",
        attemptId: attempt.id,
        paymentId: payment.id,
      });

      expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // Successful Transaction
  // ---------------------------------------------------------------------------

  describe("Successful Transaction", () => {
    it("should process a verified payment successfully", async () => {
      const { registry } = setupSuccessfulFlow();

      const result = await processPaymentCallback(
        callbackInput,
        registry,
      );

      expect(result).toEqual({
        status: "SUCCEEDED",
        attemptId: attempt.id,
        paymentId: payment.id,
        orderId: order.id,
        requiresManualReconciliation: false,
        duplicatePayment: false,
      });
    });

    it("should execute all database changes inside a transaction", async () => {
      const { registry } = setupSuccessfulFlow();

      await processPaymentCallback(callbackInput, registry);

      expect(mockedPrisma.$transaction).toHaveBeenCalledTimes(1);
    });

    it("should re-read the attempt inside the transaction", async () => {
      const { registry, tx } = setupSuccessfulFlow();

      await processPaymentCallback(callbackInput, registry);

      expect(tx.paymentAttempt.findUnique).toHaveBeenCalledWith({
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
    });

    it("should mark the attempt as SUCCEEDED", async () => {
      const { registry, tx } = setupSuccessfulFlow();

      await processPaymentCallback(callbackInput, registry);

      expect(tx.paymentAttempt.updateMany).toHaveBeenCalledWith({
        where: {
          id: attempt.id,
          status: PaymentAttemptStatus.INITIATED,
        },
        data: expect.objectContaining({
          status: PaymentAttemptStatus.SUCCEEDED,
          providerTransactionId: "transaction-123",
          completedAt: expect.any(Date),
          failureCode: null,
          failureMessage: null,
        }),
      });
    });

    it("should update payment status from PROCESSING to SUCCEEDED", async () => {
      const { registry } = setupSuccessfulFlow();

      await processPaymentCallback(callbackInput, registry);

      expect(mockedUpdatePaymentStatus).toHaveBeenCalledWith(
        expect.anything(),
        {
          paymentId: payment.id,
          nextStatus: PaymentStatus.SUCCEEDED,
          actor: {
            type: "SYSTEM",
          },
        },
      );
    });

    it("should persist the provider reference details", async () => {
      const { registry, tx } = setupSuccessfulFlow();

      await processPaymentCallback(callbackInput, registry);

      expect(tx.payment.updateMany).toHaveBeenCalledWith({
        where: {
          id: payment.id,
          status: PaymentStatus.SUCCEEDED,
        },
        data: {
          referenceCode: "reference-123",
          cardLastFour: "1234",
        },
      });
    });

    it("should confirm a pending order when payment succeeds before its deadline", async () => {
      const { registry } = setupSuccessfulFlow();

      await processPaymentCallback(callbackInput, registry);

      expect(mockedUpdateOrderStatus).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          orderId: order.id,
          newStatus: OrderStatus.CONFIRMED,
          changedBy: null,
        }),
      );
    });

    it("should not change an order that is already confirmed", async () => {
      const confirmedAttempt = {
        ...attempt,
        payment: {
          ...payment,
          orders: {
            ...order,
            status: OrderStatus.CONFIRMED,
          },
        },
      };

      const { registry } = setupSuccessfulFlow({
        currentAttempt: confirmedAttempt as never,
      });

      await processPaymentCallback(callbackInput, registry);

      expect(mockedUpdateOrderStatus).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // Late and Duplicate Payments
  // ---------------------------------------------------------------------------

  describe("Late and Duplicate Payments", () => {
    it("should cancel a pending order when verified payment arrives after deadline", async () => {
      const expiredOrder = {
        ...order,
        paymentDeadlineAt: new Date("2020-01-01T00:00:00.000Z"),
      };

      const expiredAttempt = {
        ...attempt,
        payment: {
          ...payment,
          orders: expiredOrder,
        },
      };

      const { registry } = setupSuccessfulFlow({
        currentAttempt: expiredAttempt as never,
      });

      await processPaymentCallback(callbackInput, registry);

      expect(mockedUpdateOrderStatus).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          orderId: order.id,
          newStatus: OrderStatus.CANCELLED,
        }),
      );
    });

    it("should flag a successful payment after the order deadline for reconciliation", async () => {
      const expiredOrder = {
        ...order,
        paymentDeadlineAt: new Date("2020-01-01T00:00:00.000Z"),
      };

      const expiredAttempt = {
        ...attempt,
        payment: {
          ...payment,
          orders: expiredOrder,
        },
      };

      const { registry } = setupSuccessfulFlow({
        currentAttempt: expiredAttempt as never,
      });

      const result = await processPaymentCallback(
        callbackInput,
        registry,
      );

      expect(result).toMatchObject({
        status: "SUCCEEDED",
        requiresManualReconciliation: true,
      });
    });

    it("should flag a second successful attempt as a duplicate payment", async () => {
      const alreadyPaidAttempt = {
        ...attempt,
        payment: {
          ...payment,
          status: PaymentStatus.SUCCEEDED,
        },
      };

      const { registry } = setupSuccessfulFlow({
        currentAttempt: alreadyPaidAttempt as never,
      });

      const result = await processPaymentCallback(
        callbackInput,
        registry,
      );

      expect(result).toMatchObject({
        status: "SUCCEEDED",
        duplicatePayment: true,
        requiresManualReconciliation: true,
      });

      expect(mockedUpdatePaymentStatus).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // Transaction Errors and Concurrency
  // ---------------------------------------------------------------------------

  describe("Transaction Errors and Concurrency", () => {
    it("should reject when the attempt no longer exists inside the transaction", async () => {
      const { registry, tx } = setupSuccessfulFlow();

      tx.paymentAttempt.findUnique.mockResolvedValue(null);

      await expect(
        processPaymentCallback(callbackInput, registry),
      ).rejects.toMatchObject({
        code: "PAYMENT_ATTEMPT_NOT_FOUND",
        statusCode: 404,
      });
    });

    it("should reject when provider identity changes inside the transaction", async () => {
      const { registry, tx } = setupSuccessfulFlow();

      tx.paymentAttempt.findUnique.mockResolvedValue({
        ...attempt,
        providerId: "another-provider",
      } as never);

      await expect(
        processPaymentCallback(callbackInput, registry),
      ).rejects.toMatchObject({
        code: "PAYMENT_ATTEMPT_IDENTITY_MISMATCH",
        statusCode: 409,
      });
    });

    it("should reject when authority changes inside the transaction", async () => {
      const { registry, tx } = setupSuccessfulFlow();

      tx.paymentAttempt.findUnique.mockResolvedValue({
        ...attempt,
        authority: "another-authority",
      } as never);

      await expect(
        processPaymentCallback(callbackInput, registry),
      ).rejects.toMatchObject({
        code: "PAYMENT_ATTEMPT_IDENTITY_MISMATCH",
        statusCode: 409,
      });
    });

    it("should reject when the attempt status changes during verification", async () => {
      const { registry, tx } = setupSuccessfulFlow();

      tx.paymentAttempt.findUnique.mockResolvedValue({
        ...attempt,
        status: PaymentAttemptStatus.PENDING,
      } as never);

      await expect(
        processPaymentCallback(callbackInput, registry),
      ).rejects.toMatchObject({
        code: "PAYMENT_ATTEMPT_STATUS_CONFLICT",
        statusCode: 409,
      });
    });

    it("should reject when another operation updates the attempt first", async () => {
      const { registry, tx } = setupSuccessfulFlow();

      tx.paymentAttempt.updateMany.mockResolvedValue({
        count: 0,
      } as never);

      await expect(
        processPaymentCallback(callbackInput, registry),
      ).rejects.toMatchObject({
        code: "PAYMENT_ATTEMPT_STATUS_CONFLICT",
        statusCode: 409,
      });
    });

    it("should reject when payment status changes unexpectedly", async () => {
      const { registry } = setupSuccessfulFlow();

      mockedUpdatePaymentStatus.mockRejectedValue(
        new PaymentCallbackServiceError(
          "PAYMENT_STATUS_CONFLICT",
          409,
          "Payment status conflict.",
        ),
      );

      await expect(
        processPaymentCallback(callbackInput, registry),
      ).rejects.toMatchObject({
        code: "PAYMENT_STATUS_CONFLICT",
        statusCode: 409,
      });
    });

    it("should map a duplicate provider transaction ID to a conflict", async () => {
      const { registry } = setupSuccessfulFlow();

      mockedUpdatePaymentStatus.mockRejectedValue({
        code: "P2002",
      });

      await expect(
        processPaymentCallback(callbackInput, registry),
      ).rejects.toMatchObject({
        code: "PAYMENT_GATEWAY_TRANSACTION_ALREADY_RECORDED",
        statusCode: 409,
      });
    });
  });
});
