require("dotenv").config({ quiet: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, randomBytes, createHmac } = require("node:crypto");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");

test("Module 7: Admin shipment operations, Shiprocket/Velocity adapters, webhooks, and customer-safe tracking", async (t) => {
    const run = randomUUID().replaceAll("-", "");
    const database = `kb_verify_m7_${run}`;
    const prefix = `${database}:`;
    const trackedKeys = new Set();

    const envBackup = {
        NODE_ENV: process.env.NODE_ENV,
        OTP_DELIVERY_MODE: process.env.OTP_DELIVERY_MODE,
        JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET,
        REDIS_KEY_HMAC_SECRET: process.env.REDIS_KEY_HMAC_SECRET,
        CHECKOUT_SHIPPING_PROVIDER: process.env.CHECKOUT_SHIPPING_PROVIDER,
        SHIPROCKET_API_EMAIL: process.env.SHIPROCKET_API_EMAIL,
        SHIPROCKET_API_PASSWORD: process.env.SHIPROCKET_API_PASSWORD,
        SHIPROCKET_PICKUP_PINCODE: process.env.SHIPROCKET_PICKUP_PINCODE,
        SHIPROCKET_WEBHOOK_SECRET: process.env.SHIPROCKET_WEBHOOK_SECRET,
        VELOCITY_API_TOKEN: process.env.VELOCITY_API_TOKEN,
        VELOCITY_PICKUP_PINCODE: process.env.VELOCITY_PICKUP_PINCODE,
        VELOCITY_WEBHOOK_SECRET: process.env.VELOCITY_WEBHOOK_SECRET,
    };

    process.env.NODE_ENV = "development";
    process.env.OTP_DELIVERY_MODE = "console";
    process.env.JWT_ACCESS_SECRET = randomBytes(32).toString("hex");
    process.env.REDIS_KEY_HMAC_SECRET = randomBytes(32).toString("hex");
    delete process.env.CHECKOUT_SHIPPING_PROVIDER;
    delete process.env.SHIPROCKET_API_EMAIL;
    delete process.env.SHIPROCKET_API_PASSWORD;
    delete process.env.SHIPROCKET_PICKUP_PINCODE;
    delete process.env.SHIPROCKET_WEBHOOK_SECRET;
    delete process.env.VELOCITY_API_TOKEN;
    delete process.env.VELOCITY_PICKUP_PINCODE;
    delete process.env.VELOCITY_WEBHOOK_SECRET;

    await mongoose.connect(process.env.MONGODB_URI || process.env.MONGO_URI, {
        dbName: database,
        serverSelectionTimeoutMS: 15000,
    });
    const redisConfig = require("../src/config/redis");
    const rawRedis = await redisConfig.getRedisClient();
    const originalGetRedisClient = redisConfig.getRedisClient;

    const key = (value) => {
        const prefixed = prefix + value;
        trackedKeys.add(prefixed);
        return prefixed;
    };
    const scopedRedis = new Proxy(rawRedis, {
        get(target, name) {
            if (["get", "set", "setEx", "sAdd", "sRem", "sMembers", "expire"].includes(name)) {
                return (first, ...args) => target[name](key(first), ...args);
            }
            if (name === "del") return (...args) => target.del(args.flat().map(key));
            if (name === "eval") {
                return (script, options) => target.eval(
                    script.replaceAll('"session:"', JSON.stringify(`${prefix}session:`)),
                    { ...options, keys: (options?.keys || []).map(key) }
                );
            }
            const value = target[name];
            return typeof value === "function" ? value.bind(target) : value;
        },
    });
    redisConfig.getRedisClient = async () => scopedRedis;

    const {
        setShiprocketTransport,
        resetShiprocketTransport,
        resetShiprocketTokenCache,
    } = require("../src/services/shiprocketQuoteAdapter");
    const {
        setVelocityTransport,
        resetVelocityTransport,
    } = require("../src/services/velocityQuoteAdapter");

    let srCreateCalls = 0;
    let srFailNextCreateTimeout = false;
    let srReconcileRecord = null;
    let srTrackStatus = "OUT FOR DELIVERY";
    let velCreateCalls = 0;

    function jsonResponse(body, status = 200) {
        return new Response(JSON.stringify(body), {
            status,
            headers: { "Content-Type": "application/json" },
        });
    }

    setShiprocketTransport(async (url, options = {}) => {
        const parsed = new URL(url);
        const path = parsed.pathname.replace(/^\/v1\/external/, "");
        const method = String(options.method || "GET").toUpperCase();
        if (method === "POST" && path === "/auth/login") {
            return jsonResponse({ token: "sr_test_token_m7" });
        }
        if (method === "POST" && path === "/orders/create/adhoc") {
            srCreateCalls += 1;
            const payload = JSON.parse(options.body || "{}");
            srReconcileRecord = {
                id: 900100 + srCreateCalls,
                channel_order_id: payload.order_id,
                status: "AWB ASSIGNED",
                shipments: [{ id: 800100 + srCreateCalls, awb: `AWB_SR_${srCreateCalls}`, courier: "Delhivery Surface" }],
            };
            if (srFailNextCreateTimeout) {
                throw new Error("Simulated Shiprocket timeout");
            }
            return jsonResponse({ order_id: srReconcileRecord.id, shipment_id: srReconcileRecord.shipments[0].id });
        }
        if (method === "POST" && path === "/courier/assign/awb") {
            return jsonResponse({ response: { data: { awb_code: "AWB_SR_1", courier_name: "Delhivery Surface", courier_company_id: 51 } } });
        }
        if (method === "POST" && path === "/courier/generate/label") {
            return jsonResponse({ label_url: "https://cdn.shiprocket.test/labels/800101.pdf" });
        }
        if (method === "POST" && path === "/courier/generate/pickup") {
            return jsonResponse({ pickup_status: 1, response: { data: "Pickup queued" } });
        }
        if (method === "GET" && path.startsWith("/orders")) {
            return jsonResponse({ data: srReconcileRecord ? [srReconcileRecord] : [] });
        }
        if (method === "GET" && path.startsWith("/courier/track/awb/")) {
            return jsonResponse({
                tracking_data: {
                    shipment_status: 17,
                    shipment_track: [{ current_status: srTrackStatus, updated_time_stamp: new Date().toISOString() }],
                },
            });
        }
        return jsonResponse({ message: "Unexpected Shiprocket route" }, 404);
    });

    setVelocityTransport(async (url, options = {}) => {
        const parsed = new URL(url);
        const path = parsed.pathname;
        const method = String(options.method || "GET").toUpperCase();
        if (method === "POST" && path === "/custom/api/v1/forward-order") {
            velCreateCalls += 1;
            return jsonResponse({ status: "SUCCESS", result: { order_id: `VEL_ORD_${velCreateCalls}` } });
        }
        if (method === "POST" && path === "/custom/api/v1/forward-order-shipment") {
            return jsonResponse({
                status: "SUCCESS",
                result: { shipment_id: `VEL_SHP_${velCreateCalls}`, tracking_number: `AWB_VEL_${velCreateCalls}`, carrier_name: "Xpressbees", status: "awb_assigned" },
            });
        }
        if (method === "GET" && path === "/custom/api/v1/shipments") {
            return jsonResponse({ status: "SUCCESS", result: [{ shipment_id: "VEL_SHP_1", tracking_number: "AWB_VEL_1", status: "in_transit" }] });
        }
        return jsonResponse({ message: "Unexpected Velocity route" }, 404);
    });

    const app = require("../src/app");
    const Customer = require("../src/models/Customer");
    const Category = require("../src/models/Category");
    const Product = require("../src/models/Product");
    const Order = require("../src/models/Order");
    const ShipmentOperation = require("../src/models/ShipmentOperation");
    const ShipmentWebhookEvent = require("../src/models/ShipmentWebhookEvent");

    await Promise.all([
        Customer.createIndexes(),
        Category.createIndexes(),
        Product.createIndexes(),
        Order.createIndexes(),
        ShipmentOperation.createIndexes(),
        ShipmentWebhookEvent.createIndexes(),
    ]);

    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
    });
    const base = `http://127.0.0.1:${server.address().port}`;

    const logged = [];
    const origInfo = console.info;
    console.info = (...args) => logged.push(args.join(" "));

    t.after(async () => {
        resetShiprocketTransport();
        resetShiprocketTokenCache();
        resetVelocityTransport();
        console.info = origInfo;
        redisConfig.getRedisClient = originalGetRedisClient;
        for (const [k, v] of Object.entries(envBackup)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        await new Promise((resolve) => server.close(resolve));
        if (rawRedis?.isReady) {
            if (trackedKeys.size) await rawRedis.del([...trackedKeys]);
            await rawRedis.quit();
        }
        if (mongoose.connection.readyState === 1 && mongoose.connection.name === database) {
            await mongoose.connection.dropDatabase();
        }
        await mongoose.disconnect();
    });

    const http = async (method, path, body, token, headers = {}) => {
        const raw = body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body));
        const res = await fetch(base + path, {
            method,
            headers: {
                ...(raw !== undefined ? { "content-type": "application/json" } : {}),
                ...(token ? { authorization: `Bearer ${token}` } : {}),
                ...headers,
            },
            body: raw,
        });
        const text = await res.text();
        return { res, data: text ? JSON.parse(text) : {} };
    };

    async function loginCustomer(phone) {
        const send = await http("POST", "/api/auth/send-otp", { phone });
        assert.equal(send.res.status, 200);
        const line = logged.filter((entry) => /otp=\d{6}/i.test(entry) && entry.includes(phone.slice(-4))).at(-1);
        const otp = line?.match(/otp=(\d{6})/i)?.[1];
        assert.ok(otp);
        const verify = await http("POST", "/api/auth/verify-otp", { phone, otp });
        assert.equal(verify.res.status, 200);
        return {
            token: verify.data.token || verify.data.accessToken,
            customerId: verify.data.customer.id || verify.data.customer._id,
        };
    }

    const adminEmail = `admin-m7-${run}@krishibhandar.test`;
    const adminPassword = `AdminPass!${run.slice(0, 8)}`;
    await Customer.create({
        phoneNumber: "+919000000799",
        email: adminEmail,
        passwordHash: await bcrypt.hash(adminPassword, 10),
        role: "ADMIN",
        accountStatus: "ACTIVE",
        firstName: "Admin",
        lastName: "M7",
    });
    const adminLogin = await http("POST", "/api/auth/login", { email: adminEmail, password: adminPassword });
    assert.equal(adminLogin.res.status, 200);
    const adminToken = adminLogin.data.token || adminLogin.data.accessToken;

    const addrA = {
        firstName: "Asha",
        lastName: "Patel",
        phoneNumber: "+919876570001",
        addressLine1: "14 Mandi Road",
        city: "Indore",
        state: "Madhya Pradesh",
        country: "IN",
        pincode: "452001",
        isDefault: true,
    };
    const custA = await loginCustomer("+919876570001");
    await Customer.updateOne(
        { phoneNumber: "+919876570001" },
        { $set: { firstName: "Asha", lastName: "Patel", addresses: [addrA], isProfileComplete: true } }
    );
    const custB = await loginCustomer("+919876570002");

    const cat = await Category.create({ name: "Tools", slug: `tools-m7-${run}`, subCategories: [] });
    const prod = await Product.create({
        title: "Battery Sprayer M7",
        slug: `sprayer-m7-${run}`,
        categoryId: cat._id,
        hsnCode: "8424",
        status: "ACTIVE",
        isDeleted: false,
        variants: [{
            sku: `SPR-M7-${run.slice(0, 6)}`,
            label: "16 L",
            packSize: 16,
            packSizeUnit: "l",
            packQuantity: 1,
            productWeight: 2000,
            printedMrp: 1500,
            displayRate: 1200,
            pricePerBaseUnit: 75,
            gstPercentage: 18,
            stock: 10,
            isActive: true,
            isDefault: true,
            paymentMethod: "BOTH",
            isPrepaidAllowed: true,
            isPartialPaymentAllowed: false,
            freeShipping: true,
        }],
    });
    const variant = prod.variants[0];

    async function createCodOrder() {
        const res = await http("POST", "/api/orders", {
            paymentType: "COD",
            items: [{ productId: String(prod._id), variantId: String(variant._id), quantity: 1 }],
            shippingAddress: addrA,
        }, custA.token, { "Idempotency-Key": randomUUID() });
        assert.equal(res.res.status, 201);
        return res.data.order;
    }

    const order1 = await createCodOrder();
    const order2 = await createCodOrder();
    const order3 = await createCodOrder();

    // 1. Unconfigured provider & webhook safety + readiness check (no secret leakage)
    const readyUnconf = await http("GET", "/health/ready");
    assert.equal(readyUnconf.data.shippingOperations.shiprocket.configured, false);
    assert.equal(readyUnconf.data.shippingOperations.shiprocket.webhookConfigured, false);
    assert.equal(readyUnconf.data.shippingOperations.velocity.configured, false);
    assert.equal(readyUnconf.data.shippingOperations.velocity.webhookConfigured, false);

    const bookUnconf = await http("POST", `/api/orders/${order1._id}/shipments/book`, {
        provider: "SHIPROCKET",
    }, adminToken, { "Idempotency-Key": randomUUID() });
    assert.equal(bookUnconf.res.status, 503);
    assert.equal(bookUnconf.data.code, "SHIPPING_PROVIDER_UNCONFIGURED");

    const srWhUnconf = await http("POST", "/api/webhooks/shiprocket", { current_status: "DELIVERED" });
    assert.equal(srWhUnconf.res.status, 503);
    const velWhUnconf = await http("POST", "/api/webhooks/velocity", { data: { status: "delivered" } });
    assert.equal(velWhUnconf.res.status, 503);

    // Configure mock credentials & webhook secrets
    process.env.CHECKOUT_SHIPPING_PROVIDER = "shiprocket";
    process.env.SHIPROCKET_API_EMAIL = "ops@krishibhandar.test";
    process.env.SHIPROCKET_API_PASSWORD = "secret_password_m7";
    process.env.SHIPROCKET_PICKUP_PINCODE = "452001";
    process.env.SHIPROCKET_WEBHOOK_SECRET = "sr_wh_secret_m7";
    process.env.VELOCITY_API_TOKEN = "vel_token_m7";
    process.env.VELOCITY_PICKUP_PINCODE = "452001";
    process.env.VELOCITY_WEBHOOK_SECRET = "vel_wh_secret_m7";

    const readyConf = await http("GET", "/health/ready");
    assert.equal(readyConf.data.shippingOperations.shiprocket.configured, true);
    assert.equal(readyConf.data.shippingOperations.shiprocket.webhookConfigured, true);
    assert.equal(JSON.stringify(readyConf.data).includes("secret_password_m7"), false);
    assert.equal(JSON.stringify(readyConf.data).includes("vel_token_m7"), false);
    assert.equal(JSON.stringify(readyConf.data).includes("sr_wh_secret_m7"), false);

    // 2. Customer 403 on Admin shipment endpoints & cross-customer tracking isolation
    assert.equal((await http("GET", `/api/orders/${order1._id}/shipments`, undefined, custA.token)).res.status, 403);
    assert.equal((await http("POST", `/api/orders/${order1._id}/shipments/book`, { provider: "SHIPROCKET" }, custA.token, { "Idempotency-Key": randomUUID() })).res.status, 403);
    assert.equal((await http("GET", `/api/orders/${order1._id}/tracking`, undefined, custB.token)).res.status, 403);

    const trackInitial = await http("GET", `/api/orders/${order1._id}/tracking`, undefined, custA.token);
    assert.equal(trackInitial.res.status, 200);
    assert.equal(trackInitial.res.headers.get("cache-control"), "private, no-store");
    assert.equal(trackInitial.data.data.status, "ORDER_PLACED");

    // 3. Uncertain booking timeout -> reconcile without duplicate booking -> replay -> conflict
    const bookKey1 = randomUUID();
    srFailNextCreateTimeout = true;
    const timeoutRes = await http("POST", `/api/orders/${order1._id}/shipments/book`, {
        provider: "SHIPROCKET",
    }, adminToken, { "Idempotency-Key": bookKey1 });
    assert.equal(timeoutRes.res.status, 503);
    assert.equal(timeoutRes.data.operation.bookingState, "UNCERTAIN");
    const opId1 = timeoutRes.data.operation.operationId;
    srFailNextCreateTimeout = false;

    // Retrying same key while UNCERTAIN must require reconciliation
    const retryUncertain = await http("POST", `/api/orders/${order1._id}/shipments/book`, {
        provider: "SHIPROCKET",
    }, adminToken, { "Idempotency-Key": bookKey1 });
    assert.equal(retryUncertain.res.status, 409);
    assert.equal(retryUncertain.data.code, "SHIPMENT_RECONCILE_REQUIRED");
    assert.equal(srCreateCalls, 1);

    // Reconcile recovers provider IDs without creating a duplicate booking
    const reconciled = await http("POST", `/api/orders/${order1._id}/shipments/${opId1}/reconcile`, {}, adminToken);
    assert.equal(reconciled.res.status, 200);
    assert.equal(reconciled.data.found, true);
    assert.equal(reconciled.data.data.bookingState, "BOOKED");
    assert.equal(reconciled.data.data.awbCode, "AWB_SR_1");
    assert.equal(srCreateCalls, 1);

    // Replaying same idempotency key after BOOKED replays cleanly
    const replayBook = await http("POST", `/api/orders/${order1._id}/shipments/book`, {
        provider: "SHIPROCKET",
    }, adminToken, { "Idempotency-Key": bookKey1 });
    assert.equal(replayBook.res.status, 200);
    assert.equal(replayBook.data.replayed, true);
    assert.equal(srCreateCalls, 1);

    // Different payload with same idempotency key -> 409 IDEMPOTENCY_KEY_REUSED
    const reuseConflict = await http("POST", `/api/orders/${order1._id}/shipments/book`, {
        provider: "VELOCITY",
    }, adminToken, { "Idempotency-Key": bookKey1 });
    assert.equal(reuseConflict.res.status, 409);
    assert.equal(reuseConflict.data.code, "IDEMPOTENCY_KEY_REUSED");

    // 4. Label & Pickup for Shiprocket
    const labelRes = await http("POST", `/api/orders/${order1._id}/shipments/${opId1}/label`, {}, adminToken);
    assert.equal(labelRes.res.status, 200);
    assert.equal(labelRes.data.data.labelStatus, "GENERATED");

    const pickupRes = await http("POST", `/api/orders/${order1._id}/shipments/${opId1}/pickup`, {}, adminToken);
    assert.equal(pickupRes.res.status, 200);
    assert.equal(pickupRes.data.data.pickupStatus, "SCHEDULED");

    // 5. Shiprocket webhook auth, status mapping, duplicate, unknown status, and non-regression
    const badSrWh = await http("POST", "/api/webhooks/shiprocket", { awb: "AWB_SR_1", current_status: "PICKED UP" }, null, {
        "x-api-key": "wrong_secret",
    });
    assert.equal(badSrWh.res.status, 401);

    const whPickedUp = await http("POST", "/api/webhooks/shiprocket", {
        event_id: "sr_evt_1",
        awb: "AWB_SR_1",
        current_status: "PICKED UP",
    }, null, { "x-api-key": "sr_wh_secret_m7" });
    assert.equal(whPickedUp.res.status, 200);
    assert.equal(whPickedUp.data.mappedCanonicalStatus, "SHIPPED");

    // Duplicate event replay
    const whDup = await http("POST", "/api/webhooks/shiprocket", {
        event_id: "sr_evt_1",
        awb: "AWB_SR_1",
        current_status: "PICKED UP",
    }, null, { "x-api-key": "sr_wh_secret_m7" });
    assert.equal(whDup.res.status, 200);
    assert.equal(whDup.data.duplicate, true);

    // Unknown status retained for Admin review without advancing customer status
    const whUnknown = await http("POST", "/api/webhooks/shiprocket", {
        event_id: "sr_evt_unknown",
        awb: "AWB_SR_1",
        current_status: "HUB_WEIRD_HOLD_XYZ",
    }, null, { "x-api-key": "sr_wh_secret_m7" });
    assert.equal(whUnknown.res.status, 200);
    assert.equal(whUnknown.data.mappedCanonicalStatus, null);
    const adminShipments1 = await http("GET", `/api/orders/${order1._id}/shipments`, undefined, adminToken);
    assert.equal(adminShipments1.data.data.trackingState.reviewRequired, true);
    assert.equal(adminShipments1.data.data.trackingState.lastRawStatus, "HUB_WEIRD_HOLD_XYZ");

    // Sync tracking advances to OUT_FOR_DELIVERY
    const synced = await http("POST", `/api/orders/${order1._id}/shipments/${opId1}/tracking-sync`, {}, adminToken);
    assert.equal(synced.res.status, 200);

    // Delivery exception -> DELIVERY_ISSUE, then DELIVERED webhook
    const excRes = await http("POST", `/api/orders/${order1._id}/shipments/${opId1}/exception`, {
        canonicalStatus: "DELIVERY_ISSUE",
        note: "Customer phone unreachable",
    }, adminToken);
    assert.equal(excRes.res.status, 200);

    const whDelivered = await http("POST", "/api/webhooks/shiprocket", {
        event_id: "sr_evt_delivered",
        awb: "AWB_SR_1",
        current_status: "DELIVERED",
    }, null, { "x-api-key": "sr_wh_secret_m7" });
    assert.equal(whDelivered.res.status, 200);

    // Out-of-order regression attempt after DELIVERED must NOT regress canonical status
    const whRegress = await http("POST", "/api/webhooks/shiprocket", {
        event_id: "sr_evt_old",
        awb: "AWB_SR_1",
        current_status: "IN TRANSIT",
    }, null, { "x-api-key": "sr_wh_secret_m7" });
    assert.equal(whRegress.res.status, 200);

    // Customer tracking view contains only allowlisted safe fields
    const custTrack1 = await http("GET", `/api/orders/${order1._id}/tracking`, undefined, custA.token);
    assert.equal(custTrack1.res.status, 200);
    assert.equal(custTrack1.res.headers.get("cache-control"), "private, no-store");
    assert.equal(custTrack1.data.data.status, "DELIVERED");
    assert.equal(custTrack1.data.data.awbCode, undefined);
    assert.equal(custTrack1.data.data.carrier, undefined);
    assert.equal(custTrack1.data.data.provider, undefined);
    assert.equal(custTrack1.data.data.lastRawStatus, undefined);
    assert.equal(custTrack1.data.data.reviewRequired, undefined);

    // 6. Velocity booking, unsupported label/pickup, and HMAC-SHA256 webhook
    const velBook = await http("POST", `/api/orders/${order2._id}/shipments/book`, {
        provider: "VELOCITY",
    }, adminToken, { "Idempotency-Key": randomUUID() });
    assert.equal(velBook.res.status, 201);
    assert.equal(velCreateCalls, 1);
    const opId2 = velBook.data.data.operationId;

    const velLabelUnsupported = await http("POST", `/api/orders/${order2._id}/shipments/${opId2}/label`, {}, adminToken);
    assert.equal(velLabelUnsupported.res.status, 409);
    assert.equal(velLabelUnsupported.data.code, "PROVIDER_CAPABILITY_UNSUPPORTED");

    const velPayload = JSON.stringify({
        event_id: "vel_evt_rto_1",
        event_timestamp: new Date().toISOString(),
        data: {
            shipment_id: "VEL_SHP_1",
            tracking_number: "AWB_VEL_1",
            status: "rto_in_transit",
        },
    });
    const velBadSig = await http("POST", "/api/webhooks/velocity", velPayload, null, {
        "x-velocity-signature": "0000",
    });
    assert.equal(velBadSig.res.status, 401);

    const velSig = createHmac("sha256", "vel_wh_secret_m7").update(velPayload).digest("hex");
    const velWh1 = await http("POST", "/api/webhooks/velocity", velPayload, null, {
        "x-velocity-signature": velSig,
    });
    assert.equal(velWh1.res.status, 200);
    // RTO cannot jump directly from PROCESSING without SHIPPED; send picked_up first then rto_in_transit
    const velShipPayload = JSON.stringify({
        event_id: "vel_evt_ship_1",
        data: { shipment_id: "VEL_SHP_1", status: "picked_up" },
    });
    assert.equal((await http("POST", "/api/webhooks/velocity", velShipPayload, null, {
        "x-velocity-signature": createHmac("sha256", "vel_wh_secret_m7").update(velShipPayload).digest("hex"),
    })).res.status, 200);

    const velRtoPayload = JSON.stringify({
        event_id: "vel_evt_rto_2",
        data: { shipment_id: "VEL_SHP_1", status: "rto_in_transit" },
    });
    assert.equal((await http("POST", "/api/webhooks/velocity", velRtoPayload, null, {
        "x-velocity-signature": createHmac("sha256", "vel_wh_secret_m7").update(velRtoPayload).digest("hex"),
    })).res.status, 200);

    const custTrack2 = await http("GET", `/api/orders/${order2._id}/tracking`, undefined, custA.token);
    assert.equal(custTrack2.data.data.status, "RETURN_TO_ORIGIN");

    // 7. Module 8 offline cancellation updates customer tracking to CANCELLED
    const cancelCase = await http("POST", `/api/orders/${order3._id}/cases`, {
        caseType: "CANCELLATION",
        reasonCode: "CUSTOMER_REQUEST",
        supportChannel: "WHATSAPP",
        itemOrderIds: [order3.items[0].itemOrderId],
    }, adminToken);
    assert.equal(cancelCase.res.status, 201);
    const caseId = cancelCase.data.data.caseId;
    assert.equal((await http("POST", `/api/orders/${order3._id}/cases/${caseId}/transition`, {
        nextStatus: "CANCEL_APPROVED",
    }, adminToken)).res.status, 200);

    const custTrack3 = await http("GET", `/api/orders/${order3._id}/tracking`, undefined, custA.token);
    assert.equal(custTrack3.data.data.status, "CANCELLED");
});
