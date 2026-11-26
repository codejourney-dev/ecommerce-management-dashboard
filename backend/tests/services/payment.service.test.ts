
import { beforeEach, describe, expect, it, vi } from "vitest";

import { prisma } from "../../src/config/prisma.js";

import {
  PaymentServiceError,
  createPayment,
  getPayments,
  getPaymentById,
  getPaymentByOrderId,
} from "../../src/services/payment.service.js";

import {
  PaymentMethod,
  PaymentStatus,
} from "../../generated/prisma/client.js";

vi.mock("../../src/config/prisma.js", () => ({
  prisma: {
    payment: {
      create: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
      count: vi.fn(),
    },
    order: {
      findUnique: vi.fn(),
    },
    $transaction: vi.fn(),
  },
}));

const mockedPrisma = prisma as unknown as {
  payment: {
    create: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    findUnique: ReturnType<typeof vi.fn>;
    count: ReturnType<typeof vi.fn>;
  };
  order: {
    findUnique: ReturnType<typeof vi.fn>;
  };
  $transaction: ReturnType<typeof vi.fn>;
};

const ORDER_ID = "11111111-1111-4111-8111-111111111111";
const PAYMENT_ID = "22222222-2222-4222-8222-222222222222";
const ADMIN_ID = "33333333-3333-4333-8333-333333333333";

const orderFixture = {
  id: ORDER_ID,
  grandTotalRial: 2500000n,
  payment: null,
};

const paymentFixture = {
  id: PAYMENT_ID,
  orderId: ORDER_ID,
  method: PaymentMethod.ONLINE,
  amountRial: 2500000n,
  status: PaymentStatus.PENDING,
  referenceCode: "REF-123",
  cardLastFour: "1234",
  note: "Test payment",
  recordedByAdminId: ADMIN_ID,
  confirmedByAdminId: null,
  confirmedAt: null,
  paidAt: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  orders: {
    orderNumber: "ORD-1001",
  },
};

const txMock = {
  order: {
    findUnique: vi.fn(),
  },
  payment: {
    create: vi.fn(),
  },
};

const transactionMock = mockedPrisma.$transaction;

function setupCallbackTransaction() {
  transactionMock.mockImplementation((arg) => {
    if (typeof arg === "function") {
      return arg(txMock);
    }

    return Promise.all(arg);
  });
}

function setupArrayTransaction() {
  transactionMock.mockImplementation((arg) => {
    if (typeof arg === "function") {
      return arg(txMock);
    }

    return Promise.all(arg);
  });
}

function expectServiceError(
  error: unknown,
  code: string,
  statusCode: number,
) {
  expect(error).toBeInstanceOf(PaymentServiceError);
  expect(error).toMatchObject({
    code,
    statusCode,
  });
}

describe("PaymentService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupCallbackTransaction();
  });

  // --------------------------------------------------
  // createPayment
  // --------------------------------------------------

  describe("createPayment", () => {
    const validInput = {
      orderId: ORDER_ID,
      method: PaymentMethod.ONLINE,
      referenceCode: " REF-123 ",
      cardLastFour: "1234",
      note: " Test payment ",
      recordedByAdminId: ADMIN_ID,
    };

    it("should create a payment successfully", async () => {
      txMock.order.findUnique.mockResolvedValue(orderFixture);
      txMock.payment.create.mockResolvedValue(paymentFixture);

      const result = await createPayment(validInput);

      expect(result).toEqual(paymentFixture);

      expect(txMock.order.findUnique).toHaveBeenCalledWith({
        where: { id: ORDER_ID },
        select: {
          id: true,
          grandTotalRial: true,
          payment: {
            select: { id: true },
          },
        },
      });

      expect(txMock.payment.create).toHaveBeenCalledWith({
        data: {
          orderId: ORDER_ID,
          method: PaymentMethod.ONLINE,
          amountRial: 2500000n,
          status: PaymentStatus.PENDING,
          referenceCode: "REF-123",
          cardLastFour: "1234",
          note: "Test payment",
          recordedByAdminId: ADMIN_ID,
        },
        include: {
          orders: {
            select: {
              orderNumber: true,
            },
          },
        },
      });
    });

    it("should use the order grand total as payment amount", async () => {
      txMock.order.findUnique.mockResolvedValue({
        ...orderFixture,
        grandTotalRial: 987654321n,
      });

      txMock.payment.create.mockResolvedValue(paymentFixture);

      await createPayment(validInput);

      expect(txMock.payment.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            amountRial: 987654321n,
          }),
        }),
      );
    });

    it("should always create payment with PENDING status", async () => {
      txMock.order.findUnique.mockResolvedValue(orderFixture);
      txMock.payment.create.mockResolvedValue(paymentFixture);

      await createPayment(validInput);

      expect(txMock.payment.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: PaymentStatus.PENDING,
          }),
        }),
      );
    });

    it("should trim the order ID", async () => {
      txMock.order.findUnique.mockResolvedValue(orderFixture);
      txMock.payment.create.mockResolvedValue(paymentFixture);

      await createPayment({
        ...validInput,
        orderId: ` ${ORDER_ID} `,
      });

      expect(txMock.order.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: ORDER_ID },
        }),
      );
    });

    it("should normalize optional text fields", async () => {
      txMock.order.findUnique.mockResolvedValue(orderFixture);
      txMock.payment.create.mockResolvedValue(paymentFixture);

      await createPayment({
        ...validInput,
        referenceCode: "  REF-456  ",
        note: "  Some note  ",
        recordedByAdminId: ` ${ADMIN_ID} `,
      });

      expect(txMock.payment.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            referenceCode: "REF-456",
            note: "Some note",
            recordedByAdminId: ADMIN_ID,
          }),
        }),
      );
    });

    it("should convert empty optional text fields to undefined", async () => {
      txMock.order.findUnique.mockResolvedValue(orderFixture);
      txMock.payment.create.mockResolvedValue(paymentFixture);

      await createPayment({
        orderId: ORDER_ID,
        method: PaymentMethod.CASH,
        referenceCode: "   ",
        cardLastFour: "   ",
        note: "   ",
        recordedByAdminId: "   ",
      });

      expect(txMock.payment.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            referenceCode: undefined,
            cardLastFour: undefined,
            note: undefined,
            recordedByAdminId: undefined,
          }),
        }),
      );
    });

    it("should throw when order ID is missing", async () => {
      await expect(
        createPayment({
          ...validInput,
          orderId: " ",
        }),
      ).rejects.toMatchObject({
        code: "ORDER_ID_REQUIRED",
        statusCode: 400,
      });

      expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    });

    it("should throw when payment method is invalid", async () => {
      await expect(
        createPayment({
          ...validInput,
          method: "INVALID" as PaymentMethod,
        }),
      ).rejects.toMatchObject({
        code: "INVALID_PAYMENT_METHOD",
        statusCode: 400,
      });

      expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    });

    it("should reject card last four with fewer than four digits", async () => {
      await expect(
        createPayment({
          ...validInput,
          cardLastFour: "123",
        }),
      ).rejects.toMatchObject({
        code: "INVALID_CARD_LAST_FOUR",
        statusCode: 400,
      });
    });

    it("should reject card last four with more than four digits", async () => {
      await expect(
        createPayment({
          ...validInput,
          cardLastFour: "12345",
        }),
      ).rejects.toMatchObject({
        code: "INVALID_CARD_LAST_FOUR",
        statusCode: 400,
      });
    });

    it("should reject card last four containing non-digit characters", async () => {
      await expect(
        createPayment({
          ...validInput,
          cardLastFour: "12A4",
        }),
      ).rejects.toMatchObject({
        code: "INVALID_CARD_LAST_FOUR",
        statusCode: 400,
      });
    });

    it("should throw when order does not exist", async () => {
      txMock.order.findUnique.mockResolvedValue(null);

      await expect(createPayment(validInput)).rejects.toMatchObject({
        code: "ORDER_NOT_FOUND",
        statusCode: 404,
      });

      expect(txMock.payment.create).not.toHaveBeenCalled();
    });

    it("should throw when payment already exists for the order", async () => {
      txMock.order.findUnique.mockResolvedValue({
        ...orderFixture,
        payment: { id: PAYMENT_ID },
      });

      await expect(createPayment(validInput)).rejects.toMatchObject({
        code: "PAYMENT_ALREADY_EXISTS",
        statusCode: 409,
      });

      expect(txMock.payment.create).not.toHaveBeenCalled();
    });

    it("should reject an order with zero grand total", async () => {
      txMock.order.findUnique.mockResolvedValue({
        ...orderFixture,
        grandTotalRial: 0n,
      });

      await expect(createPayment(validInput)).rejects.toMatchObject({
        code: "INVALID_ORDER_TOTAL",
        statusCode: 400,
      });
    });

    it("should reject an order with negative grand total", async () => {
      txMock.order.findUnique.mockResolvedValue({
        ...orderFixture,
        grandTotalRial: -100n,
      });

      await expect(createPayment(validInput)).rejects.toMatchObject({
        code: "INVALID_ORDER_TOTAL",
        statusCode: 400,
      });
    });

    it("should propagate unexpected database errors", async () => {
      const databaseError = new Error("Database connection failed");

      transactionMock.mockImplementation(() => {
        throw databaseError;
      });

      await expect(createPayment(validInput)).rejects.toBe(databaseError);
    });
  });

  // --------------------------------------------------
  // getPayments
  // --------------------------------------------------

  describe("getPayments", () => {
    it("should return paginated payments", async () => {
      const payments = [paymentFixture];

      mockedPrisma.payment.findMany.mockResolvedValue(payments as any);
      mockedPrisma.payment.count.mockResolvedValue(1);

      const result = await getPayments();

      expect(result).toEqual({
        payments,
        pagination: {
          page: 1,
          limit: 25,
          total: 1,
          totalPages: 1,
        },
      });

      expect(mockedPrisma.payment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          skip: 0,
          take: 25,
          orderBy: {
            createdAt: "desc",
          },
        }),
      );

      expect(mockedPrisma.payment.count).toHaveBeenCalled();
    });

    it("should apply custom pagination", async () => {
      mockedPrisma.payment.findMany.mockResolvedValue([] as any);
      mockedPrisma.payment.count.mockResolvedValue(55);

      const result = await getPayments({
        page: 3,
        limit: 10,
      });

      expect(mockedPrisma.payment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          skip: 20,
          take: 10,
        }),
      );

      expect(result.pagination).toEqual({
        page: 3,
        limit: 10,
        total: 55,
        totalPages: 6,
      });
    });

    it("should calculate total pages correctly", async () => {
      mockedPrisma.payment.findMany.mockResolvedValue([] as any);
      mockedPrisma.payment.count.mockResolvedValue(26);

      const result = await getPayments({
        page: 1,
        limit: 10,
      });

      expect(result.pagination.totalPages).toBe(3);
    });

    it("should return zero total pages when there are no payments", async () => {
      mockedPrisma.payment.findMany.mockResolvedValue([] as any);
      mockedPrisma.payment.count.mockResolvedValue(0);

      const result = await getPayments();

      expect(result.pagination.totalPages).toBe(0);
    });

    it("should filter by payment status", async () => {
      mockedPrisma.payment.findMany.mockResolvedValue([] as any);
      mockedPrisma.payment.count.mockResolvedValue(0);

      await getPayments({
        status: PaymentStatus.PENDING,
      });

      expect(mockedPrisma.payment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            status: PaymentStatus.PENDING,
          },
        }),
      );
    });

    it("should filter by payment method", async () => {
      mockedPrisma.payment.findMany.mockResolvedValue([] as any);
      mockedPrisma.payment.count.mockResolvedValue(0);

      await getPayments({
        method: PaymentMethod.CASH,
      });

      expect(mockedPrisma.payment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            method: PaymentMethod.CASH,
          },
        }),
      );
    });

    it("should filter by status and method together", async () => {
      mockedPrisma.payment.findMany.mockResolvedValue([] as any);
      mockedPrisma.payment.count.mockResolvedValue(0);

      await getPayments({
        status: PaymentStatus.PENDING,
        method: PaymentMethod.ONLINE,
      });

      expect(mockedPrisma.payment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            status: PaymentStatus.PENDING,
            method: PaymentMethod.ONLINE,
          },
        }),
      );
    });

    it("should search by reference code", async () => {
      mockedPrisma.payment.findMany.mockResolvedValue([] as any);
      mockedPrisma.payment.count.mockResolvedValue(0);

      await getPayments({
        search: "REF-123",
      });

      expect(mockedPrisma.payment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            OR: [
              {
                referenceCode: {
                  contains: "REF-123",
                  mode: "insensitive",
                },
              },
              {
                orders: {
                  is: {
                    orderNumber: {
                      contains: "REF-123",
                      mode: "insensitive",
                    },
                  },
                },
              },
            ],
          },
        }),
      );
    });

    it("should trim the search value", async () => {
      mockedPrisma.payment.findMany.mockResolvedValue([] as any);
      mockedPrisma.payment.count.mockResolvedValue(0);

      await getPayments({
        search: "  REF-123  ",
      });

      expect(mockedPrisma.payment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: expect.arrayContaining([
              {
                referenceCode: {
                  contains: "REF-123",
                  mode: "insensitive",
                },
              },
            ]),
          }),
        }),
      );
    });

    it("should omit search filter when search is empty", async () => {
      mockedPrisma.payment.findMany.mockResolvedValue([] as any);
      mockedPrisma.payment.count.mockResolvedValue(0);

      await getPayments({
        search: "   ",
      });

      expect(mockedPrisma.payment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {},
        }),
      );
    });

    it("should reject an invalid page", async () => {
      await expect(
        getPayments({
          page: 0,
        }),
      ).rejects.toMatchObject({
        code: "INVALID_PAGE",
        statusCode: 400,
      });
    });

    it("should reject a negative page", async () => {
      await expect(
        getPayments({
          page: -1,
        }),
      ).rejects.toMatchObject({
        code: "INVALID_PAGE",
      });
    });

    it("should reject a non-integer page", async () => {
      await expect(
        getPayments({
          page: 1.5,
        }),
      ).rejects.toMatchObject({
        code: "INVALID_PAGE",
      });
    });

    it("should reject a zero limit", async () => {
      await expect(
        getPayments({
          limit: 0,
        }),
      ).rejects.toMatchObject({
        code: "INVALID_LIMIT",
        statusCode: 400,
      });
    });

    it("should reject a limit greater than 100", async () => {
      await expect(
        getPayments({
          limit: 101,
        }),
      ).rejects.toMatchObject({
        code: "INVALID_LIMIT",
      });
    });

    it("should reject a non-integer limit", async () => {
      await expect(
        getPayments({
          limit: 10.5,
        }),
      ).rejects.toMatchObject({
        code: "INVALID_LIMIT",
      });
    });

    it("should reject an invalid payment status", async () => {
      await expect(
        getPayments({
          status: "INVALID" as PaymentStatus,
        }),
      ).rejects.toMatchObject({
        code: "INVALID_PAYMENT_STATUS",
        statusCode: 400,
      });
    });

    it("should reject an invalid payment method", async () => {
      await expect(
        getPayments({
          method: "INVALID" as PaymentMethod,
        }),
      ).rejects.toMatchObject({
        code: "INVALID_PAYMENT_METHOD",
        statusCode: 400,
      });
    });

    it("should execute findMany and count in a transaction", async () => {
      mockedPrisma.payment.findMany.mockResolvedValue([] as any);
      mockedPrisma.payment.count.mockResolvedValue(0);

      setupArrayTransaction();

      await getPayments();

      expect(mockedPrisma.$transaction).toHaveBeenCalledWith(
        expect.any(Array),
      );
    });
  });

  // --------------------------------------------------
  // getPaymentById
  // --------------------------------------------------

  describe("getPaymentById", () => {
    it("should return a payment by ID", async () => {
      mockedPrisma.payment.findUnique.mockResolvedValue(
        paymentFixture as any,
      );

      const result = await getPaymentById(PAYMENT_ID);

      expect(result).toEqual(paymentFixture);

      expect(mockedPrisma.payment.findUnique).toHaveBeenCalledWith({
        where: {
          id: PAYMENT_ID,
        },
        include: {
          orders: {
            select: {
              orderNumber: true,
              grandTotalRial: true,
            },
          },
        },
      });
    });

    it("should trim the payment ID", async () => {
      mockedPrisma.payment.findUnique.mockResolvedValue(
        paymentFixture as any,
      );

      await getPaymentById(` ${PAYMENT_ID} `);

      expect(mockedPrisma.payment.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: PAYMENT_ID,
          },
        }),
      );
    });

    it("should throw when payment ID is missing", async () => {
      await expect(getPaymentById(" ")).rejects.toMatchObject({
        code: "PAYMENT_ID_REQUIRED",
        statusCode: 400,
      });

      expect(mockedPrisma.payment.findUnique).not.toHaveBeenCalled();
    });

    it("should throw when payment does not exist", async () => {
      mockedPrisma.payment.findUnique.mockResolvedValue(null);

      await expect(getPaymentById(PAYMENT_ID)).rejects.toMatchObject({
        code: "PAYMENT_NOT_FOUND",
        statusCode: 404,
      });
    });

    it("should propagate database errors", async () => {
      const databaseError = new Error("Database error");

      mockedPrisma.payment.findUnique.mockRejectedValue(databaseError);

      await expect(getPaymentById(PAYMENT_ID)).rejects.toBe(databaseError);
    });
  });

  // --------------------------------------------------
  // getPaymentByOrderId
  // --------------------------------------------------

  describe("getPaymentByOrderId", () => {
    it("should return a payment by order ID", async () => {
      mockedPrisma.payment.findUnique.mockResolvedValue(
        paymentFixture as any,
      );

      const result = await getPaymentByOrderId(ORDER_ID);

      expect(result).toEqual(paymentFixture);

      expect(mockedPrisma.payment.findUnique).toHaveBeenCalledWith({
        where: {
          orderId: ORDER_ID,
        },
        include: {
          orders: {
            select: {
              orderNumber: true,
              grandTotalRial: true,
            },
          },
        },
      });
    });

    it("should trim the order ID", async () => {
      mockedPrisma.payment.findUnique.mockResolvedValue(
        paymentFixture as any,
      );

      await getPaymentByOrderId(` ${ORDER_ID} `);

      expect(mockedPrisma.payment.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            orderId: ORDER_ID,
          },
        }),
      );
    });

    it("should throw when order ID is missing", async () => {
      await expect(getPaymentByOrderId(" ")).rejects.toMatchObject({
        code: "ORDER_ID_REQUIRED",
        statusCode: 400,
      });

      expect(mockedPrisma.payment.findUnique).not.toHaveBeenCalled();
    });

    it("should throw when payment for the order does not exist", async () => {
      mockedPrisma.payment.findUnique.mockResolvedValue(null);

      await expect(
        getPaymentByOrderId(ORDER_ID),
      ).rejects.toMatchObject({
        code: "PAYMENT_NOT_FOUND",
        statusCode: 404,
      });
    });

    it("should propagate database errors", async () => {
      const databaseError = new Error("Database error");

      mockedPrisma.payment.findUnique.mockRejectedValue(databaseError);

      await expect(
        getPaymentByOrderId(ORDER_ID),
      ).rejects.toBe(databaseError);
    });
  });
});
