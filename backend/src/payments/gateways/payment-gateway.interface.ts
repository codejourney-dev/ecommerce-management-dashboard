import type {
  GatewayCallbackData,
  GatewayCallbackInput,
  GatewayPaymentRequest,
  GatewayPaymentResponse,
  GatewayRefundRequest,
  GatewayRefundResponse,
  GatewayRefundStatusRequest,
  GatewayRefundStatusResponse,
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

  /** Creates a payment request with the payment provider. */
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

  /** Verifies a payment directly with the provider. */
  verifyPayment(
    request: GatewayVerificationRequest,
  ): Promise<GatewayVerificationResponse>;

  /**
   * Initiates a refund with the provider.
   *
   * Optional because not every payment provider supports refunds.
   * The application must also check PaymentProvider.supportsRefund before
   * calling this method. Implementations must honor idempotencyKey.
   */
  refund?(
    request: GatewayRefundRequest,
  ): Promise<GatewayRefundResponse>;

  /**
   * Retrieves the current state of a previously initiated refund.
   *
   * Optional because some providers do not expose refund-status queries.
   * If absent, an uncertain result must be handled through reconciliation,
   * not assumed to be a failure.
   */
  getRefundStatus?(
    request: GatewayRefundStatusRequest,
  ): Promise<GatewayRefundStatusResponse>;

  /**
   * Verifies and normalizes a webhook event.
   * Optional because not every provider supports webhooks.
   *
   * Implementations must validate the provider's signature or other
   * required authentication mechanism.
   */
  verifyWebhook?(
    input: GatewayWebhookInput,
  ): Promise<GatewayWebhookEvent>;
}
