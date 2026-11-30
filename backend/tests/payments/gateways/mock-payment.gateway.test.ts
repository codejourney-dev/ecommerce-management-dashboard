
import { describe, it, expect, beforeEach } from "vitest";

import { MockPaymentGateway } from "../../../src/payments/gateways/mock-payment.gateway.js";

import type {
  GatewayCallbackInput,
  GatewayPaymentRequest,
  GatewayVerificationRequest,
} from "../../../src/payments/gateways/payment-gateway.types.js";

function createPaymentRequest(
  overrides: Partial<GatewayPaymentRequest> = {},
): GatewayPaymentRequest {
  return {
    attemptId: "attempt-123",
    orderId: "order-123",
    orderNumber: "ORD-1001",
    amountRial: 500_000n,
    callbackUrl: "https://example.test/payment/callback",
    description: "Test payment",
    metadata: {
      source: "test",
    },
    ...overrides,
  };
}

function createVerificationRequest(
  overrides: Partial<GatewayVerificationRequest> = {},
): GatewayVerificationRequest {
  return {
    attemptId: "attempt-123",
    authority: "mock_test-authority",
    amountRial: 500_000n,
    ...overrides,
  };
}

function createCallbackInput(
  query: GatewayCallbackInput["query"] = {},
): GatewayCallbackInput {
  return {
    query,
    headers: {},
  };
}

describe("MockPaymentGateway", () => {
  let gateway: MockPaymentGateway;

  beforeEach(() => {
    gateway = new MockPaymentGateway();
  });

  describe("gateway configuration", () => {
    it("should use MOCK as its gateway code", () => {
      expect(gateway.code).toBe("MOCK");
    });

    it("should use the default payment URL base", async () => {
      const result = await gateway.createPayment(
        createPaymentRequest(),
      );

      expect(result.paymentUrl).toMatch(
        /^https:\/\/mock-payment\.local\/pay\//,
      );
    });

    it("should use a custom payment URL base", async () => {
      const customGateway = new MockPaymentGateway({
        paymentUrlBase: "https://custom.test/checkout",
      });

      const result = await customGateway.createPayment(
        createPaymentRequest(),
      );

      expect(result.paymentUrl).toMatch(
        /^https:\/\/custom\.test\/checkout\//,
      );
    });

    it("should remove trailing slashes from the payment URL base", async () => {
      const customGateway = new MockPaymentGateway({
        paymentUrlBase: "https://custom.test/checkout///",
      });

      const result = await customGateway.createPayment(
        createPaymentRequest(),
      );

      expect(result.paymentUrl).toMatch(
        /^https:\/\/custom\.test\/checkout\//,
      );
    });
  });

  describe("createPayment", () => {
    it("should create a payment request successfully", async () => {
      const result = await gateway.createPayment(
        createPaymentRequest(),
      );

      expect(result.authority).toMatch(/^mock_/);
      expect(result.paymentUrl).toContain(result.authority);
    });

    it("should generate a unique authority for each request", async () => {
      const firstResult = await gateway.createPayment(
        createPaymentRequest(),
      );

      const secondResult = await gateway.createPayment(
        createPaymentRequest(),
      );

      expect(firstResult.authority).not.toBe(
        secondResult.authority,
      );
    });

    it("should return a valid payment URL", async () => {
      const result = await gateway.createPayment(
        createPaymentRequest(),
      );

      expect(() => new URL(result.paymentUrl)).not.toThrow();
    });

    it("should encode the authority in the payment URL", async () => {
      const result = await gateway.createPayment(
        createPaymentRequest(),
      );

      const url = new URL(result.paymentUrl);
      const authorityFromUrl = decodeURIComponent(
        url.pathname.split("/").pop() ?? "",
      );

      expect(authorityFromUrl).toBe(result.authority);
    });

    it("should include simulated payment information in rawResponse", async () => {
      const request = createPaymentRequest();

      const result = await gateway.createPayment(request);

      expect(result.rawResponse).toEqual(
        expect.objectContaining({
          simulated: true,
          attemptId: request.attemptId,
          orderId: request.orderId,
          amountRial: request.amountRial.toString(),
          authority: result.authority,
        }),
      );
    });

    it("should reject a zero payment amount", async () => {
      await expect(
        gateway.createPayment(
          createPaymentRequest({ amountRial: 0n }),
        ),
      ).rejects.toThrow("Payment amount must be greater than zero.");
    });

    it("should reject a negative payment amount", async () => {
      await expect(
        gateway.createPayment(
          createPaymentRequest({ amountRial: -100n }),
        ),
      ).rejects.toThrow("Payment amount must be greater than zero.");
    });
  });

  describe("parseCallback", () => {
    it("should parse a successful callback", () => {
      const result = gateway.parseCallback(
        createCallbackInput({
          authority: "mock_authority_123",
          status: "success",
        }),
      );

      expect(result.status).toBe("SUCCESS");
      expect(result.authority).toBe("mock_authority_123");
    });

    it("should parse a failed callback", () => {
      const result = gateway.parseCallback(
        createCallbackInput({
          authority: "mock_authority_123",
          status: "failed",
        }),
      );

      expect(result.status).toBe("FAILED");
    });

    it("should parse a cancelled callback", () => {
      const result = gateway.parseCallback(
        createCallbackInput({
          status: "cancelled",
        }),
      );

      expect(result.status).toBe("CANCELLED");
    });

    it.each(["success", "succeeded", "paid", "1"])(
      "should normalize success status: %s",
      (status) => {
        const result = gateway.parseCallback(
          createCallbackInput({ status }),
        );

        expect(result.status).toBe("SUCCESS");
      },
    );

    it.each(["failed", "failure", "0"])(
      "should normalize failed status: %s",
      (status) => {
        const result = gateway.parseCallback(
          createCallbackInput({ status }),
        );

        expect(result.status).toBe("FAILED");
      },
    );

    it.each(["cancelled", "canceled"])(
      "should normalize cancelled status: %s",
      (status) => {
        const result = gateway.parseCallback(
          createCallbackInput({ status }),
        );

        expect(result.status).toBe("CANCELLED");
      },
    );

    it("should return UNKNOWN for an unrecognized status", () => {
      const result = gateway.parseCallback(
        createCallbackInput({
          status: "something-else",
        }),
      );

      expect(result.status).toBe("UNKNOWN");
    });

    it("should return UNKNOWN when callback status is missing", () => {
      const result = gateway.parseCallback(
        createCallbackInput({
          authority: "mock_authority_123",
        }),
      );

      expect(result.status).toBe("UNKNOWN");
    });

    it("should use the configured callback status when status is missing", () => {
      const configuredGateway = new MockPaymentGateway({
        callbackStatus: "SUCCESS",
      });

      const result = configuredGateway.parseCallback(
        createCallbackInput({
          authority: "mock_authority_123",
        }),
      );

      expect(result.status).toBe("SUCCESS");
    });

    it("should support the Status query parameter", () => {
      const result = gateway.parseCallback(
        createCallbackInput({
          Status: "success",
        }),
      );

      expect(result.status).toBe("SUCCESS");
    });

    it("should use the first value when a query parameter is an array", () => {
      const result = gateway.parseCallback(
        createCallbackInput({
          authority: ["authority-123", "authority-456"],
          status: ["success", "failed"],
        }),
      );

      expect(result.authority).toBe("authority-123");
      expect(result.status).toBe("SUCCESS");
    });

    it("should preserve callback query and body in rawData", () => {
      const input: GatewayCallbackInput = {
        query: {
          authority: "authority-123",
          status: "success",
        },
        body: {
          source: "test",
        },
        headers: {
          "content-type": "application/json",
        },
      };

      const result = gateway.parseCallback(input);

      expect(result.rawData).toEqual({
        query: input.query,
        body: input.body,
      });
    });

    it("should return a callback message", () => {
      const result = gateway.parseCallback(
        createCallbackInput(),
      );

      expect(result.message).toBe(
        "Mock gateway callback received.",
      );
    });
  });

  describe("verifyPayment", () => {
    it("should verify a payment successfully by default", async () => {
      const result = await gateway.verifyPayment(
        createVerificationRequest(),
      );

      expect(result.success).toBe(true);
      expect(result.transactionId).toMatch(/^mock_tx_/);
      expect(result.referenceCode).toMatch(/^MOCK-/);
    });

    it("should generate transaction information from the authority", async () => {
      const request = createVerificationRequest({
        authority: "mock_authority_123",
      });

      const result = await gateway.verifyPayment(request);

      expect(result.transactionId).toBe(
        "mock_tx_mock_authority_123",
      );

      expect(result.referenceCode).toBe(
        "MOCK-mock_authority_123",
      );
    });

    it("should include simulated verification information in rawResponse", async () => {
      const request = createVerificationRequest();

      const result = await gateway.verifyPayment(request);

      expect(result.rawResponse).toEqual(
        expect.objectContaining({
          simulated: true,
          attemptId: request.attemptId,
          authority: request.authority,
          amountRial: request.amountRial.toString(),
        }),
      );
    });

    it("should reject an empty authority", async () => {
      await expect(
        gateway.verifyPayment(
          createVerificationRequest({ authority: " " }),
        ),
      ).rejects.toThrow("Payment authority is required.");
    });

    it("should reject a zero verification amount", async () => {
      await expect(
        gateway.verifyPayment(
          createVerificationRequest({ amountRial: 0n }),
        ),
      ).rejects.toThrow("Payment amount must be greater than zero.");
    });

    it("should reject a negative verification amount", async () => {
      await expect(
        gateway.verifyPayment(
          createVerificationRequest({ amountRial: -100n }),
        ),
      ).rejects.toThrow("Payment amount must be greater than zero.");
    });

    it("should simulate a failed verification", async () => {
      const failedGateway = new MockPaymentGateway({
        verificationResult: {
          success: false,
          message: "Simulated payment failure.",
        },
      });

      const result = await failedGateway.verifyPayment(
        createVerificationRequest(),
      );

      expect(result.success).toBe(false);
      expect(result.message).toBe(
        "Simulated payment failure.",
      );
      expect(result.transactionId).toBeUndefined();
    });

    it("should return configured verification details", async () => {
      const configuredGateway = new MockPaymentGateway({
        verificationResult: {
          success: true,
          transactionId: "custom-transaction",
          referenceCode: "CUSTOM-REF",
          cardLastFour: "1234",
          message: "Custom verification result.",
        },
      });

      const result = await configuredGateway.verifyPayment(
        createVerificationRequest(),
      );

      expect(result).toEqual(
        expect.objectContaining({
          success: true,
          transactionId: "custom-transaction",
          referenceCode: "CUSTOM-REF",
          cardLastFour: "1234",
          message: "Custom verification result.",
        }),
      );

      expect(result.rawResponse).toEqual(
        expect.objectContaining({
          simulated: true,
        }),
      );
    });
  });
});
