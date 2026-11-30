
import { describe, it, expect, vi, beforeEach } from "vitest";

import {
  PaymentGatewayRegistry,
  PaymentGatewayRegistryError,
} from "../../../src/payments/gateways/payment-gateway.registry.js";

import type { PaymentGateway } from "../../../src/payments/gateways/payment-gateway.interface.js";

import type {
  GatewayCallbackData,
  GatewayCallbackInput,
  GatewayPaymentRequest,
  GatewayPaymentResponse,
  GatewayVerificationRequest,
  GatewayVerificationResponse,
} from "../../../src/payments/gateways/payment-gateway.types.js";

function createGateway(code: string): PaymentGateway {
  return {
    code,

    createPayment: vi.fn(
      async (
        _request: GatewayPaymentRequest,
      ): Promise<GatewayPaymentResponse> => ({
        authority: "test-authority",
        paymentUrl: "https://example.test/pay",
      }),
    ),

    parseCallback: vi.fn(
      (_input: GatewayCallbackInput): GatewayCallbackData => ({
        status: "SUCCESS",
        authority: "test-authority",
      }),
    ),

    verifyPayment: vi.fn(
      async (
        _request: GatewayVerificationRequest,
      ): Promise<GatewayVerificationResponse> => ({
        success: true,
        transactionId: "test-transaction",
      }),
    ),
  };
}

describe("PaymentGatewayRegistry", () => {
  let registry: PaymentGatewayRegistry;

  beforeEach(() => {
    registry = new PaymentGatewayRegistry();
  });

  describe("register", () => {
    it("should register a gateway successfully", () => {
      const gateway = createGateway("MOCK");

      registry.register(gateway);

      expect(registry.has("MOCK")).toBe(true);
      expect(registry.get("MOCK")).toBe(gateway);
    });

    it("should normalize gateway codes to uppercase", () => {
      const gateway = createGateway("mock");

      registry.register(gateway);

      expect(registry.has("MOCK")).toBe(true);
      expect(registry.has("mock")).toBe(true);
      expect(registry.get("mock")).toBe(gateway);
    });

    it("should trim whitespace from gateway codes", () => {
      const gateway = createGateway(" MOCK ");

      registry.register(gateway);

      expect(registry.has("MOCK")).toBe(true);
      expect(registry.get(" MOCK ")).toBe(gateway);
    });

    it("should reject duplicate gateway codes", () => {
      registry.register(createGateway("MOCK"));

      expect(() => {
        registry.register(createGateway("MOCK"));
      }).toThrow(PaymentGatewayRegistryError);

      try {
        registry.register(createGateway("MOCK"));
      } catch (error) {
        expect(error).toBeInstanceOf(PaymentGatewayRegistryError);
        expect((error as PaymentGatewayRegistryError).code).toBe(
          "DUPLICATE_GATEWAY",
        );
      }
    });

    it.each(["", " ", "mock gateway", "MOCK@1", "MOCK.1", "MOCK/1"])(
      "should reject an invalid gateway code: %s",
      (code) => {
        expect(() => {
          registry.register(createGateway(code));
        }).toThrow(PaymentGatewayRegistryError);

        expect(() => {
          registry.register(createGateway(code));
        }).toThrow(
          expect.objectContaining({
            code: "INVALID_GATEWAY_CODE",
          }),
        );
      },
    );

    it("should allow different gateway codes", () => {
      const mockGateway = createGateway("MOCK");
      const anotherGateway = createGateway("ANOTHER");

      registry.register(mockGateway);
      registry.register(anotherGateway);

      expect(registry.get("MOCK")).toBe(mockGateway);
      expect(registry.get("ANOTHER")).toBe(anotherGateway);
    });
  });

  describe("get", () => {
    it("should return a registered gateway", () => {
      const gateway = createGateway("MOCK");

      registry.register(gateway);

      expect(registry.get("MOCK")).toBe(gateway);
    });

    it("should return a gateway using a case-insensitive code", () => {
      const gateway = createGateway("MOCK");

      registry.register(gateway);

      expect(registry.get("mock")).toBe(gateway);
      expect(registry.get("Mock")).toBe(gateway);
    });

    it("should throw when gateway is not registered", () => {
      expect(() => registry.get("UNKNOWN")).toThrow(
        PaymentGatewayRegistryError,
      );

      expect(() => registry.get("UNKNOWN")).toThrow(
        expect.objectContaining({
          code: "GATEWAY_NOT_FOUND",
        }),
      );
    });

    it("should reject an invalid gateway code", () => {
      expect(() => registry.get("INVALID CODE")).toThrow(
        expect.objectContaining({
          code: "INVALID_GATEWAY_CODE",
        }),
      );
    });
  });

  describe("has", () => {
    it("should return true when gateway exists", () => {
      registry.register(createGateway("MOCK"));

      expect(registry.has("MOCK")).toBe(true);
    });

    it("should return false when gateway does not exist", () => {
      expect(registry.has("UNKNOWN")).toBe(false);
    });

    it("should use normalized gateway codes", () => {
      registry.register(createGateway("MOCK"));

      expect(registry.has("mock")).toBe(true);
      expect(registry.has(" Mock ")).toBe(true);
    });
  });

  describe("getAll", () => {
    it("should return all registered gateways", () => {
      const mockGateway = createGateway("MOCK");
      const anotherGateway = createGateway("ANOTHER");

      registry.register(mockGateway);
      registry.register(anotherGateway);

      expect(registry.getAll()).toEqual([
        mockGateway,
        anotherGateway,
      ]);
    });

    it("should return an empty array when no gateways are registered", () => {
      expect(registry.getAll()).toEqual([]);
    });

    it("should return a new array instead of the internal collection", () => {
        const gateway = createGateway("MOCK");
        registry.register(gateway);
        const gateways = registry.getAll();
        // Create a mutable copy to verify that changing it
        // does not affect the registry.
        const modifiedGateways = [...gateways];
        modifiedGateways.pop();
        expect(modifiedGateways).toEqual([]);
        expect(registry.getAll()).toEqual([gateway]);
        expect(registry.has("MOCK")).toBe(true);
    });
  });
});
