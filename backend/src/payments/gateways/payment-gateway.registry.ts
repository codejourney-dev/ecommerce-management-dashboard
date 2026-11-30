
import type { PaymentGateway } from "./payment-gateway.interface.js";

export class PaymentGatewayRegistryError extends Error {
  constructor(
    public readonly code:
      | "INVALID_GATEWAY_CODE"
      | "DUPLICATE_GATEWAY"
      | "GATEWAY_NOT_FOUND",
    message: string,
  ) {
    super(message);
    this.name = "PaymentGatewayRegistryError";
  }
}

export class PaymentGatewayRegistry {
  private readonly gateways = new Map<string, PaymentGateway>();

  /**
   * Normalizes gateway codes to uppercase.
   */
  private normalizeCode(code: string): string {
    const normalizedCode = code.trim().toUpperCase();

    if (!/^[A-Z0-9_-]+$/.test(normalizedCode)) {
      throw new PaymentGatewayRegistryError(
        "INVALID_GATEWAY_CODE",
        "Gateway code is invalid.",
      );
    }

    return normalizedCode;
  }

  /**
   * Registers a payment gateway.
   */
  register(gateway: PaymentGateway): void {
    const code = this.normalizeCode(gateway.code);

    if (this.gateways.has(code)) {
      throw new PaymentGatewayRegistryError(
        "DUPLICATE_GATEWAY",
        `Gateway "${code}" is already registered.`,
      );
    }

    this.gateways.set(code, gateway);
  }

  /**
   * Returns a registered gateway by its code.
   */
  get(code: string): PaymentGateway {
    const normalizedCode = this.normalizeCode(code);
    const gateway = this.gateways.get(normalizedCode);

    if (!gateway) {
      throw new PaymentGatewayRegistryError(
        "GATEWAY_NOT_FOUND",
        `Gateway "${normalizedCode}" is not registered.`,
      );
    }

    return gateway;
  }

  /**
   * Checks whether a gateway is registered.
   */
  has(code: string): boolean {
    const normalizedCode = this.normalizeCode(code);

    return this.gateways.has(normalizedCode);
  }

  /**
   * Returns all registered gateways.
   */
  getAll(): readonly PaymentGateway[] {
    return Array.from(this.gateways.values());
  }
}
