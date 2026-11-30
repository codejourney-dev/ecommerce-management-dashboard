
import type { Request, Response, NextFunction } from "express";

import {
  processPaymentCallback,
} from "../services/payment-callback.service.js";

import type {
  GatewayCallbackInput,
} from "../payments/gateways/payment-gateway.types.js";

import type {
  PaymentGatewayRegistry,
} from "../payments/gateways/payment-gateway.registry.js";

// -----------------------------------------------------------------------------
// Controller Error
// -----------------------------------------------------------------------------

class PaymentCallbackControllerError extends Error {
  constructor(
    public readonly code: string,
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);

    this.name = "PaymentCallbackControllerError";
  }
}

// -----------------------------------------------------------------------------
// Callback Input Helpers
// -----------------------------------------------------------------------------

function getCallbackQuery(
  query: Request["query"],
): GatewayCallbackInput["query"] {
  const result: GatewayCallbackInput["query"] = {};

  for (const [key, value] of Object.entries(query)) {
    if (typeof value === "string") {
      result[key] = value;
      continue;
    }

    if (
      Array.isArray(value) &&
      value.every((item) => typeof item === "string")
    ) {
      result[key] = value;
      continue;
    }

    if (value !== undefined) {
      throw new PaymentCallbackControllerError(
        "INVALID_CALLBACK_QUERY",
        400,
        `Invalid callback query parameter: ${key}.`,
      );
    }
  }

  return result;
}

function getCallbackHeaders(
  headers: Request["headers"],
): GatewayCallbackInput["headers"] {
  const result: GatewayCallbackInput["headers"] = {};

  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string" || Array.isArray(value)) {
      result[key] = value;
    }
  }

  return result;
}

// -----------------------------------------------------------------------------
// Payment Callback Controller
// -----------------------------------------------------------------------------

export const createPaymentCallbackController = (
  registry: PaymentGatewayRegistry,
) => {
  return async (
    req: Request<{ providerCode: string }>,
    res: Response,
    next: NextFunction,
  ) => {
    try {
      const providerCode = req.params.providerCode;

      if (
        typeof providerCode !== "string" ||
        !providerCode.trim()
      ) {
        throw new PaymentCallbackControllerError(
          "PROVIDER_CODE_REQUIRED",
          400,
          "Payment provider code is required.",
        );
      }

      const callback: GatewayCallbackInput = {
        query: getCallbackQuery(req.query),
        body: req.body,
        headers: getCallbackHeaders(req.headers),
      };

      const result = await processPaymentCallback(
        {
          providerCode,
          callback,
        },
        registry,
      );

      return res.status(200).json({
        success: true,
        data: result,
      });
    } catch (error) {
      next(error);
    }
  };
};
