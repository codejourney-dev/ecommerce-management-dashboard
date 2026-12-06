import type { Request, Response, NextFunction } from "express";

import { serializeBigInt } from "../utils/serialize-bigint.js";
import {
  FulfillmentType,
  OrderDocumentType,
  OrderSource,
  OrderStatus,
} from "../../generated/prisma/client.js";

import {
  getOrderById,
  listOrders,
  type OrderListQuery,
} from "../services/order.service.js";
import {
  updateOrderStatus,
} from "../services/order-status.service.js";
import {
  getOrderStatusHistory,
} from "../services/order-status-history.service.js";
import {
  confirmOrderAllocations,
  getOrderAllocations,
  reopenOrderAllocations,
  updateOrderItemAllocation,
} from "../services/order-allocation.service.js";
import {
  getOrderAllocationHistory,
} from "../services/order-allocation-history.service.js";
import {
  getCurrentOrderDocument,
  listOrderDocuments,
} from "../services/order-document.service.js";

// -----------------------------------------------------------------------------
// Controller errors and request validation
// -----------------------------------------------------------------------------

class OrderControllerError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly statusCode = 400,
  ) {
    super(message);
    this.name = "OrderControllerError";
  }
}

function getRequiredParam(value: unknown, fieldName: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new OrderControllerError(
      `${fieldName} is required.`,
      `${fieldName.toUpperCase()}_REQUIRED`,
    );
  }

  return value.trim();
}

function getQueryString(value: unknown): string | undefined {
  if (value === undefined) return undefined;

  if (typeof value !== "string") {
    throw new OrderControllerError(
      "Invalid query parameter.",
      "INVALID_QUERY_PARAMETER",
    );
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function getQueryNumber(
  value: unknown,
  fieldName: string,
): number | undefined {
  if (value === undefined) return undefined;

  if (typeof value !== "string" || value.trim() === "") {
    throw new OrderControllerError(
      `Invalid ${fieldName}.`,
      "INVALID_QUERY_PARAMETER",
    );
  }

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new OrderControllerError(
      `${fieldName} must be a positive safe integer.`,
      "INVALID_QUERY_PARAMETER",
    );
  }

  return parsed;
}

function getQueryDate(
  value: unknown,
  fieldName: string,
): Date | undefined {
  if (value === undefined) return undefined;

  if (typeof value !== "string" || value.trim() === "") {
    throw new OrderControllerError(
      `Invalid ${fieldName}.`,
      "INVALID_QUERY_PARAMETER",
    );
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new OrderControllerError(
      `Invalid ${fieldName}.`,
      "INVALID_QUERY_PARAMETER",
    );
  }

  return parsed;
}

function getQueryEnum<T extends string>(
  value: unknown,
  allowedValues: readonly T[],
  fieldName: string,
): T | undefined {
  if (value === undefined) return undefined;

  if (
    typeof value !== "string" ||
    !allowedValues.includes(value as T)
  ) {
    throw new OrderControllerError(
      `Invalid ${fieldName}.`,
      "INVALID_QUERY_PARAMETER",
    );
  }

  return value as T;
}

function getBodyObject(value: unknown): Record<string, unknown> {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    throw new OrderControllerError(
      "Request body must be a JSON object.",
      "INVALID_REQUEST_BODY",
    );
  }

  return value as Record<string, unknown>;
}

function getOptionalBodyString(
  body: Record<string, unknown>,
  fieldName: string,
): string | undefined {
  const value = body[fieldName];

  if (value === undefined || value === null) return undefined;

  if (typeof value !== "string") {
    throw new OrderControllerError(
      `${fieldName} must be a string.`,
      "INVALID_REQUEST_BODY",
    );
  }

  return value.trim();
}

function getRequiredBodyString(
  body: Record<string, unknown>,
  fieldName: string,
): string {
  const value = getOptionalBodyString(body, fieldName);

  if (!value) {
    throw new OrderControllerError(
      `${fieldName} is required.`,
      `${fieldName.toUpperCase()}_REQUIRED`,
    );
  }

  return value;
}

function getAdminId(req: Request): string {
  const adminId = req.adminAuth?.adminUserId;

  if (typeof adminId !== "string" || !adminId.trim()) {
    throw new OrderControllerError(
      "Authenticated admin information is missing.",
      "ADMIN_AUTH_CONTEXT_MISSING",
      401,
    );
  }

  return adminId;
}

function sendSuccess(
  res: Response,
  data: unknown,
  statusCode = 200,
) {
  return res.status(statusCode).json({
    success: true,
    data: serializeBigInt(data),
  });
}

// -----------------------------------------------------------------------------
// GET /orders
// -----------------------------------------------------------------------------

export const getOrders = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const query: OrderListQuery = {
      page: getQueryNumber(req.query.page, "page"),
      limit: getQueryNumber(req.query.limit, "limit"),
      search: getQueryString(req.query.search),
      status: getQueryEnum(
        req.query.status,
        Object.values(OrderStatus),
        "status",
      ),
      source: getQueryEnum(
        req.query.source,
        Object.values(OrderSource),
        "source",
      ),
      fulfillmentType: getQueryEnum(
        req.query.fulfillmentType,
        Object.values(FulfillmentType),
        "fulfillmentType",
      ),
      customerId: getQueryString(req.query.customerId),
      createdByAdminId: getQueryString(req.query.createdByAdminId),
      startDate: getQueryDate(req.query.startDate, "startDate"),
      endDate: getQueryDate(req.query.endDate, "endDate"),
    };

    if (
      query.startDate &&
      query.endDate &&
      query.startDate > query.endDate
    ) {
      throw new OrderControllerError(
        "startDate cannot be later than endDate.",
        "INVALID_DATE_RANGE",
      );
    }

    const result = await listOrders(query);

    return res.status(200).json({
      success: true,
      data: serializeBigInt(result.orders),
      pagination: result.pagination,
    });
  } catch (error) {
    return next(error);
  }
};

// -----------------------------------------------------------------------------
// GET /orders/:id
// -----------------------------------------------------------------------------

export const getOrderByIdController = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = getRequiredParam(req.params.id, "orderId");
    const order = await getOrderById(id);
    return sendSuccess(res, order);
  } catch (error) {
    return next(error);
  }
};

// -----------------------------------------------------------------------------
// Order status
// -----------------------------------------------------------------------------

export const updateOrderStatusController = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const orderId = getRequiredParam(req.params.id, "orderId");
    const body = getBodyObject(req.body);

    const newStatus = getQueryEnum(
      body.newStatus,
      Object.values(OrderStatus),
      "newStatus",
    );

    if (!newStatus) {
      throw new OrderControllerError(
        "newStatus is required.",
        "NEW_STATUS_REQUIRED",
      );
    }

    const note = getOptionalBodyString(body, "note");

    const order = await updateOrderStatus({
      orderId,
      newStatus,
      changedBy: getAdminId(req),
      note,
    });

    return sendSuccess(res, order);
  } catch (error) {
    return next(error);
  }
};

export const getOrderStatusHistoryController = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const orderId = getRequiredParam(req.params.id, "orderId");
    await getOrderById(orderId);

    const history = await getOrderStatusHistory(orderId);
    return sendSuccess(res, history);
  } catch (error) {
    return next(error);
  }
};

// -----------------------------------------------------------------------------
// Warehouse allocation
// -----------------------------------------------------------------------------

export const getOrderAllocationsController = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const orderId = getRequiredParam(req.params.id, "orderId");
    await getOrderById(orderId);

    const allocations = await getOrderAllocations(orderId);
    return sendSuccess(res, allocations);
  } catch (error) {
    return next(error);
  }
};

export const updateOrderItemAllocationController = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const orderItemId = getRequiredParam(req.params.itemId, "orderItemId");
    const body = getBodyObject(req.body);

    if (!Array.isArray(body.allocations) || body.allocations.length === 0) {
      throw new OrderControllerError(
        "allocations must be a non-empty array.",
        "INVALID_ALLOCATIONS",
      );
    }

    const allocations = body.allocations.map((entry, index) => {
      if (
        entry === null ||
        typeof entry !== "object" ||
        Array.isArray(entry)
      ) {
        throw new OrderControllerError(
          `allocations[${index}] must be an object.`,
          "INVALID_ALLOCATIONS",
        );
      }

      const allocation = entry as Record<string, unknown>;
      const warehouseId =
        typeof allocation.warehouseId === "string"
          ? allocation.warehouseId.trim()
          : "";
      const quantity = allocation.quantity;

      if (!warehouseId) {
        throw new OrderControllerError(
          `allocations[${index}].warehouseId is required.`,
          "INVALID_WAREHOUSE_ID",
        );
      }

      if (
        typeof quantity !== "number" ||
        !Number.isSafeInteger(quantity) ||
        quantity <= 0
      ) {
        throw new OrderControllerError(
          `allocations[${index}].quantity must be a positive safe integer.`,
          "INVALID_ALLOCATION_QUANTITY",
        );
      }

      return { warehouseId, quantity };
    });

    const result = await updateOrderItemAllocation({
      orderItemId,
      allocations,
      changedByAdminId: getAdminId(req),
      note: getRequiredBodyString(body, "note"),
    });

    return sendSuccess(res, result);
  } catch (error) {
    return next(error);
  }
};

export const confirmOrderAllocationsController = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const orderId = getRequiredParam(req.params.id, "orderId");
    const body = getBodyObject(req.body ?? {});
    const note = getOptionalBodyString(body, "note");

    const result = await confirmOrderAllocations({
      orderId,
      confirmedByAdminId: getAdminId(req),
      note,
    });

    return sendSuccess(res, result);
  } catch (error) {
    return next(error);
  }
};

export const reopenOrderAllocationsController = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const orderId = getRequiredParam(req.params.id, "orderId");
    const body = getBodyObject(req.body);

    const result = await reopenOrderAllocations({
      orderId,
      changedByAdminId: getAdminId(req),
      note: getRequiredBodyString(body, "note"),
    });

    return sendSuccess(res, result);
  } catch (error) {
    return next(error);
  }
};

export const getOrderAllocationHistoryController = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const orderId = getRequiredParam(req.params.id, "orderId");
    await getOrderById(orderId);

    const history = await getOrderAllocationHistory(orderId);
    return sendSuccess(res, history);
  } catch (error) {
    return next(error);
  }
};

// -----------------------------------------------------------------------------
// Order documents
// -----------------------------------------------------------------------------

export const getOrderDocumentsController = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const orderId = getRequiredParam(req.params.id, "orderId");
    await getOrderById(orderId);

    const documentType = getQueryEnum(
      req.query.documentType,
      Object.values(OrderDocumentType),
      "documentType",
    );

    const documents = await listOrderDocuments(orderId, documentType);
    return sendSuccess(res, documents);
  } catch (error) {
    return next(error);
  }
};

export const getCurrentOrderDocumentController = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const orderId = getRequiredParam(req.params.id, "orderId");
    const documentType = getQueryEnum(
      req.params.documentType,
      Object.values(OrderDocumentType),
      "documentType",
    );

    if (!documentType) {
      throw new OrderControllerError(
        "documentType is required.",
        "DOCUMENT_TYPE_REQUIRED",
      );
    }

    await getOrderById(orderId);

    const document = await getCurrentOrderDocument(orderId, documentType);

    if (!document) {
      throw new OrderControllerError(
        "The requested current document was not found.",
        "ORDER_DOCUMENT_NOT_FOUND",
        404,
      );
    }

    return sendSuccess(res, document);
  } catch (error) {
    return next(error);
  }
};
