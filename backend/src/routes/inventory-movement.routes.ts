import { Router } from "express";
import { authenticateAdmin } from "../middlewares/authenticate.middleware.js";
import { authorize } from "../middlewares/authorize.middleware.js";
import {
    listInventoryMovementsController,
    getInventoryMovementByIdController,
} from "../controllers/inventory-movement.controller.js";

const router = Router();

// Read-only inventory audit history.
// Mount this router at the inventory movements base path, for example:
// /api/admin/inventory/movements
router.get(
    "/",
    authenticateAdmin,
    authorize("inventory.view"),
    listInventoryMovementsController
);

router.get(
    "/:id",
    authenticateAdmin,
    authorize("inventory.view"),
    getInventoryMovementByIdController
);

export default router;
