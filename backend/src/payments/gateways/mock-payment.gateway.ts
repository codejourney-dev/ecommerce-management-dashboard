import { randomUUID } from "node:crypto";

import type { PaymentGateway } from "./payment-gateway.interface.js";

import type {
  GatewayCallbackData,
  GatewayCallbackInput,
  GatewayCallbackStatus,
  GatewayPaymentRequest,
  GatewayPaymentResponse,
  GatewayRefundRequest,
  GatewayRefundResponse,
  GatewayRefundStatusRequest,
  GatewayRefundStatusResponse,
  GatewayVerificationRequest,
  GatewayVerificationResponse,
} from "./payment-gateway.types.js";

export interface MockPaymentGatewayOptions {
  paymentUrlBase?: string;
  callbackStatus?: GatewayCallbackStatus;
  verificationResult?: Omit<GatewayVerificationResponse, "rawResponse">;
  refundResult?: Omit<GatewayRefundResponse, "rawResponse">;
  refundStatusResult?: Omit<GatewayRefundStatusResponse, "rawResponse">;
}

export class MockPaymentGateway implements PaymentGateway {
  readonly code = "MOCK";

  private readonly paymentUrlBase: string;
  private readonly callbackStatus: GatewayCallbackStatus;
  private readonly verificationResult?: Omit<
    GatewayVerificationResponse,
    "rawResponse"
  >;
  private readonly refundResult?: Omit<GatewayRefundResponse, "rawResponse">;
  private readonly refundStatusResult?: Omit<
    GatewayRefundStatusResponse,
    "rawResponse"
  >;

  constructor(options: MockPaymentGatewayOptions = {}) {
    this.paymentUrlBase =
      options.paymentUrlBase ?? "https://mock-payment.local/pay";

    this.callbackStatus = options.callbackStatus ?? "UNKNOWN";
    this.verificationResult = options.verificationResult;
    this.refundResult = options.refundResult;
    this.refundStatusResult = options.refundStatusResult;
  }

  /** Creates a simulated payment request. No real network request is made. */
  async createPayment(
    request: GatewayPaymentRequest,
  ): Promise<GatewayPaymentResponse> {
    if (request.amountRial <= 0n) {
      throw new Error("Payment amount must be greater than zero.");
    }

    const authority = `mock_${randomUUID()}`;

    const paymentUrl =
      `${this.paymentUrlBase.replace(/\/+$/, "")}/` +
      encodeURIComponent(authority);

    return {
      authority,
      paymentUrl,
      rawResponse: {
        simulated: true,
        attemptId: request.attemptId,
        orderId: request.orderId,
        amountRial: request.amountRial.toString(),
        authority,
      },
    };
  }

  /** Parses a simulated callback. */
  parseCallback(input: GatewayCallbackInput): GatewayCallbackData {
    const authority = this.getQueryValue(input, "authority");
    const statusValue =
      this.getQueryValue(input, "status") ??
      this.getQueryValue(input, "Status");

    return {
      status: statusValue
        ? this.normalizeCallbackStatus(statusValue)
        : this.callbackStatus,
      authority,
      message: "Mock gateway callback received.",
      rawData: {
        query: input.query,
        body: input.body,
      },
    };
  }

  /** Simulates payment verification. */
  async verifyPayment(
    request: GatewayVerificationRequest,
  ): Promise<GatewayVerificationResponse> {
    if (!request.authority.trim()) {
      throw new Error("Payment authority is required.");
    }

    if (request.amountRial <= 0n) {
      throw new Error("Payment amount must be greater than zero.");
    }

    if (this.verificationResult) {
      return {
        ...this.verificationResult,
        rawResponse: {
          simulated: true,
          attemptId: request.attemptId,
          authority: request.authority,
          amountRial: request.amountRial.toString(),
        },
      };
    }

    return {
      success: true,
      transactionId: `mock_tx_${request.authority}`,
      referenceCode: `MOCK-${request.authority}`,
      message: "Mock payment verified successfully.",
      rawResponse: {
        simulated: true,
        attemptId: request.attemptId,
        authority: request.authority,
        amountRial: request.amountRial.toString(),
      },
    };
  }

  /**
   * Simulates a gateway refund.
   *
   * The configured result makes it possible to test SUCCEEDED, FAILED,
   * PENDING and UNKNOWN flows without contacting a real provider.
   */
  async refund(
    request: GatewayRefundRequest,
  ): Promise<GatewayRefundResponse> {
    this.validateRefundRequest(request);

    const defaultRefundId = `mock_refund_${request.refundId}`;

    return {
      status: this.refundResult?.status ?? "SUCCEEDED",
      gatewayRefundId:
        this.refundResult?.gatewayRefundId ?? defaultRefundId,
      message:
        this.refundResult?.message ??
        "Mock gateway refund processed successfully.",
      rawResponse: {
        simulated: true,
        refundId: request.refundId,
        paymentAttemptId: request.paymentAttemptId,
        amountRial: request.amountRial.toString(),
        idempotencyKey: request.idempotencyKey,
        configuredResult: this.refundResult ?? null,
      },
    };
  }

  /** Simulates querying the state of an existing gateway refund. */
  async getRefundStatus(
    request: GatewayRefundStatusRequest,
  ): Promise<GatewayRefundStatusResponse> {
    if (!request.refundId.trim()) {
      throw new Error("Refund ID is required.");
    }

    if (!request.paymentAttemptId.trim()) {
      throw new Error("Payment attempt ID is required.");
    }

    if (!request.idempotencyKey.trim()) {
      throw new Error("Refund idempotency key is required.");
    }

    if (this.refundStatusResult) {
      return {
        ...this.refundStatusResult,
        rawResponse: {
          simulated: true,
          refundId: request.refundId,
          paymentAttemptId: request.paymentAttemptId,
          gatewayRefundId: request.gatewayRefundId,
          idempotencyKey: request.idempotencyKey,
        },
      };
    }

    return {
      status: "UNKNOWN",
      gatewayRefundId: request.gatewayRefundId,
      message: "No mock refund status result has been configured.",
      rawResponse: {
        simulated: true,
        refundId: request.refundId,
        paymentAttemptId: request.paymentAttemptId,
        idempotencyKey: request.idempotencyKey,
      },
    };
  }

  private validateRefundRequest(request: GatewayRefundRequest): void {
    if (!request.refundId.trim()) {
      throw new Error("Refund ID is required.");
    }

    if (!request.paymentAttemptId.trim()) {
      throw new Error("Payment attempt ID is required.");
    }

    if (request.amountRial <= 0n) {
      throw new Error("Refund amount must be greater than zero.");
    }

    if (!request.idempotencyKey.trim()) {
      throw new Error("Refund idempotency key is required.");
    }

    if (!request.authority?.trim() && !request.transactionId?.trim()) {
      throw new Error(
        "A payment authority or provider transaction ID is required.",
      );
    }
  }

  private getQueryValue(
    input: GatewayCallbackInput,
    key: string,
  ): string | undefined {
    const value = input.query[key];

    if (Array.isArray(value)) {
      return value[0];
    }

    return value;
  }

  private normalizeCallbackStatus(value: string): GatewayCallbackStatus {
    switch (value.trim().toLowerCase()) {
      case "success":
      case "succeeded":
      case "paid":
      case "1":
        return "SUCCESS";

      case "failed":
      case "failure":
      case "0":
        return "FAILED";

      case "cancelled":
      case "canceled":
        return "CANCELLED";

      default:
        return "UNKNOWN";
    }
  }
}
