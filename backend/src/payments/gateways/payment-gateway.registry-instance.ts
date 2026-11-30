
import { PaymentGatewayRegistry } from "./payment-gateway.registry.js";
import { MockPaymentGateway } from "./mock-payment.gateway.js";

export const paymentGatewayRegistry = new PaymentGatewayRegistry();

paymentGatewayRegistry.register(new MockPaymentGateway());
