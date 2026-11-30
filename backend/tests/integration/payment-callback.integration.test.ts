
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
      "Payment callback tests may run only against ecommerce_dashboard_migration_test.",
  );
}

// -----------------------------------------------------------------------------
// Import database-dependent modules only after the database safety guard.
// -----------------------------------------------------------------------------

const { prisma } = await import("../../src/config/prisma.js");

const {
  AdminStatus,
  OrderSource,
  FulfillmentType,
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  PaymentAttemptStatus,
} = await import("../../generated/prisma/client.js");

const { default: app } = await import("../../src/app.js");

// -----------------------------------------------------------------------------
// Constants and test state
// -----------------------------------------------------------------------------

const PAYMENT_AMOUNT = 100_000n;

let mockProviderId: string;
let createdMockProvider = false;
let originalMockProviderActive: boolean | null = null;

const createdOrderIds: string[] = [];
const createdPaymentIds: string[] = [];
const createdAttemptIds: string[] = [];

// -----------------------------------------------------------------------------
// Database fixtures
// -----------------------------------------------------------------------------

async function setupMockProvider() {
  const existingProvider = await prisma.paymentProvider.findUnique({
    where: {
      code: "mock",
    },
  });

  if (existingProvider) {
    mockProviderId = existingProvider.id;
    originalMockProviderActive = existingProvider.isActive;

    if (!existingProvider.isActive) {
      await prisma.paymentProvider.update({
        where: {
          id: existingProvider.id,
        },
        data: {
          isActive: true,
        },
      });
    }

    return;
  }

  const provider = await prisma.paymentProvider.create({
    data: {
      name: "Mock Integration Gateway",
      code: "mock",
      isActive: true,
      supportsRefund: false,
    },
  });

  mockProviderId = provider.id;
  createdMockProvider = true;
}

async function createPaymentFixture() {
  const suffix = randomUUID().replaceAll("-", "");
  const authority = `mock_${randomUUID()}`;

  const order = await prisma.order.create({
    data: {
        orderNumber: `PAY-${suffix.slice(0, 20)}`,
        source: OrderSource.ADMIN,
        fulfillmentType: FulfillmentType.PICKUP,
        createdByAdminId: testAdminId,
        status: OrderStatus.PENDING,

        subtotalRial: PAYMENT_AMOUNT,
        discountTotalRial: 0n,
        itemDiscountTotalRial: 0n,
        couponDiscountRial: 0n,
        shippingCostRial: 0n,
        taxTotalRial: 0n,
        grandTotalRial: PAYMENT_AMOUNT,

        placedAt: new Date(),
        paymentDeadlineAt: new Date(Date.now() + 15 * 60 * 1000),
    },
  });

  createdOrderIds.push(order.id);

  const payment = await prisma.payment.create({
    data: {
      orderId: order.id,
      method: PaymentMethod.ONLINE,
      amountRial: PAYMENT_AMOUNT,
      status: PaymentStatus.PENDING,
    },
  });

  createdPaymentIds.push(payment.id);

  const attempt = await prisma.paymentAttempt.create({
    data: {
      paymentId: payment.id,
      orderId: order.id,
      providerId: mockProviderId,

      authority,
      amountRial: PAYMENT_AMOUNT,
      status: PaymentAttemptStatus.INITIATED,

      idempotencyKey: `callback-test-${suffix}`,
      initiatedAt: new Date(),
    },
  });

  createdAttemptIds.push(attempt.id);

  return {
    order,
    payment,
    attempt,
    authority,
  };
}

// -----------------------------------------------------------------------------
// Callback request helper
// -----------------------------------------------------------------------------

function sendCallback(
  authority: string,
  status: "SUCCESS" | "FAILED" | "CANCELLED" | "UNKNOWN",
) {
  return request(app)
    .post("/api/payment-callbacks/MOCK")
    .query({
      authority,
      status,
    });
}

// -----------------------------------------------------------------------------
// Setup
// -----------------------------------------------------------------------------
let testAdminId: string;
beforeAll(async () => {
    const testAdmin = await prisma.adminUser.create({
        data: {
            name: "Payment Callback Integration Admin",
            email: `payment-callback-${randomUUID()}@example.test`,
            phone: `+989${randomUUID().replaceAll("-", "").slice(0, 10)}`,
            passwordHash: "integration-test-only",
            status: AdminStatus.ACTIVE,
            phoneVerifiedAt: new Date(),
        },
    });

    testAdminId = testAdmin.id;

    await setupMockProvider();
});

// -----------------------------------------------------------------------------
// Cleanup
// -----------------------------------------------------------------------------

afterEach(async () => {
  if (createdAttemptIds.length) {
    await prisma.paymentAttempt.deleteMany({
      where: {
        id: {
          in: createdAttemptIds.splice(0),
        },
      },
    });
  }

  if (createdPaymentIds.length) {
    await prisma.payment.deleteMany({
      where: {
        id: {
          in: createdPaymentIds.splice(0),
        },
      },
    });
  }

  if (createdOrderIds.length) {
    const orderIds = createdOrderIds.splice(0);

    await prisma.orderStatusHistory.deleteMany({
      where: {
        orderId: {
          in: orderIds,
        },
      },
    });

    await prisma.order.deleteMany({
      where: {
        id: {
          in: orderIds,
        },
      },
    });
  }
});

afterAll(async () => {
  try {
    if (createdMockProvider && mockProviderId) {
      await prisma.paymentProvider.deleteMany({
        where: {
          id: mockProviderId,
        },
      });
    } else if (
      mockProviderId &&
      originalMockProviderActive !== null
    ) {
      await prisma.paymentProvider.update({
        where: {
          id: mockProviderId,
        },
        data: {
          isActive: originalMockProviderActive,
        },
      });
    }
  } finally {
    if (testAdminId) {
        await prisma.adminUser.delete({
            where: { id: testAdminId },
        });
    }
    await prisma.$disconnect();
  }
});

// -----------------------------------------------------------------------------
// Payment Callback Integration
// -----------------------------------------------------------------------------

describe("Payment Callback API", () => {
  // ---------------------------------------------------------------------------
  // Successful callback
  // ---------------------------------------------------------------------------

  it("processes a successful callback and updates payment, attempt and order", async () => {
    const fixture = await createPaymentFixture();

    const response = await sendCallback(
      fixture.authority,
      "SUCCESS",
    );

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);

    const [payment, attempt, order] = await Promise.all([
      prisma.payment.findUnique({
        where: {
          id: fixture.payment.id,
        },
      }),

      prisma.paymentAttempt.findUnique({
        where: {
          id: fixture.attempt.id,
        },
      }),

      prisma.order.findUnique({
        where: {
          id: fixture.order.id,
        },
      }),
    ]);

    expect(payment).not.toBeNull();
    expect(payment?.status).toBe(PaymentStatus.SUCCEEDED);
    expect(payment?.paidAt).toBeInstanceOf(Date);
    expect(payment?.referenceCode).toBe(
      `MOCK-${fixture.authority}`,
    );

    expect(attempt).not.toBeNull();
    expect(attempt?.status).toBe(
      PaymentAttemptStatus.SUCCEEDED,
    );
    expect(attempt?.providerTransactionId).toBe(
      `mock_tx_${fixture.authority}`,
    );
    expect(attempt?.completedAt).toBeInstanceOf(Date);

    expect(order).not.toBeNull();
    expect(order?.status).toBe(OrderStatus.CONFIRMED);
  });

  // ---------------------------------------------------------------------------
  // Non-successful callback
  // ---------------------------------------------------------------------------

  it("does not change financial states for a FAILED callback", async () => {
    const fixture = await createPaymentFixture();

    const response = await sendCallback(
      fixture.authority,
      "FAILED",
    );
    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.data).toMatchObject({
      status: "NOT_SUCCESSFUL",
    });

    const [payment, attempt, order] = await Promise.all([
      prisma.payment.findUnique({
        where: {
          id: fixture.payment.id,
        },
      }),

      prisma.paymentAttempt.findUnique({
        where: {
          id: fixture.attempt.id,
        },
      }),

      prisma.order.findUnique({
        where: {
          id: fixture.order.id,
        },
      }),
    ]);

    expect(payment?.status).toBe(PaymentStatus.PENDING);
    expect(payment?.paidAt).toBeNull();

    expect(attempt?.status).toBe(
      PaymentAttemptStatus.INITIATED,
    );
    expect(attempt?.completedAt).toBeNull();

    expect(order?.status).toBe(OrderStatus.PENDING);
  });

  // ---------------------------------------------------------------------------
  // Idempotency
  // ---------------------------------------------------------------------------

  it("does not process an already successful callback twice", async () => {
    const fixture = await createPaymentFixture();

    const firstResponse = await sendCallback(
      fixture.authority,
      "SUCCESS",
    );
    
    expect(firstResponse.status).toBe(200);
    expect(firstResponse.body.success).toBe(true);

    const secondResponse = await sendCallback(
      fixture.authority,
      "SUCCESS",
    );
    
    expect(secondResponse.status).toBe(200);
    expect(secondResponse.body.success).toBe(true);
    expect(secondResponse.body.data).toMatchObject({
      status: "ALREADY_PROCESSED",
    });

    const [payment, attempt, historyCount] = await Promise.all([
      prisma.payment.findUnique({
        where: {
          id: fixture.payment.id,
        },
      }),

      prisma.paymentAttempt.findUnique({
        where: {
          id: fixture.attempt.id,
        },
      }),

      prisma.orderStatusHistory.count({
        where: {
          orderId: fixture.order.id,
        },
      }),
    ]);

    expect(payment?.status).toBe(PaymentStatus.SUCCEEDED);
    expect(attempt?.status).toBe(
      PaymentAttemptStatus.SUCCEEDED,
    );

    // The duplicate callback must not create another status transition.
    expect(historyCount).toBe(1);
  });

  // ---------------------------------------------------------------------------
  // Forged / unknown callback authority
  // ---------------------------------------------------------------------------

  it("rejects a SUCCESS callback with an unknown authority without changing state", async () => {
    const fixture = await createPaymentFixture();

    const response = await sendCallback(
      `forged_${randomUUID()}`,
      "SUCCESS",
    );

    expect(response.status).toBe(404);

    const [payment, attempt, order] = await Promise.all([
      prisma.payment.findUnique({
        where: { id: fixture.payment.id },
      }),
      prisma.paymentAttempt.findUnique({
        where: { id: fixture.attempt.id },
      }),
      prisma.order.findUnique({
        where: { id: fixture.order.id },
      }),
    ]);

    expect(payment?.status).toBe(PaymentStatus.PENDING);
    expect(payment?.paidAt).toBeNull();
    expect(attempt?.status).toBe(PaymentAttemptStatus.INITIATED);
    expect(attempt?.completedAt).toBeNull();
    expect(attempt?.providerTransactionId).toBeNull();
    expect(order?.status).toBe(OrderStatus.PENDING);
  });

  // ---------------------------------------------------------------------------
  // Attempt / payment amount mismatch
  // ---------------------------------------------------------------------------

  it("rejects a SUCCESS callback when the stored attempt amount differs from the payment amount", async () => {
    const fixture = await createPaymentFixture();
    const mismatchedPaymentAmount = PAYMENT_AMOUNT + 1_000n;

    await prisma.payment.update({
      where: { id: fixture.payment.id },
      data: { amountRial: mismatchedPaymentAmount },
    });

    const response = await sendCallback(
      fixture.authority,
      "SUCCESS",
    );

    expect(response.status).toBe(409);

    const [payment, attempt, order] = await Promise.all([
      prisma.payment.findUnique({
        where: { id: fixture.payment.id },
      }),
      prisma.paymentAttempt.findUnique({
        where: { id: fixture.attempt.id },
      }),
      prisma.order.findUnique({
        where: { id: fixture.order.id },
      }),
    ]);

    expect(payment?.amountRial).toBe(mismatchedPaymentAmount);
    expect(payment?.status).toBe(PaymentStatus.PENDING);
    expect(payment?.paidAt).toBeNull();
    expect(attempt?.amountRial).toBe(PAYMENT_AMOUNT);
    expect(attempt?.status).toBe(PaymentAttemptStatus.INITIATED);
    expect(attempt?.completedAt).toBeNull();
    expect(order?.status).toBe(OrderStatus.PENDING);
  });

  // ---------------------------------------------------------------------------
  // Duplicate provider transaction ID
  // ---------------------------------------------------------------------------

  it("rejects a provider transaction ID that has already been recorded for another attempt", async () => {
    const firstFixture = await createPaymentFixture();
    const secondFixture = await createPaymentFixture();

    // The mock gateway derives its transaction ID from the authority.
    // Reserve the second attempt's expected transaction ID on the first
    // attempt so the second callback exercises the provider-level uniqueness
    // constraint without changing the gateway implementation.
    const duplicateTransactionId =
      `mock_tx_${secondFixture.authority}`;

    await prisma.paymentAttempt.update({
      where: { id: firstFixture.attempt.id },
      data: { providerTransactionId: duplicateTransactionId },
    });

    const response = await sendCallback(
      secondFixture.authority,
      "SUCCESS",
    );

    expect(response.status).toBe(409);

    const [payment, attempt, order] = await Promise.all([
      prisma.payment.findUnique({
        where: { id: secondFixture.payment.id },
      }),
      prisma.paymentAttempt.findUnique({
        where: { id: secondFixture.attempt.id },
      }),
      prisma.order.findUnique({
        where: { id: secondFixture.order.id },
      }),
    ]);

    expect(payment?.status).toBe(PaymentStatus.PENDING);
    expect(payment?.paidAt).toBeNull();
    expect(attempt?.status).toBe(PaymentAttemptStatus.INITIATED);
    expect(attempt?.completedAt).toBeNull();
    expect(attempt?.providerTransactionId).toBeNull();
    expect(order?.status).toBe(OrderStatus.PENDING);
  });

  // ---------------------------------------------------------------------------
  // Verified payment after order payment deadline
  // ---------------------------------------------------------------------------

  it("records a verified late payment but does not reactivate an expired order", async () => {
    const fixture = await createPaymentFixture();

    const placedAt = new Date(Date.now() - 30 * 60 * 1000);
    const paymentDeadlineAt = new Date(Date.now() - 15 * 60 * 1000);

    await prisma.order.update({
      where: { id: fixture.order.id },
      data: {
        // The database requires paymentDeadlineAt >= placedAt.
        // Both timestamps are in the past, so the order is valid but expired.
        placedAt,
        paymentDeadlineAt,
      },
    });

    const response = await sendCallback(
      fixture.authority,
      "SUCCESS",
    );

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.data).toMatchObject({
      status: "SUCCEEDED",
      requiresManualReconciliation: true,
      duplicatePayment: false,
    });

    const [payment, attempt, order, historyCount] = await Promise.all([
      prisma.payment.findUnique({
        where: { id: fixture.payment.id },
      }),
      prisma.paymentAttempt.findUnique({
        where: { id: fixture.attempt.id },
      }),
      prisma.order.findUnique({
        where: { id: fixture.order.id },
      }),
      prisma.orderStatusHistory.count({
        where: { orderId: fixture.order.id },
      }),
    ]);

    // Financial success is retained even though the payment deadline passed.
    expect(payment?.status).toBe(PaymentStatus.SUCCEEDED);
    expect(payment?.paidAt).toBeInstanceOf(Date);

    expect(attempt?.status).toBe(PaymentAttemptStatus.SUCCEEDED);
    expect(attempt?.completedAt).toBeInstanceOf(Date);

    // The order is cancelled, not confirmed/reactivated.
    expect(order?.status).toBe(OrderStatus.CANCELLED);
    expect(historyCount).toBe(1);
  });

});
