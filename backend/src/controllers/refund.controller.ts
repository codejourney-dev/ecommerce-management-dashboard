import type { Request, RequestHandler } from "express";
import {
  RefundMethod,
  RefundStatus,
} from "../../generated/prisma/client.js";
import { isUuid } from "../utils/validation/uuid.js";
import {
  RefundServiceError,
  createRefund,
  getRefundById,
  getRefunds,
  getRefundableAmount,
  markRefundProcessing,
  markRefundRequiresReview,
  completeRefund,
  failRefund,
  type CreateRefundInput,
  type RefundListQuery,
} from "../services/refund.service.js";
import {
  GatewayRefundServiceError,
  initiateGatewayRefund,
  reconcileGatewayRefund,
} from "../services/gateway-refund.service.js";
import { paymentGatewayRegistry } from "../payments/gateways/payment-gateway.registry-instance.js";

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

type ControllerResult = {
  data: unknown;
  message: string;
  statusCode?: number;
};

type ControllerAction = (req: Request) => Promise<ControllerResult>;

// -----------------------------------------------------------------------------
// Validation helpers
// -----------------------------------------------------------------------------

function throwValidationError(
  message: string,
  code = "VALIDATION_ERROR",
): never {
  throw new RefundServiceError(message, code, 400);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function getRequestBody(req: Request): Record<string, unknown> {
  if (!isObject(req.body)) {
    throwValidationError("Request body must be an object.");
  }

  return req.body;
}

function validateAllowedFields(
  body: Record<string, unknown>,
  allowedFields: readonly string[],
): void {
  const unknownField = Object.keys(body).find(
    (field) => !allowedFields.includes(field),
  );

  if (unknownField) {
    throwValidationError(
      `Unknown request field: ${unknownField}.`,
      "UNKNOWN_REQUEST_FIELD",
    );
  }
}

function validateRefundId(id: unknown): string {
  if (!isUuid(id)) {
    throwValidationError(
      "A valid refund ID is required.",
      "INVALID_REFUND_ID",
    );
  }

  return id;
}

function validatePaymentId(id: unknown): string {
  if (!isUuid(id)) {
    throwValidationError(
      "A valid payment ID is required.",
      "INVALID_PAYMENT_ID",
    );
  }

  return id;
}

function validateRequiredText(
  value: unknown,
  fieldName: string,
  maxLength: number,
): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.trim().length > maxLength
  ) {
    throwValidationError(
      `${fieldName} is required and must not exceed ${maxLength} characters.`,
      `INVALID_${fieldName.toUpperCase().replaceAll(" ", "_")}`,
    );
  }

  return value.trim();
}

function validateOptionalText(
  value: unknown,
  fieldName: string,
  maxLength: number,
): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }

  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.trim().length > maxLength
  ) {
    throwValidationError(
      `${fieldName} must be a non-empty string with a maximum length of ${maxLength} characters.`,
      `INVALID_${fieldName.toUpperCase().replaceAll(" ", "_")}`,
    );
  }

  return value.trim();
}

function validateOptionalUuid(
  value: unknown,
  fieldName: string,
): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }

  if (!isUuid(value)) {
    throwValidationError(
      `${fieldName} must be a valid UUID.`,
      `INVALID_${fieldName.toUpperCase()}`,
    );
  }

  return value;
}

/**
 * Money amounts are accepted as decimal strings only.
 * JSON numbers can lose precision for large Rial values.
 */
function validatePositiveBigIntString(
  value: unknown,
  fieldName: string,
): bigint {
  if (typeof value !== "string" || !/^[0-9]+$/.test(value)) {
    throwValidationError(
      `${fieldName} must be a positive integer string.`,
      `INVALID_${fieldName.toUpperCase()}`,
    );
  }

  const parsed = BigInt(value);
  const maxPostgresBigInt = 9_223_372_036_854_775_807n;

  if (parsed <= 0n || parsed > maxPostgresBigInt) {
    throwValidationError(
      `${fieldName} must be greater than zero and fit in a PostgreSQL BIGINT.`,
      `INVALID_${fieldName.toUpperCase()}`,
    );
  }

  return parsed;
}

function validateRefundMethod(value: unknown): RefundMethod {
  if (
    typeof value !== "string" ||
    !Object.values(RefundMethod).includes(value as RefundMethod)
  ) {
    throwValidationError(
      "method must be either GATEWAY or BANK_TRANSFER.",
      "INVALID_REFUND_METHOD",
    );
  }

  return value as RefundMethod;
}

function validateRefundStatus(value: unknown): value is RefundStatus {
  return (
    typeof value === "string" &&
    Object.values(RefundStatus).includes(value as RefundStatus)
  );
}

function parseQueryString(
  value: unknown,
  fieldName: string,
  maxLength?: number,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (
    typeof value !== "string" ||
    (maxLength !== undefined && value.length > maxLength)
  ) {
    throwValidationError(
      `${fieldName} must be a string${
        maxLength !== undefined
          ? ` with a maximum length of ${maxLength}`
          : ""
      }.`,
      `INVALID_${fieldName.toUpperCase()}`,
    );
  }

  return value;
}

function parseQueryInteger(
  value: unknown,
  fieldName: string,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throwValidationError(
      `${fieldName} must be a valid positive integer.`,
      `INVALID_${fieldName.toUpperCase()}`,
    );
  }

  const parsed = Number(value);

  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throwValidationError(
      `${fieldName} must be a positive integer.`,
      `INVALID_${fieldName.toUpperCase()}`,
    );
  }

  return parsed;
}

/**
 * Express JSON serialization does not support native bigint values.
 * Convert bigint amounts to decimal strings before sending the response.
 */
function serializeBigInts(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (_key, currentValue: unknown) =>
      typeof currentValue === "bigint"
        ? currentValue.toString()
        : currentValue,
    ),
  ) as unknown;
}

function getAdminUserId(req: Request): string | undefined {
  const adminUserId = req.adminAuth?.adminUserId;

  if (adminUserId !== undefined && !isUuid(adminUserId)) {
    throw new RefundServiceError(
      "Authenticated admin ID is invalid.",
      "INVALID_ADMIN_ID",
      401,
    );
  }

  return adminUserId;
}

// -----------------------------------------------------------------------------
// Controller wrapper
// -----------------------------------------------------------------------------

function createController(action: ControllerAction): RequestHandler {
  return async (req, res) => {
    try {
      const result = await action(req);

      res.status(result.statusCode ?? 200).json({
        status: "success",
        message: result.message,
        data: serializeBigInts(result.data),
      });
    } catch (error) {
      if (
        error instanceof RefundServiceError ||
        error instanceof GatewayRefundServiceError
      ) {
        res.status(error.statusCode).json({
          status: "error",
          message: error.message,
          code: error.code,
        });

        return;
      }

      console.error("Refund controller error:", error);

      res.status(500).json({
        status: "error",
        message: "An unexpected error occurred.",
        code: "INTERNAL_SERVER_ERROR",
      });
    }
  };
}

// -----------------------------------------------------------------------------
// Create refund
// -----------------------------------------------------------------------------

export const createRefundController = createController(
  async (req) => {
    const body = getRequestBody(req);

    validateAllowedFields(body, [
      "paymentId",
      "amountRial",
      "reason",
      "method",
      "paymentAttemptId",
      "returnRequestId",
      "bankAccountId",
    ]);

    const paymentId = validatePaymentId(body.paymentId);
    const amountRial = validatePositiveBigIntString(
      body.amountRial,
      "amountRial",
    );
    const reason = validateRequiredText(body.reason, "reason", 5000);
    const method = validateRefundMethod(body.method);
    const paymentAttemptId = validateOptionalUuid(
      body.paymentAttemptId,
      "paymentAttemptId",
    );
    const returnRequestId = validateOptionalUuid(
      body.returnRequestId,
      "returnRequestId",
    );
    const bankAccountId = validateOptionalUuid(
      body.bankAccountId,
      "bankAccountId",
    );

    const adminUserId = getAdminUserId(req);

    const input: CreateRefundInput = {
      paymentId,
      amountRial,
      reason,
      method,
      ...(paymentAttemptId && { paymentAttemptId }),
      ...(returnRequestId && { returnRequestId }),
      ...(bankAccountId && { bankAccountId }),
      ...(adminUserId && { createdByAdminId: adminUserId }),
    };

    const refund = await createRefund(input);

    return {
      data: refund,
      message: "Refund request created successfully.",
      statusCode: 201,
    };
  },
);

// -----------------------------------------------------------------------------
// List refunds
// -----------------------------------------------------------------------------

export const listRefundsController = createController(
  async (req) => {
    const page = parseQueryInteger(req.query.page, "page");
    const limit = parseQueryInteger(req.query.limit, "limit");
    const search = parseQueryString(req.query.search, "search", 255);

    const statusQuery = req.query.status;
    let status: RefundStatus | undefined;

    if (statusQuery !== undefined) {
      if (!validateRefundStatus(statusQuery)) {
        throwValidationError(
          "A valid refund status query parameter is required.",
          "INVALID_REFUND_STATUS",
        );
      }

      status = statusQuery;
    }

    const paymentIdQuery = req.query.paymentId;
    const paymentId =
      paymentIdQuery === undefined
        ? undefined
        : validatePaymentId(paymentIdQuery);

    const orderIdQuery = req.query.orderId;
    let orderId: string | undefined;

    if (orderIdQuery !== undefined) {
      if (!isUuid(orderIdQuery)) {
        throwValidationError(
          "orderId must be a valid UUID.",
          "INVALID_ORDER_ID",
        );
      }

      orderId = orderIdQuery;
    }

    const query: RefundListQuery = {
      page,
      limit,
      search,
      status,
      paymentId,
      orderId,
    };

    const result = await getRefunds(query);

    return {
      data: result,
      message: "Refunds retrieved successfully.",
    };
  },
);

// -----------------------------------------------------------------------------
// Get refund by ID
// -----------------------------------------------------------------------------

export const getRefundByIdController = createController(
  async (req) => {
    const id = validateRefundId(req.params.id);
    const refund = await getRefundById(id);

    return {
      data: refund,
      message: "Refund retrieved successfully.",
    };
  },
);

// -----------------------------------------------------------------------------
// Get refundable amount for a payment
// -----------------------------------------------------------------------------

export const getRefundableAmountController = createController(
  async (req) => {
    const paymentId = validatePaymentId(req.params.paymentId);
    const result = await getRefundableAmount(paymentId);

    return {
      data: result,
      message: "Refundable amount retrieved successfully.",
    };
  },
);

// -----------------------------------------------------------------------------
// Move refund to processing
// -----------------------------------------------------------------------------

export const markRefundProcessingController = createController(
  async (req) => {
    const id = validateRefundId(req.params.id);
    const adminUserId = getAdminUserId(req);

    const currentRefund = await getRefundById(id);

    if (currentRefund.method !== RefundMethod.BANK_TRANSFER) {
      throw new RefundServiceError(
        "Gateway refunds must be processed through the payment gateway.",
        "GATEWAY_REFUND_REQUIRES_GATEWAY_PROCESSING",
        409,
      );
    }

    const refund = await markRefundProcessing({
      refundId: id,
      ...(adminUserId && { processedByAdminId: adminUserId }),
    });

    return {
      data: refund,
      message: "Bank-transfer refund marked as processing successfully.",
    };
  },
);

// -----------------------------------------------------------------------------
// Initiate Gateway Refund
// -----------------------------------------------------------------------------

export const initiateGatewayRefundController = createController(
  async (req) => {
    const id = validateRefundId(req.params.id);
    const adminUserId = getAdminUserId(req);

    const result = await initiateGatewayRefund(
      {
        refundId: id,
        ...(adminUserId && { processedByAdminId: adminUserId }),
      },
      paymentGatewayRegistry,
    );

    return {
      data: result,
      message:
        result.message ??
        (result.status === "SUCCEEDED"
          ? "Gateway refund completed successfully."
          : result.status === "FAILED"
            ? "Gateway refund failed."
            : "Gateway refund request was submitted and is awaiting confirmation."),
    };
  },
);

// -----------------------------------------------------------------------------
// Reconcile Gateway Refund
// -----------------------------------------------------------------------------

export const reconcileGatewayRefundController = createController(
  async (req) => {
    const id = validateRefundId(req.params.id);
    const adminUserId = getAdminUserId(req);

    const result = await reconcileGatewayRefund(
      {
        refundId: id,
        ...(adminUserId && { processedByAdminId: adminUserId }),
      },
      paymentGatewayRegistry,
    );

    return {
      data: result,
      message:
        result.message ??
        (result.status === "SUCCEEDED"
          ? "Gateway refund reconciliation confirmed success."
          : result.status === "FAILED"
            ? "Gateway refund reconciliation confirmed failure."
            : "Gateway refund status retrieved."),
    };
  },
);

// -----------------------------------------------------------------------------
// Mark refund as requiring review
// -----------------------------------------------------------------------------

export const markRefundRequiresReviewController = createController(
  async (req) => {
    const id = validateRefundId(req.params.id);
    const body = getRequestBody(req);

    validateAllowedFields(body, ["failureCode", "failureMessage"]);

    const failureCode = validateOptionalText(
      body.failureCode,
      "failureCode",
      100,
    );
    const failureMessage = validateOptionalText(
      body.failureMessage,
      "failureMessage",
      5000,
    );

    if (!failureCode && !failureMessage) {
      throwValidationError(
        "failureCode or failureMessage is required.",
        "REFUND_REVIEW_REASON_REQUIRED",
      );
    }

    const adminUserId = getAdminUserId(req);

    const refund = await markRefundRequiresReview({
      refundId: id,
      ...(failureCode && { failureCode }),
      ...(failureMessage && { failureMessage }),
      ...(adminUserId && { processedByAdminId: adminUserId }),
    });

    return {
      data: refund,
      message: "Refund marked as requiring review successfully.",
    };
  },
);

// -----------------------------------------------------------------------------
// Complete refund
// -----------------------------------------------------------------------------

export const completeRefundController = createController(
  async (req) => {
    const id = validateRefundId(req.params.id);
    const body = getRequestBody(req);

    validateAllowedFields(body, [
      "gatewayRefundId",
      "bankTransferReference",
    ]);

    const gatewayRefundId = validateOptionalText(
      body.gatewayRefundId,
      "gatewayRefundId",
      150,
    );
    const bankTransferReference = validateOptionalText(
      body.bankTransferReference,
      "bankTransferReference",
      150,
    );

    if (gatewayRefundId && bankTransferReference) {
      throwValidationError(
        "Provide only the reference that matches the refund method.",
        "MULTIPLE_REFUND_REFERENCES",
      );
    }

    const adminUserId = getAdminUserId(req);

    const refund = await completeRefund({
      refundId: id,
      ...(gatewayRefundId && { gatewayRefundId }),
      ...(bankTransferReference && { bankTransferReference }),
      ...(adminUserId && { processedByAdminId: adminUserId }),
    });

    return {
      data: refund,
      message: "Refund completed successfully.",
    };
  },
);

// -----------------------------------------------------------------------------
// Fail refund
// -----------------------------------------------------------------------------

export const failRefundController = createController(
  async (req) => {
    const id = validateRefundId(req.params.id);
    const body = getRequestBody(req);

    validateAllowedFields(body, ["failureCode", "failureMessage"]);

    const failureCode = validateOptionalText(
      body.failureCode,
      "failureCode",
      100,
    );
    const failureMessage = validateOptionalText(
      body.failureMessage,
      "failureMessage",
      5000,
    );

    const adminUserId = getAdminUserId(req);

    const refund = await failRefund({
      refundId: id,
      ...(failureCode && { failureCode }),
      ...(failureMessage && { failureMessage }),
      ...(adminUserId && { processedByAdminId: adminUserId }),
    });

    return {
      data: refund,
      message: "Refund marked as failed successfully.",
    };
  },
);
