import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  RefundMethod,
  RefundStatus,
} from "../../generated/prisma/client.js";

import { PaymentGatewayRegistry } from "../../src/payments/gateways/payment-gateway.registry.js";
import {
  GatewayRefundServiceError,
  initiateGatewayRefund,
  reconcileGatewayRefund,
} from "../../src/services/gateway-refund.service.js";

// Keep external dependencies isolated: these tests focus on the orchestration
// performed by gateway-refund.service.ts, not the database/refund service itself.
const mocks = vi.hoisted(() => ({
  findPaymentAttempt: vi.fn(),
  getRefundById: vi.fn(),
  markRefundProcessing: vi.fn(),
  markRefundRequiresReview: vi.fn(),
  completeRefund: vi.fn(),
  failRefund: vi.fn(),
  recordGatewayRefundReference: vi.fn(),
}));

vi.mock("../../src/config/prisma.js", () => ({
  prisma: {
    paymentAttempt: {
      findUnique: mocks.findPaymentAttempt,
    },
  },
}));

vi.mock("../../src/services/refund.service.js", () => ({
  getRefundById: mocks.getRefundById,
  markRefundProcessing: mocks.markRefundProcessing,
  markRefundRequiresReview: mocks.markRefundRequiresReview,
  completeRefund: mocks.completeRefund,
  failRefund: mocks.failRefund,
  recordGatewayRefundReference: mocks.recordGatewayRefundReference,
}));

type RefundRecord = {
  id: string;
  paymentId: string;
  orderId: string;
  paymentAttemptId: string | null;
  amountRial: bigint;
  reason: string;
  method: RefundMethod;
  status: RefundStatus;
  gatewayRefundId: string | null;
};

type PaymentAttemptRecord = {
  id: string;
  paymentId: string;
  orderId: string;
  status: string;
  authority: string | null;
  providerTransactionId: string | null;
  paymentProvider: {
    code: string;
    supportsRefund: boolean;
  };
};

const baseRefund: RefundRecord = {
  id: "refund-001",
  paymentId: "payment-001",
  orderId: "order-001",
  paymentAttemptId: "attempt-001",
  amountRial: 250_000n,
  reason: "Customer requested a refund",
  method: RefundMethod.GATEWAY,
  status: RefundStatus.PENDING,
  gatewayRefundId: null,
};

const baseAttempt: PaymentAttemptRecord = {
  id: "attempt-001",
  paymentId: "payment-001",
  orderId: "order-001",
  status: "SUCCEEDED",
  authority: "authority-123",
  providerTransactionId: "transaction-456",
  paymentProvider: {
    code: "MOCK",
    supportsRefund: true,
  },
};

let refundRecord: RefundRecord;
let paymentAttemptRecord: PaymentAttemptRecord;

function makeGateway(overrides: Record<string, unknown> = {}) {
  return {
    code: "MOCK",
    createPayment: vi.fn(),
    parseCallback: vi.fn(),
    verifyPayment: vi.fn(),
    refund: vi.fn().mockResolvedValue({
      status: "SUCCEEDED",
      gatewayRefundId: "gateway-refund-789",
      message: "Refund accepted",
    }),
    getRefundStatus: vi.fn().mockResolvedValue({
      status: "SUCCEEDED",
      gatewayRefundId: "gateway-refund-789",
      message: "Refund confirmed",
    }),
    ...overrides,
  } as any;
}

function makeRegistry(gateway?: any) {
  const registry = new PaymentGatewayRegistry();
  if (gateway) registry.register(gateway);
  return registry;
}

function setupState(
  refundOverrides: Partial<RefundRecord> = {},
  attemptOverrides: Partial<PaymentAttemptRecord> = {},
) {
  refundRecord = { ...baseRefund, ...refundOverrides };
  paymentAttemptRecord = {
    ...baseAttempt,
    ...attemptOverrides,
    paymentProvider: {
      ...baseAttempt.paymentProvider,
      ...(attemptOverrides.paymentProvider ?? {}),
    },
  };

  mocks.getRefundById.mockImplementation(async () => ({ ...refundRecord }));
  mocks.findPaymentAttempt.mockImplementation(async () => ({
    ...paymentAttemptRecord,
    paymentProvider: { ...paymentAttemptRecord.paymentProvider },
  }));

  mocks.markRefundProcessing.mockImplementation(async () => {
    refundRecord.status = RefundStatus.PROCESSING;
    return { ...refundRecord };
  });

  mocks.markRefundRequiresReview.mockImplementation(async () => {
    refundRecord.status = RefundStatus.REQUIRES_REVIEW;
    return { ...refundRecord };
  });

  mocks.completeRefund.mockImplementation(async (input: any) => {
    refundRecord.status = RefundStatus.SUCCEEDED;
    refundRecord.gatewayRefundId = input.gatewayRefundId;
    return { ...refundRecord };
  });

  mocks.failRefund.mockImplementation(async () => {
    refundRecord.status = RefundStatus.FAILED;
    return { ...refundRecord };
  });

  mocks.recordGatewayRefundReference.mockImplementation(async (input: any) => {
    refundRecord.gatewayRefundId = input.gatewayRefundId;
    return { ...refundRecord };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  setupState();
});

describe("Gateway Refund Service", () => {
  describe("initiateGatewayRefund", () => {
    it("rejects a missing input", async () => {
      await expect(
        initiateGatewayRefund(null as any, makeRegistry(makeGateway())),
      ).rejects.toMatchObject({
        name: "GatewayRefundServiceError",
        code: "INVALID_INPUT",
        statusCode: 400,
      });
    });

    it("rejects an empty refund ID", async () => {
      await expect(
        initiateGatewayRefund(
          { refundId: "   " },
          makeRegistry(makeGateway()),
        ),
      ).rejects.toMatchObject({
        name: "GatewayRefundServiceError",
        code: "REFUND_ID_REQUIRED",
        statusCode: 400,
      });
    });

    it("rejects a refund that does not use the gateway method", async () => {
      setupState({ method: RefundMethod.BANK_TRANSFER });

      await expect(
        initiateGatewayRefund(
          { refundId: baseRefund.id },
          makeRegistry(makeGateway()),
        ),
      ).rejects.toMatchObject({
        code: "REFUND_METHOD_NOT_GATEWAY",
        statusCode: 409,
      });
    });

    it("rejects a refund without a payment attempt", async () => {
      setupState({ paymentAttemptId: null });

      await expect(
        initiateGatewayRefund(
          { refundId: baseRefund.id },
          makeRegistry(makeGateway()),
        ),
      ).rejects.toMatchObject({
        code: "REFUND_PAYMENT_ATTEMPT_REQUIRED",
        statusCode: 409,
      });
      expect(mocks.findPaymentAttempt).not.toHaveBeenCalled();
    });

    it("rejects when the related payment attempt does not exist", async () => {
      mocks.findPaymentAttempt.mockResolvedValueOnce(null);

      await expect(
        initiateGatewayRefund(
          { refundId: baseRefund.id },
          makeRegistry(makeGateway()),
        ),
      ).rejects.toMatchObject({
        code: "REFUND_PAYMENT_ATTEMPT_NOT_FOUND",
        statusCode: 404,
      });
    });

    it("rejects a payment attempt belonging to another payment or order", async () => {
      setupState({}, { paymentId: "another-payment" });

      await expect(
        initiateGatewayRefund(
          { refundId: baseRefund.id },
          makeRegistry(makeGateway()),
        ),
      ).rejects.toMatchObject({
        code: "REFUND_PAYMENT_ATTEMPT_MISMATCH",
        statusCode: 409,
      });
    });

    it("rejects a payment attempt that has not succeeded", async () => {
      setupState({}, { status: "PENDING" });

      await expect(
        initiateGatewayRefund(
          { refundId: baseRefund.id },
          makeRegistry(makeGateway()),
        ),
      ).rejects.toMatchObject({
        code: "PAYMENT_ATTEMPT_NOT_SUCCEEDED",
        statusCode: 409,
      });
    });

    it("rejects a provider that does not support refunds", async () => {
      setupState(
        {},
        { paymentProvider: { code: "MOCK", supportsRefund: false } },
      );

      await expect(
        initiateGatewayRefund(
          { refundId: baseRefund.id },
          makeRegistry(makeGateway()),
        ),
      ).rejects.toMatchObject({
        code: "PAYMENT_PROVIDER_REFUND_NOT_SUPPORTED",
        statusCode: 409,
      });
    });

    it("rejects an attempt without an authority or provider transaction reference", async () => {
      setupState(
        {},
        { authority: " ", providerTransactionId: null },
      );

      await expect(
        initiateGatewayRefund(
          { refundId: baseRefund.id },
          makeRegistry(makeGateway()),
        ),
      ).rejects.toMatchObject({
        code: "PAYMENT_ATTEMPT_GATEWAY_REFERENCE_MISSING",
        statusCode: 409,
      });
    });

    it("rejects a refund that is not pending", async () => {
      setupState({ status: RefundStatus.PROCESSING });

      await expect(
        initiateGatewayRefund(
          { refundId: baseRefund.id },
          makeRegistry(makeGateway()),
        ),
      ).rejects.toMatchObject({
        code: "REFUND_NOT_PENDING",
        statusCode: 409,
      });
    });

    it("rejects when no gateway implementation is registered", async () => {
      await expect(
        initiateGatewayRefund({ refundId: baseRefund.id }, makeRegistry()),
      ).rejects.toMatchObject({
        name: "GatewayRefundServiceError",
        code: "PAYMENT_GATEWAY_NOT_REGISTERED",
        statusCode: 503,
      });
    });

    it("rejects a registered gateway without a refund method", async () => {
      const gateway = makeGateway({ refund: undefined });

      await expect(
        initiateGatewayRefund(
          { refundId: baseRefund.id },
          makeRegistry(gateway),
        ),
      ).rejects.toMatchObject({
        code: "GATEWAY_REFUND_METHOD_NOT_IMPLEMENTED",
        statusCode: 501,
      });
      expect(mocks.markRefundProcessing).not.toHaveBeenCalled();
    });

    it("marks the refund processing before sending the gateway request", async () => {
      const gateway = makeGateway({
        refund: vi.fn().mockImplementation(async () => {
          expect(mocks.markRefundProcessing).toHaveBeenCalledWith({
            refundId: baseRefund.id,
            processedByAdminId: "admin-001",
          });
          expect(refundRecord.status).toBe(RefundStatus.PROCESSING);
          return {
            status: "SUCCEEDED",
            gatewayRefundId: "gateway-refund-789",
          };
        }),
      });

      await initiateGatewayRefund(
        {
          refundId: baseRefund.id,
          processedByAdminId: "admin-001",
        },
        makeRegistry(gateway),
      );

      expect(mocks.markRefundProcessing).toHaveBeenCalledTimes(1);
      expect(gateway.refund).toHaveBeenCalledTimes(1);
    });

    it("sends the expected gateway payload and uses the refund ID as its idempotency key", async () => {
      const gateway = makeGateway();

      const result = await initiateGatewayRefund(
        { refundId: baseRefund.id },
        makeRegistry(gateway),
      );

      expect(gateway.refund).toHaveBeenCalledWith({
        refundId: baseRefund.id,
        paymentAttemptId: baseAttempt.id,
        authority: baseAttempt.authority,
        transactionId: baseAttempt.providerTransactionId,
        amountRial: baseRefund.amountRial,
        idempotencyKey: baseRefund.id,
        reason: baseRefund.reason,
        metadata: {
          orderId: baseRefund.orderId,
          paymentId: baseRefund.paymentId,
        },
      });
      expect(result).toMatchObject({
        status: "SUCCEEDED",
        gatewayRefundId: "gateway-refund-789",
      });
    });

    it("completes the internal refund when the gateway confirms success", async () => {
      const gateway = makeGateway({
        refund: vi.fn().mockResolvedValue({
          status: "SUCCEEDED",
          gatewayRefundId: "gateway-refund-success",
          message: "Paid back",
        }),
      });

      const result = await initiateGatewayRefund(
        { refundId: baseRefund.id, processedByAdminId: "admin-001" },
        makeRegistry(gateway),
      );

      expect(mocks.completeRefund).toHaveBeenCalledWith({
        refundId: baseRefund.id,
        processedByAdminId: "admin-001",
        gatewayRefundId: "gateway-refund-success",
      });
      expect(result).toMatchObject({
        status: "SUCCEEDED",
        gatewayRefundId: "gateway-refund-success",
        message: "Paid back",
      });
    });

    it("moves a reported success without a gateway refund ID to manual review", async () => {
      const gateway = makeGateway({
        refund: vi.fn().mockResolvedValue({
          status: "SUCCEEDED",
          message: "Success without reference",
        }),
      });

      const result = await initiateGatewayRefund(
        { refundId: baseRefund.id },
        makeRegistry(gateway),
      );

      expect(mocks.markRefundRequiresReview).toHaveBeenCalledWith(
        expect.objectContaining({
          refundId: baseRefund.id,
          failureCode: "GATEWAY_REFUND_REFERENCE_MISSING",
        }),
      );
      expect(result.status).toBe("REQUIRES_REVIEW");
      expect(mocks.completeRefund).not.toHaveBeenCalled();
    });

    it("marks the refund failed when the gateway definitively rejects it", async () => {
      const gateway = makeGateway({
        refund: vi.fn().mockResolvedValue({
          status: "FAILED",
          message: "Insufficient gateway balance",
        }),
      });

      const result = await initiateGatewayRefund(
        { refundId: baseRefund.id },
        makeRegistry(gateway),
      );

      expect(mocks.failRefund).toHaveBeenCalledWith({
        refundId: baseRefund.id,
        processedByAdminId: undefined,
        failureCode: "GATEWAY_REFUND_FAILED",
        failureMessage: "Insufficient gateway balance",
      });
      expect(result).toMatchObject({ status: "FAILED" });
    });

    it("stores the gateway refund reference when the initial response is pending", async () => {
      const gateway = makeGateway({
        refund: vi.fn().mockResolvedValue({
          status: "PENDING",
          gatewayRefundId: "gateway-refund-pending-123",
          message: "Accepted and awaiting settlement",
        }),
      });

      const result = await initiateGatewayRefund(
        { refundId: baseRefund.id },
        makeRegistry(gateway),
      );

      expect(result.status).toBe("PROCESSING");
      expect(result.refund.gatewayRefundId).toBe("gateway-refund-pending-123");
      expect(mocks.recordGatewayRefundReference).toHaveBeenCalledWith({
        refundId: baseRefund.id,
        processedByAdminId: undefined,
        gatewayRefundId: "gateway-refund-pending-123",
      });
    });

    it("keeps the refund processing when the gateway response is pending", async () => {
      const gateway = makeGateway({
        refund: vi.fn().mockResolvedValue({
          status: "PENDING",
          message: "Waiting for settlement",
        }),
      });

      const result = await initiateGatewayRefund(
        { refundId: baseRefund.id },
        makeRegistry(gateway),
      );

      expect(result).toMatchObject({ status: "PROCESSING" });
      expect(refundRecord.status).toBe(RefundStatus.PROCESSING);
      expect(mocks.completeRefund).not.toHaveBeenCalled();
      expect(mocks.failRefund).not.toHaveBeenCalled();
    });

    it("moves an unknown gateway outcome to manual review", async () => {
      const gateway = makeGateway({
        refund: vi.fn().mockResolvedValue({
          status: "UNKNOWN",
          message: "Could not determine result",
        }),
      });

      const result = await initiateGatewayRefund(
        { refundId: baseRefund.id },
        makeRegistry(gateway),
      );

      expect(result.status).toBe("REQUIRES_REVIEW");
      expect(mocks.markRefundRequiresReview).toHaveBeenCalledWith(
        expect.objectContaining({
          failureCode: "GATEWAY_REFUND_OUTCOME_UNKNOWN",
        }),
      );
    });

    it("moves a transport error to manual review without releasing the reservation", async () => {
      const gateway = makeGateway({
        refund: vi.fn().mockRejectedValue(new Error("Gateway timeout")),
      });

      const result = await initiateGatewayRefund(
        { refundId: baseRefund.id },
        makeRegistry(gateway),
      );

      expect(result).toMatchObject({ status: "REQUIRES_REVIEW" });
      expect(refundRecord.status).toBe(RefundStatus.REQUIRES_REVIEW);
      expect(mocks.markRefundRequiresReview).toHaveBeenCalledWith(
        expect.objectContaining({
          failureCode: "GATEWAY_REFUND_REQUEST_OUTCOME_UNKNOWN",
          failureMessage: "Gateway timeout",
        }),
      );
      expect(mocks.failRefund).not.toHaveBeenCalled();
    });
  });

  describe("reconcileGatewayRefund", () => {
    it("rejects a missing input", async () => {
      await expect(
        reconcileGatewayRefund(null as any, makeRegistry(makeGateway())),
      ).rejects.toMatchObject({
        code: "INVALID_INPUT",
        statusCode: 400,
      });
    });

    it("rejects an empty refund ID", async () => {
      await expect(
        reconcileGatewayRefund(
          { refundId: " " },
          makeRegistry(makeGateway()),
        ),
      ).rejects.toMatchObject({
        code: "REFUND_ID_REQUIRED",
        statusCode: 400,
      });
    });

    it("rejects a refund that is not processing or under review", async () => {
      await expect(
        reconcileGatewayRefund(
          { refundId: baseRefund.id },
          makeRegistry(makeGateway()),
        ),
      ).rejects.toMatchObject({
        code: "REFUND_NOT_RECONCILABLE",
        statusCode: 409,
      });
    });

    it("moves a processing refund to review when status queries are unsupported", async () => {
      setupState({ status: RefundStatus.PROCESSING });
      const gateway = makeGateway({ getRefundStatus: undefined });

      const result = await reconcileGatewayRefund(
        { refundId: baseRefund.id },
        makeRegistry(gateway),
      );

      expect(result.status).toBe("REQUIRES_REVIEW");
      expect(mocks.markRefundRequiresReview).toHaveBeenCalledWith(
        expect.objectContaining({
          failureCode: "GATEWAY_REFUND_STATUS_QUERY_NOT_SUPPORTED",
        }),
      );
      expect(gateway.refund).not.toHaveBeenCalled();
    });

    it("leaves an already reviewed refund unchanged when status queries are unsupported", async () => {
      setupState({ status: RefundStatus.REQUIRES_REVIEW });
      const gateway = makeGateway({ getRefundStatus: undefined });

      const result = await reconcileGatewayRefund(
        { refundId: baseRefund.id },
        makeRegistry(gateway),
      );

      expect(result.status).toBe("REQUIRES_REVIEW");
      expect(mocks.markRefundRequiresReview).not.toHaveBeenCalled();
      expect(gateway.refund).not.toHaveBeenCalled();
    });

    it("queries the gateway with the stored refund and payment references", async () => {
      setupState({
        status: RefundStatus.PROCESSING,
        gatewayRefundId: "gateway-refund-existing",
      });
      const gateway = makeGateway();

      await reconcileGatewayRefund(
        { refundId: baseRefund.id },
        makeRegistry(gateway),
      );

      expect(gateway.getRefundStatus).toHaveBeenCalledWith({
        refundId: baseRefund.id,
        paymentAttemptId: baseAttempt.id,
        gatewayRefundId: "gateway-refund-existing",
        idempotencyKey: baseRefund.id,
        authority: baseAttempt.authority,
        transactionId: baseAttempt.providerTransactionId,
      });
      expect(gateway.refund).not.toHaveBeenCalled();
    });

    it("completes the refund when reconciliation reports success", async () => {
      setupState({ status: RefundStatus.PROCESSING });
      const gateway = makeGateway({
        getRefundStatus: vi.fn().mockResolvedValue({
          status: "SUCCEEDED",
          gatewayRefundId: "gateway-refund-reconciled",
        }),
      });

      const result = await reconcileGatewayRefund(
        { refundId: baseRefund.id, processedByAdminId: "admin-002" },
        makeRegistry(gateway),
      );

      expect(mocks.completeRefund).toHaveBeenCalledWith({
        refundId: baseRefund.id,
        processedByAdminId: "admin-002",
        gatewayRefundId: "gateway-refund-reconciled",
      });
      expect(result).toMatchObject({
        status: "SUCCEEDED",
        gatewayRefundId: "gateway-refund-reconciled",
      });
      expect(gateway.refund).not.toHaveBeenCalled();
    });

    it("marks the refund failed when reconciliation reports a definitive failure", async () => {
      setupState({ status: RefundStatus.PROCESSING });
      const gateway = makeGateway({
        getRefundStatus: vi.fn().mockResolvedValue({
          status: "FAILED",
          message: "Provider confirms failure",
        }),
      });

      const result = await reconcileGatewayRefund(
        { refundId: baseRefund.id },
        makeRegistry(gateway),
      );

      expect(mocks.failRefund).toHaveBeenCalledWith(
        expect.objectContaining({
          refundId: baseRefund.id,
          failureCode: "GATEWAY_REFUND_FAILED",
          failureMessage: "Provider confirms failure",
        }),
      );
      expect(result.status).toBe("FAILED");
    });

    it("keeps a processing refund processing when reconciliation is still pending", async () => {
      setupState({ status: RefundStatus.PROCESSING });
      const gateway = makeGateway({
        getRefundStatus: vi.fn().mockResolvedValue({
          status: "PENDING",
          message: "Still pending",
        }),
      });

      const result = await reconcileGatewayRefund(
        { refundId: baseRefund.id },
        makeRegistry(gateway),
      );

      expect(result.status).toBe("PROCESSING");
      expect(refundRecord.status).toBe(RefundStatus.PROCESSING);
      expect(mocks.markRefundRequiresReview).not.toHaveBeenCalled();
    });

    it("preserves the review state when reconciliation remains pending", async () => {
      setupState({ status: RefundStatus.REQUIRES_REVIEW });
      const gateway = makeGateway({
        getRefundStatus: vi.fn().mockResolvedValue({
          status: "PENDING",
        }),
      });

      const result = await reconcileGatewayRefund(
        { refundId: baseRefund.id },
        makeRegistry(gateway),
      );

      expect(result.status).toBe("REQUIRES_REVIEW");
      expect(refundRecord.status).toBe(RefundStatus.REQUIRES_REVIEW);
      expect(mocks.markRefundRequiresReview).not.toHaveBeenCalled();
    });

    it("moves an unknown reconciliation result to manual review", async () => {
      setupState({ status: RefundStatus.PROCESSING });
      const gateway = makeGateway({
        getRefundStatus: vi.fn().mockResolvedValue({
          status: "UNKNOWN",
          message: "Provider cannot determine the result",
        }),
      });

      const result = await reconcileGatewayRefund(
        { refundId: baseRefund.id },
        makeRegistry(gateway),
      );

      expect(result.status).toBe("REQUIRES_REVIEW");
      expect(mocks.markRefundRequiresReview).toHaveBeenCalledWith(
        expect.objectContaining({
          failureCode: "GATEWAY_REFUND_OUTCOME_UNKNOWN",
        }),
      );
    });

    it("moves a processing refund to review when the status query throws", async () => {
      setupState({ status: RefundStatus.PROCESSING });
      const gateway = makeGateway({
        getRefundStatus: vi.fn().mockRejectedValue(
          new Error("Status endpoint unavailable"),
        ),
      });

      const result = await reconcileGatewayRefund(
        { refundId: baseRefund.id },
        makeRegistry(gateway),
      );

      expect(result.status).toBe("REQUIRES_REVIEW");
      expect(mocks.markRefundRequiresReview).toHaveBeenCalledWith(
        expect.objectContaining({
          failureCode: "GATEWAY_REFUND_STATUS_QUERY_FAILED",
          failureMessage: "Status endpoint unavailable",
        }),
      );
      expect(gateway.refund).not.toHaveBeenCalled();
    });

    it("does not change an already reviewed refund when the status query throws", async () => {
      setupState({ status: RefundStatus.REQUIRES_REVIEW });
      const gateway = makeGateway({
        getRefundStatus: vi.fn().mockRejectedValue(
          new Error("Status endpoint unavailable"),
        ),
      });

      const result = await reconcileGatewayRefund(
        { refundId: baseRefund.id },
        makeRegistry(gateway),
      );

      expect(result.status).toBe("REQUIRES_REVIEW");
      expect(refundRecord.status).toBe(RefundStatus.REQUIRES_REVIEW);
      expect(mocks.markRefundRequiresReview).not.toHaveBeenCalled();
      expect(gateway.refund).not.toHaveBeenCalled();
    });

    it("never sends a new refund request during reconciliation", async () => {
      setupState({ status: RefundStatus.PROCESSING });
      const gateway = makeGateway({
        getRefundStatus: vi.fn().mockResolvedValue({
          status: "PENDING",
        }),
      });

      await reconcileGatewayRefund(
        { refundId: baseRefund.id },
        makeRegistry(gateway),
      );

      expect(gateway.getRefundStatus).toHaveBeenCalledTimes(1);
      expect(gateway.refund).not.toHaveBeenCalled();
    });
  });

  describe("GatewayRefundServiceError", () => {
    it("exposes its name, code, status code, and optional cause", () => {
      const cause = new Error("Underlying failure");
      const error = new GatewayRefundServiceError(
        "Gateway refund failed",
        "GATEWAY_REFUND_FAILED",
        502,
        { cause },
      );

      expect(error).toBeInstanceOf(Error);
      expect(error.name).toBe("GatewayRefundServiceError");
      expect(error.message).toBe("Gateway refund failed");
      expect(error.code).toBe("GATEWAY_REFUND_FAILED");
      expect(error.statusCode).toBe(502);
      expect(error.cause).toBe(cause);
    });
  });
});
