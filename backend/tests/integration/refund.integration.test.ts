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

// -----------------------------------------------------------------------------
// Safety guard: integration tests must only use the dedicated test database.
// -----------------------------------------------------------------------------

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error("DATABASE_URL is required.");
}

const databaseName = new URL(databaseUrl).pathname.replace(/^\/+/, "");

if (databaseName !== "ecommerce_dashboard_migration_test") {
  throw new Error(
    `Unsafe integration-test database: "${databaseName}". ` +
      "Refund integration tests may run only against ecommerce_dashboard_migration_test.",
  );
}

// Import database-dependent modules only after the safety guard.
const { prisma } = await import("../../src/config/prisma.js");

const {
  AdminStatus,
  FulfillmentType,
  OrderSource,
  OrderStatus,
  PaymentAttemptStatus,
  PaymentMethod,
  PaymentStatus,
  RefundMethod,
  RefundStatus,
} = await import("../../generated/prisma/client.js");

const {
  createRefund,
  getRefundableAmount,
  markRefundProcessing,
  completeRefund,
  failRefund,
  markRefundRequiresReview,
} = await import("../../src/services/refund.service.js");

// -----------------------------------------------------------------------------
// Constants and test state
// -----------------------------------------------------------------------------

const PAYMENT_AMOUNT = 100_000n;

let testAdminId: string;
let testPaymentProviderId: string;

const createdOrderIds: string[] = [];
const createdPaymentIds: string[] = [];

// -----------------------------------------------------------------------------
// Fixtures
// -----------------------------------------------------------------------------

async function createPaymentFixture(amountRial = PAYMENT_AMOUNT) {
  const suffix = randomUUID().replaceAll("-", "");

  const order = await prisma.order.create({
    data: {
      orderNumber: `REF-${suffix.slice(0, 20)}`,
      source: OrderSource.ADMIN,
      fulfillmentType: FulfillmentType.PICKUP,
      createdByAdminId: testAdminId,
      status: OrderStatus.CONFIRMED,

      subtotalRial: amountRial,
      discountTotalRial: 0n,
      itemDiscountTotalRial: 0n,
      couponDiscountRial: 0n,
      shippingCostRial: 0n,
      taxTotalRial: 0n,
      grandTotalRial: amountRial,

      placedAt: new Date(),
      paymentDeadlineAt: new Date(Date.now() + 15 * 60 * 1000),
    },
  });

  createdOrderIds.push(order.id);

  const payment = await prisma.payment.create({
    data: {
      orderId: order.id,
      method: PaymentMethod.ONLINE,
      amountRial,
      status: PaymentStatus.SUCCEEDED,
      paidAt: new Date(),
      referenceCode: `REF-${suffix.slice(0, 24)}`,
    },
  });

  createdPaymentIds.push(payment.id);

  const paymentAttempt = await prisma.paymentAttempt.create({
    data: {
      paymentId: payment.id,
      orderId: order.id,
      providerId: testPaymentProviderId,
      amountRial,
      status: PaymentAttemptStatus.SUCCEEDED,
      authority: `authority-${suffix.slice(0, 24)}`,
      providerTransactionId: `provider-tx-${suffix.slice(0, 24)}`,
      idempotencyKey: `refund-integration-${suffix.slice(0, 40)}`,
    },
  });

  return { order, payment, paymentAttempt };
}

async function createRefundFixture(
  paymentId: string,
  paymentAttemptId: string,
  amountRial: bigint,
  reason = "Integration test refund",
) {
  return createRefund({
    paymentId,
    paymentAttemptId,
    amountRial,
    reason,
    method: RefundMethod.GATEWAY,
    createdByAdminId: testAdminId,
  });
}

// -----------------------------------------------------------------------------
// Setup and cleanup
// -----------------------------------------------------------------------------

beforeAll(async () => {
  const admin = await prisma.adminUser.create({
    data: {
      name: "Refund Integration Test Admin",
      email: `refund-integration-${randomUUID()}@example.test`,
      phone: `+989${randomUUID().replaceAll("-", "").slice(0, 10)}`,
      passwordHash: "integration-test-only",
      status: AdminStatus.ACTIVE,
      phoneVerifiedAt: new Date(),
    },
  });

  testAdminId = admin.id;

  const provider = await prisma.paymentProvider.create({
    data: {
      name: "Refund Integration Test Gateway",
      code: `refund-test-${randomUUID().slice(0, 8)}`,
      isActive: true,
      supportsRefund: true,
    },
  });

  testPaymentProviderId = provider.id;
});

afterEach(async () => {
  if (createdPaymentIds.length) {
    const paymentIds = createdPaymentIds.splice(0);

    // Refunds must be removed before their parent payments.
    await prisma.refund.deleteMany({
      where: {
        paymentId: { in: paymentIds },
      },
    });

    // Refunds reference attempts, so remove them before attempts and payments.
    await prisma.paymentAttempt.deleteMany({
      where: {
        paymentId: { in: paymentIds },
      },
    });

    await prisma.payment.deleteMany({
      where: {
        id: { in: paymentIds },
      },
    });
  }

  if (createdOrderIds.length) {
    const orderIds = createdOrderIds.splice(0);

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
  }
});

afterAll(async () => {
  try {
    if (testPaymentProviderId) {
      await prisma.paymentProvider.delete({
        where: { id: testPaymentProviderId },
      });
    }

    if (testAdminId) {
      await prisma.adminUser.delete({
        where: { id: testAdminId },
      });
    }
  } finally {
    await prisma.$disconnect();
  }
});

// -----------------------------------------------------------------------------
// Refund Service Integration
// -----------------------------------------------------------------------------

describe("Refund Service Integration", () => {
  it("creates a refund in the database and reserves the refundable balance", async () => {
    const { payment, paymentAttempt } = await createPaymentFixture();

    const refund = await createRefundFixture(
      payment.id,
      paymentAttempt.id,
      30_000n,
    );

    expect(refund.paymentId).toBe(payment.id);
    expect(refund.orderId).toBe(payment.orderId);
    expect(refund.amountRial).toBe(30_000n);
    expect(refund.status).toBe(RefundStatus.PENDING);
    expect(refund.reason).toBe("Integration test refund");

    const balance = await getRefundableAmount(payment.id);

    expect(balance.paidAmountRial).toBe(PAYMENT_AMOUNT);
    expect(balance.reservedAmountRial).toBe(30_000n);
    expect(balance.refundableAmountRial).toBe(70_000n);
  });

  it("does not allow pending refunds to reserve more than the payment amount", async () => {
    const { payment, paymentAttempt } = await createPaymentFixture();

    await createRefundFixture(payment.id, paymentAttempt.id, 70_000n);

    await expect(
      createRefundFixture(payment.id, paymentAttempt.id, 30_001n),
    ).rejects.toMatchObject({
      code: "REFUND_AMOUNT_EXCEEDS_REMAINING_BALANCE",
      statusCode: 409,
    });

    const balance = await getRefundableAmount(payment.id);
    expect(balance.reservedAmountRial).toBe(70_000n);
    expect(balance.refundableAmountRial).toBe(30_000n);
  });

  it("releases the reserved amount when a refund fails", async () => {
    const { payment, paymentAttempt } = await createPaymentFixture();

    const refund = await createRefundFixture(
      payment.id,
      paymentAttempt.id,
      60_000n,
    );

    await markRefundProcessing({
      refundId: refund.id,
      processedByAdminId: testAdminId,
    });

    const failedRefund = await failRefund({
      refundId: refund.id,
      processedByAdminId: testAdminId,
    });

    expect(failedRefund.status).toBe(RefundStatus.FAILED);
    expect(failedRefund.processedAt).toBeInstanceOf(Date);

    const balance = await getRefundableAmount(payment.id);

    expect(balance.reservedAmountRial).toBe(0n);
    expect(balance.refundableAmountRial).toBe(PAYMENT_AMOUNT);

    const paymentAfterFailure = await prisma.payment.findUniqueOrThrow({
      where: { id: payment.id },
    });

    expect(paymentAfterFailure.status).toBe(PaymentStatus.SUCCEEDED);
  });

  it("keeps the reserved amount when a refund requires manual review", async () => {
    const { payment, paymentAttempt } = await createPaymentFixture();
    const refund = await createRefundFixture(
      payment.id,
      paymentAttempt.id,
      45_000n,
    );

    await markRefundProcessing({ refundId: refund.id });
    const reviewRefund = await markRefundRequiresReview({
      refundId: refund.id,
      processedByAdminId: testAdminId,
      failureCode: "GATEWAY_TIMEOUT",
      failureMessage: "Gateway outcome requires reconciliation.",
    });

    expect(reviewRefund.status).toBe(RefundStatus.REQUIRES_REVIEW);

    const balance = await getRefundableAmount(payment.id);
    expect(balance.reservedAmountRial).toBe(45_000n);
    expect(balance.refundableAmountRial).toBe(55_000n);
  });

  it("marks a completed partial refund and updates the payment status atomically", async () => {
    const { payment, paymentAttempt } = await createPaymentFixture();

    const refund = await createRefundFixture(
      payment.id,
      paymentAttempt.id,
      40_000n,
    );

    await markRefundProcessing({
      refundId: refund.id,
      processedByAdminId: testAdminId,
    });

    const completedRefund = await completeRefund({
      refundId: refund.id,
      gatewayRefundId: `refund-gateway-${randomUUID()}`,
      processedByAdminId: testAdminId,
    });

    expect(completedRefund.status).toBe(RefundStatus.SUCCEEDED);
    expect(completedRefund.processedAt).toBeInstanceOf(Date);
    expect(completedRefund.processedByAdminId).toBe(testAdminId);

    const paymentAfterRefund = await prisma.payment.findUniqueOrThrow({
      where: { id: payment.id },
    });

    expect(paymentAfterRefund.status).toBe(
      PaymentStatus.PARTIALLY_REFUNDED,
    );

    const balance = await getRefundableAmount(payment.id);

    expect(balance.reservedAmountRial).toBe(40_000n);
    expect(balance.refundableAmountRial).toBe(60_000n);
  });

  it("sets the payment to REFUNDED when the full amount is successfully refunded", async () => {
    const { payment, paymentAttempt } = await createPaymentFixture();

    const refund = await createRefundFixture(
      payment.id,
      paymentAttempt.id,
      PAYMENT_AMOUNT,
    );

    await markRefundProcessing({ refundId: refund.id });

    await completeRefund({
      refundId: refund.id,
      gatewayRefundId: `full-refund-${randomUUID()}`,
    });

    const paymentAfterRefund = await prisma.payment.findUniqueOrThrow({
      where: { id: payment.id },
    });

    expect(paymentAfterRefund.status).toBe(PaymentStatus.REFUNDED);

  });

  it("supports multiple successful refunds up to the original payment amount", async () => {
    const { payment, paymentAttempt } = await createPaymentFixture();

    const firstRefund = await createRefundFixture(
      payment.id,
      paymentAttempt.id,
      35_000n,
    );
    const secondRefund = await createRefundFixture(
      payment.id,
      paymentAttempt.id,
      65_000n,
    );

    await markRefundProcessing({ refundId: firstRefund.id });
    await completeRefund({
      refundId: firstRefund.id,
      gatewayRefundId: `partial-a-${randomUUID()}`,
    });

    await markRefundProcessing({ refundId: secondRefund.id });
    await completeRefund({
      refundId: secondRefund.id,
      gatewayRefundId: `partial-b-${randomUUID()}`,
    });

    const [firstStored, secondStored, paymentAfterRefund] =
      await Promise.all([
        prisma.refund.findUniqueOrThrow({
          where: { id: firstRefund.id },
        }),
        prisma.refund.findUniqueOrThrow({
          where: { id: secondRefund.id },
        }),
        prisma.payment.findUniqueOrThrow({
          where: { id: payment.id },
        }),
      ]);

    expect(firstStored.status).toBe(RefundStatus.SUCCEEDED);
    expect(secondStored.status).toBe(RefundStatus.SUCCEEDED);
    expect(paymentAfterRefund.status).toBe(PaymentStatus.REFUNDED);
  });

  it("is idempotent when the same successful completion is repeated", async () => {
    const { payment, paymentAttempt } = await createPaymentFixture();

    const refund = await createRefundFixture(
      payment.id,
      paymentAttempt.id,
      25_000n,
    );
    const gatewayRefundId = `idempotent-${randomUUID()}`;

    await markRefundProcessing({ refundId: refund.id });

    await completeRefund({
      refundId: refund.id,
      gatewayRefundId,
    });

    const repeatedResult = await completeRefund({
      refundId: refund.id,
      gatewayRefundId,
    });

    expect(repeatedResult.status).toBe(RefundStatus.SUCCEEDED);
    expect(repeatedResult.gatewayRefundId).toBe(gatewayRefundId);

    const paymentAfterRefund = await prisma.payment.findUniqueOrThrow({
      where: { id: payment.id },
    });

    expect(paymentAfterRefund.status).toBe(
      PaymentStatus.PARTIALLY_REFUNDED,
    );
  });

  it("prevents concurrent refund requests from reserving more than the payment amount", async () => {
    const { payment, paymentAttempt } = await createPaymentFixture();

    const results = await Promise.allSettled([
      createRefundFixture(
        payment.id,
        paymentAttempt.id,
        60_000n,
        "Concurrent refund A",
      ),
      createRefundFixture(
        payment.id,
        paymentAttempt.id,
        60_000n,
        "Concurrent refund B",
      ),
    ]);

    const successfulResults = results.filter(
      (result) => result.status === "fulfilled",
    );
    const failedResults = results.filter(
      (result) => result.status === "rejected",
    );

    expect(successfulResults).toHaveLength(1);
    expect(failedResults).toHaveLength(1);

    const refunds = await prisma.refund.findMany({
      where: { paymentId: payment.id },
    });

    const reservedStatuses = new Set<string>([
      RefundStatus.PENDING,
      RefundStatus.PROCESSING,
      RefundStatus.SUCCEEDED,
      RefundStatus.REQUIRES_REVIEW,
    ]);

    const reservedTotal = refunds
      .filter((refund) => reservedStatuses.has(refund.status))
      .reduce((total, refund) => total + refund.amountRial, 0n);

    expect(reservedTotal).toBeLessThanOrEqual(PAYMENT_AMOUNT);
    expect(refunds).toHaveLength(1);
  });
});
