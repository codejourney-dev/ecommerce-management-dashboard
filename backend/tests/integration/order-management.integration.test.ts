
import { config } from "dotenv";
config({ path: ".env.test" });

import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
} from "vitest";
import request from "supertest";

// -----------------------------------------------------------------------------
// Safety guard: this suite must only use the dedicated migration-test database.
// -----------------------------------------------------------------------------

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error("DATABASE_URL is required.");
}

const databaseName = new URL(databaseUrl).pathname.replace(/^\/+/, "");

if (databaseName !== "ecommerce_dashboard_migration_test") {
  throw new Error(
    `Unsafe integration-test database: "${databaseName}". ` +
      "Order API tests may run only against ecommerce_dashboard_migration_test.",
  );
}

// Import database-dependent modules only after the database safety guard.

const { prisma } = await import("../../src/config/prisma.js");

const {
  AdminStatus,
  OrderStatus,
  OrderSource,
  FulfillmentType,
} = await import("../../generated/prisma/client.js");

type OrderSourceType = keyof typeof OrderSource;
type FulfillmentTypeType = keyof typeof FulfillmentType;
type OrderStatusType = keyof typeof OrderStatus;

const { createAccessToken, hashRefreshToken } = await import(
  "../../src/services/token.service.js"
);

const { createSessionCsrfToken } = await import(
  "../../src/services/csrf.service.js"
);

const { default: app } = await import("../../src/app.js");

// -----------------------------------------------------------------------------
// Permissions
// -----------------------------------------------------------------------------

const ORDER_PERMISSIONS = ["orders.view", "orders.update"] as const;

// -----------------------------------------------------------------------------
// Types and test state
// -----------------------------------------------------------------------------

type AuthContext = {
  adminId: string;
  accessToken: string;
  csrfToken: string;
  allowedOrigin: string;
};

const createdOrderIds: string[] = [];
const createdAdminIds: string[] = [];
const createdRoleIds: string[] = [];
const createdSessionIds: string[] = [];

let permittedAdmin: AuthContext;
let restrictedAdmin: AuthContext;

// -----------------------------------------------------------------------------
// Authentication and API helpers
// -----------------------------------------------------------------------------

function getAllowedOrigin(): string {
  const origin = process.env.FRONTEND_ORIGINS
    ?.split(",")
    .map((value) => value.trim())
    .find(Boolean);

  if (!origin) {
    throw new Error("FRONTEND_ORIGINS must contain an allowed origin.");
  }

  return origin;
}

async function createAdmin(name: string) {
  const suffix = randomUUID();

  const admin = await prisma.adminUser.create({
    data: {
      name,
      email: `order-test-${suffix}@example.test`,
      phone: `+989${suffix.replaceAll("-", "").slice(0, 10)}`,
      passwordHash: "integration-test-only",
      status: AdminStatus.ACTIVE,
      phoneVerifiedAt: new Date(),
    },
  });

  createdAdminIds.push(admin.id);

  return admin;
}

async function createAuthContext(
  adminId: string,
): Promise<AuthContext> {
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000);

  const session = await prisma.adminSession.create({
    data: {
      adminUserId: adminId,
      refreshTokenHash: hashRefreshToken(randomUUID()),
      expiresAt,
      ipAddress: "127.0.0.1",
      userAgent: "vitest-order-management",
    },
  });

  createdSessionIds.push(session.id);

  const csrf = createSessionCsrfToken(session.id, session.expiresAt);

  await prisma.adminSession.update({
    where: { id: session.id },
    data: { csrfTokenHash: csrf.tokenHash },
  });

  const accessToken = await createAccessToken(adminId, session.id);

  return {
    adminId,
    accessToken,
    csrfToken: csrf.token,
    allowedOrigin: getAllowedOrigin(),
  };
}

function api(auth: AuthContext) {
  return {
    get(path: string) {
      return request(app)
        .get(path)
        .set("Authorization", `Bearer ${auth.accessToken}`);
    },
    patch(path: string, body: Record<string, unknown>) {
      return request(app)
        .patch(path)
        .set("Authorization", `Bearer ${auth.accessToken}`)
        .set("Origin", auth.allowedOrigin)
        .set("Cookie", `csrf_token=${auth.csrfToken}`)
        .set("X-CSRF-Token", auth.csrfToken)
        .send(body);
    },
  };
}

async function assignOrderPermissions(adminId: string) {
  const suffix = randomUUID();

  const role = await prisma.role.create({
    data: {
      name: `order-test-${suffix.slice(0, 12)}`,
      description: "Temporary role for order integration tests",
    },
  });

  createdRoleIds.push(role.id);

  const permissions = await Promise.all(
    ORDER_PERMISSIONS.map((name) =>
      prisma.permission.upsert({
        where: { name },
        update: {},
        create: {
          name,
          description: `Integration test permission: ${name}`,
        },
      }),
    ),
  );

  await prisma.rolePermission.createMany({
    data: permissions.map((permission) => ({
      roleId: role.id,
      permissionId: permission.id,
    })),
    skipDuplicates: true,
  });

  await prisma.adminUserRole.create({
    data: {
      adminUserId: adminId,
      roleId: role.id,
    },
  });
}

function expectStatus(
  response: { status: number },
  status: number,
) {
  expect(response.status).toBe(status);
}

// -----------------------------------------------------------------------------
// Database fixtures
// -----------------------------------------------------------------------------


async function createOrder(input: {
  orderNumber?: string;
  source?: OrderSourceType;
  fulfillmentType?: FulfillmentTypeType;
  status?: OrderStatusType;
} = {}) {
  const suffix = randomUUID().replaceAll("-", "");

  const source = input.source ?? OrderSource.ADMIN;

  const order = await prisma.order.create({
    data: {
      orderNumber:
        input.orderNumber ?? `ORD-${suffix.slice(0, 20)}`,

      source,

      fulfillmentType:
        input.fulfillmentType ?? FulfillmentType.PICKUP,

      createdByAdminId: permittedAdmin.adminId,

      status: input.status ?? OrderStatus.PENDING,

      subtotalRial: 100000n,
      discountTotalRial: 0n,
      itemDiscountTotalRial: 0n,
      couponDiscountRial: 0n,
      shippingCostRial: 0n,
      taxTotalRial: 0n,
      grandTotalRial: 100000n,

      placedAt: new Date(),
      paymentDeadlineAt: new Date(Date.now() + 15 * 60 * 1000),
    },
  });

  createdOrderIds.push(order.id);

  return order;
}


// -----------------------------------------------------------------------------
// Setup
// -----------------------------------------------------------------------------

beforeAll(async () => {
  const admin = await createAdmin("Order Integration Admin");

  await assignOrderPermissions(admin.id);

  permittedAdmin = await createAuthContext(admin.id);

  const noPermissionAdmin = await createAdmin(
    "Order Restricted Integration Admin",
  );

  restrictedAdmin = await createAuthContext(noPermissionAdmin.id);
});

// -----------------------------------------------------------------------------
// Cleanup
// -----------------------------------------------------------------------------
async function cleanupOrders() {
  const orderIds = [...createdOrderIds];

  if (!orderIds.length) return;

  // تاریخچه باید قبل از سفارش حذف شود.
  await prisma.orderStatusHistory.deleteMany({
    where: {
      orderId: { in: orderIds },
    },
  });

  await prisma.order.deleteMany({
    where: {
      id: { in: orderIds },
    },
  });

  // فقط بعد از پاک‌سازی موفق، شناسه‌ها را از لیست حذف کن.
  createdOrderIds.splice(0, orderIds.length);
}
afterEach(async () => {
  await cleanupOrders();
});

afterAll(async () => {
  try {
    // Retry order cleanup in case afterEach failed.
    await cleanupOrders();

    if (createdSessionIds.length) {
      const sessionIds = [...createdSessionIds];

      await prisma.adminSession.deleteMany({
        where: {
          id: { in: sessionIds },
        },
      });

      createdSessionIds.splice(0, sessionIds.length);
    }

    if (createdAdminIds.length) {
      const adminIds = [...createdAdminIds];

      await prisma.adminUserRole.deleteMany({
        where: {
          adminUserId: { in: adminIds },
        },
      });

      await prisma.adminUser.deleteMany({
        where: {
          id: { in: adminIds },
        },
      });

      createdAdminIds.splice(0, adminIds.length);
    }

    if (createdRoleIds.length) {
      const roleIds = [...createdRoleIds];

      await prisma.rolePermission.deleteMany({
        where: {
          roleId: { in: roleIds },
        },
      });

      await prisma.role.deleteMany({
        where: {
          id: { in: roleIds },
        },
      });

      createdRoleIds.splice(0, roleIds.length);
    }
  } finally {
    await prisma.$disconnect();
  }
});

// -----------------------------------------------------------------------------
// Order Management API
// -----------------------------------------------------------------------------

describe("Order Management API", () => {
  // ---------------------------------------------------------------------------
  // Authentication and authorization
  // ---------------------------------------------------------------------------

  it("rejects requests without an access token", async () => {
    const response = await request(app).get("/api/orders");

    expectStatus(response, 401);
  });

  it("rejects an authenticated admin without orders.view permission", async () => {
    const response = await api(restrictedAdmin).get("/api/orders");

    expectStatus(response, 403);
  });

  // ---------------------------------------------------------------------------
  // List orders
  // ---------------------------------------------------------------------------

  it("lists orders with pagination metadata", async () => {
    const searchTerm = `os-${randomUUID().slice(0, 8)}`;

    const first = await createOrder({
      orderNumber: `${searchTerm}-first`,
    });

    await createOrder({
      orderNumber: `${searchTerm}-second`,
    });

    const response = await api(permittedAdmin).get(
      `/api/orders?search=${encodeURIComponent(searchTerm)}&page=1&limit=1`,
    );
    expectStatus(response, 200);

    expect(response.body.success).toBe(true);
    expect(response.body.data).toHaveLength(1);

    expect(response.body.pagination).toMatchObject({
      page: 1,
      limit: 1,
      total: 2,
      totalPages: 2,
    });

    expect(response.body.data[0].id).toBeTruthy();

    expect(
      [first.id].includes(response.body.data[0].id) ||
        response.body.data[0].orderNumber.startsWith(searchTerm),
    ).toBe(true);
  });

  it("searches orders by order number", async () => {
    const searchTerm = `uq-${randomUUID().slice(0, 8)}`;

    const order = await createOrder({
      orderNumber: `ORD-${searchTerm}`,
    });

    await createOrder();

    const response = await api(permittedAdmin).get(
      `/api/orders?search=${encodeURIComponent(searchTerm)}`,
    );

    expectStatus(response, 200);

    expect(response.body.data).toHaveLength(1);
    expect(response.body.data[0].id).toBe(order.id);
  });

  it("filters orders by status, source, and fulfillment type", async () => {
    const searchTerm = `uq-${randomUUID().slice(0, 8)}`;

    const matchingOrder = await createOrder({
      orderNumber: `ORD-${searchTerm}-match`,
      status: OrderStatus.CONFIRMED,
      source: OrderSource.POS,
      fulfillmentType: FulfillmentType.IN_STORE,
    });

    await createOrder({
        orderNumber: `ORD-${searchTerm}-other`,
        status: OrderStatus.PENDING,
        source: OrderSource.ADMIN,
        fulfillmentType: FulfillmentType.PICKUP,
    });

    const response = await api(permittedAdmin).get(
      `/api/orders?search=${encodeURIComponent(searchTerm)}` +
        `&status=${OrderStatus.CONFIRMED}` +
        `&source=${OrderSource.POS}` +
        `&fulfillmentType=${FulfillmentType.IN_STORE}`,
    );

    expectStatus(response, 200);

    expect(response.body.data).toHaveLength(1);
    expect(response.body.data[0].id).toBe(matchingOrder.id);
  });

  it("rejects an invalid order status filter", async () => {
    const response = await api(permittedAdmin).get(
      "/api/orders?status=INVALID_STATUS",
    );

    expectStatus(response, 400);
  });

  it("rejects an invalid pagination parameter", async () => {
    const response = await api(permittedAdmin).get(
      "/api/orders?page=0",
    );

    expectStatus(response, 400);
  });

  // ---------------------------------------------------------------------------
  // Get order details
  // ---------------------------------------------------------------------------

  it("returns an existing order by ID", async () => {
    const order = await createOrder();

    const response = await api(permittedAdmin).get(
      `/api/orders/${order.id}`,
    );

    expectStatus(response, 200);

    expect(response.body.success).toBe(true);
    expect(response.body.data.id).toBe(order.id);
    expect(response.body.data.orderNumber).toBe(order.orderNumber);
    expect(response.body.data.items).toEqual([]);
  });
  
  it("returns an empty status history for an order without status changes", async () => {
    const order = await createOrder();

    const response = await api(permittedAdmin).get(
      `/api/orders/${order.id}/status-history`,
    );

    expectStatus(response, 200);
    expect(response.body.success).toBe(true);
    expect(response.body.data).toEqual([]);
  });

  it("returns empty warehouse allocations when an order has no items", async () => {
    const order = await createOrder();

    const response = await api(permittedAdmin).get(
      `/api/orders/${order.id}/allocations`,
    );

    expectStatus(response, 200);
    expect(response.body.success).toBe(true);
    expect(response.body.data).toEqual([]);
  });

  it("updates order status when the admin has permission and a valid CSRF token", async () => {
    const order = await createOrder();

    const response = await api(permittedAdmin).patch(
      `/api/orders/${order.id}/status`,
      {
        newStatus: OrderStatus.CONFIRMED,
        note: "Integration test payment confirmation.",
      },
    );

    expectStatus(response, 200);
    expect(response.body.success).toBe(true);

    const updatedOrder = await prisma.order.findUnique({
      where: { id: order.id },
      select: { status: true },
    });
    expect(updatedOrder?.status).toBe(OrderStatus.CONFIRMED);

    const history = await prisma.orderStatusHistory.findMany({
      where: { orderId: order.id },
    });
    expect(history).toHaveLength(1);
    expect(history[0]?.newStatus).toBe(OrderStatus.CONFIRMED);
  });

  it("rejects order status updates without a valid CSRF token", async () => {
    const order = await createOrder();

    const response = await request(app)
      .patch(`/api/orders/${order.id}/status`)
      .set("Authorization", `Bearer ${permittedAdmin.accessToken}`)
      .set("Origin", permittedAdmin.allowedOrigin)
      .send({ newStatus: OrderStatus.CONFIRMED });

    expectStatus(response, 403);

    const unchangedOrder = await prisma.order.findUnique({
      where: { id: order.id },
      select: { status: true },
    });
    expect(unchangedOrder?.status).toBe(OrderStatus.PENDING);
  });

  it("returns 404 when the order does not exist", async () => {
    const missingOrderId = randomUUID();

    const response = await api(permittedAdmin).get(
      `/api/orders/${missingOrderId}`,
    );
    expectStatus(response, 404);
  });
});
