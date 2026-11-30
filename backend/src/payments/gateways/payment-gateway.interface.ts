
import type {
  GatewayCallbackData,
  GatewayCallbackInput,
  GatewayPaymentRequest,
  GatewayPaymentResponse,
  GatewayVerificationRequest,
  GatewayVerificationResponse,
  GatewayWebhookEvent,
  GatewayWebhookInput,
} from "./payment-gateway.types.js";

export interface PaymentGateway {
  /**
   * Unique gateway identifier.
   * Example: ZARINPAL, IDPAY, MOCK
   */
  readonly code: string;

  /**
   * Creates a payment request with the payment provider.
   */
  createPayment(
    request: GatewayPaymentRequest,
  ): Promise<GatewayPaymentResponse>;

  /**
   * Parses and normalizes the callback received from the provider.
   * This operation alone does NOT confirm a successful payment.
   */
  parseCallback(
    input: GatewayCallbackInput,
  ): GatewayCallbackData;

  /**
   * Verifies a payment directly with the provider.
   * This is the authoritative confirmation step.
   */
  verifyPayment(
    request: GatewayVerificationRequest,
  ): Promise<GatewayVerificationResponse>;

  /**
   * Verifies and normalizes a webhook event.
   * Optional because not every provider supports webhooks.
   *
   * Implementations must validate the provider's signature
   * or other required authentication mechanism.
   */
  verifyWebhook?(
    input: GatewayWebhookInput,
  ): Promise<GatewayWebhookEvent>;
}
