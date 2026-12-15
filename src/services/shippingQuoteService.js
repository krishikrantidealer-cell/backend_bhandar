const { getShippingQuoteConfig } = require("../config/runtimeConfig");
const { getShiprocketQuote } = require("./shiprocketQuoteAdapter");
const { getVelocityQuote } = require("./velocityQuoteAdapter");

let configuredProvider = null;

function setShippingQuoteProvider(providerFn) {
    if (providerFn !== null && typeof providerFn !== "function") {
        throw new TypeError("Shipping quote provider must be a function or null");
    }
    configuredProvider = providerFn;
}

function resetShippingQuoteProvider() {
    configuredProvider = null;
}

function shippingError(message, status, code) {
    return Object.assign(new Error(message), { status, statusCode: status, code });
}

function normalizeQuoteResult(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw shippingError("Shipping quote response was malformed", 502, "SHIPPING_QUOTE_INVALID");
    }
    if (typeof raw.serviceable !== "boolean") {
        throw shippingError("Shipping quote response was malformed", 502, "SHIPPING_QUOTE_INVALID");
    }
    if (!raw.serviceable) {
        throw shippingError("Delivery is not available to this pincode", 409, "DELIVERY_UNSERVICEABLE");
    }
    const deliveryCharges = Number(raw.deliveryCharges);
    const codCharges = Number(raw.codCharges ?? 0);
    if (!Number.isFinite(deliveryCharges) || deliveryCharges < 0 || !Number.isFinite(codCharges) || codCharges < 0) {
        throw shippingError("Shipping quote response contained invalid charges", 502, "SHIPPING_QUOTE_INVALID");
    }
    const estimatedDays = raw.estimatedDays === undefined || raw.estimatedDays === null ? null : Number(raw.estimatedDays);
    if (estimatedDays !== null && (!Number.isFinite(estimatedDays) || estimatedDays < 0)) {
        throw shippingError("Shipping quote response contained invalid delivery estimate", 502, "SHIPPING_QUOTE_INVALID");
    }
    return {
        provider: typeof raw.provider === "string" && raw.provider.trim() ? raw.provider.trim() : "MOCK",
        carrier: typeof raw.carrier === "string" && raw.carrier.trim() ? raw.carrier.trim() : null,
        serviceable: true,
        deliveryCharges: Math.round(deliveryCharges * 100) / 100,
        codCharges: Math.round(codCharges * 100) / 100,
        estimatedDays,
    };
}

async function callSelectedProvider(request) {
    let config;
    try {
        config = getShippingQuoteConfig(process.env);
    } catch {
        throw shippingError("Shipping quote pricing is not configured yet", 503, "SHIPPING_QUOTE_UNCONFIGURED");
    }
    if (!config.enabled || !config.configured) {
        throw shippingError("Shipping quote pricing is not configured yet", 503, "SHIPPING_QUOTE_UNCONFIGURED");
    }
    if (config.provider === "shiprocket") {
        return await getShiprocketQuote(request, config);
    }
    if (config.provider === "velocity") {
        return await getVelocityQuote(request, config);
    }
    throw shippingError("Shipping quote pricing is not configured yet", 503, "SHIPPING_QUOTE_UNCONFIGURED");
}

async function getShippingQuote(request, overrideProvider = null) {
    const providerFn = overrideProvider || configuredProvider;
    let raw;
    if (providerFn) {
        try {
            raw = await providerFn(request);
        } catch (error) {
            if (error?.code && error?.status) throw error;
            throw shippingError("Shipping quote provider is temporarily unavailable", 503, "SHIPPING_QUOTE_UNAVAILABLE");
        }
        return normalizeQuoteResult(raw);
    }

    raw = await callSelectedProvider(request);
    return normalizeQuoteResult(raw);
}

// Customer delivery and COD fees are waived at checkout. An unavailable
// configuration must not prevent ordering solely to obtain an internal cost.
// Keep the estimate and serviceability unknown until the provider supplies them.
async function getCheckoutShippingQuote(request) {
    const status = require("../config/runtimeConfig").getShippingQuoteStatus(process.env);
    if (!configuredProvider && status.provider === "none") {
        return { provider: "UNQUOTED", carrier: null, serviceable: null,
            deliveryCharges: null, codCharges: null, estimatedDays: null };
    }
    return getShippingQuote(request);
}

module.exports = {
    getShippingQuote,
    getCheckoutShippingQuote,
    setShippingQuoteProvider,
    resetShippingQuoteProvider,
};
