
import { randomUUID } from "node:crypto";

import type { PaymentGateway } from "./payment-gateway.interface.js";

import type {
  GatewayCallbackData,
  GatewayCallbackInput,
  GatewayCallbackStatus,
  GatewayPaymentRequest,
  GatewayPaymentResponse,
  GatewayVerificationRequest,
  GatewayVerificationResponse,
} from "./payment-gateway.types.js";

export interface MockPaymentGatewayOptions {
  paymentUrlBase?: string;
  callbackStatus?: GatewayCallbackStatus;
  verificationResult?: Omit<
    GatewayVerificationResponse,
    "rawResponse"
  >;
}

export class MockPaymentGateway implements PaymentGateway {
  readonly code = "MOCK";

  private readonly paymentUrlBase: string;
  private readonly callbackStatus: GatewayCallbackStatus;
  private readonly verificationResult?: Omit<
    GatewayVerificationResponse,
    "rawResponse"
  >;

  constructor(options: MockPaymentGatewayOptions = {}) {
    this.paymentUrlBase =
      options.paymentUrlBase ?? "https://mock-payment.local/pay";

    this.callbackStatus = options.callbackStatus ?? "UNKNOWN";
    this.verificationResult = options.verificationResult;
  }

  /**
   * Creates a simulated payment request.
   * No real network request is made.
   */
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

  /**
   * Parses a simulated callback.
   */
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

  /**
   * Simulates payment verification.
   */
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

  private normalizeCallbackStatus(
    value: string,
  ): GatewayCallbackStatus {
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
