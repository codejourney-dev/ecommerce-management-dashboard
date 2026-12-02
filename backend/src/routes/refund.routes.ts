import { Router } from "express";

import {
  createRefundController,
  listRefundsController,
  getRefundByIdController,
  getRefundableAmountController,
  markRefundProcessingController,
  markRefundRequiresReviewController,
  completeRefundController,
  failRefundController,
  initiateGatewayRefundController,
  reconcileGatewayRefundController,
} from "../controllers/refund.controller.js";

import { authenticateAdmin } from "../middlewares/authenticate.middleware.js";
import { authorize } from "../middlewares/authorize.middleware.js";
import { verifySessionCsrf } from "../middlewares/csrf.middleware.js";

const router = Router();

// -----------------------------------------------------------------------------
// Read refunds
// -----------------------------------------------------------------------------

// GET /api/refunds
router.get(
  "/",
  authenticateAdmin,
  authorize("refunds.view"),
  listRefundsController,
);

// GET /api/refunds/payments/:paymentId/refundable-amount
router.get(
  "/payments/:paymentId/refundable-amount",
  authenticateAdmin,
  authorize("refunds.view"),
  getRefundableAmountController,
);

// GET /api/refunds/:id
router.get(
  "/:id",
  authenticateAdmin,
  authorize("refunds.view"),
  getRefundByIdController,
);

// -----------------------------------------------------------------------------
// Create refund
// -----------------------------------------------------------------------------

// POST /api/refunds
router.post(
  "/",
  authenticateAdmin,
  verifySessionCsrf,
  authorize("refunds.create"),
  createRefundController,
);

// -----------------------------------------------------------------------------
// Refund processing and administration
// -----------------------------------------------------------------------------

// PATCH /api/refunds/:id/process
// Moves a PENDING refund to PROCESSING.
// The service/controller must enforce that this manual transition is valid
// for the refund method being processed.
router.patch(
  "/:id/process",
  authenticateAdmin,
  verifySessionCsrf,
  authorize("refunds.update"),
  markRefundProcessingController,
);

// PATCH /api/refunds/:id/review
router.patch(
  "/:id/review",
  authenticateAdmin,
  verifySessionCsrf,
  authorize("refunds.update"),
  markRefundRequiresReviewController,
);

// PATCH /api/refunds/:id/complete
router.patch(
  "/:id/complete",
  authenticateAdmin,
  verifySessionCsrf,
  authorize("refunds.update"),
  completeRefundController,
);

// PATCH /api/refunds/:id/fail
router.patch(
  "/:id/fail",
  authenticateAdmin,
  verifySessionCsrf,
  authorize("refunds.update"),
  failRefundController,
);

// -----------------------------------------------------------------------------
// Gateway refund operations
// -----------------------------------------------------------------------------

// POST /api/refunds/:id/gateway/initiate
// Initiates the provider refund request. The service enforces PENDING status
// and uses the refund ID as the provider idempotency key.
router.post(
  "/:id/gateway/initiate",
  authenticateAdmin,
  verifySessionCsrf,
  authorize("refunds.update"),
  initiateGatewayRefundController,
);

// POST /api/refunds/:id/gateway/reconcile
// Queries the provider for an already initiated refund; it does not initiate
// another refund request.
router.post(
  "/:id/gateway/reconcile",
  authenticateAdmin,
  verifySessionCsrf,
  authorize("refunds.update"),
  reconcileGatewayRefundController,
);

export default router;
