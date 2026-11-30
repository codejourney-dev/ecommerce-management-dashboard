
import { Router } from "express";

import {
  createPaymentCallbackController,
} from "../controllers/payment-callback.controller.js";

import type {
  PaymentGatewayRegistry,
} from "../payments/gateways/payment-gateway.registry.js";

// -----------------------------------------------------------------------------
// Payment Callback Routes
// -----------------------------------------------------------------------------

export const createPaymentCallbackRouter = (
  registry: PaymentGatewayRegistry,
) => {
  const router = Router();

  const paymentCallbackController =
    createPaymentCallbackController(registry);

  // POST /:providerCode
  router.post(
    "/:providerCode",
    paymentCallbackController,
  );

  return router;
};
