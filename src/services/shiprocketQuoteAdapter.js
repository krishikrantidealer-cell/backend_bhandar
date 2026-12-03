const { createHash } = require("node:crypto");
const logger = require("../config/logger");

const TOKEN_TTL_MS = 30 * 60 * 1000;
const PINCODE_RE = /^[1-9]\d{5}$/;

let transportFn = null;
const tokenCache = new Map();
const inFlightLogins = new Map();

function setShiprocketTransport(fn) {
    if (fn !== null && typeof fn !== "function") {
        throw new TypeError("Shiprocket transport must be a function or null");
    }
    transportFn = fn;
}

function resetShiprocketTransport() {
    transportFn = null;
}

function resetShiprocketTokenCache() {
    tokenCache.clear();
    inFlightLogins.clear();
}

function quoteError(message, status, code) {
    return Object.assign(new Error(message), { status, statusCode: status, code });
}

function getTransport() {
    return transportFn || fetch;
}

function cacheKeyFor(config) {
    return createHash("sha256").update(`${config.baseUrl}|${config.email}`).digest("hex");
}

async function fetchWithTimeout(url, options, timeoutMs) {
    const transport = getTransport();
    return await transport(url, {
        ...options,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
    });
}

async function authenticateShiprocket(config) {
    const key = cacheKeyFor(config);
    const cached = tokenCache.get(key);
    if (cached && Date.now() < cached.expiresAt) {
        return cached.token;
    }
    if (inFlightLogins.has(key)) {
        return await inFlightLogins.get(key);
    }

    const loginPromise = (async () => {
        let response;
        try {
            response = await fetchWithTimeout(`${config.baseUrl}/auth/login`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Accept: "application/json",
                },
                body: JSON.stringify({ email: config.email, password: config.password }),
            }, config.timeoutMs);
        } catch (error) {
            logger.warn("shipping.shiprocket_auth_error", { provider: "shiprocket", operation: "auth", errorName: error?.name });
            throw quoteError("Shipping quote provider is temporarily unavailable", 503, "SHIPPING_QUOTE_UNAVAILABLE");
        }

        if (!response.ok) {
            logger.warn("shipping.shiprocket_auth_rejected", { provider: "shiprocket", operation: "auth", status: response.status });
            throw quoteError("Shipping quote provider is temporarily unavailable", 503, "SHIPPING_QUOTE_UNAVAILABLE");
        }

        const body = await response.json().catch(() => null);
        if (typeof body?.token !== "string" || !body.token.trim() || body.token.length > 4096) {
            throw quoteError("Shipping quote provider returned an invalid auth response", 502, "SHIPPING_QUOTE_INVALID");
        }

        const token = body.token.trim();
        tokenCache.set(key, { token, expiresAt: Date.now() + TOKEN_TTL_MS });
        return token;
    })().finally(() => {
        inFlightLogins.delete(key);
    });

    inFlightLogins.set(key, loginPromise);
    return await loginPromise;
}

function validateShiprocketPackage(request, config) {
    if (!PINCODE_RE.test(String(request?.pincode || ""))) {
        throw quoteError("Delivery is not available to this pincode", 409, "DELIVERY_UNSERVICEABLE");
    }
    const pkg = request?.packageSummary;
    const totalWeightGrams = Number(pkg?.totalWeightGrams);
    if (!Number.isFinite(totalWeightGrams) || totalWeightGrams <= 0) {
        throw quoteError("Package weight is missing or invalid for shipping quote", 409, "PACKAGE_DATA_INCOMPLETE");
    }
    if (config.requireDimensions && !pkg?.singleItemDimensions) {
        throw quoteError("Complete parcel dimensions are required for shipping quote", 409, "PACKAGE_DATA_INCOMPLETE");
    }
}

function buildServiceabilityQuery(request, config) {
    const pkg = request.packageSummary;
    const weightKg = Math.max(0.001, Math.round((Number(pkg.totalWeightGrams) / 1000) * 1000) / 1000);
    const isPrepaid = request.paymentType === "PREPAID";
    const declaredValue = Math.max(1, Math.round(Number(request.merchandiseTotal ?? request.subtotal ?? 1) * 100) / 100);
    const params = new URLSearchParams({
        pickup_postcode: config.pickupPincode,
        delivery_postcode: String(request.pincode),
        weight: String(weightKg),
        cod: isPrepaid ? "0" : "1",
        declared_value: String(declaredValue),
    });
    if (pkg.singleItemDimensions) {
        params.set("length", String(pkg.singleItemDimensions.length));
        params.set("breadth", String(pkg.singleItemDimensions.width));
        params.set("height", String(pkg.singleItemDimensions.height));
    }
    if (config.mode) {
        params.set("mode", config.mode);
    }
    return params;
}

function parseShiprocketRates(body, paymentType) {
    const couriers = body?.data?.available_courier_companies;
    if (!body || typeof body !== "object" || Array.isArray(body) || !Array.isArray(couriers)) {
        throw quoteError("Shipping quote response was malformed", 502, "SHIPPING_QUOTE_INVALID");
    }
    if (couriers.length === 0) {
        throw quoteError("Delivery is not available to this pincode", 409, "DELIVERY_UNSERVICEABLE");
    }

    const requiresCodSupport = paymentType !== "PREPAID";
    const eligibleByMode = couriers.filter((courier) => {
        if (!courier || typeof courier !== "object" || Array.isArray(courier)) return false;
        if (!requiresCodSupport) return true;
        return courier.cod === 1 || courier.cod === true || courier.cod === "1";
    });
    if (eligibleByMode.length === 0) {
        throw quoteError("Cash on delivery is not available to this pincode", 409, "DELIVERY_UNSERVICEABLE");
    }

    const validCandidates = [];
    for (const courier of eligibleByMode) {
        if (courier.currency !== undefined && String(courier.currency).toUpperCase() !== "INR") {
            continue;
        }
        const rate = courier.rate === undefined || courier.rate === null || String(courier.rate).trim() === ""
            ? NaN
            : Number(courier.rate);
        if (!Number.isFinite(rate) || rate < 0) continue;

        let codCharges = 0;
        if (paymentType === "COD") {
            if (courier.cod_charges === undefined || courier.cod_charges === null || String(courier.cod_charges).trim() === "") {
                continue;
            }
            const parsedCod = Number(courier.cod_charges);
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
            courierId: courier.courier_company_id ?? null,
            carrier: typeof courier.courier_name === "string" && courier.courier_name.trim() ? courier.courier_name.trim() : null,
            deliveryCharges: Math.round(rate * 100) / 100,
            codCharges: Math.round(codCharges * 100) / 100,
            totalCharges: Math.round((rate + codCharges) * 100) / 100,
            estimatedDays,
        });
    }

    if (validCandidates.length === 0) {
        throw quoteError("Shipping provider returned no valid rate for this route", 502, "SHIPPING_NO_VALID_RATE");
    }

    const recommendedId = body?.data?.recommended_courier_company_id;
    const recommended = recommendedId !== undefined && recommendedId !== null
        ? validCandidates.find((c) => String(c.courierId) === String(recommendedId))
        : null;

    const chosen = recommended || validCandidates.slice().sort((a, b) => (
        a.totalCharges - b.totalCharges
        || String(a.courierId ?? "").localeCompare(String(b.courierId ?? ""))
    ))[0];

    return {
        provider: "SHIPROCKET",
        carrier: chosen.carrier,
        serviceable: true,
        deliveryCharges: chosen.deliveryCharges,
        codCharges: chosen.codCharges,
        estimatedDays: chosen.estimatedDays,
    };
}

async function getShiprocketQuote(request, config) {
    if (!config?.enabled || !config?.configured) {
        throw quoteError("Shipping quote pricing is not configured yet", 503, "SHIPPING_QUOTE_UNCONFIGURED");
    }
    validateShiprocketPackage(request, config);

    const query = buildServiceabilityQuery(request, config);
    const url = `${config.baseUrl}/courier/serviceability/?${query.toString()}`;
    const cacheKey = cacheKeyFor(config);

    let lastResponse = null;
    let refreshedOn401 = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
        const bearer = await authenticateShiprocket(config);
        try {
            lastResponse = await fetchWithTimeout(url, {
                method: "GET",
                headers: {
                    Authorization: `Bearer ${bearer}`,
                    Accept: "application/json",
                },
            }, config.timeoutMs);
        } catch (error) {
            logger.warn("shipping.shiprocket_quote_error", { provider: "shiprocket", operation: "serviceability", attempt, errorName: error?.name });
            if (attempt === 0) continue;
            throw quoteError("Shipping quote provider is temporarily unavailable", 503, "SHIPPING_QUOTE_UNAVAILABLE");
        }

        if (lastResponse.status === 401 && !refreshedOn401) {
            tokenCache.delete(cacheKey);
            refreshedOn401 = true;
            continue;
        }

        if ([502, 503, 504].includes(lastResponse.status) && attempt === 0) {
            continue;
        }
        break;
    }

    if (!lastResponse || !lastResponse.ok) {
        logger.warn("shipping.shiprocket_quote_rejected", {
            provider: "shiprocket",
            operation: "serviceability",
            status: lastResponse?.status || 0,
        });
        throw quoteError("Shipping quote provider is temporarily unavailable", 503, "SHIPPING_QUOTE_UNAVAILABLE");
    }

    const body = await lastResponse.json().catch(() => null);
    return parseShiprocketRates(body, request.paymentType);
}

module.exports = {
    getShiprocketQuote,
    setShiprocketTransport,
    resetShiprocketTransport,
    resetShiprocketTokenCache,
    authenticateShiprocket,
    fetchWithTimeout,
};
