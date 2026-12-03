const test = require("node:test");
const assert = require("node:assert/strict");
const { getShippingQuoteConfig, getShippingQuoteStatus } = require("../src/config/runtimeConfig");
const {
    getShippingQuote,
    resetShippingQuoteProvider,
} = require("../src/services/shippingQuoteService");
const {
    setShiprocketTransport,
    resetShiprocketTransport,
    resetShiprocketTokenCache,
} = require("../src/services/shiprocketQuoteAdapter");
const {
    setVelocityTransport,
    resetVelocityTransport,
} = require("../src/services/velocityQuoteAdapter");
const logger = require("../src/config/logger");

function jsonResponse(body, status = 200) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
    });
}

test("Shipping config validation and safe unconfigured/status behavior", () => {
    const empty = getShippingQuoteConfig({});
    assert.equal(empty.configured, false);
    assert.equal(empty.enabled, false);
    assert.deepEqual(getShippingQuoteStatus({}), {
        provider: "none",
        configured: false,
        missingFields: ["CHECKOUT_SHIPPING_PROVIDER"],
    });

    assert.throws(() => getShippingQuoteConfig({ CHECKOUT_SHIPPING_PROVIDER: "unknown" }), /CHECKOUT_SHIPPING_PROVIDER/);
    assert.throws(() => getShippingQuoteConfig({ CHECKOUT_SHIPPING_PROVIDER: "shiprocket", SHIPROCKET_API_URL: "http://insecure.example" }), /HTTPS/);
    assert.throws(() => getShippingQuoteConfig({ CHECKOUT_SHIPPING_PROVIDER: "velocity", VELOCITY_TIMEOUT_MS: "99999" }), /VELOCITY_TIMEOUT_MS/);

    const partialShiprocket = getShippingQuoteConfig({ CHECKOUT_SHIPPING_PROVIDER: "shiprocket" });
    assert.equal(partialShiprocket.configured, false);
    assert.ok(partialShiprocket.missingFields.includes("SHIPROCKET_API_EMAIL"));
    assert.equal(getShippingQuoteStatus({ CHECKOUT_SHIPPING_PROVIDER: "shiprocket", SHIPROCKET_API_EMAIL: "secret@example.com" }).provider, "shiprocket");
    assert.equal(JSON.stringify(getShippingQuoteStatus({ CHECKOUT_SHIPPING_PROVIDER: "shiprocket", SHIPROCKET_API_EMAIL: "secret@example.com" })).includes("secret@example.com"), false);
});

test("Shiprocket adapter: auth coordination, 401 refresh, rate/COD mapping, error cases, and no fallback", async (t) => {
    const envBackup = { ...process.env };
    const warnings = [];
    const origWarn = logger.warn;
    logger.warn = (msg, meta) => warnings.push({ msg, meta });

    t.after(() => {
        logger.warn = origWarn;
        resetShippingQuoteProvider();
        resetShiprocketTransport();
        resetShiprocketTokenCache();
        resetVelocityTransport();
        process.env = envBackup;
    });

    resetShippingQuoteProvider();
    resetShiprocketTokenCache();

    process.env.CHECKOUT_SHIPPING_PROVIDER = "shiprocket";
    process.env.SHIPROCKET_API_EMAIL = "api-user@krishibhandar.test";
    process.env.SHIPROCKET_API_PASSWORD = "super-secret-password";
    process.env.SHIPROCKET_PICKUP_PINCODE = "452001";
    process.env.SHIPROCKET_TIMEOUT_MS = "2000";

    const calls = [];
    let velocityCalled = false;
    setVelocityTransport(async () => {
        velocityCalled = true;
        throw new Error("Velocity should never be called when Shiprocket is selected");
    });

    setShiprocketTransport(async (url, options) => {
        calls.push({ url, method: options.method, headers: options.headers, body: options.body });
        if (url.endsWith("/auth/login")) {
            return jsonResponse({ token: "sr-jwt-token-1" }, 200);
        }
        return jsonResponse({
            status: 200,
            data: {
                recommended_courier_company_id: 22,
                available_courier_companies: [
                    { courier_company_id: 11, courier_name: "Slow Surface", rate: 75.5, cod: 1, cod_charges: 30, estimated_delivery_days: "6" },
                    { courier_company_id: 22, courier_name: "Delhivery Surface", rate: 62.25, cod: 1, cod_charges: 20.5, estimated_delivery_days: "4" },
                ],
            },
        }, 200);
    });

    const baseRequest = {
        pincode: "110001",
        paymentType: "COD",
        merchandiseTotal: 750,
        packageSummary: { totalWeightGrams: 500, hasCompleteMeasurements: false, totalUnits: 1, singleItemDimensions: null },
    };

    const quote = await getShippingQuote(baseRequest);
    assert.deepEqual(quote, {
        provider: "SHIPROCKET",
        carrier: "Delhivery Surface",
        serviceable: true,
        deliveryCharges: 62.25,
        codCharges: 20.5,
        estimatedDays: 4,
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].url, "https://apiv2.shiprocket.in/v1/external/auth/login");
    assert.equal(calls[1].method, "GET");
    assert.ok(calls[1].url.includes("/courier/serviceability/?"));
    assert.ok(calls[1].url.includes("pickup_postcode=452001"));
    assert.ok(calls[1].url.includes("delivery_postcode=110001"));
    assert.ok(calls[1].url.includes("weight=0.5"));
    assert.ok(calls[1].url.includes("cod=1"));
    assert.equal(calls[1].headers.Authorization, "Bearer sr-jwt-token-1");

    // Cached token reused on second call
    await getShippingQuote({ ...baseRequest, paymentType: "PREPAID" });
    assert.equal(calls.length, 3);

    // 401 triggers single token refresh and retry
    let serviceabilityAttempts = 0;
    setShiprocketTransport(async (url) => {
        if (url.endsWith("/auth/login")) return jsonResponse({ token: "sr-jwt-token-2" }, 200);
        serviceabilityAttempts += 1;
        if (serviceabilityAttempts === 1) return jsonResponse({ message: "Unauthorized" }, 401);
        return jsonResponse({
            data: { available_courier_companies: [{ courier_company_id: 11, courier_name: "BlueDart", rate: 80, cod: 1, cod_charges: 0, estimated_delivery_days: 3 }] },
        }, 200);
    });
    const refreshed = await getShippingQuote(baseRequest);
    assert.equal(refreshed.carrier, "BlueDart");
    assert.equal(serviceabilityAttempts, 2);

    // Missing weight fails before HTTP call
    let calledOnMissingWeight = false;
    setShiprocketTransport(async () => { calledOnMissingWeight = true; return jsonResponse({}); });
    await assert.rejects(
        () => getShippingQuote({ ...baseRequest, packageSummary: { totalWeightGrams: 0, hasCompleteMeasurements: false, totalUnits: 1 } }),
        (err) => err.code === "PACKAGE_DATA_INCOMPLETE" && err.status === 409
    );
    assert.equal(calledOnMissingWeight, false);

    // Unserviceable destination
    setShiprocketTransport(async (url) => url.endsWith("/auth/login")
        ? jsonResponse({ token: "sr-jwt-token-2" })
        : jsonResponse({ data: { available_courier_companies: [] } })
    );
    await assert.rejects(
        () => getShippingQuote(baseRequest),
        (err) => err.code === "DELIVERY_UNSERVICEABLE" && err.status === 409
    );

    // Missing COD fee on COD request -> SHIPPING_NO_VALID_RATE (never assumes 0)
    setShiprocketTransport(async (url) => url.endsWith("/auth/login")
        ? jsonResponse({ token: "sr-jwt-token-2" })
        : jsonResponse({ data: { available_courier_companies: [{ courier_company_id: 1, courier_name: "X", rate: 50, cod: 1 }] } })
    );
    await assert.rejects(
        () => getShippingQuote(baseRequest),
        (err) => err.code === "SHIPPING_NO_VALID_RATE" && err.status === 502
    );

    // Non-INR currency -> SHIPPING_NO_VALID_RATE
    setShiprocketTransport(async (url) => url.endsWith("/auth/login")
        ? jsonResponse({ token: "sr-jwt-token-2" })
        : jsonResponse({ data: { available_courier_companies: [{ courier_company_id: 1, courier_name: "X", rate: 50, cod: 1, cod_charges: 10, currency: "USD" }] } })
    );
    await assert.rejects(
        () => getShippingQuote(baseRequest),
        (err) => err.code === "SHIPPING_NO_VALID_RATE" && err.status === 502
    );

    // Timeout / 503 outage -> SHIPPING_QUOTE_UNAVAILABLE, no fallback to Velocity, no secret leakage
    setShiprocketTransport(async () => { throw new Error("network timeout"); });
    await assert.rejects(
        () => getShippingQuote(baseRequest),
        (err) => err.code === "SHIPPING_QUOTE_UNAVAILABLE" && err.status === 503 && !err.message.includes("super-secret-password")
    );
    assert.equal(velocityCalled, false);

    const logDump = JSON.stringify(warnings);
    assert.equal(logDump.includes("super-secret-password"), false);
    assert.equal(logDump.includes("sr-jwt-token"), false);
    assert.equal(logDump.includes("110001"), false);
});

test("Velocity adapter: POST /custom/api/v1/rates, package dimension gates, rate/COD mapping, and error handling", async (t) => {
    const envBackup = { ...process.env };
    const warnings = [];
    const origWarn = logger.warn;
    logger.warn = (msg, meta) => warnings.push({ msg, meta });

    t.after(() => {
        logger.warn = origWarn;
        resetShippingQuoteProvider();
        resetVelocityTransport();
        resetShiprocketTransport();
        process.env = envBackup;
    });

    resetShippingQuoteProvider();
    process.env.CHECKOUT_SHIPPING_PROVIDER = "velocity";
    process.env.VELOCITY_API_TOKEN = "vel-secret-bearer-token";
    process.env.VELOCITY_PICKUP_PINCODE = "452001";
    process.env.VELOCITY_TIMEOUT_MS = "2000";

    let shiprocketCalled = false;
    setShiprocketTransport(async () => {
        shiprocketCalled = true;
        throw new Error("Shiprocket should never be called when Velocity is selected");
    });

    const calls = [];
    setVelocityTransport(async (url, options) => {
        calls.push({ url, method: options.method, headers: options.headers, body: JSON.parse(options.body) });
        return jsonResponse({
            status: "SUCCESS",
            result: {
                serviceable_couriers: [
                    {
                        carrier_id: "CAR1",
                        carrier_name: "DTDC Standard",
                        charges: { forward_freight_charges: "70.00", cod_charges: "35.00", total_forward_charges: "105.00" },
                    },
                    {
                        carrier_id: "CAR2",
                        carrier_name: "Delhivery Standard",
                        expected_delivery: { pickup: "2026-12-02", delivery: "2026-12-05" },
                        charges: { forward_freight_charges: "44.40", cod_charges: "31.30", total_forward_charges: "75.70" },
                    },
                ],
            },
        }, 200);
    });

    const validSingleUnit = {
        pincode: "560001",
        paymentType: "COD",
        merchandiseTotal: 900,
        packageSummary: {
            totalWeightGrams: 500,
            hasCompleteMeasurements: true,
            totalUnits: 1,
            singleItemDimensions: { length: 20, width: 15, height: 10 },
        },
    };

    const quote = await getShippingQuote(validSingleUnit);
    assert.deepEqual(quote, {
        provider: "VELOCITY",
        carrier: "Delhivery Standard",
        serviceable: true,
        deliveryCharges: 44.4,
        codCharges: 31.3,
        estimatedDays: null,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].url, "https://shazam.velocity.in/custom/api/v1/rates");
    assert.equal(calls[0].headers.Authorization, "Bearer vel-secret-bearer-token");
    assert.deepEqual(calls[0].body, {
        journey_type: "forward",
        origin_pincode: "452001",
        destination_pincode: "560001",
        dead_weight: 500,
        length: 20,
        width: 15,
        height: 10,
        payment_method: "cod",
        shipment_value: 900,
    });

    // Missing dimensions or multi-unit without packing rule fails BEFORE HTTP call
    let calledOnIncompletePkg = false;
    setVelocityTransport(async () => { calledOnIncompletePkg = true; return jsonResponse({}); });
    await assert.rejects(
        () => getShippingQuote({
            ...validSingleUnit,
            packageSummary: { totalWeightGrams: 500, hasCompleteMeasurements: false, totalUnits: 1, singleItemDimensions: null },
        }),
        (err) => err.code === "PACKAGE_DATA_INCOMPLETE" && err.status === 409
    );
    await assert.rejects(
        () => getShippingQuote({
            ...validSingleUnit,
            packageSummary: { totalWeightGrams: 1000, hasCompleteMeasurements: true, totalUnits: 2, singleItemDimensions: null },
        }),
        (err) => err.code === "PACKAGE_DATA_INCOMPLETE" && err.status === 409
    );
    assert.equal(calledOnIncompletePkg, false);

    // Empty couriers -> DELIVERY_UNSERVICEABLE
    setVelocityTransport(async () => jsonResponse({ status: "SUCCESS", result: { serviceable_couriers: [] } }));
    await assert.rejects(
        () => getShippingQuote(validSingleUnit),
        (err) => err.code === "DELIVERY_UNSERVICEABLE" && err.status === 409
    );

    // Malformed payload -> SHIPPING_QUOTE_INVALID
    setVelocityTransport(async () => jsonResponse({ status: "SUCCESS", result: {} }));
    await assert.rejects(
        () => getShippingQuote(validSingleUnit),
        (err) => err.code === "SHIPPING_QUOTE_INVALID" && err.status === 502
    );

    // Missing COD fee on COD quote -> SHIPPING_NO_VALID_RATE
    setVelocityTransport(async () => jsonResponse({
        status: "SUCCESS",
        result: { serviceable_couriers: [{ carrier_id: "CAR2", carrier_name: "Delhivery", charges: { forward_freight_charges: "44.40" } }] },
    }));
    await assert.rejects(
        () => getShippingQuote(validSingleUnit),
        (err) => err.code === "SHIPPING_NO_VALID_RATE" && err.status === 502
    );

    // 403 / 500 -> SHIPPING_QUOTE_UNAVAILABLE, no fallback to Shiprocket, no secret leakage
    setVelocityTransport(async () => jsonResponse({ message: "Forbidden" }, 403));
    await assert.rejects(
        () => getShippingQuote(validSingleUnit),
        (err) => err.code === "SHIPPING_QUOTE_UNAVAILABLE" && err.status === 503
    );
    assert.equal(shiprocketCalled, false);

    const logDump = JSON.stringify(warnings);
    assert.equal(logDump.includes("vel-secret-bearer-token"), false);
    assert.equal(logDump.includes("560001"), false);
});
