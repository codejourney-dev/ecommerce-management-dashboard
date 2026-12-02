import { beforeEach, describe, expect, it, vi } from "vitest";

import { prisma } from "../../src/config/prisma.js";
import {
  RefundServiceError,
  createRefund,
  getRefundById,
  getRefunds,
  getRefundableAmount,
  markRefundProcessing,
  markRefundRequiresReview,
  recordGatewayRefundReference,
  completeRefund,
  failRefund,
} from "../../src/services/refund.service.js";
import {
  BankAccountStatus,
  PaymentAttemptStatus,
  PaymentStatus,
  RefundMethod,
  RefundStatus,
} from "../../generated/prisma/client.js";

vi.mock("../../src/config/prisma.js", () => ({
  prisma: {
    refund: {
      create: vi.fn(),
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      aggregate: vi.fn(),
      updateMany: vi.fn(),
    },
    payment: {
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
    paymentAttempt: { findUnique: vi.fn() },
    returnRequest: { findUnique: vi.fn() },
    customerBankAccount: { findUnique: vi.fn() },
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
  },
}));

const db = prisma as unknown as any;

const PAYMENT_ID = "22222222-2222-4222-8222-222222222222";
const ORDER_ID = "11111111-1111-4111-8111-111111111111";
const CUSTOMER_ID = "77777777-7777-4777-8777-777777777777";
const REFUND_ID = "44444444-4444-4444-8444-444444444444";
const ATTEMPT_ID = "55555555-5555-4555-8555-555555555555";
const RETURN_REQUEST_ID = "66666666-6666-4666-8666-666666666666";
const BANK_ACCOUNT_ID = "88888888-8888-4888-8888-888888888888";
const ADMIN_ID = "33333333-3333-4333-8333-333333333333";
const PAYMENT_AMOUNT = 2_500_000n;

const paymentFixture = {
  id: PAYMENT_ID,
  orderId: ORDER_ID,
  amountRial: PAYMENT_AMOUNT,
  status: PaymentStatus.SUCCEEDED,
  orders: { customerId: CUSTOMER_ID },
};

const paymentAttemptFixture = {
  id: ATTEMPT_ID,
  paymentId: PAYMENT_ID,
  orderId: ORDER_ID,
  status: PaymentAttemptStatus.SUCCEEDED,
  paymentProvider: { id: "provider-1", supportsRefund: true },
};

const bankAccountFixture = {
  id: BANK_ACCOUNT_ID,
  customerId: CUSTOMER_ID,
  accountHolder: "Test Customer",
  ibanEncrypted: "encrypted-iban-value",
  status: BankAccountStatus.VERIFIED,
  deletedAt: null,
};

const refundFixture = {
  id: REFUND_ID,
  paymentId: PAYMENT_ID,
  orderId: ORDER_ID,
  paymentAttemptId: ATTEMPT_ID,
  returnRequestId: null,
  amountRial: 500_000n,
  reason: "Customer request",
  method: RefundMethod.GATEWAY,
  status: RefundStatus.PENDING,
  transactionId: null,
  gatewayRefundId: null,
  bankTransferReference: null,
  bankAccountId: null,
  bankIbanSnapshot: null,
  bankAccountHolderSnapshot: null,
  failureCode: null,
  failureMessage: null,
  createdByAdminId: ADMIN_ID,
  processedByAdminId: null,
  initiatedAt: null,
  processedAt: null,
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-01T00:00:00.000Z"),
};

const tx = {
  $queryRaw: vi.fn(),
  refund: {
    create: vi.fn(),
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    aggregate: vi.fn(),
    updateMany: vi.fn(),
  },
  payment: { findUnique: vi.fn(), updateMany: vi.fn() },
  paymentAttempt: { findUnique: vi.fn() },
  returnRequest: { findUnique: vi.fn() },
  customerBankAccount: { findUnique: vi.fn() },
};

function setupTransaction() {
  db.$transaction.mockImplementation((arg: unknown) => {
    if (typeof arg === "function") return arg(tx);
    return Promise.all(arg as Promise<unknown>[]);
  });
}

function setupLock() {
  tx.$queryRaw.mockResolvedValue([{ id: PAYMENT_ID }]);
}

function setupCreateDefaults(method: RefundMethod = RefundMethod.GATEWAY) {
  setupLock();
  tx.payment.findUnique.mockResolvedValue(paymentFixture);
  tx.refund.aggregate.mockResolvedValue({ _sum: { amountRial: 0n } });
  tx.paymentAttempt.findUnique.mockResolvedValue(paymentAttemptFixture);
  tx.customerBankAccount.findUnique.mockResolvedValue(bankAccountFixture);
  tx.refund.create.mockResolvedValue({
    ...refundFixture,
    method,
    ...(method === RefundMethod.BANK_TRANSFER && {
      paymentAttemptId: null,
      bankAccountId: BANK_ACCOUNT_ID,
      bankIbanSnapshot: "encrypted-iban-value",
      bankAccountHolderSnapshot: "Test Customer",
    }),
  });
}

function setupMutationRefund(status: RefundStatus) {
  setupLock();
  tx.refund.findUnique.mockResolvedValue({
    id: REFUND_ID,
    paymentId: PAYMENT_ID,
    amountRial: 500_000n,
    status,
    method: RefundMethod.GATEWAY,
    gatewayRefundId: null,
    bankTransferReference: null,
  });
  tx.refund.updateMany.mockResolvedValue({ count: 1 });
  tx.refund.findUniqueOrThrow.mockResolvedValue({
    ...refundFixture,
    status,
  });
}

function expectError(code: string, statusCode: number) {
  return expect.objectContaining({
    code,
    statusCode,
  });
}

describe("RefundService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupTransaction();
  });

  describe("createRefund", () => {
    const validInput = {
      paymentId: PAYMENT_ID,
      amountRial: 500_000n,
      reason: " Customer requested a refund ",
      method: RefundMethod.GATEWAY,
      paymentAttemptId: ATTEMPT_ID,
      createdByAdminId: ` ${ADMIN_ID} `,
    };

    it("creates a gateway refund and reserves the amount", async () => {
      setupCreateDefaults();

      const result = await createRefund(validInput);

      expect(result).toEqual(expect.objectContaining({
        id: REFUND_ID,
        method: RefundMethod.GATEWAY,
        status: RefundStatus.PENDING,
      }));
      expect(result).not.toHaveProperty("bankIbanSnapshot");
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(tx.payment.findUnique).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: PAYMENT_ID },
        select: expect.objectContaining({
          id: true,
          orderId: true,
          amountRial: true,
          status: true,
          orders: { select: { customerId: true } },
        }),
      }));
      expect(tx.refund.aggregate).toHaveBeenCalledWith(expect.objectContaining({
        where: {
          paymentId: PAYMENT_ID,
          status: {
            in: [
              RefundStatus.PENDING,
              RefundStatus.PROCESSING,
              RefundStatus.SUCCEEDED,
              RefundStatus.REQUIRES_REVIEW,
            ],
          },
        },
      }));
      expect(tx.refund.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          paymentId: PAYMENT_ID,
          orderId: ORDER_ID,
          amountRial: 500_000n,
          reason: "Customer requested a refund",
          method: RefundMethod.GATEWAY,
          paymentAttemptId: ATTEMPT_ID,
          createdByAdminId: ADMIN_ID,
          status: RefundStatus.PENDING,
        }),
      });
      expect(db.$transaction).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({ isolationLevel: expect.any(String) }),
      );
    });

    it.each([
      ["missing payment ID", { paymentId: " " }, "PAYMENT_ID_REQUIRED"],
      ["missing reason", { reason: " " }, "REASON_REQUIRED"],
      ["missing gateway attempt", { paymentAttemptId: undefined }, "PAYMENT_ATTEMPT_REQUIRED_FOR_GATEWAY_REFUND"],
      ["invalid method", { method: "INVALID" as RefundMethod }, "INVALID_REFUND_METHOD"],
    ])("rejects %s before creating a refund", async (_label, overrides, code) => {
      await expect(createRefund({ ...validInput, ...overrides })).rejects.toMatchObject(
        expectError(code, 400),
      );
      expect(tx.refund.create).not.toHaveBeenCalled();
    });

    it.each([0n, -1n])("rejects invalid amount %s", async (amountRial) => {
      await expect(createRefund({ ...validInput, amountRial })).rejects.toMatchObject(
        expectError("INVALID_REFUND_AMOUNT", 400),
      );
    });

    it("rejects a non-bigint amount", async () => {
      await expect(createRefund({
        ...validInput,
        amountRial: 100 as unknown as bigint,
      })).rejects.toMatchObject(expectError("INVALID_REFUND_AMOUNT", 400));
    });

    it("rejects a gateway refund when a bank account is also supplied", async () => {
      await expect(createRefund({
        ...validInput,
        bankAccountId: BANK_ACCOUNT_ID,
      })).rejects.toMatchObject(
        expectError("BANK_ACCOUNT_NOT_ALLOWED_FOR_GATEWAY_REFUND", 400),
      );
    });

    it("rejects a bank-transfer refund without a bank account", async () => {
      await expect(createRefund({
        ...validInput,
        method: RefundMethod.BANK_TRANSFER,
        paymentAttemptId: undefined,
      })).rejects.toMatchObject(
        expectError("BANK_ACCOUNT_REQUIRED_FOR_BANK_TRANSFER", 400),
      );
    });

    it("creates a bank-transfer refund with encrypted account snapshots", async () => {
      setupCreateDefaults(RefundMethod.BANK_TRANSFER);

      const result = await createRefund({
        paymentId: PAYMENT_ID,
        amountRial: 500_000n,
        reason: "Manual refund",
        method: RefundMethod.BANK_TRANSFER,
        bankAccountId: BANK_ACCOUNT_ID,
      });

      expect(tx.customerBankAccount.findUnique).toHaveBeenCalledWith({
        where: { id: BANK_ACCOUNT_ID },
        select: {
          id: true,
          customerId: true,
          accountHolder: true,
          ibanEncrypted: true,
          status: true,
          deletedAt: true,
        },
      });
      expect(tx.refund.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          method: RefundMethod.BANK_TRANSFER,
          bankAccountId: BANK_ACCOUNT_ID,
          bankIbanSnapshot: "encrypted-iban-value",
          bankAccountHolderSnapshot: "Test Customer",
        }),
      });
      expect(result).not.toHaveProperty("bankIbanSnapshot");
    });

    it("rejects when payment row cannot be locked", async () => {
      tx.$queryRaw.mockResolvedValue([]);
      await expect(createRefund(validInput)).rejects.toMatchObject(
        expectError("PAYMENT_NOT_FOUND", 404),
      );
      expect(tx.payment.findUnique).not.toHaveBeenCalled();
    });

    it("rejects a missing or non-refundable payment", async () => {
      setupLock();
      tx.payment.findUnique.mockResolvedValue(null);
      await expect(createRefund(validInput)).rejects.toMatchObject(
        expectError("PAYMENT_NOT_FOUND", 404),
      );

      tx.payment.findUnique.mockResolvedValue({
        ...paymentFixture,
        status: PaymentStatus.PENDING,
      });
      await expect(createRefund(validInput)).rejects.toMatchObject(
        expectError("PAYMENT_NOT_REFUNDABLE", 409),
      );
    });

    it("allows partially refunded payments", async () => {
      setupCreateDefaults();
      tx.payment.findUnique.mockResolvedValue({
        ...paymentFixture,
        status: PaymentStatus.PARTIALLY_REFUNDED,
      });

      await createRefund(validInput);
      expect(tx.refund.create).toHaveBeenCalled();
    });

    it("rejects a non-positive original payment amount", async () => {
      setupLock();
      tx.payment.findUnique.mockResolvedValue({
        ...paymentFixture,
        amountRial: 0n,
      });

      await expect(createRefund(validInput)).rejects.toMatchObject(
        expectError("INVALID_PAYMENT_AMOUNT", 400),
      );
    });

    it("rejects a refund exceeding the remaining balance", async () => {
      setupCreateDefaults();
      tx.refund.aggregate.mockResolvedValue({
        _sum: { amountRial: 2_100_000n },
      });

      await expect(createRefund(validInput)).rejects.toMatchObject(
        expectError("REFUND_AMOUNT_EXCEEDS_REMAINING_BALANCE", 409),
      );
      expect(tx.refund.create).not.toHaveBeenCalled();
    });

    it("treats a null reserved aggregate as zero", async () => {
      setupCreateDefaults();
      tx.refund.aggregate.mockResolvedValue({ _sum: { amountRial: null } });

      await createRefund(validInput);
      expect(tx.refund.create).toHaveBeenCalled();
    });

    it("rejects a missing, mismatched, unsuccessful, or non-refundable payment attempt", async () => {
      setupCreateDefaults();
      tx.paymentAttempt.findUnique.mockResolvedValue(null);
      await expect(createRefund(validInput)).rejects.toMatchObject(
        expectError("PAYMENT_ATTEMPT_NOT_FOUND", 404),
      );

      tx.paymentAttempt.findUnique.mockResolvedValue({
        ...paymentAttemptFixture,
        paymentId: "99999999-9999-4999-8999-999999999999",
      });
      await expect(createRefund(validInput)).rejects.toMatchObject(
        expectError("PAYMENT_ATTEMPT_PAYMENT_MISMATCH", 409),
      );

      tx.paymentAttempt.findUnique.mockResolvedValue({
        ...paymentAttemptFixture,
        status: PaymentAttemptStatus.FAILED,
      });
      await expect(createRefund(validInput)).rejects.toMatchObject(
        expectError("PAYMENT_ATTEMPT_NOT_SUCCEEDED", 409),
      );

      tx.paymentAttempt.findUnique.mockResolvedValue({
        ...paymentAttemptFixture,
        paymentProvider: { id: "provider-1", supportsRefund: false },
      });
      await expect(createRefund(validInput)).rejects.toMatchObject(
        expectError("PAYMENT_PROVIDER_REFUND_NOT_SUPPORTED", 409),
      );
    });

    it("validates return-request ownership against both order and customer", async () => {
      setupCreateDefaults();
      tx.returnRequest.findUnique.mockResolvedValue(null);
      await expect(createRefund({
        ...validInput,
        returnRequestId: RETURN_REQUEST_ID,
      })).rejects.toMatchObject(expectError("RETURN_REQUEST_NOT_FOUND", 404));

      tx.returnRequest.findUnique.mockResolvedValue({
        id: RETURN_REQUEST_ID,
        orderId: ORDER_ID,
        customerId: "99999999-9999-4999-8999-999999999999",
      });
      await expect(createRefund({
        ...validInput,
        returnRequestId: RETURN_REQUEST_ID,
      })).rejects.toMatchObject(expectError("RETURN_REQUEST_ORDER_MISMATCH", 409));
    });

    it("accepts a return request belonging to the same order and customer", async () => {
      setupCreateDefaults();
      tx.returnRequest.findUnique.mockResolvedValue({
        id: RETURN_REQUEST_ID,
        orderId: ORDER_ID,
        customerId: CUSTOMER_ID,
      });

      await createRefund({
        ...validInput,
        returnRequestId: RETURN_REQUEST_ID,
      });
      expect(tx.refund.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ returnRequestId: RETURN_REQUEST_ID }),
      });
    });

    it("rejects a bank account that is missing, deleted, foreign, or unverified", async () => {
      setupCreateDefaults(RefundMethod.BANK_TRANSFER);
      const bankInput = {
        paymentId: PAYMENT_ID,
        amountRial: 100_000n,
        reason: "Manual refund",
        method: RefundMethod.BANK_TRANSFER,
        bankAccountId: BANK_ACCOUNT_ID,
      };

      tx.customerBankAccount.findUnique.mockResolvedValue(null);
      await expect(createRefund(bankInput)).rejects.toMatchObject(
        expectError("BANK_ACCOUNT_NOT_FOUND", 404),
      );

      tx.customerBankAccount.findUnique.mockResolvedValue({
        ...bankAccountFixture,
        deletedAt: new Date(),
      });
      await expect(createRefund(bankInput)).rejects.toMatchObject(
        expectError("BANK_ACCOUNT_NOT_FOUND", 404),
      );

      tx.customerBankAccount.findUnique.mockResolvedValue({
        ...bankAccountFixture,
        customerId: "99999999-9999-4999-8999-999999999999",
      });
      await expect(createRefund(bankInput)).rejects.toMatchObject(
        expectError("BANK_ACCOUNT_CUSTOMER_MISMATCH", 409),
      );

      tx.customerBankAccount.findUnique.mockResolvedValue({
        ...bankAccountFixture,
        status: BankAccountStatus.PENDING_VERIFICATION,
      });
      await expect(createRefund(bankInput)).rejects.toMatchObject(
        expectError("BANK_ACCOUNT_NOT_VERIFIED", 409),
      );
    });

    it("propagates unexpected database errors", async () => {
      const error = new Error("Database connection failed");
      db.$transaction.mockRejectedValue(error);
      await expect(createRefund(validInput)).rejects.toBe(error);
    });
  });

  describe("getRefundById", () => {
    it("loads related records and strips encrypted bank snapshot", async () => {
      db.refund.findUnique.mockResolvedValue({
        ...refundFixture,
        bankIbanSnapshot: "secret-ciphertext",
      });

      const result = await getRefundById(REFUND_ID);

      expect(result).not.toHaveProperty("bankIbanSnapshot");
      expect(db.refund.findUnique).toHaveBeenCalledWith({
        where: { id: REFUND_ID },
        include: {
          payment: {
            select: {
              id: true,
              orderId: true,
              amountRial: true,
              status: true,
              method: true,
            },
          },
          paymentAttempt: {
            select: {
              id: true,
              providerId: true,
              authority: true,
              providerTransactionId: true,
              status: true,
            },
          },
          returnRequest: {
            select: { id: true, returnNumber: true, status: true },
          },
          bankAccount: {
            select: {
              id: true,
              bankName: true,
              accountHolder: true,
              lastFour: true,
              status: true,
            },
          },
        },
      });
    });

    it("trims the ID and rejects an empty ID", async () => {
      db.refund.findUnique.mockResolvedValue(refundFixture);
      await getRefundById(` ${REFUND_ID} `);
      expect(db.refund.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: REFUND_ID } }),
      );

      await expect(getRefundById(" ")).rejects.toMatchObject(
        expectError("REFUND_ID_REQUIRED", 400),
      );
    });

    it("rejects a missing refund and propagates database errors", async () => {
      db.refund.findUnique.mockResolvedValue(null);
      await expect(getRefundById(REFUND_ID)).rejects.toMatchObject(
        expectError("REFUND_NOT_FOUND", 404),
      );

      const error = new Error("DB error");
      db.refund.findUnique.mockRejectedValue(error);
      await expect(getRefundById(REFUND_ID)).rejects.toBe(error);
    });
  });

  describe("getRefunds", () => {
    it("returns paginated refunds without encrypted snapshots", async () => {
      db.refund.findMany.mockResolvedValue([
        { ...refundFixture, bankIbanSnapshot: "secret" },
      ]);
      db.refund.count.mockResolvedValue(1);

      const result = await getRefunds();

      expect(result.refunds[0]).not.toHaveProperty("bankIbanSnapshot");
      expect(result.pagination).toEqual({
        page: 1,
        limit: 25,
        total: 1,
        totalPages: 1,
      });
      expect(db.refund.findMany).toHaveBeenCalledWith(expect.objectContaining({
        skip: 0,
        take: 25,
        orderBy: { createdAt: "desc" },
      }));
      expect(db.$transaction).toHaveBeenCalledWith(expect.any(Array));
    });

    it("applies pagination and filters", async () => {
      db.refund.findMany.mockResolvedValue([]);
      db.refund.count.mockResolvedValue(55);

      const result = await getRefunds({
        page: 3,
        limit: 10,
        status: RefundStatus.PENDING,
        paymentId: PAYMENT_ID,
        orderId: ORDER_ID,
      });

      expect(result.pagination).toEqual({
        page: 3,
        limit: 10,
        total: 55,
        totalPages: 6,
      });
      expect(db.refund.findMany).toHaveBeenCalledWith(expect.objectContaining({
        skip: 20,
        take: 10,
        where: {
          status: RefundStatus.PENDING,
          paymentId: PAYMENT_ID,
          orderId: ORDER_ID,
        },
      }));
    });

    it("searches across reason and all supported reference/failure fields", async () => {
      db.refund.findMany.mockResolvedValue([]);
      db.refund.count.mockResolvedValue(0);

      await getRefunds({ search: " REF-500 " });

      expect(db.refund.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: {
          OR: [
            { reason: { contains: "REF-500", mode: "insensitive" } },
            { transactionId: { contains: "REF-500", mode: "insensitive" } },
            { gatewayRefundId: { contains: "REF-500", mode: "insensitive" } },
            { bankTransferReference: { contains: "REF-500", mode: "insensitive" } },
            { failureCode: { contains: "REF-500", mode: "insensitive" } },
          ],
        },
      }));
    });

    it("omits empty optional filters", async () => {
      db.refund.findMany.mockResolvedValue([]);
      db.refund.count.mockResolvedValue(0);

      await getRefunds({ search: " ", paymentId: " ", orderId: " " });

      expect(db.refund.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: {} }),
      );
    });

    it.each([
      [{ page: 0 }, "INVALID_PAGE"],
      [{ page: 1.5 }, "INVALID_PAGE"],
      [{ limit: 0 }, "INVALID_LIMIT"],
      [{ limit: 101 }, "INVALID_LIMIT"],
      [{ status: "INVALID" as RefundStatus }, "INVALID_REFUND_STATUS"],
    ])("rejects invalid query %#", async (query, code) => {
      await expect(getRefunds(query)).rejects.toMatchObject(
        expectError(code, 400),
      );
      expect(db.refund.findMany).not.toHaveBeenCalled();
    });
  });

  describe("getRefundableAmount", () => {
    it("calculates remaining refundable amount including review-required reservations", async () => {
      db.payment.findUnique.mockResolvedValue(paymentFixture);
      db.refund.aggregate.mockResolvedValue({
        _sum: { amountRial: 700_000n },
      });

      const result = await getRefundableAmount(PAYMENT_ID);

      expect(result).toEqual({
        paymentId: PAYMENT_ID,
        paidAmountRial: PAYMENT_AMOUNT,
        reservedAmountRial: 700_000n,
        refundableAmountRial: 1_800_000n,
      });
      expect(db.refund.aggregate).toHaveBeenCalledWith({
        where: {
          paymentId: PAYMENT_ID,
          status: {
            in: [
              RefundStatus.PENDING,
              RefundStatus.PROCESSING,
              RefundStatus.SUCCEEDED,
              RefundStatus.REQUIRES_REVIEW,
            ],
          },
        },
        _sum: { amountRial: true },
      });
    });

    it("returns zero when reservations consume or exceed the payment", async () => {
      db.payment.findUnique.mockResolvedValue(paymentFixture);
      db.refund.aggregate.mockResolvedValue({
        _sum: { amountRial: PAYMENT_AMOUNT },
      });
      expect((await getRefundableAmount(PAYMENT_ID)).refundableAmountRial).toBe(0n);

      db.refund.aggregate.mockResolvedValue({
        _sum: { amountRial: PAYMENT_AMOUNT + 1n },
      });
      expect((await getRefundableAmount(PAYMENT_ID)).refundableAmountRial).toBe(0n);
    });

    it("treats an empty aggregate as zero", async () => {
      db.payment.findUnique.mockResolvedValue(paymentFixture);
      db.refund.aggregate.mockResolvedValue({ _sum: { amountRial: null } });

      const result = await getRefundableAmount(PAYMENT_ID);
      expect(result.reservedAmountRial).toBe(0n);
      expect(result.refundableAmountRial).toBe(PAYMENT_AMOUNT);
    });

    it("rejects missing and non-refundable payments", async () => {
      db.payment.findUnique.mockResolvedValue(null);
      await expect(getRefundableAmount(PAYMENT_ID)).rejects.toMatchObject(
        expectError("PAYMENT_NOT_FOUND", 404),
      );

      db.payment.findUnique.mockResolvedValue({
        ...paymentFixture,
        status: PaymentStatus.FAILED,
      });
      await expect(getRefundableAmount(PAYMENT_ID)).rejects.toMatchObject(
        expectError("PAYMENT_NOT_REFUNDABLE", 409),
      );
      expect(db.refund.aggregate).not.toHaveBeenCalled();
    });

    it("rejects an empty payment ID", async () => {
      await expect(getRefundableAmount(" ")).rejects.toMatchObject(
        expectError("PAYMENT_ID_REQUIRED", 400),
      );
    });
  });

  describe("markRefundProcessing", () => {
    it("moves a pending refund to processing and records initiation time", async () => {
      setupMutationRefund(RefundStatus.PENDING);
      tx.refund.findUniqueOrThrow.mockResolvedValue({
        ...refundFixture,
        status: RefundStatus.PROCESSING,
      });

      const result = await markRefundProcessing({
        refundId: REFUND_ID,
        processedByAdminId: ADMIN_ID,
      });

      expect(result.status).toBe(RefundStatus.PROCESSING);
      expect(tx.refund.updateMany).toHaveBeenCalledWith({
        where: { id: REFUND_ID, status: RefundStatus.PENDING },
        data: {
          status: RefundStatus.PROCESSING,
          initiatedAt: expect.any(Date),
          failureCode: null,
          failureMessage: null,
          processedByAdminId: ADMIN_ID,
        },
      });
    });

    it("rejects missing or unknown refunds", async () => {
      await expect(markRefundProcessing({ refundId: " " })).rejects.toMatchObject(
        expectError("REFUND_ID_REQUIRED", 400),
      );
      tx.refund.findUnique.mockResolvedValue(null);
      await expect(markRefundProcessing({ refundId: REFUND_ID })).rejects.toMatchObject(
        expectError("REFUND_NOT_FOUND", 404),
      );
    });

    it("rejects a refund that is not pending", async () => {
      setupMutationRefund(RefundStatus.PROCESSING);
      await expect(markRefundProcessing({ refundId: REFUND_ID })).rejects.toMatchObject(
        expectError("REFUND_NOT_PENDING", 409),
      );
      expect(tx.refund.updateMany).not.toHaveBeenCalled();
    });

    it("detects a concurrent status change", async () => {
      setupMutationRefund(RefundStatus.PENDING);
      tx.refund.updateMany.mockResolvedValue({ count: 0 });

      await expect(markRefundProcessing({ refundId: REFUND_ID })).rejects.toMatchObject(
        expectError("REFUND_STATUS_CONFLICT", 409),
      );
    });
  });

  describe("recordGatewayRefundReference", () => {
    it("stores a gateway reference without changing the refund status", async () => {
      setupMutationRefund(RefundStatus.PROCESSING);
      tx.refund.findUniqueOrThrow.mockResolvedValue({
        ...refundFixture,
        status: RefundStatus.PROCESSING,
        gatewayRefundId: "gateway-refund-123",
      });

      const result = await recordGatewayRefundReference({
        refundId: REFUND_ID,
        gatewayRefundId: " gateway-refund-123 ",
        processedByAdminId: ADMIN_ID,
      });

      expect(result.gatewayRefundId).toBe("gateway-refund-123");
      expect(result.status).toBe(RefundStatus.PROCESSING);
      expect(tx.refund.updateMany).toHaveBeenCalledWith({
        where: {
          id: REFUND_ID,
          method: RefundMethod.GATEWAY,
          status: {
            in: [RefundStatus.PROCESSING, RefundStatus.REQUIRES_REVIEW],
          },
          gatewayRefundId: null,
        },
        data: {
          gatewayRefundId: "gateway-refund-123",
          processedByAdminId: ADMIN_ID,
        },
      });
    });

    it("is idempotent when the same reference is already stored", async () => {
      setupMutationRefund(RefundStatus.PROCESSING);
      tx.refund.findUnique.mockResolvedValue({
        id: REFUND_ID,
        paymentId: PAYMENT_ID,
        method: RefundMethod.GATEWAY,
        status: RefundStatus.PROCESSING,
        gatewayRefundId: "gateway-refund-123",
      });
      tx.refund.findUniqueOrThrow.mockResolvedValue({
        ...refundFixture,
        status: RefundStatus.PROCESSING,
        gatewayRefundId: "gateway-refund-123",
      });

      await expect(
        recordGatewayRefundReference({
          refundId: REFUND_ID,
          gatewayRefundId: "gateway-refund-123",
        }),
      ).resolves.toMatchObject({ gatewayRefundId: "gateway-refund-123" });

      expect(tx.refund.updateMany).not.toHaveBeenCalled();
    });

    it("rejects a different reference when one is already stored", async () => {
      setupMutationRefund(RefundStatus.PROCESSING);
      tx.refund.findUnique.mockResolvedValue({
        id: REFUND_ID,
        paymentId: PAYMENT_ID,
        method: RefundMethod.GATEWAY,
        status: RefundStatus.PROCESSING,
        gatewayRefundId: "gateway-refund-existing",
      });

      await expect(
        recordGatewayRefundReference({
          refundId: REFUND_ID,
          gatewayRefundId: "gateway-refund-other",
        }),
      ).rejects.toMatchObject(
        expectError("GATEWAY_REFUND_REFERENCE_CONFLICT", 409),
      );
      expect(tx.refund.updateMany).not.toHaveBeenCalled();
    });

    it("rejects invalid references and non-gateway refunds", async () => {
      await expect(
        recordGatewayRefundReference({
          refundId: REFUND_ID,
          gatewayRefundId: " ",
        }),
      ).rejects.toMatchObject(expectError("GATEWAY_REFUND_ID_REQUIRED", 400));

      setupMutationRefund(RefundStatus.PROCESSING);
      tx.refund.findUnique.mockResolvedValue({
        id: REFUND_ID,
        paymentId: PAYMENT_ID,
        method: RefundMethod.BANK_TRANSFER,
        status: RefundStatus.PROCESSING,
        gatewayRefundId: null,
      });

      await expect(
        recordGatewayRefundReference({
          refundId: REFUND_ID,
          gatewayRefundId: "gateway-refund-123",
        }),
      ).rejects.toMatchObject(
        expectError("REFUND_METHOD_NOT_GATEWAY", 409),
      );
    });
  });

  describe("markRefundRequiresReview", () => {
    it("moves processing refund to review and retains the reservation", async () => {
      setupMutationRefund(RefundStatus.PROCESSING);
      tx.refund.findUniqueOrThrow.mockResolvedValue({
        ...refundFixture,
        status: RefundStatus.REQUIRES_REVIEW,
      });

      const result = await markRefundRequiresReview({
        refundId: REFUND_ID,
        failureCode: "GATEWAY_TIMEOUT",
        failureMessage: "Provider response was not received",
        processedByAdminId: ADMIN_ID,
      });

      expect(result.status).toBe(RefundStatus.REQUIRES_REVIEW);
      expect(tx.refund.updateMany).toHaveBeenCalledWith({
        where: { id: REFUND_ID, status: RefundStatus.PROCESSING },
        data: {
          status: RefundStatus.REQUIRES_REVIEW,
          failureCode: "GATEWAY_TIMEOUT",
          failureMessage: "Provider response was not received",
          processedByAdminId: ADMIN_ID,
        },
      });
    });

    it("requires a failure code or message", async () => {
      await expect(markRefundRequiresReview({ refundId: REFUND_ID })).rejects.toMatchObject(
        expectError("REFUND_FAILURE_DETAILS_REQUIRED", 400),
      );
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it("rejects failure codes longer than 100 characters", async () => {
      await expect(markRefundRequiresReview({
        refundId: REFUND_ID,
        failureCode: "x".repeat(101),
      })).rejects.toMatchObject(
        expectError("REFUND_FAILURE_CODE_TOO_LONG", 400),
      );
    });

    it("rejects missing refunds and refunds not in processing", async () => {
      tx.refund.findUnique.mockResolvedValue(null);
      await expect(markRefundRequiresReview({
        refundId: REFUND_ID,
        failureMessage: "Unknown outcome",
      })).rejects.toMatchObject(expectError("REFUND_NOT_FOUND", 404));

      setupMutationRefund(RefundStatus.PENDING);
      await expect(markRefundRequiresReview({
        refundId: REFUND_ID,
        failureMessage: "Unknown outcome",
      })).rejects.toMatchObject(expectError("REFUND_NOT_PROCESSING", 409));
    });
  });

  describe("completeRefund", () => {
    function setupComplete(
      method: RefundMethod,
      status: RefundStatus = RefundStatus.PROCESSING,
      refundedTotal = 500_000n,
      existingReference: string | null = null,
    ) {
      setupLock();
      tx.refund.findUnique.mockResolvedValue({
        id: REFUND_ID,
        paymentId: PAYMENT_ID,
        amountRial: 500_000n,
        status,
        method,
        gatewayRefundId: method === RefundMethod.GATEWAY ? existingReference : null,
        bankTransferReference: method === RefundMethod.BANK_TRANSFER ? existingReference : null,
      });
      tx.refund.updateMany.mockResolvedValue({ count: 1 });
      tx.payment.findUnique.mockResolvedValue({
        id: PAYMENT_ID,
        amountRial: PAYMENT_AMOUNT,
        status: PaymentStatus.SUCCEEDED,
      });
      tx.refund.aggregate.mockResolvedValue({
        _sum: { amountRial: refundedTotal },
      });
      tx.payment.updateMany.mockResolvedValue({ count: 1 });
      tx.refund.findUniqueOrThrow.mockResolvedValue({
        ...refundFixture,
        method,
        status: RefundStatus.SUCCEEDED,
        gatewayRefundId: method === RefundMethod.GATEWAY ? "GW-REF-123" : null,
        bankTransferReference: method === RefundMethod.BANK_TRANSFER ? "BANK-REF-123" : null,
      });
    }

    it("completes a gateway refund with its gateway reference", async () => {
      setupComplete(RefundMethod.GATEWAY);

      const result = await completeRefund({
        refundId: REFUND_ID,
        gatewayRefundId: " GW-REF-123 ",
        processedByAdminId: ADMIN_ID,
      });

      expect(result.status).toBe(RefundStatus.SUCCEEDED);
      expect(tx.refund.updateMany).toHaveBeenCalledWith({
        where: {
          id: REFUND_ID,
          status: { in: [RefundStatus.PROCESSING, RefundStatus.REQUIRES_REVIEW] },
        },
        data: {
          status: RefundStatus.SUCCEEDED,
          gatewayRefundId: "GW-REF-123",
          failureCode: null,
          failureMessage: null,
          processedAt: expect.any(Date),
          processedByAdminId: ADMIN_ID,
        },
      });
      expect(tx.payment.updateMany).toHaveBeenCalledWith({
        where: {
          id: PAYMENT_ID,
          status: {
            in: [
              PaymentStatus.SUCCEEDED,
              PaymentStatus.PARTIALLY_REFUNDED,
              PaymentStatus.REFUNDED,
            ],
          },
        },
        data: { status: PaymentStatus.PARTIALLY_REFUNDED },
      });
    });

    it("completes a bank-transfer refund with its bank reference", async () => {
      setupComplete(RefundMethod.BANK_TRANSFER);

      await completeRefund({
        refundId: REFUND_ID,
        bankTransferReference: " BANK-REF-123 ",
      });

      expect(tx.refund.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          bankTransferReference: "BANK-REF-123",
        }),
      }));
    });

    it("sets payment status to refunded when the full amount is returned", async () => {
      setupComplete(RefundMethod.GATEWAY, RefundStatus.PROCESSING, PAYMENT_AMOUNT);

      await completeRefund({
        refundId: REFUND_ID,
        gatewayRefundId: "GW-REF-123",
      });

      expect(tx.payment.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        data: { status: PaymentStatus.REFUNDED },
      }));
    });

    it("is idempotent for an already completed refund with the same reference", async () => {
      setupComplete(
        RefundMethod.GATEWAY,
        RefundStatus.SUCCEEDED,
        500_000n,
        "GW-REF-123",
      );

      await completeRefund({
        refundId: REFUND_ID,
        gatewayRefundId: "GW-REF-123",
      });

      expect(tx.refund.updateMany).not.toHaveBeenCalled();
      expect(tx.payment.updateMany).not.toHaveBeenCalled();
      expect(tx.refund.findUniqueOrThrow).toHaveBeenCalledWith({
        where: { id: REFUND_ID },
      });
    });

    it("rejects an already completed refund with a different reference", async () => {
      setupComplete(
        RefundMethod.GATEWAY,
        RefundStatus.SUCCEEDED,
        500_000n,
        "GW-REF-OLD",
      );

      await expect(completeRefund({
        refundId: REFUND_ID,
        gatewayRefundId: "GW-REF-NEW",
      })).rejects.toMatchObject(expectError("REFUND_ALREADY_COMPLETED", 409));
    });

    it("requires the method-specific completion reference", async () => {
      setupComplete(RefundMethod.GATEWAY);
      await expect(completeRefund({ refundId: REFUND_ID })).rejects.toMatchObject(
        expectError("GATEWAY_REFUND_ID_REQUIRED", 400),
      );

      setupComplete(RefundMethod.BANK_TRANSFER);
      await expect(completeRefund({ refundId: REFUND_ID })).rejects.toMatchObject(
        expectError("BANK_TRANSFER_REFERENCE_REQUIRED", 400),
      );
    });

    it("accepts the deprecated transactionId alias for gateway refunds", async () => {
      setupComplete(RefundMethod.GATEWAY);
      await completeRefund({
        refundId: REFUND_ID,
        transactionId: "LEGACY-GW-REF",
      });

      expect(tx.refund.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ gatewayRefundId: "LEGACY-GW-REF" }),
      }));
    });

    it("rejects an overlong completion reference", async () => {
      await expect(completeRefund({
        refundId: REFUND_ID,
        gatewayRefundId: "x".repeat(151),
      })).rejects.toMatchObject(
        expectError("REFUND_REFERENCE_TOO_LONG", 400),
      );
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it("can complete a review-required refund after reconciliation", async () => {
      setupComplete(RefundMethod.GATEWAY, RefundStatus.REQUIRES_REVIEW);

      await completeRefund({
        refundId: REFUND_ID,
        gatewayRefundId: "GW-REF-123",
      });

      expect(tx.refund.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({
          status: { in: [RefundStatus.PROCESSING, RefundStatus.REQUIRES_REVIEW] },
        }),
      }));
    });

    it("rejects pending refunds", async () => {
      setupComplete(RefundMethod.GATEWAY, RefundStatus.PENDING);

      await expect(completeRefund({
        refundId: REFUND_ID,
        gatewayRefundId: "GW-REF-123",
      })).rejects.toMatchObject(expectError("REFUND_NOT_PROCESSING", 409));
      expect(tx.refund.updateMany).not.toHaveBeenCalled();
    });

    it("rejects a missing refund or payment", async () => {
      tx.refund.findUnique.mockResolvedValue(null);
      await expect(completeRefund({
        refundId: REFUND_ID,
        gatewayRefundId: "GW-REF-123",
      })).rejects.toMatchObject(expectError("REFUND_NOT_FOUND", 404));

      setupComplete(RefundMethod.GATEWAY);
      tx.payment.findUnique.mockResolvedValue(null);
      await expect(completeRefund({
        refundId: REFUND_ID,
        gatewayRefundId: "GW-REF-123",
      })).rejects.toMatchObject(expectError("PAYMENT_NOT_FOUND", 404));
    });

    it("rejects a payment no longer in a refundable status", async () => {
      setupComplete(RefundMethod.GATEWAY);
      tx.payment.findUnique.mockResolvedValue({
        id: PAYMENT_ID,
        amountRial: PAYMENT_AMOUNT,
        status: PaymentStatus.FAILED,
      });

      await expect(completeRefund({
        refundId: REFUND_ID,
        gatewayRefundId: "GW-REF-123",
      })).rejects.toMatchObject(expectError("PAYMENT_NOT_REFUNDABLE", 409));
    });

    it("rejects successful refunds exceeding the original payment", async () => {
      setupComplete(
        RefundMethod.GATEWAY,
        RefundStatus.PROCESSING,
        PAYMENT_AMOUNT + 1n,
      );

      await expect(completeRefund({
        refundId: REFUND_ID,
        gatewayRefundId: "GW-REF-123",
      })).rejects.toMatchObject(expectError("REFUND_TOTAL_EXCEEDS_PAYMENT", 409));
      expect(tx.payment.updateMany).not.toHaveBeenCalled();
    });

    it("detects concurrent refund and payment status changes", async () => {
      setupComplete(RefundMethod.GATEWAY);
      tx.refund.updateMany.mockResolvedValue({ count: 0 });

      await expect(completeRefund({
        refundId: REFUND_ID,
        gatewayRefundId: "GW-REF-123",
      })).rejects.toMatchObject(expectError("REFUND_STATUS_CONFLICT", 409));

      setupComplete(RefundMethod.GATEWAY);
      tx.payment.updateMany.mockResolvedValue({ count: 0 });

      await expect(completeRefund({
        refundId: REFUND_ID,
        gatewayRefundId: "GW-REF-123",
      })).rejects.toMatchObject(expectError("PAYMENT_STATUS_CONFLICT", 409));
    });
  });

  describe("failRefund", () => {
    it.each([RefundStatus.PROCESSING, RefundStatus.REQUIRES_REVIEW])(
      "marks a %s refund as failed after definitive confirmation",
      async (status) => {
        setupMutationRefund(status);
        tx.refund.findUniqueOrThrow.mockResolvedValue({
          ...refundFixture,
          status: RefundStatus.FAILED,
        });

        const result = await failRefund({
          refundId: REFUND_ID,
          failureCode: "PROVIDER_DECLINED",
          failureMessage: "Provider confirmed refund was not executed",
          processedByAdminId: ADMIN_ID,
        });

        expect(result.status).toBe(RefundStatus.FAILED);
        expect(tx.refund.updateMany).toHaveBeenCalledWith({
          where: {
            id: REFUND_ID,
            status: {
              in: [RefundStatus.PROCESSING, RefundStatus.REQUIRES_REVIEW],
            },
          },
          data: {
            status: RefundStatus.FAILED,
            failureCode: "PROVIDER_DECLINED",
            failureMessage: "Provider confirmed refund was not executed",
            processedAt: expect.any(Date),
            processedByAdminId: ADMIN_ID,
          },
        });
      },
    );

    it("rejects a failure code longer than 100 characters", async () => {
      await expect(failRefund({
        refundId: REFUND_ID,
        failureCode: "x".repeat(101),
      })).rejects.toMatchObject(expectError("REFUND_FAILURE_CODE_TOO_LONG", 400));
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it("rejects pending refunds and missing refunds", async () => {
      setupMutationRefund(RefundStatus.PENDING);
      await expect(failRefund({ refundId: REFUND_ID })).rejects.toMatchObject(
        expectError("REFUND_NOT_PROCESSING", 409),
      );

      tx.refund.findUnique.mockResolvedValue(null);
      await expect(failRefund({ refundId: REFUND_ID })).rejects.toMatchObject(
        expectError("REFUND_NOT_FOUND", 404),
      );
    });

    it("detects a concurrent status change", async () => {
      setupMutationRefund(RefundStatus.PROCESSING);
      tx.refund.updateMany.mockResolvedValue({ count: 0 });

      await expect(failRefund({ refundId: REFUND_ID })).rejects.toMatchObject(
        expectError("REFUND_STATUS_CONFLICT", 409),
      );
    });
  });

  it("exposes RefundServiceError as the service error class", () => {
    const error = new RefundServiceError("Test", "TEST_ERROR", 400);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("RefundServiceError");
  });
});
