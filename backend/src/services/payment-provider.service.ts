
import { Prisma } from "../../generated/prisma/client.js";

import { prisma } from "../config/prisma.js";

// Errors
export class PaymentProviderServiceError extends Error {
    constructor(
        message: string,
        public readonly code: string,
        public readonly statusCode: number = 400
    ) {
        super(message);
        this.name = "PaymentProviderServiceError";
    }
}

// Types
export interface CreatePaymentProviderInput {
    name: string;
    code: string;
    isActive?: boolean;
    supportsRefund?: boolean;
}

export interface UpdatePaymentProviderInput {
    name?: string;
    code?: string;
    supportsRefund?: boolean;
}

export interface PaymentProviderListQuery {
    page?: number;
    limit?: number;
    search?: string;
    isActive?: boolean;
}

// Error Helpers
function isKnownRequestError(
    error: unknown,
    code: string
): error is Prisma.PrismaClientKnownRequestError {
    return (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === code
    );
}

// Validation Helpers
function normalizeRequiredText(
    value: string,
    fieldName: string,
    errorCode: string,
    maxLength: number
): string {
    if (typeof value !== "string" || !value.trim()) {
        throw new PaymentProviderServiceError(
            `${fieldName} cannot be empty.`,
            errorCode,
            400
        );
    }

    const normalized = value.trim();

    if (normalized.length > maxLength) {
        throw new PaymentProviderServiceError(
            `${fieldName} cannot exceed ${maxLength} characters.`,
            errorCode,
            400
        );
    }

    return normalized;
}

function normalizeProviderCode(value: string): string {
    const code = normalizeRequiredText(
        value,
        "Payment provider code",
        "PAYMENT_PROVIDER_INVALID_CODE",
        50
    ).toLowerCase();

    if (!/^[a-z0-9]+(?:[_-][a-z0-9]+)*$/.test(code)) {
        throw new PaymentProviderServiceError(
            "Payment provider code can only contain lowercase letters, numbers, underscores, and hyphens.",
            "PAYMENT_PROVIDER_INVALID_CODE",
            400
        );
    }

    return code;
}

// Create Payment Provider
export async function createPaymentProvider(
    input: CreatePaymentProviderInput
) {
    if (!input || typeof input !== "object") {
        throw new PaymentProviderServiceError(
            "A valid payment provider payload is required.",
            "PAYMENT_PROVIDER_INVALID_INPUT",
            400
        );
    }

    const name = normalizeRequiredText(
        input.name,
        "Payment provider name",
        "PAYMENT_PROVIDER_INVALID_NAME",
        100
    );

    const code = normalizeProviderCode(input.code);

    if (
        input.isActive !== undefined &&
        typeof input.isActive !== "boolean"
    ) {
        throw new PaymentProviderServiceError(
            "Payment provider isActive must be a boolean.",
            "PAYMENT_PROVIDER_INVALID_STATUS",
            400
        );
    }

    if (
        input.supportsRefund !== undefined &&
        typeof input.supportsRefund !== "boolean"
    ) {
        throw new PaymentProviderServiceError(
            "Payment provider supportsRefund must be a boolean.",
            "PAYMENT_PROVIDER_INVALID_REFUND_SUPPORT",
            400
        );
    }

    try {
        return await prisma.paymentProvider.create({
            data: {
                name,
                code,
                isActive: input.isActive ?? false,
                supportsRefund: input.supportsRefund ?? false,
            },
        });
    } catch (error) {
        if (isKnownRequestError(error, "P2002")) {
            throw new PaymentProviderServiceError(
                "A payment provider with this code already exists.",
                "PAYMENT_PROVIDER_CODE_EXISTS",
                409
            );
        }

        throw error;
    }
}

// Get Payment Providers
export async function getPaymentProviders(
    query: PaymentProviderListQuery = {}
) {
    const page = Math.max(1, Math.floor(query.page ?? 1));
    const limit = Math.min(
        100,
        Math.max(1, Math.floor(query.limit ?? 25))
    );

    const skip = (page - 1) * limit;
    const search = query.search?.trim();

    if (
        query.isActive !== undefined &&
        typeof query.isActive !== "boolean"
    ) {
        throw new PaymentProviderServiceError(
            "Payment provider isActive filter must be a boolean.",
            "PAYMENT_PROVIDER_INVALID_STATUS",
            400
        );
    }

    const where: Prisma.PaymentProviderWhereInput = {
        ...(query.isActive !== undefined
            ? { isActive: query.isActive }
            : {}),
        ...(search
            ? {
                OR: [
                    {
                        name: {
                            contains: search,
                            mode: "insensitive",
                        },
                    },
                    {
                        code: {
                            contains: search,
                            mode: "insensitive",
                        },
                    },
                ],
            }
            : {}),
    };

    const [providers, total] = await prisma.$transaction([
        prisma.paymentProvider.findMany({
            where,
            skip,
            take: limit,
            orderBy: {
                name: "asc",
            },
        }),
        prisma.paymentProvider.count({ where }),
    ]);

    return {
        providers,
        pagination: {
            page,
            limit,
            total,
            totalPages: Math.ceil(total / limit),
        },
    };
}

// Get Active Payment Providers
export async function getActivePaymentProviders() {
    return prisma.paymentProvider.findMany({
        where: {
            isActive: true,
        },
        orderBy: {
            name: "asc",
        },
    });
}

// Get Payment Provider By ID
export async function getPaymentProviderById(id: string) {
    const provider = await prisma.paymentProvider.findUnique({
        where: { id },
    });

    if (!provider) {
        throw new PaymentProviderServiceError(
            "Payment provider not found.",
            "PAYMENT_PROVIDER_NOT_FOUND",
            404
        );
    }

    return provider;
}

// Get Payment Provider By Code
export async function getPaymentProviderByCode(code: string) {
    const normalizedCode = normalizeProviderCode(code);

    const provider = await prisma.paymentProvider.findUnique({
        where: {
            code: normalizedCode,
        },
    });

    if (!provider) {
        throw new PaymentProviderServiceError(
            "Payment provider not found.",
            "PAYMENT_PROVIDER_NOT_FOUND",
            404
        );
    }

    return provider;
}

// Update Payment Provider
export async function updatePaymentProvider(
    id: string,
    input: UpdatePaymentProviderInput
) {
    if (!input || typeof input !== "object") {
        throw new PaymentProviderServiceError(
            "A valid payment provider payload is required.",
            "PAYMENT_PROVIDER_INVALID_INPUT",
            400
        );
    }

    const data: Prisma.PaymentProviderUpdateInput = {};

    if (input.name !== undefined) {
        data.name = normalizeRequiredText(
            input.name,
            "Payment provider name",
            "PAYMENT_PROVIDER_INVALID_NAME",
            100
        );
    }

    if (input.code !== undefined) {
        data.code = normalizeProviderCode(input.code);
    }

    if (input.supportsRefund !== undefined) {
        if (typeof input.supportsRefund !== "boolean") {
            throw new PaymentProviderServiceError(
                "Payment provider supportsRefund must be a boolean.",
                "PAYMENT_PROVIDER_INVALID_REFUND_SUPPORT",
                400
            );
        }

        data.supportsRefund = input.supportsRefund;
    }

    if (Object.keys(data).length === 0) {
        throw new PaymentProviderServiceError(
            "At least one field must be provided for update.",
            "PAYMENT_PROVIDER_EMPTY_UPDATE",
            400
        );
    }

    try {
        return await prisma.paymentProvider.update({
            where: { id },
            data,
        });
    } catch (error) {
        if (isKnownRequestError(error, "P2025")) {
            throw new PaymentProviderServiceError(
                "Payment provider not found.",
                "PAYMENT_PROVIDER_NOT_FOUND",
                404
            );
        }

        if (isKnownRequestError(error, "P2002")) {
            throw new PaymentProviderServiceError(
                "A payment provider with this code already exists.",
                "PAYMENT_PROVIDER_CODE_EXISTS",
                409
            );
        }

        throw error;
    }
}

// Set Payment Provider Status
export async function setPaymentProviderStatus(
    id: string,
    isActive: boolean
) {
    if (typeof isActive !== "boolean") {
        throw new PaymentProviderServiceError(
            "Payment provider isActive must be a boolean.",
            "PAYMENT_PROVIDER_INVALID_STATUS",
            400
        );
    }

    try {
        return await prisma.paymentProvider.update({
            where: { id },
            data: {
                isActive,
            },
        });
    } catch (error) {
        if (isKnownRequestError(error, "P2025")) {
            throw new PaymentProviderServiceError(
                "Payment provider not found.",
                "PAYMENT_PROVIDER_NOT_FOUND",
                404
            );
        }

        throw error;
    }
}
