const logger = require("../config/logger");

const PINCODE_RE = /^[1-9]\d{5}$/;

let transportFn = null;

function setVelocityTransport(fn) {
    if (fn !== null && typeof fn !== "function") {
        throw new TypeError("Velocity transport must be a function or null");
    }
    transportFn = fn;
}

function resetVelocityTransport() {
    transportFn = null;
}

function quoteError(message, status, code) {
    return Object.assign(new Error(message), { status, statusCode: status, code });
}

function getTransport() {
    return transportFn || fetch;
}

function validateVelocityPackage(request) {
    if (!PINCODE_RE.test(String(request?.pincode || ""))) {
        throw quoteError("Delivery is not available to this pincode", 409, "DELIVERY_UNSERVICEABLE");
    }
    const pkg = request?.packageSummary;
    const totalWeightGrams = Number(pkg?.totalWeightGrams);
    if (!Number.isFinite(totalWeightGrams) || totalWeightGrams <= 0) {
        throw quoteError("Package weight is missing or invalid for Velocity rate quote", 409, "PACKAGE_DATA_INCOMPLETE");
    }
    if (!pkg?.hasCompleteMeasurements) {
        throw quoteError("Package dimensions (length, width, height) are required for Velocity rate quote", 409, "PACKAGE_DATA_INCOMPLETE");
    }
    if (!pkg?.singleItemDimensions) {
        throw quoteError("Multi-unit parcel packing dimensions are not configured for Velocity rate quote", 409, "PACKAGE_DATA_INCOMPLETE");
    }
}

function buildVelocityPayload(request, config) {
    const pkg = request.packageSummary;
    const paymentMethod = request.paymentType === "PREPAID" ? "prepaid" : "cod";
    const payload = {
        journey_type: "forward",
        origin_pincode: config.pickupPincode,
        destination_pincode: String(request.pincode),
        dead_weight: Number(pkg.totalWeightGrams),
        length: Number(pkg.singleItemDimensions.length),
        width: Number(pkg.singleItemDimensions.width),
        height: Number(pkg.singleItemDimensions.height),
        payment_method: paymentMethod,
    };
    if (paymentMethod === "cod") {
        payload.shipment_value = Math.max(1, Math.round(Number(request.merchandiseTotal ?? request.subtotal ?? 1) * 100) / 100);
    }
    return payload;
}

function parseVelocityRates(body, paymentType) {
    const couriers = body?.result?.serviceable_couriers;
    if (!body || typeof body !== "object" || Array.isArray(body)
        || body.status !== "SUCCESS" || !Array.isArray(couriers)) {
        throw quoteError("Shipping quote response was malformed", 502, "SHIPPING_QUOTE_INVALID");
    }
    if (couriers.length === 0) {
        throw quoteError("Delivery is not available to this pincode", 409, "DELIVERY_UNSERVICEABLE");
    }

    const validCandidates = [];
    for (const courier of couriers) {
        if (!courier || typeof courier !== "object" || Array.isArray(courier)) continue;
        if (courier.currency !== undefined && String(courier.currency).toUpperCase() !== "INR") {
            continue;
        }
        const charges = courier?.charges;
        if (!charges || typeof charges !== "object" || Array.isArray(charges)) continue;

        const rawShipping = charges.forward_freight_charges;
        if (rawShipping === undefined || rawShipping === null || String(rawShipping).trim() === "") continue;
        const shippingCharges = Number(rawShipping);
        if (!Number.isFinite(shippingCharges) || shippingCharges < 0) continue;

        let codCharges = 0;
        if (paymentType === "COD") {
            const rawCod = charges.cod_charges;
            if (rawCod === undefined || rawCod === null || String(rawCod).trim() === "") continue;
            const parsedCod = Number(rawCod);
            if (!Number.isFinite(parsedCod) || parsedCod < 0) continue;
            codCharges = parsedCod;
        }

        let estimatedDays = null;
        if (courier.estimated_delivery_days !== undefined && courier.estimated_delivery_days !== null && String(courier.estimated_delivery_days).trim() !== "") {
            const parsedDays = Number(courier.estimated_delivery_days);
            if (Number.isFinite(parsedDays) && parsedDays >= 0) {
                estimatedDays = parsedDays;
            }
        }

        validCandidates.push({
            courierId: courier.carrier_id ?? null,
            carrier: typeof courier.carrier_name === "string" && courier.carrier_name.trim() ? courier.carrier_name.trim() : null,
            deliveryCharges: Math.round(shippingCharges * 100) / 100,
            codCharges: Math.round(codCharges * 100) / 100,
            totalCharges: Math.round((shippingCharges + codCharges) * 100) / 100,
            estimatedDays,
        });
    }

    if (validCandidates.length === 0) {
        throw quoteError("Shipping provider returned no valid rate for this route", 502, "SHIPPING_NO_VALID_RATE");
    }

    const chosen = validCandidates.slice().sort((a, b) => (
        a.totalCharges - b.totalCharges
        || String(a.courierId ?? "").localeCompare(String(b.courierId ?? ""))
    ))[0];

    return {
        provider: "VELOCITY",
        carrier: chosen.carrier,
        serviceable: true,
        deliveryCharges: chosen.deliveryCharges,
        codCharges: chosen.codCharges,
        estimatedDays: chosen.estimatedDays,
    };
}

async function getVelocityQuote(request, config) {
    if (!config?.enabled || !config?.configured) {
        throw quoteError("Shipping quote pricing is not configured yet", 503, "SHIPPING_QUOTE_UNCONFIGURED");
    }
    validateVelocityPackage(request);

    const url = `${config.baseUrl}/custom/api/v1/rates`;
    const payload = buildVelocityPayload(request, config);
    const transport = getTransport();

    let lastResponse = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            lastResponse = await transport(url, {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${config.apiToken}`,
                    "Content-Type": "application/json",
                    Accept: "application/json",
                },
                body: JSON.stringify(payload),
                redirect: "error",
                signal: AbortSignal.timeout(config.timeoutMs),
            });
        } catch (error) {
            logger.warn("shipping.velocity_quote_error", { provider: "velocity", operation: "rates", attempt, errorName: error?.name });
            if (attempt === 0) continue;
            throw quoteError("Shipping quote provider is temporarily unavailable", 503, "SHIPPING_QUOTE_UNAVAILABLE");
        }

        if ([502, 503, 504].includes(lastResponse.status) && attempt === 0) {
            continue;
        }
        break;
    }

    if (!lastResponse || !lastResponse.ok) {
        logger.warn("shipping.velocity_quote_rejected", {
            provider: "velocity",
            operation: "rates",
            status: lastResponse?.status || 0,
        });
        throw quoteError("Shipping quote provider is temporarily unavailable", 503, "SHIPPING_QUOTE_UNAVAILABLE");
    }

    const body = await lastResponse.json().catch(() => null);
    return parseVelocityRates(body, request.paymentType);
}

module.exports = {
    getVelocityQuote,
    setVelocityTransport,
    resetVelocityTransport,
    getVelocityTransport: getTransport,
};
