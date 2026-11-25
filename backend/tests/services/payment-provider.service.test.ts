
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "../../generated/prisma/client.js";

const mocks = vi.hoisted(() => ({
    create: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
    count: vi.fn(),
    transaction: vi.fn(),
}));

vi.mock("../../src/config/prisma.js", () => ({
    prisma: {
        paymentProvider: {
            create: mocks.create,
            findMany: mocks.findMany,
            findUnique: mocks.findUnique,
            update: mocks.update,
            count: mocks.count,
        },
        $transaction: mocks.transaction,
    },
}));

import {
    createPaymentProvider,
    getPaymentProviders,
    getActivePaymentProviders,
    getPaymentProviderById,
    getPaymentProviderByCode,
    updatePaymentProvider,
    setPaymentProviderStatus,
    PaymentProviderServiceError,
} from "../../src/services/payment-provider.service.js";

const PROVIDER_ID = "550e8400-e29b-41d4-a716-446655440001";

const mockProvider = {
    id: PROVIDER_ID,
    name: "Snap Pay",
    code: "snap_pay",
    isActive: true,
    supportsRefund: false,
    createdAt: new Date("2026-11-25T10:00:00.000Z"),
    updatedAt: new Date("2026-11-25T10:00:00.000Z"),
};

const validCreateInput = {
    name: "Snap Pay",
    code: "snap_pay",
    isActive: true,
    supportsRefund: false,
};

function createPrismaError(code: string) {
    return new Prisma.PrismaClientKnownRequestError(
        "Prisma test error",
        {
            code,
            clientVersion: "7.10.1",
        }
    );
}

async function expectServiceError(
    promise: Promise<unknown>,
    statusCode: number,
    code?: string
) {
    await expect(promise).rejects.toBeInstanceOf(
        PaymentProviderServiceError
    );

    await expect(promise).rejects.toMatchObject({
        statusCode,
        ...(code ? { code } : {}),
    });
}

describe("Payment Provider Service", () => {
    beforeEach(() => {
        vi.resetAllMocks();

        mocks.transaction.mockImplementation(
            (operations: Promise<unknown>[]) => Promise.all(operations)
        );
    });

    // Create Payment Provider

    describe("createPaymentProvider", () => {
        it("creates a payment provider with the provided data", async () => {
            mocks.create.mockResolvedValue(mockProvider);

            const result = await createPaymentProvider(validCreateInput);

            expect(mocks.create).toHaveBeenCalledWith({
                data: {
                    name: "Snap Pay",
                    code: "snap_pay",
                    isActive: true,
                    supportsRefund: false,
                },
            });

            expect(result).toEqual(mockProvider);
        });

        it("normalizes provider name and code", async () => {
            mocks.create.mockResolvedValue(mockProvider);

            await createPaymentProvider({
                name: "  Snap Pay  ",
                code: "  SNAP_PAY  ",
            });

            expect(mocks.create).toHaveBeenCalledWith({
                data: {
                    name: "Snap Pay",
                    code: "snap_pay",
                    isActive: false,
                    supportsRefund: false,
                },
            });
        });

        it("uses false as the default value for optional boolean fields", async () => {
            mocks.create.mockResolvedValue(mockProvider);

            await createPaymentProvider({
                name: "ZarinPal",
                code: "zarinpal",
            });

            expect(mocks.create).toHaveBeenCalledWith({
                data: expect.objectContaining({
                    isActive: false,
                    supportsRefund: false,
                }),
            });
        });

        it("rejects an empty provider name", async () => {
            await expectServiceError(
                createPaymentProvider({
                    name: " ",
                    code: "snap_pay",
                }),
                400
            );

            expect(mocks.create).not.toHaveBeenCalled();
        });

        it("rejects an empty provider code", async () => {
            await expectServiceError(
                createPaymentProvider({
                    name: "Snap Pay",
                    code: " ",
                }),
                400
            );

            expect(mocks.create).not.toHaveBeenCalled();
        });

        it("rejects an invalid provider code format", async () => {
            await expectServiceError(
                createPaymentProvider({
                    name: "Snap Pay",
                    code: "Snap Pay!",
                }),
                400
            );

            expect(mocks.create).not.toHaveBeenCalled();
        });

        it("rejects non-boolean optional fields", async () => {
            await expectServiceError(
                createPaymentProvider({
                    name: "Snap Pay",
                    code: "snap_pay",
                    isActive: "true",
                } as never),
                400
            );

            expect(mocks.create).not.toHaveBeenCalled();
        });

        it("rejects duplicate provider codes", async () => {
            mocks.create.mockRejectedValue(createPrismaError("P2002"));

            await expectServiceError(
                createPaymentProvider(validCreateInput),
                409,
                "PAYMENT_PROVIDER_CODE_EXISTS"
            );
        });

        it("rethrows unexpected database errors", async () => {
            const error = new Error("Database connection failed");

            mocks.create.mockRejectedValue(error);

            await expect(
                createPaymentProvider(validCreateInput)
            ).rejects.toThrow(error);
        });
    });

    // Get Payment Providers

    describe("getPaymentProviders", () => {
        it("returns a paginated list of payment providers", async () => {
            mocks.findMany.mockResolvedValue([mockProvider]);
            mocks.count.mockResolvedValue(1);

            const result = await getPaymentProviders();

            expect(mocks.findMany).toHaveBeenCalled();
            expect(mocks.count).toHaveBeenCalled();

            expect(mocks.transaction).toHaveBeenCalledOnce();

            expect(result.providers).toEqual([mockProvider]);
            expect(result.pagination).toMatchObject({
                page: 1,
                limit: 25,
                total: 1,
            });
        });

        it("applies pagination parameters", async () => {
            mocks.findMany.mockResolvedValue([mockProvider]);
            mocks.count.mockResolvedValue(30);

            await getPaymentProviders({
                page: 2,
                limit: 10,
            });

            expect(mocks.findMany).toHaveBeenCalledWith(
                expect.objectContaining({
                    skip: 10,
                    take: 10,
                })
            );
        });

        it("applies search to provider name and code", async () => {
            mocks.findMany.mockResolvedValue([mockProvider]);
            mocks.count.mockResolvedValue(1);

            await getPaymentProviders({
                search: "  snap  ",
            });

            const findManyArgs = mocks.findMany.mock.calls[0]![0];

            expect(findManyArgs.where).toEqual({
                OR: [
                    {
                        name: {
                            contains: "snap",
                            mode: "insensitive",
                        },
                    },
                    {
                        code: {
                            contains: "snap",
                            mode: "insensitive",
                        },
                    },
                ],
            });
        });

        it("filters providers by active status", async () => {
            mocks.findMany.mockResolvedValue([mockProvider]);
            mocks.count.mockResolvedValue(1);

            await getPaymentProviders({
                isActive: true,
            });

            const findManyArgs = mocks.findMany.mock.calls[0]![0];

            expect(findManyArgs.where).toMatchObject({
                isActive: true,
            });
        });

        it("rejects an invalid active status filter", async () => {
            await expectServiceError(
                getPaymentProviders({
                    isActive: "true",
                } as never),
                400
            );

            expect(mocks.findMany).not.toHaveBeenCalled();
            expect(mocks.count).not.toHaveBeenCalled();
        });
    });

    // Get Active Payment Providers

    describe("getActivePaymentProviders", () => {
        it("returns only active payment providers", async () => {
            mocks.findMany.mockResolvedValue([mockProvider]);

            const result = await getActivePaymentProviders();

            expect(mocks.findMany).toHaveBeenCalledWith(
                expect.objectContaining({
                    where: {
                        isActive: true,
                    },
                    orderBy: {
                        name: "asc",
                    },
                })
            );

            expect(result).toEqual([mockProvider]);
        });
    });

    // Get Payment Provider By ID

    describe("getPaymentProviderById", () => {
        it("returns a payment provider by ID", async () => {
            mocks.findUnique.mockResolvedValue(mockProvider);

            const result = await getPaymentProviderById(PROVIDER_ID);

            expect(mocks.findUnique).toHaveBeenCalledWith({
                where: {
                    id: PROVIDER_ID,
                },
            });

            expect(result).toEqual(mockProvider);
        });

        it("throws an error when the provider does not exist", async () => {
            mocks.findUnique.mockResolvedValue(null);

            await expectServiceError(
                getPaymentProviderById(PROVIDER_ID),
                404,
                "PAYMENT_PROVIDER_NOT_FOUND"
            );
        });
    });

    // Get Payment Provider By Code

    describe("getPaymentProviderByCode", () => {
        it("returns a payment provider by code", async () => {
            mocks.findUnique.mockResolvedValue(mockProvider);

            const result = await getPaymentProviderByCode("snap_pay");

            expect(mocks.findUnique).toHaveBeenCalledWith({
                where: {
                    code: "snap_pay",
                },
            });

            expect(result).toEqual(mockProvider);
        });

        it("normalizes the provider code before searching", async () => {
            mocks.findUnique.mockResolvedValue(mockProvider);

            await getPaymentProviderByCode("  SNAP_PAY  ");

            expect(mocks.findUnique).toHaveBeenCalledWith({
                where: {
                    code: "snap_pay",
                },
            });
        });

        it("throws an error when the provider code does not exist", async () => {
            mocks.findUnique.mockResolvedValue(null);

            await expectServiceError(
                getPaymentProviderByCode("unknown_provider"),
                404,
                "PAYMENT_PROVIDER_NOT_FOUND"
            );
        });
    });

    // Update Payment Provider

    describe("updatePaymentProvider", () => {
        it("updates the provider name", async () => {
            const updatedProvider = {
                ...mockProvider,
                name: "Updated Snap Pay",
            };

            mocks.update.mockResolvedValue(updatedProvider);

            const result = await updatePaymentProvider(PROVIDER_ID, {
                name: "Updated Snap Pay",
            });

            expect(mocks.update).toHaveBeenCalledWith({
                where: {
                    id: PROVIDER_ID,
                },
                data: {
                    name: "Updated Snap Pay",
                },
            });

            expect(result).toEqual(updatedProvider);
        });

        it("normalizes the provider code during update", async () => {
            mocks.update.mockResolvedValue(mockProvider);

            await updatePaymentProvider(PROVIDER_ID, {
                code: "  NEW_PROVIDER  ",
            });

            expect(mocks.update).toHaveBeenCalledWith(
                expect.objectContaining({
                    data: {
                        code: "new_provider",
                    },
                })
            );
        });

        it("rejects an empty update object", async () => {
            await expectServiceError(
                updatePaymentProvider(PROVIDER_ID, {}),
                400
            );

            expect(mocks.update).not.toHaveBeenCalled();
        });

        it("rejects duplicate provider codes", async () => {
            mocks.update.mockRejectedValue(createPrismaError("P2002"));

            await expectServiceError(
                updatePaymentProvider(PROVIDER_ID, {
                    code: "another_provider",
                }),
                409,
                "PAYMENT_PROVIDER_CODE_EXISTS"
            );
        });

        it("throws an error when the provider does not exist", async () => {
            mocks.update.mockRejectedValue(createPrismaError("P2025"));

            await expectServiceError(
                updatePaymentProvider(PROVIDER_ID, {
                    name: "Updated Snap Pay",
                }),
                404,
                "PAYMENT_PROVIDER_NOT_FOUND"
            );
        });
    });

    // Set Payment Provider Status

    describe("setPaymentProviderStatus", () => {
        it("activates a payment provider", async () => {
            const activeProvider = {
                ...mockProvider,
                isActive: true,
            };

            mocks.update.mockResolvedValue(activeProvider);

            const result = await setPaymentProviderStatus(
                PROVIDER_ID,
                true
            );

            expect(mocks.update).toHaveBeenCalledWith({
                where: {
                    id: PROVIDER_ID,
                },
                data: {
                    isActive: true,
                },
            });

            expect(result).toEqual(activeProvider);
        });

        it("deactivates a payment provider", async () => {
            const inactiveProvider = {
                ...mockProvider,
                isActive: false,
            };

            mocks.update.mockResolvedValue(inactiveProvider);

            const result = await setPaymentProviderStatus(
                PROVIDER_ID,
                false
            );

            expect(mocks.update).toHaveBeenCalledWith({
                where: {
                    id: PROVIDER_ID,
                },
                data: {
                    isActive: false,
                },
            });

            expect(result.isActive).toBe(false);
        });

        it("rejects a non-boolean status value", async () => {
            await expectServiceError(
                setPaymentProviderStatus(
                    PROVIDER_ID,
                    "true" as never
                ),
                400
            );

            expect(mocks.update).not.toHaveBeenCalled();
        });

        it("throws an error when the provider does not exist", async () => {
            mocks.update.mockRejectedValue(createPrismaError("P2025"));

            await expectServiceError(
                setPaymentProviderStatus(PROVIDER_ID, false),
                404,
                "PAYMENT_PROVIDER_NOT_FOUND"
            );
        });
    });
});
