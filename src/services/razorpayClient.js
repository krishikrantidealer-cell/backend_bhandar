const crypto = require("node:crypto");
const logger = require("../config/logger");
const { getRazorpayConfig } = require("../config/runtimeConfig");

let transportFn = null;

function setRazorpayTransport(fn) {
    if (fn !== null && typeof fn !== "function") {
        throw new TypeError("Razorpay transport must be a function or null");
    }
    transportFn = fn;
}

function resetRazorpayTransport() {
    transportFn = null;
}

function rzpError(message, statusCode, code) {
    return Object.assign(new Error(message), { statusCode, status: statusCode, code });
}

function getTransport() {
    return transportFn || fetch;
}

function requireConfig() {
    let config;
    try {
        config = getRazorpayConfig(process.env);
    } catch {
        throw rzpError("Payment gateway configuration is invalid", 503, "RAZORPAY_UNCONFIGURED");
    }
    if (!config.configured) {
        throw rzpError("Payment initialization is not configured", 503, "RAZORPAY_UNCONFIGURED");
    }
    return config;
}

function requireWebhookConfig() {
    let config;
    try {
        config = getRazorpayConfig(process.env);
    } catch {
        throw rzpError("Razorpay webhook configuration is invalid", 503, "RAZORPAY_WEBHOOK_UNCONFIGURED");
    }
    if (!config.webhookConfigured) {
        throw rzpError("Razorpay webhook signature verification is not configured", 503, "RAZORPAY_WEBHOOK_UNCONFIGURED");
    }
    return config;
}

function validRazorpaySignature(signature, payload, secret) {
    if (!secret || payload === undefined || payload === null || typeof signature !== "string" || !/^[a-f0-9]{64}$/i.test(signature)) {
        return false;
    }
    const expected = crypto.createHmac("sha256", secret).update(payload).digest();
    return crypto.timingSafeEqual(expected, Buffer.from(signature, "hex"));
}

function verifyCheckoutSignature({ razorpayOrderId, razorpayPaymentId, razorpaySignature }) {
    const config = requireConfig();
    return validRazorpaySignature(razorpaySignature, `${razorpayOrderId}|${razorpayPaymentId}`, config.keySecret);
}

function verifyWebhookSignature(rawBody, signatureHeader) {
    const config = requireWebhookConfig();
    if (!rawBody) return false;
    return validRazorpaySignature(signatureHeader, rawBody, config.webhookSecret);
}

async function rawRequest(path, options = {}, operation = "request") {
    const config = requireConfig();
    const transport = getTransport();
    const auth = Buffer.from(`${config.keyId}:${config.keySecret}`).toString("base64");
    let response;
    try {
        response = await transport(`${config.baseUrl}${path}`, {
            ...options,
            redirect: "error",
            signal: AbortSignal.timeout(config.timeoutMs),
            headers: {
                Authorization: `Basic ${auth}`,
                "Content-Type": "application/json",
                Accept: "application/json",
                ...options.headers,
            },
        });
    } catch (error) {
        logger.warn("payments.razorpay_transport_error", { provider: "razorpay", operation, errorName: error?.name });
        throw rzpError("Payment provider response is uncertain; retry this operation", 503, "RAZORPAY_UNAVAILABLE");
    }

    const data = await response.json().catch(() => null);
    return { response, data };
}

async function apiJson(path, options = {}, operation = "request") {
    const { response, data } = await rawRequest(path, options, operation);
    if (!response.ok) {
        logger.warn("payments.razorpay_api_error", { provider: "razorpay", operation, status: response.status });
        if ([400, 422].includes(response.status)) {
            throw rzpError("Payment provider rejected the request", 502, "RAZORPAY_REJECTED");
        }
        throw rzpError("Payment provider verification is unavailable; retry this operation", 503, "RAZORPAY_UNAVAILABLE");
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw rzpError("Invalid payment provider response", 502, "RAZORPAY_INVALID_RESPONSE");
    }
    return data;
}

function validateProviderOrder(data, receipt, amountPaise) {
    if (
        !data
        || typeof data !== "object"
        || Array.isArray(data)
        || !/^order_[a-zA-Z0-9]+$/.test(data.id || "")
        || data.entity !== "order"
        || data.receipt !== receipt
        || data.amount !== amountPaise
        || data.currency !== "INR"
        || !["created", "attempted", "paid"].includes(data.status)
    ) {
        throw rzpError("Invalid payment provider order response", 502, "RAZORPAY_INVALID_RESPONSE");
    }
    return data;
}

async function createOrder({ amountPaise, currency = "INR", receipt }) {
    if (!Number.isSafeInteger(amountPaise) || amountPaise < 100) {
        throw rzpError("Online advance must be at least INR 1 for Razorpay", 400, "RAZORPAY_INVALID_AMOUNT");
    }
    if (currency !== "INR") {
        throw rzpError("Only INR currency is supported", 400, "RAZORPAY_INVALID_CURRENCY");
    }
    const { response, data } = await rawRequest("/orders", {
        method: "POST",
        body: JSON.stringify({ amount: amountPaise, currency, receipt }),
    }, "create_order");
    if (!response.ok) {
        logger.warn("payments.razorpay_create_order_failed", { provider: "razorpay", operation: "create_order", status: response.status });
        if ([400, 422].includes(response.status)) {
            throw rzpError("Payment provider rejected initialization", 502, "RAZORPAY_REJECTED");
        }
        throw rzpError("Payment initialization is uncertain; retry the same idempotency key", 503, "RAZORPAY_UNAVAILABLE");
    }
    return validateProviderOrder(data, receipt, amountPaise);
}

async function findOrderByReceipt({ receipt, amountPaise }) {
    const data = await apiJson(`/orders?receipt=${encodeURIComponent(receipt)}&count=2`, { method: "GET" }, "find_order_by_receipt");
    if (!Array.isArray(data.items)) {
        throw rzpError("Malformed payment provider receipt response", 502, "RAZORPAY_INVALID_RESPONSE");
    }
    if (data.items.some(item => !item || typeof item !== "object" || typeof item.receipt !== "string")) {
        throw rzpError("Malformed payment provider receipt response", 502, "RAZORPAY_INVALID_RESPONSE");
    }
    const matches = data.items.filter(item => item.receipt === receipt);
    if (matches.length > 1) {
        throw rzpError("Conflicting payment provider orders", 502, "RAZORPAY_INVALID_RESPONSE");
    }
    return matches.length ? validateProviderOrder(matches[0], receipt, amountPaise) : null;
}

async function fetchPayment(paymentId) {
    const data = await apiJson(`/payments/${paymentId}`, { method: "GET" }, "fetch_payment");
    if (
        data.entity !== "payment"
        || data.id !== paymentId
        || !["created", "authorized", "captured", "refunded", "failed"].includes(data.status)
        || !Number.isSafeInteger(data.amount)
        || data.amount <= 0
        || !Number.isSafeInteger(data.amount_refunded)
        || data.amount_refunded < 0
        || data.amount_refunded > data.amount
        || data.captured !== ["captured", "refunded"].includes(data.status)
        || (data.status === "refunded" && data.amount_refunded !== data.amount)
    ) {
        throw rzpError("Invalid payment provider payment response", 409, "RAZORPAY_PAYMENT_MISMATCH");
    }
    return data;
}

module.exports = {
    setRazorpayTransport,
    resetRazorpayTransport,
    validRazorpaySignature,
    verifyCheckoutSignature,
    verifyWebhookSignature,
    createOrder,
    findOrderByReceipt,
    fetchPayment,
};
