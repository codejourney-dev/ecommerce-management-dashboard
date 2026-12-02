
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PaymentAttemptStatus } from "../../../generated/prisma/client.js";

import { prisma } from "../../../src/config/prisma.js";

import {
  createPaymentAttempt,
} from "../../../src/services/payment-attempt.service.js";

import {
  getPaymentProviderById,
} from "../../../src/services/payment-provider.service.js";

import {
  PaymentGatewayServiceError,
  startOnlinePayment,
} from "../../../src/payments/gateways/payment-gateway.service.js";

import {
  PaymentGatewayRegistry,
} from "../../../src/payments/gateways/payment-gateway.registry.js";

import type {
  PaymentGateway,
} from "../../../src/payments/gateways/payment-gateway.interface.js";

// -----------------------------------------------------------------------------
// Mocks
// -----------------------------------------------------------------------------

vi.mock("../../../src/config/prisma.js", () => ({
  prisma: {
    order: {
      findUnique: vi.fn(),
    },
    paymentAttempt: {
      updateMany: vi.fn(),
    },
    payment: {
      update: vi.fn(),
      updateMany: vi.fn(),
    },
  },
}));

vi.mock("../../../src/services/payment-attempt.service.js", () => ({
  createPaymentAttempt: vi.fn(),
}));

vi.mock("../../../src/services/payment-provider.service.js", () => ({
  getPaymentProviderById: vi.fn(),
}));

// -----------------------------------------------------------------------------
// Test Data
// -----------------------------------------------------------------------------

const provider = {
  id: "provider-1",
  name: "Mock Gateway",
  code: "mock",
  isActive: true,
  supportsRefund: false,
};

const attempt = {
  id: "attempt-1",
  paymentId: "payment-1",
  orderId: "order-1",
  providerId: provider.id,
  amountRial: 500_000n,
  status: PaymentAttemptStatus.PENDING,
};

const order = {
  orderNumber: "ORD-2026-0001",
};

const gatewayResponse = {
  authority: "mock-authority-123",
  paymentUrl: "https://mock-payment.local/pay/mock-authority-123",
};

const validInput = {
  paymentId: "payment-1",
  providerId: provider.id,
  idempotencyKey: "payment-key-001",
  callbackUrl: "https://example.com/payments/callback",
  description: "Test payment",
  metadata: {
    source: "test",
  },
};

// -----------------------------------------------------------------------------
// Mock Functions
// -----------------------------------------------------------------------------

const mockedPrisma = vi.mocked(prisma, { deep: true });

const mockedCreatePaymentAttempt = vi.mocked(createPaymentAttempt);

const mockedGetPaymentProviderById = vi.mocked(getPaymentProviderById);

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function createGateway(
  overrides: Partial<PaymentGateway> = {},
): PaymentGateway {
  return {
    code: "MOCK",

    createPayment: vi.fn().mockResolvedValue(gatewayResponse),

    parseCallback: vi.fn(),

    verifyPayment: vi.fn(),

    ...overrides,
  } as PaymentGateway;
}

function createRegistry(gateway: PaymentGateway) {
  const registry = new PaymentGatewayRegistry();

  registry.register(gateway);

  return registry;
}

function setupSuccessfulFlow() {
  const gateway = createGateway();
  const registry = createRegistry(gateway);

  mockedGetPaymentProviderById.mockResolvedValue(provider as never);

  mockedCreatePaymentAttempt.mockResolvedValue(attempt as never);

  mockedPrisma.order.findUnique.mockResolvedValue(order as never);

  mockedPrisma.paymentAttempt.updateMany
    .mockResolvedValueOnce({ count: 1 } as never)
    .mockResolvedValueOnce({ count: 1 } as never);

  return {
    gateway,
    registry,
  };
}

// -----------------------------------------------------------------------------
// Tests
// -----------------------------------------------------------------------------

describe("Payment Gateway Service", () => {
  beforeEach(() => {
    // Reset call history and queued mock implementations between tests.
    vi.resetAllMocks();
  });

  // ---------------------------------------------------------------------------
  // Input Validation
  // ---------------------------------------------------------------------------

  describe("Input Validation", () => {
    it("should reject an invalid input", async () => {
      const registry = new PaymentGatewayRegistry();

      await expect(
        startOnlinePayment(null as never, registry),
      ).rejects.toMatchObject({
            code: "INVALID_INPUT",
            statusCode: 400,
        });

      expect(mockedGetPaymentProviderById).not.toHaveBeenCalled();
      expect(mockedCreatePaymentAttempt).not.toHaveBeenCalled();
    });

    it("should reject an empty payment ID", async () => {
      const registry = new PaymentGatewayRegistry();

      await expect(
        startOnlinePayment(
          {
            ...validInput,
            paymentId: " ",
          },
          registry,
        ),
      ).rejects.toMatchObject({
        code: "PAYMENT_ID_REQUIRED",
        statusCode: 400,
      });
    });

    it("should reject an empty provider ID", async () => {
      const registry = new PaymentGatewayRegistry();

      await expect(
        startOnlinePayment(
          {
            ...validInput,
            providerId: " ",
          },
          registry,
        ),
      ).rejects.toMatchObject({
        code: "PROVIDER_ID_REQUIRED",
        statusCode: 400,
      });
    });

    it("should reject an empty idempotency key", async () => {
      const registry = new PaymentGatewayRegistry();

      await expect(
        startOnlinePayment(
          {
            ...validInput,
            idempotencyKey: " ",
          },
          registry,
        ),
      ).rejects.toMatchObject({
        code: "IDEMPOTENCY_KEY_REQUIRED",
        statusCode: 400,
      });
    });

    it("should reject an idempotency key longer than 100 characters", async () => {
      const registry = new PaymentGatewayRegistry();

      await expect(
        startOnlinePayment(
          {
            ...validInput,
            idempotencyKey: "a".repeat(101),
          },
          registry,
        ),
      ).rejects.toMatchObject({
        code: "IDEMPOTENCY_KEY_TOO_LONG",
        statusCode: 400,
      });
    });

    it("should accept an idempotency key with exactly 100 characters", async () => {
      const { registry } = setupSuccessfulFlow();

      const result = await startOnlinePayment(
        {
          ...validInput,
          idempotencyKey: "a".repeat(100),
        },
        registry,
      );

      expect(result.attemptId).toBe(attempt.id);

      expect(mockedCreatePaymentAttempt).toHaveBeenCalledWith({
        paymentId: validInput.paymentId,
        providerId: validInput.providerId,
        idempotencyKey: "a".repeat(100),
      });
    });

    it("should reject an invalid callback URL", async () => {
      const registry = new PaymentGatewayRegistry();

      await expect(
        startOnlinePayment(
          {
            ...validInput,
            callbackUrl: "not-a-valid-url",
          },
          registry,
        ),
      ).rejects.toMatchObject({
        code: "INVALID_CALLBACK_URL",
        statusCode: 400,
      });
    });

    it("should reject HTTP callback URLs outside localhost", async () => {
      const registry = new PaymentGatewayRegistry();

      await expect(
        startOnlinePayment(
          {
            ...validInput,
            callbackUrl: "http://example.com/callback",
          },
          registry,
        ),
      ).rejects.toMatchObject({
        code: "INVALID_CALLBACK_URL",
        statusCode: 400,
      });
    });

    it("should accept HTTPS callback URLs", async () => {
      const { registry } = setupSuccessfulFlow();

      await expect(
        startOnlinePayment(
          validInput,
          registry,
        ),
      ).resolves.toBeDefined();
    });

    it("should accept localhost HTTP callback URLs for development", async () => {
      const { registry } = setupSuccessfulFlow();

      await expect(
        startOnlinePayment(
          {
            ...validInput,
            callbackUrl: "http://localhost:3000/callback",
          },
          registry,
        ),
      ).resolves.toBeDefined();
    });
  });

  // ---------------------------------------------------------------------------
  // Provider Validation
  // ---------------------------------------------------------------------------

  describe("Provider Validation", () => {
    it("should retrieve the provider by ID", async () => {
      const { registry } = setupSuccessfulFlow();

      await startOnlinePayment(validInput, registry);

      expect(mockedGetPaymentProviderById).toHaveBeenCalledWith(
        provider.id,
      );
    });

    it("should reject an inactive provider", async () => {
      const registry = new PaymentGatewayRegistry();

      mockedGetPaymentProviderById.mockResolvedValue({
        ...provider,
        isActive: false,
      } as never);

      await expect(
        startOnlinePayment(validInput, registry),
      ).rejects.toMatchObject({
        code: "PAYMENT_PROVIDER_INACTIVE",
        statusCode: 409,
      });

      expect(mockedCreatePaymentAttempt).not.toHaveBeenCalled();
    });

    it("should reject an unregistered gateway", async () => {
      const registry = new PaymentGatewayRegistry();

      mockedGetPaymentProviderById.mockResolvedValue(
        provider as never,
      );

      await expect(
        startOnlinePayment(validInput, registry),
      ).rejects.toMatchObject({
        code: "PAYMENT_GATEWAY_NOT_REGISTERED",
        statusCode: 503,
      });

      expect(mockedCreatePaymentAttempt).not.toHaveBeenCalled();
    });

    it("should propagate provider lookup errors", async () => {
      const registry = new PaymentGatewayRegistry();

      const error = new Error("Provider lookup failed");

      mockedGetPaymentProviderById.mockRejectedValue(error);

      await expect(
        startOnlinePayment(validInput, registry),
      ).rejects.toBe(error);

      expect(mockedCreatePaymentAttempt).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // Payment Attempt
  // ---------------------------------------------------------------------------

  describe("Payment Attempt", () => {
    it("should create a payment attempt", async () => {
      const { registry } = setupSuccessfulFlow();

      await startOnlinePayment(validInput, registry);

      expect(mockedCreatePaymentAttempt).toHaveBeenCalledWith({
        paymentId: validInput.paymentId,
        providerId: validInput.providerId,
        idempotencyKey: validInput.idempotencyKey,
      });
    });

    it("should reject an initiated attempt when its gateway response is not available", async () => {
      const gateway = createGateway();
      const registry = createRegistry(gateway);

      mockedGetPaymentProviderById.mockResolvedValue(provider as never);

      mockedCreatePaymentAttempt.mockResolvedValue({
        ...attempt,
        status: PaymentAttemptStatus.INITIATED,
      } as never);

      await expect(
        startOnlinePayment(validInput, registry),
      ).rejects.toMatchObject({
        code: "PAYMENT_ATTEMPT_RESPONSE_NOT_AVAILABLE",
        statusCode: 409,
      });

      expect(mockedPrisma.order.findUnique).not.toHaveBeenCalled();

      expect(gateway.createPayment).not.toHaveBeenCalled();
    });

    it("should retrieve the associated order number", async () => {
      const { registry } = setupSuccessfulFlow();

      await startOnlinePayment(validInput, registry);

      expect(mockedPrisma.order.findUnique).toHaveBeenCalledWith({
        where: {
          id: attempt.orderId,
        },
        select: {
          orderNumber: true,
        },
      });
    });

    it("should reject when the associated order does not exist", async () => {
      const { registry, gateway } = setupSuccessfulFlow();

      mockedPrisma.order.findUnique.mockResolvedValue(null as never);

      await expect(
        startOnlinePayment(validInput, registry),
      ).rejects.toMatchObject({
        code: "ORDER_NOT_FOUND",
        statusCode: 404,
      });

      expect(gateway.createPayment).not.toHaveBeenCalled();

      expect(mockedPrisma.paymentAttempt.updateMany).not.toHaveBeenCalled();
    });

    it("should atomically claim a pending attempt", async () => {
      const { registry } = setupSuccessfulFlow();

      await startOnlinePayment(validInput, registry);

      expect(mockedPrisma.paymentAttempt.updateMany).toHaveBeenNthCalledWith(
        1,
        {
          where: {
            id: attempt.id,
            status: PaymentAttemptStatus.PENDING,
          },
          data: expect.objectContaining({
            status: PaymentAttemptStatus.INITIATED,
            initiatedAt: expect.any(Date),
            failureCode: null,
            failureMessage: null,
          }),
        },
      );
    });

    it("should reject when another request has already claimed the attempt", async () => {
      const gateway = createGateway();
      const registry = createRegistry(gateway);

      mockedGetPaymentProviderById.mockResolvedValue(provider as never);

      mockedCreatePaymentAttempt.mockResolvedValue(attempt as never);

      mockedPrisma.order.findUnique.mockResolvedValue(order as never);

      mockedPrisma.paymentAttempt.updateMany
        .mockReset()
        .mockResolvedValueOnce({ count: 0 } as never);

      await expect(
        startOnlinePayment(validInput, registry),
      ).rejects.toMatchObject({
        code: "PAYMENT_ATTEMPT_ALREADY_STARTED",
        statusCode: 409,
      });

      expect(gateway.createPayment).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // Gateway Request
  // ---------------------------------------------------------------------------

  describe("Gateway Request", () => {
    it("should send the correct payment request to the gateway", async () => {
      const { registry, gateway } = setupSuccessfulFlow();

      await startOnlinePayment(validInput, registry);

      expect(gateway.createPayment).toHaveBeenCalledWith({
        attemptId: attempt.id,
        orderId: attempt.orderId,
        orderNumber: order.orderNumber,
        amountRial: attempt.amountRial,
        callbackUrl: new URL(validInput.callbackUrl).toString(),
        description: validInput.description,
        metadata: validInput.metadata,
      });
    });

    it("should return the gateway payment URL and authority", async () => {
      const { registry } = setupSuccessfulFlow();

      const result = await startOnlinePayment(
        validInput,
        registry,
      );

      expect(result).toEqual({
        attemptId: attempt.id,
        authority: gatewayResponse.authority,
        paymentUrl: gatewayResponse.paymentUrl,
        provider: {
          id: provider.id,
          name: provider.name,
          code: provider.code,
        },
      });
    });

    it("should persist the gateway authority", async () => {
      const { registry } = setupSuccessfulFlow();

      await startOnlinePayment(validInput, registry);

      expect(mockedPrisma.paymentAttempt.updateMany).toHaveBeenNthCalledWith(
        2,
        {
          where: {
            id: attempt.id,
            status: PaymentAttemptStatus.INITIATED,
          },
          data: {
            authority: gatewayResponse.authority,
            paymentUrl: gatewayResponse.paymentUrl,
            expiresAt: null,
          },
        },
      );
    });

    it("should return expiresAt when provided by the gateway", async () => {
      const expiresAt = new Date("2026-12-01T12:00:00.000Z");

      const gateway = createGateway({
        createPayment: vi.fn().mockResolvedValue({
          ...gatewayResponse,
          expiresAt,
        }),
      });

      const registry = createRegistry(gateway);

      mockedGetPaymentProviderById.mockResolvedValue(provider as never);

      mockedCreatePaymentAttempt.mockResolvedValue(attempt as never);

      mockedPrisma.order.findUnique.mockResolvedValue(order as never);

      mockedPrisma.paymentAttempt.updateMany
        .mockResolvedValueOnce({ count: 1 } as never)
        .mockResolvedValueOnce({ count: 1 } as never);

      const result = await startOnlinePayment(
        validInput,
        registry,
      );

      expect(result.expiresAt).toEqual(expiresAt);
    });

    it("should normalize the authority before returning and persisting it", async () => {
      const gateway = createGateway({
        createPayment: vi.fn().mockResolvedValue({
          authority: "  authority-123  ",
          paymentUrl: gatewayResponse.paymentUrl,
        }),
      });

      const registry = createRegistry(gateway);

      mockedGetPaymentProviderById.mockResolvedValue(provider as never);

      mockedCreatePaymentAttempt.mockResolvedValue(attempt as never);

      mockedPrisma.order.findUnique.mockResolvedValue(order as never);

      mockedPrisma.paymentAttempt.updateMany
        .mockResolvedValueOnce({ count: 1 } as never)
        .mockResolvedValueOnce({ count: 1 } as never);

      const result = await startOnlinePayment(validInput, registry);

      expect(result.authority).toBe("authority-123");

      expect(mockedPrisma.paymentAttempt.updateMany).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          data: expect.objectContaining({
            authority: "authority-123",
            paymentUrl: gatewayResponse.paymentUrl,
            expiresAt: null,
          }),
        }),
      );
    });
  });

  // ---------------------------------------------------------------------------
  // Gateway Errors
  // ---------------------------------------------------------------------------

  describe("Gateway Errors", () => {
    it("should mark the attempt as failed when gateway request fails", async () => {
      const gateway = createGateway({
        createPayment: vi.fn().mockRejectedValue(
          new Error("Gateway unavailable"),
        ),
      });

      const registry = createRegistry(gateway);

      mockedGetPaymentProviderById.mockResolvedValue(provider as never);

      mockedCreatePaymentAttempt.mockResolvedValue(attempt as never);

      mockedPrisma.order.findUnique.mockResolvedValue(order as never);

      mockedPrisma.paymentAttempt.updateMany
        .mockResolvedValueOnce({ count: 1 } as never)
        .mockResolvedValueOnce({ count: 1 } as never);

      await expect(
        startOnlinePayment(validInput, registry),
      ).rejects.toMatchObject({
        code: "GATEWAY_PAYMENT_REQUEST_FAILED",
        statusCode: 502,
      });

      expect(mockedPrisma.paymentAttempt.updateMany).toHaveBeenNthCalledWith(
        2,
        {
          where: {
            id: attempt.id,
            status: PaymentAttemptStatus.INITIATED,
          },
          data: {
            status: PaymentAttemptStatus.FAILED,
            failureCode: "GATEWAY_PAYMENT_REQUEST_FAILED",
            failureMessage:
              "The payment gateway could not create a payment request.",
            completedAt: expect.any(Date),
          },
        },
      );
    });

    it("should mark the attempt as failed when gateway returns an empty authority", async () => {
      const gateway = createGateway({
        createPayment: vi.fn().mockResolvedValue({
          authority: " ",
          paymentUrl: gatewayResponse.paymentUrl,
        }),
      });

      const registry = createRegistry(gateway);

      mockedGetPaymentProviderById.mockResolvedValue(provider as never);

      mockedCreatePaymentAttempt.mockResolvedValue(attempt as never);

      mockedPrisma.order.findUnique.mockResolvedValue(order as never);

      mockedPrisma.paymentAttempt.updateMany
        .mockResolvedValueOnce({ count: 1 } as never)
        .mockResolvedValueOnce({ count: 1 } as never);

      await expect(
        startOnlinePayment(validInput, registry),
      ).rejects.toMatchObject({
        code: "GATEWAY_PAYMENT_REQUEST_FAILED",
        statusCode: 502,
      });
    });

    it("should mark the attempt as failed when gateway returns an invalid payment URL", async () => {
      const gateway = createGateway({
        createPayment: vi.fn().mockResolvedValue({
          authority: "authority-123",
          paymentUrl: "not-a-valid-url",
        }),
      });

      const registry = createRegistry(gateway);

      mockedGetPaymentProviderById.mockResolvedValue(provider as never);

      mockedCreatePaymentAttempt.mockResolvedValue(attempt as never);

      mockedPrisma.order.findUnique.mockResolvedValue(order as never);

      mockedPrisma.paymentAttempt.updateMany
        .mockResolvedValueOnce({ count: 1 } as never)
        .mockResolvedValueOnce({ count: 1 } as never);

      await expect(
        startOnlinePayment(validInput, registry),
      ).rejects.toMatchObject({
        code: "GATEWAY_PAYMENT_REQUEST_FAILED",
        statusCode: 502,
      });
    });

    it("should reject unsupported payment URL protocols", async () => {
      const gateway = createGateway({
        createPayment: vi.fn().mockResolvedValue({
          authority: "authority-123",
          paymentUrl: "javascript:alert(1)",
        }),
      });

      const registry = createRegistry(gateway);

      mockedGetPaymentProviderById.mockResolvedValue(provider as never);

      mockedCreatePaymentAttempt.mockResolvedValue(attempt as never);

      mockedPrisma.order.findUnique.mockResolvedValue(order as never);

      mockedPrisma.paymentAttempt.updateMany
        .mockResolvedValueOnce({ count: 1 } as never)
        .mockResolvedValueOnce({ count: 1 } as never);

      await expect(
        startOnlinePayment(validInput, registry),
      ).rejects.toMatchObject({
        code: "GATEWAY_PAYMENT_REQUEST_FAILED",
        statusCode: 502,
      });
    });

    it("should return a specific error when failure status cannot be saved", async () => {
      const gateway = createGateway({
        createPayment: vi.fn().mockRejectedValue(
          new Error("Gateway unavailable"),
        ),
      });

      const registry = createRegistry(gateway);

      mockedGetPaymentProviderById.mockResolvedValue(provider as never);

      mockedCreatePaymentAttempt.mockResolvedValue(attempt as never);

      mockedPrisma.order.findUnique.mockResolvedValue(order as never);

      mockedPrisma.paymentAttempt.updateMany
        .mockResolvedValueOnce({ count: 1 } as never)
        .mockRejectedValueOnce(new Error("Database unavailable"));

      await expect(
        startOnlinePayment(validInput, registry),
      ).rejects.toMatchObject({
        code: "PAYMENT_ATTEMPT_FAILURE_UPDATE_FAILED",
        statusCode: 500,
      });
    });

    it("should reject when the authority cannot be persisted", async () => {
      const { registry } = setupSuccessfulFlow();

      mockedPrisma.paymentAttempt.updateMany
        .mockReset()
        .mockResolvedValueOnce({ count: 1 } as never)
        .mockRejectedValueOnce(new Error("Database unavailable"));

      await expect(
        startOnlinePayment(validInput, registry),
      ).rejects.toMatchObject({
        code: "GATEWAY_RESPONSE_PERSISTENCE_FAILED",
        statusCode: 500,
      });
    });

    it("should reject when authority persistence affects no attempt", async () => {
      const { registry } = setupSuccessfulFlow();

      mockedPrisma.paymentAttempt.updateMany
        .mockReset()
        .mockResolvedValueOnce({ count: 1 } as never)
        .mockResolvedValueOnce({ count: 0 } as never);

      await expect(
        startOnlinePayment(validInput, registry),
      ).rejects.toMatchObject({
        code: "GATEWAY_RESPONSE_PERSISTENCE_FAILED",
        statusCode: 500,
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Payment Integrity
  // ---------------------------------------------------------------------------

  describe("Payment Integrity", () => {
    it("should not update the payment status during gateway initiation", async () => {
      const { registry } = setupSuccessfulFlow();

      await startOnlinePayment(validInput, registry);

      expect(mockedPrisma.payment.update).not.toHaveBeenCalled();
      expect(mockedPrisma.payment.updateMany).not.toHaveBeenCalled();
    });
  });
});
