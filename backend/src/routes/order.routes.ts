import { Router } from "express";

import {
  confirmOrderAllocationsController,
  getCurrentOrderDocumentController,
  getOrderAllocationHistoryController,
  getOrderAllocationsController,
  getOrderByIdController,
  getOrderDocumentsController,
  getOrders,
  getOrderStatusHistoryController,
  reopenOrderAllocationsController,
  updateOrderItemAllocationController,
  updateOrderStatusController,
} from "../controllers/order.controller.js";

import { authenticateAdmin } from "../middlewares/authenticate.middleware.js";
import { authorize } from "../middlewares/authorize.middleware.js";
import { verifySessionCsrf } from "../middlewares/csrf.middleware.js";

const router = Router();

// All order routes require an authenticated admin.
router.use(authenticateAdmin);

// -----------------------------------------------------------------------------
// Read orders
// -----------------------------------------------------------------------------

// GET /api/orders
router.get(
  "/",
  authorize("orders.view"),
  getOrders,
);

// GET /api/orders/:id/status-history
router.get(
  "/:id/status-history",
  authorize("orders.view"),
  getOrderStatusHistoryController,
);

// GET /api/orders/:id/allocations
router.get(
  "/:id/allocations",
  authorize("orders.view"),
  getOrderAllocationsController,
);

// GET /api/orders/:id/allocation-history
router.get(
  "/:id/allocation-history",
  authorize("orders.view"),
  getOrderAllocationHistoryController,
);

// GET /api/orders/:id/documents
// Optional query: ?documentType=CUSTOMER_RECEIPT|FULFILLMENT_PICKING_SLIP
router.get(
  "/:id/documents",
  authorize("orders.view"),
  getOrderDocumentsController,
);

// GET /api/orders/:id/documents/:documentType/current
router.get(
  "/:id/documents/:documentType/current",
  authorize("orders.view"),
  getCurrentOrderDocumentController,
);

// GET /api/orders/:id
// Keep this general route after the more specific read routes.
router.get(
  "/:id",
  authorize("orders.view"),
  getOrderByIdController,
);

// -----------------------------------------------------------------------------
// Update order status
// -----------------------------------------------------------------------------

// PATCH /api/orders/:id/status
router.patch(
  "/:id/status",
  verifySessionCsrf,
  authorize("orders.update"),
  updateOrderStatusController,
);

// -----------------------------------------------------------------------------
// Warehouse allocation management
// -----------------------------------------------------------------------------

// PATCH /api/orders/items/:itemId/allocation
router.patch(
  "/items/:itemId/allocation",
  verifySessionCsrf,
  authorize("orders.update"),
  updateOrderItemAllocationController,
);

// POST /api/orders/:id/allocations/confirm
// This is the admin action that physically confirms reserved stock.
router.post(
  "/:id/allocations/confirm",
  verifySessionCsrf,
  authorize("orders.update"),
  confirmOrderAllocationsController,
);

// POST /api/orders/:id/allocations/reopen
// Allowed only by the service before a shipment record exists.
router.post(
  "/:id/allocations/reopen",
  verifySessionCsrf,
  authorize("orders.update"),
  reopenOrderAllocationsController,
);

export default router;
