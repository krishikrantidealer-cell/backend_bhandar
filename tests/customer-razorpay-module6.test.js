require("dotenv").config({ quiet: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, randomBytes, createHmac } = require("node:crypto");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");

test("Module 6: Razorpay payments, attempts, verification, webhooks, refunds, and late-capture reconciliation", async (t) => {
    const run = randomUUID().replaceAll("-", "");
    const database = `kb_verify_m6_${run}`;
    const prefix = `${database}:`;
    const trackedKeys = new Set();

    const envBackup = {
        NODE_ENV: process.env.NODE_ENV,
        OTP_DELIVERY_MODE: process.env.OTP_DELIVERY_MODE,
        JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET,
        REDIS_KEY_HMAC_SECRET: process.env.REDIS_KEY_HMAC_SECRET,
        RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID,
        RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET,
        RAZORPAY_WEBHOOK_SECRET: process.env.RAZORPAY_WEBHOOK_SECRET,
    };

    process.env.NODE_ENV = "development";
    process.env.OTP_DELIVERY_MODE = "console";
    process.env.JWT_ACCESS_SECRET = randomBytes(32).toString("hex");
    process.env.REDIS_KEY_HMAC_SECRET = randomBytes(32).toString("hex");
    delete process.env.RAZORPAY_KEY_ID;
    delete process.env.RAZORPAY_KEY_SECRET;
    delete process.env.RAZORPAY_WEBHOOK_SECRET;

    await mongoose.connect(process.env.MONGODB_URI || process.env.MONGO_URI, { dbName: database, serverSelectionTimeoutMS: 15000 });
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

    const app = require("../src/app");
    const Customer = require("../src/models/Customer");
    const Category = require("../src/models/Category");
    const Product = require("../src/models/Product");
    const Cart = require("../src/models/Cart");
    const Order = require("../src/models/Order");
    const PaymentAttempt = require("../src/models/PaymentAttempt");
    const PaymentWebhookEvent = require("../src/models/PaymentWebhookEvent");
    const razorpayClient = require("../src/services/razorpayClient");
    const { getRazorpayConfig, getRazorpayStatus } = require("../src/config/runtimeConfig");
    const {
        reconcilePendingRazorpayRefunds,
        releaseExpiredRazorpayReservations,
    } = require("../src/controllers/orderController");

    await Promise.all([
        Customer.createIndexes(),
        Category.createIndexes(),
        Product.createIndexes(),
        Cart.createIndexes(),
        Order.createIndexes(),
        PaymentAttempt.createIndexes(),
        PaymentWebhookEvent.createIndexes(),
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
        razorpayClient.resetRazorpayTransport();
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

    function jsonResponse(body, status = 200) {
        return new Response(JSON.stringify(body), {
            status,
            headers: { "Content-Type": "application/json" },
        });
    }

    async function http(method, path, body, token, headers = {}) {
        const res = await fetch(`${base}${path}`, {
            method,
            headers: {
                ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
                ...headers,
            },
            body: body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
        });
        const text = await res.text();
        let data;
        try { data = JSON.parse(text); } catch { data = text; }
        return { res, data };
    }

    async function loginCustomer(phone) {
        const send = await http("POST", "/api/auth/send-otp", { phone });
        assert.equal(send.res.status, 200);
        const line = logged.filter((entry) => entry.includes(phone.slice(-4))).at(-1);
        const otp = line?.match(/otp=(\d{6})/i)?.[1];
        assert.ok(otp);
        const verify = await http("POST", "/api/auth/verify-otp", { phone, otp });
        assert.equal(verify.res.status, 200);
        return { token: verify.data.token || verify.data.accessToken, customerId: verify.data.customer.id || verify.data.customer._id };
    }

    const adminEmail = `admin-m6-${run}@krishibhandar.test`;
    const adminPassword = `AdminPass!${run.slice(0, 8)}`;
    await Customer.create({
        phoneNumber: "+919000000699",
        email: adminEmail,
        passwordHash: await bcrypt.hash(adminPassword, 10),
        role: "ADMIN",
        accountStatus: "ACTIVE",
        firstName: "Admin",
        lastName: "M6",
    });
    const adminLogin = await http("POST", "/api/auth/login", { email: adminEmail, password: adminPassword });
    assert.equal(adminLogin.res.status, 200);
    const adminToken = adminLogin.data.token || adminLogin.data.accessToken;

    const validAddress = {
        firstName: "Asha",
        lastName: "Patel",
        phoneNumber: "+919876560001",
        addressLine1: "14 Mandi Road",
        city: "Indore",
        state: "Madhya Pradesh",
        country: "IN",
        pincode: "452001",
        isDefault: true,
    };

    const custA = await loginCustomer("+919876560001");
    await Customer.updateOne(
        { phoneNumber: "+919876560001" },
        { $set: { firstName: "Asha", lastName: "Patel", addresses: [validAddress], isProfileComplete: true } }
    );
    const custB = await loginCustomer("+919876560002");
    await Customer.updateOne(
        { phoneNumber: "+919876560002" },
        { $set: { firstName: "Ravi", lastName: "Verma", addresses: [{ ...validAddress, firstName: "Ravi", phoneNumber: "+919876560002" }], isProfileComplete: true } }
    );

    const category = await Category.create({ name: "Seeds", slug: `seeds-m6-${run}`, subCategories: [] });
    const product = await Product.create({
        title: "Hybrid Seed M6",
        slug: `hybrid-seed-m6-${run}`,
        categoryId: category._id,
        hsnCode: "1209",
        status: "ACTIVE",
        isDeleted: false,
        variants: [{
            sku: `SKU-M6-${run.slice(0, 6)}`,
            label: "500 g",
            packSize: 500,
            packSizeUnit: "g",
            packQuantity: 1,
            productWeight: 500,
            printedMrp: 500,
            displayRate: 400,
            pricePerBaseUnit: 0.8,
            gstPercentage: 5,
            stock: 10,
            isActive: true,
            isDefault: true,
            paymentMethod: "BOTH",
            isPrepaidAllowed: true,
            isPartialPaymentAllowed: true,
            minimumPartialPaymentPercentage: 25,
        }],
    });
    const variant = product.variants[0];

    // 1. Missing/invalid Razorpay config & safe readiness
    assert.deepEqual(getRazorpayStatus({}), {
        configured: false,
        webhookConfigured: false,
        missingFields: ["RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET"],
    });
    assert.throws(() => getRazorpayConfig({ RAZORPAY_API_URL: "http://insecure.example" }), /HTTPS/);

    const readyUnconf = await http("GET", "/health/ready");
    assert.equal(readyUnconf.data.razorpay.configured, false);
    assert.equal(readyUnconf.data.razorpay.webhookConfigured, false);

    const unconfInit = await http("POST", "/api/orders/razorpay", {
        paymentType: "PREPAID",
        items: [{ productId: String(product._id), variantId: String(variant._id), quantity: 1 }],
        shippingAddress: validAddress,
    }, custA.token, { "Idempotency-Key": randomUUID() });
    assert.equal(unconfInit.res.status, 503);

    const unconfWebhook = await http("POST", "/api/webhooks/razorpay", { event: "payment.captured", payload: {} });
    assert.equal(unconfWebhook.res.status, 503);

    // Configure test keys & mock Razorpay transport
    const KEY_ID = "rzp_test_module6key";
    const KEY_SECRET = "rzp_test_secret_module6_32bytes!";
    const WEBHOOK_SECRET = "whsec_test_module6_32bytes_secret";
    process.env.RAZORPAY_KEY_ID = KEY_ID;
    process.env.RAZORPAY_KEY_SECRET = KEY_SECRET;
    process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_SECRET;

    const rzpState = {
        orders: new Map(),
        payments: new Map(),
        refunds: new Map(),
        failRefundTimeout: false,
        overridePaymentMismatch: null,
        createOrderCalls: 0,
        createRefundCalls: 0,
        fetchRefundCalls: 0,
        fetchPaymentRefundsCalls: 0,
    };

    razorpayClient.setRazorpayTransport(async (url, options = {}) => {
        const parsed = new URL(url);
        const path = parsed.pathname.replace(/^\/v1/, "");
        const method = (options.method || "GET").toUpperCase();

        if (method === "GET" && path === "/orders") {
            const receipt = parsed.searchParams.get("receipt");
            const items = [...rzpState.orders.values()].filter((o) => o.receipt === receipt);
            return jsonResponse({ entity: "collection", count: items.length, items });
        }
        if (method === "POST" && path === "/orders") {
            rzpState.createOrderCalls += 1;
            const body = JSON.parse(options.body);
            const id = `order_M6${String(rzpState.createOrderCalls).padStart(6, "0")}`;
            const orderObj = { id, entity: "order", amount: body.amount, currency: body.currency, receipt: body.receipt, status: "created" };
            rzpState.orders.set(id, orderObj);
            return jsonResponse(orderObj, 200);
        }
        if (method === "GET" && path.startsWith("/payments/") && path.endsWith("/refunds")) {
            rzpState.fetchPaymentRefundsCalls += 1;
            const paymentId = path.split("/")[2];
            const items = [...rzpState.refunds.values()].filter((r) => r.payment_id === paymentId);
            return jsonResponse({ entity: "collection", count: items.length, items });
        }
        if (method === "GET" && /^\/payments\/[^/]+\/refunds\/[^/]+$/.test(path)) {
            rzpState.fetchRefundCalls += 1;
            const refundId = path.split("/")[4];
            const rfnd = rzpState.refunds.get(refundId);
            return rfnd ? jsonResponse(rfnd, 200) : jsonResponse({ error: { description: "Not found" } }, 404);
        }
        if (method === "POST" && /^\/payments\/[^/]+\/refund$/.test(path)) {
            if (rzpState.failRefundTimeout) {
                throw new Error("Simulated provider timeout");
            }
            rzpState.createRefundCalls += 1;
            const paymentId = path.split("/")[2];
            const body = JSON.parse(options.body);
            const existing = [...rzpState.refunds.values()].find((r) => r.payment_id === paymentId && r.receipt === body.receipt);
            if (existing) return jsonResponse(existing, 200);
            const id = `rfnd_M6${String(rzpState.createRefundCalls).padStart(6, "0")}`;
            const rfnd = {
                id,
                entity: "refund",
                payment_id: paymentId,
                amount: body.amount,
                currency: "INR",
                receipt: body.receipt,
                status: "processed",
            };
            rzpState.refunds.set(id, rfnd);
            const pay = rzpState.payments.get(paymentId);
            if (pay) {
                pay.amount_refunded += body.amount;
                if (pay.amount_refunded >= pay.amount) pay.status = "refunded";
            }
            return jsonResponse(rfnd, 200);
        }
        if (method === "GET" && path.startsWith("/payments/")) {
            const paymentId = path.split("/")[2];
            if (rzpState.overridePaymentMismatch) return jsonResponse(rzpState.overridePaymentMismatch, 200);
            const pay = rzpState.payments.get(paymentId);
            return pay ? jsonResponse(pay, 200) : jsonResponse({ error: { description: "Not found" } }, 404);
        }
        return jsonResponse({ error: "Unhandled mock route" }, 404);
    });

    function signCheckout(orderId, paymentId, secret = KEY_SECRET) {
        return createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");
    }

    function signWebhook(rawJson, secret = WEBHOOK_SECRET) {
        return createHmac("sha256", secret).update(rawJson).digest("hex");
    }

    // 2. Order creation amount/currency, PaymentAttempt persistence, replay & conflict
    const idem1 = randomUUID();
    const initRes = await http("POST", "/api/orders/razorpay", {
        paymentType: "PREPAID",
        items: [{ productId: String(product._id), variantId: String(variant._id), quantity: 2 }],
        shippingAddress: validAddress,
    }, custA.token, { "Idempotency-Key": idem1 });
    assert.equal(initRes.res.status, 200);
    assert.equal(initRes.data.amount, 80000);
    assert.equal(initRes.data.currency, "INR");
    assert.equal(initRes.data.operation.replayed, false);
    const rzpOrderId1 = initRes.data.razorpayOrderId;

    const attempt1 = await PaymentAttempt.findOne({ customerId: custA.customerId, idempotencyKey: idem1 }).lean();
    assert.ok(attempt1);
    assert.equal(attempt1.providerOrderId, rzpOrderId1);
    assert.equal(attempt1.amountPaise, 80000);
    assert.equal(attempt1.status, "provider_order_created");

    const replayInit = await http("POST", "/api/orders/razorpay", {
        paymentType: "PREPAID",
        items: [{ productId: String(product._id), variantId: String(variant._id), quantity: 2 }],
        shippingAddress: validAddress,
    }, custA.token, { "Idempotency-Key": idem1 });
    assert.equal(replayInit.res.status, 200);
    assert.equal(replayInit.data.razorpayOrderId, rzpOrderId1);
    assert.equal(replayInit.data.operation.replayed, true);
    assert.equal(rzpState.createOrderCalls, 1);

    const conflictInit = await http("POST", "/api/orders/razorpay", {
        paymentType: "PREPAID",
        items: [{ productId: String(product._id), variantId: String(variant._id), quantity: 1 }],
        shippingAddress: validAddress,
    }, custA.token, { "Idempotency-Key": idem1 });
    assert.equal(conflictInit.res.status, 409);
    assert.equal(conflictInit.data.code, "IDEMPOTENCY_KEY_REUSED");

    // 3. Ownership & signature/provider mismatch checks
    const payId1 = "pay_M6000001";
    rzpState.payments.set(payId1, {
        id: payId1,
        entity: "payment",
        order_id: rzpOrderId1,
        amount: 80000,
        currency: "INR",
        status: "captured",
        captured: true,
        amount_refunded: 0,
    });

    const crossCustConfirm = await http("POST", "/api/orders", {
        razorpayOrderId: rzpOrderId1,
        razorpayPaymentId: payId1,
        razorpaySignature: signCheckout(rzpOrderId1, payId1),
    }, custB.token);
    assert.equal(crossCustConfirm.res.status, 403);

    const badSigConfirm = await http("POST", "/api/orders", {
        razorpayOrderId: rzpOrderId1,
        razorpayPaymentId: payId1,
        razorpaySignature: "0".repeat(64),
    }, custA.token);
    assert.equal(badSigConfirm.res.status, 400);

    rzpState.overridePaymentMismatch = {
        id: payId1,
        entity: "payment",
        order_id: rzpOrderId1,
        amount: 79900,
        currency: "INR",
        status: "captured",
        captured: true,
        amount_refunded: 0,
    };
    const mismatchConfirm = await http("POST", "/api/orders", {
        razorpayOrderId: rzpOrderId1,
        razorpayPaymentId: payId1,
        razorpaySignature: signCheckout(rzpOrderId1, payId1),
    }, custA.token);
    assert.equal(mismatchConfirm.res.status, 409);
    rzpState.overridePaymentMismatch = null;

    // 4. Repeated & concurrent valid verification (idempotent, customer-safe view)
    const [conf1, conf2] = await Promise.all([
        http("POST", "/api/orders", {
            razorpayOrderId: rzpOrderId1,
            razorpayPaymentId: payId1,
            razorpaySignature: signCheckout(rzpOrderId1, payId1),
        }, custA.token),
        http("POST", "/api/orders", {
            razorpayOrderId: rzpOrderId1,
            razorpayPaymentId: payId1,
            razorpaySignature: signCheckout(rzpOrderId1, payId1),
        }, custA.token),
    ]);
    assert.equal(conf1.res.status, 201);
    assert.equal(conf2.res.status, 201);
    assert.equal(conf1.data.order.payment.status, "captured");
    assert.equal(conf1.data.order.payment.providerOrderId, undefined);
    const attemptAfterCapture = await PaymentAttempt.findOne({ orderNumber: conf1.data.orderNumber }).lean();
    assert.equal(attemptAfterCapture.status, "captured");
    assert.equal(attemptAfterCapture.providerPaymentId, payId1);

    // 5. Webhook raw-body signature, duplicate event dedup, out-of-order, unknown, and durable failure
    const badWh = await http("POST", "/api/webhooks/razorpay", JSON.stringify({ event: "payment.captured", payload: {} }), null, {
        "x-razorpay-signature": "f".repeat(64),
        "x-razorpay-event-id": "evt_bad_sig",
    });
    assert.equal(badWh.res.status, 400);

    const unknownRaw = JSON.stringify({ event: "virtual_account.credited", payload: {} });
    const unknownWh = await http("POST", "/api/webhooks/razorpay", unknownRaw, null, {
        "x-razorpay-signature": signWebhook(unknownRaw),
        "x-razorpay-event-id": "evt_unknown_1",
    });
    assert.equal(unknownWh.res.status, 200);
    assert.equal(unknownWh.data.ignored, true);

    // Durable failure when reservation does not exist yet -> 503, recorded as failed, then retry succeeds
    const unlinkedRaw = JSON.stringify({
        event: "payment.captured",
        payload: { payment: { entity: { id: payId1, order_id: "order_MISSING999" } } },
    });
    const unlinkedWh = await http("POST", "/api/webhooks/razorpay", unlinkedRaw, null, {
        "x-razorpay-signature": signWebhook(unlinkedRaw),
        "x-razorpay-event-id": "evt_unlinked_1",
    });
    assert.equal(unlinkedWh.res.status, 503);
    const failedWhDoc = await PaymentWebhookEvent.findOne({ eventId: "evt_unlinked_1" }).lean();
    assert.equal(failedWhDoc.status, "failed");

    // Out-of-order stale failed event on already-captured order does not regress state, and duplicate eventId is deduplicated
    const staleFailRaw = JSON.stringify({
        event: "payment.failed",
        payload: { payment: { entity: { id: payId1, order_id: rzpOrderId1 } } },
    });
    const whFirst = await http("POST", "/api/webhooks/razorpay", staleFailRaw, null, {
        "x-razorpay-signature": signWebhook(staleFailRaw),
        "x-razorpay-event-id": "evt_cap_dedup_1",
    });
    assert.equal(whFirst.res.status, 200);
    const whDup = await http("POST", "/api/webhooks/razorpay", staleFailRaw, null, {
        "x-razorpay-signature": signWebhook(staleFailRaw),
        "x-razorpay-event-id": "evt_cap_dedup_1",
    });
    assert.equal(whDup.res.status, 200);
    assert.equal(whDup.data.duplicate, true);

    // A process crash can leave an event claimed as processing. A provider retry
    // after the bounded lease must reclaim it instead of returning 503 forever.
    const stuckEventId = "evt_crash_recovery_1";
    await PaymentWebhookEvent.create({
        provider: "RAZORPAY",
        eventId: stuckEventId,
        event: "payment.failed",
        status: "processing",
        processingStartedAt: new Date(Date.now() - 6 * 60 * 1000),
        attempts: 1,
    });
    const stuckRaw = JSON.stringify({
        event: "payment.failed",
        payload: { payment: { entity: { id: payId1, order_id: rzpOrderId1 } } },
    });
    const recoveredWebhook = await http("POST", "/api/webhooks/razorpay", stuckRaw, null, {
        "x-razorpay-signature": signWebhook(stuckRaw),
        "x-razorpay-event-id": stuckEventId,
    });
    assert.equal(recoveredWebhook.res.status, 200);
    const recoveredWebhookDoc = await PaymentWebhookEvent.findOne({ eventId: stuckEventId }).lean();
    assert.equal(recoveredWebhookDoc.status, "processed");
    assert.equal(recoveredWebhookDoc.attempts, 2);

    // 6. Admin-only refunds, scheduled reconciliation after timeout, and duplicate/excessive guards
    const orderDoc1 = await Order.findOne({ orderNumber: conf1.data.orderNumber }).lean();
    const itemOrderId = orderDoc1.items[0].itemOrderId;

    const custRefundDenied = await http("POST", `/api/orders/${orderDoc1._id}/refunds`, { itemOrderIds: [itemOrderId] }, custA.token);
    assert.equal(custRefundDenied.res.status, 403);

    // Razorpay refund webhooks are reconciliation hints only: no refund lookups or balance mutation.
    const capturedPaymentId = orderDoc1.payment.transactions.find(tx => tx.type === "ADVANCE_CAPTURE").providerPaymentId;
    const dashboardRefundRaw = JSON.stringify({ event: "refund.processed", payload: { refund: { entity: { id: "rfnd_M6EXTERNAL", payment_id: capturedPaymentId, amount: 1000, currency: "INR" } } } });
    const dashboardRefund = await http("POST", "/api/webhooks/razorpay", dashboardRefundRaw, null, {
        "x-razorpay-signature": signWebhook(dashboardRefundRaw),
        "x-razorpay-event-id": "evt_external_refund_hint",
    });
    assert.equal(dashboardRefund.res.status, 200);
    const dashboardHeldOrder = await Order.findById(orderDoc1._id).lean();
    assert.equal(dashboardHeldOrder.overallStatus, "HOLD");
    assert.equal(dashboardHeldOrder.payment.providerRefundObservedPaise, 1000);
    assert.equal(dashboardHeldOrder.payment.providerRefundObservations[0].providerRefundId, "rfnd_M6EXTERNAL");
    assert.equal(rzpState.createRefundCalls, 0);
    assert.equal(rzpState.fetchRefundCalls, 0);
    assert.equal(rzpState.fetchPaymentRefundsCalls, 0);

    // Legacy mutation routes are closed so they cannot bypass offline case approvals.
    const cancelRes = await http("POST", `/api/orders/${orderDoc1._id}/cancel`, { itemOrderIds: [itemOrderId], reason: "Customer requested" }, adminToken);
    assert.equal(cancelRes.res.status, 410);
    const legacyRefund = await http("POST", `/api/orders/${orderDoc1._id}/refunds`, { itemOrderIds: [itemOrderId] }, adminToken);
    assert.equal(legacyRefund.res.status, 410);

    // Module 8 policy: manual transfers are tested by its dedicated case workflow test.
    const ManualRefundLedger = require("../src/models/ManualRefundLedger");
    await reconcilePendingRazorpayRefunds();
    assert.equal(rzpState.createRefundCalls, 0);
    assert.equal(rzpState.createRefundCalls, 0);
    assert.equal(rzpState.fetchRefundCalls, 0);
    assert.equal(rzpState.fetchPaymentRefundsCalls, 0);

    // 7. Late capture after reservation release -> HOLD + LATE_PAYMENT manual refund ledger
    const idemLate = randomUUID();
    const lateInit = await http("POST", "/api/orders/razorpay", {
        paymentType: "PREPAID",
        items: [{ productId: String(product._id), variantId: String(variant._id), quantity: 1 }],
        shippingAddress: validAddress,
    }, custB.token, { "Idempotency-Key": idemLate });
    assert.equal(lateInit.res.status, 200);
    const lateRzpOrderId = lateInit.data.razorpayOrderId;

    await Order.updateOne(
        { "payment.providerOrderId": lateRzpOrderId },
        { $set: { inventoryReservationExpiresAt: new Date(Date.now() - 60000) } }
    );
    const releasedCount = await releaseExpiredRazorpayReservations();
    assert.equal(releasedCount, 1);

    const latePayId = "pay_M6LATE01";
    rzpState.payments.set(latePayId, {
        id: latePayId,
        entity: "payment",
        order_id: lateRzpOrderId,
        amount: 40000,
        currency: "INR",
        status: "captured",
        captured: true,
        amount_refunded: 0,
    });
    const lateWhRaw = JSON.stringify({
        event: "payment.captured",
        payload: { payment: { entity: { id: latePayId, order_id: lateRzpOrderId } } },
    });
    const lateWh = await http("POST", "/api/webhooks/razorpay", lateWhRaw, null, {
        "x-razorpay-signature": signWebhook(lateWhRaw),
        "x-razorpay-event-id": "evt_late_capture_1",
    });
    assert.equal(lateWh.res.status, 200);

    const lateOrder = await Order.findOne({ "payment.providerOrderId": lateRzpOrderId }).lean();
    assert.equal(lateOrder.inventoryReservationStatus, "released");
    assert.equal(lateOrder.overallStatus, "HOLD");
    assert.equal(lateOrder.payment.refunds[0].reason, "LATE_PAYMENT");
    assert.equal(lateOrder.payment.refunds[0].method, "MANUAL_BANK_TRANSFER");
    const lateLedger = await ManualRefundLedger.findOne({ orderId: lateOrder._id }).lean();
    assert.ok(lateLedger);
    assert.equal(lateLedger.reasonCode, "LATE_PAYMENT");
    assert.equal(lateLedger.status, "APPROVED");

    await reconcilePendingRazorpayRefunds();
    assert.equal(rzpState.createRefundCalls, 0);

    // Authenticated payment data reporting an exceptional external refund is
    // retained for Admin reconciliation and excluded from refundable funds.
    const observedInit = await http("POST", "/api/orders/razorpay", {
        paymentType: "PREPAID",
        items: [{ productId: String(product._id), variantId: String(variant._id), quantity: 1 }],
        shippingAddress: validAddress,
    }, custB.token, { "Idempotency-Key": randomUUID() });
    assert.equal(observedInit.res.status, 200);
    const observedPaymentId = "pay_M6OBSERVED01";
    rzpState.payments.set(observedPaymentId, {
        id: observedPaymentId, entity: "payment", order_id: observedInit.data.razorpayOrderId,
        amount: observedInit.data.amount, currency: "INR", status: "captured", captured: true, amount_refunded: 500,
    });
    const observedRaw = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: {
        id: observedPaymentId, order_id: observedInit.data.razorpayOrderId,
    } } } });
    const observedWebhook = await http("POST", "/api/webhooks/razorpay", observedRaw, null, {
        "x-razorpay-signature": signWebhook(observedRaw),
        "x-razorpay-event-id": "evt_observed_external_refund",
    });
    assert.equal(observedWebhook.res.status, 200);
    const observedOrder = await Order.findOne({ "payment.providerOrderId": observedInit.data.razorpayOrderId }).lean();
    assert.equal(observedOrder.overallStatus, "HOLD");
    assert.equal(observedOrder.payment.providerRefundObservedPaise, 500);
    const reconciliation = await http("GET", `/api/orders/${observedOrder._id}/cases`, undefined, adminToken);
    assert.equal(reconciliation.data.data.reconciliation.providerRefundObservedPaise, 500);
    assert.equal(reconciliation.data.data.reconciliation.onlineCapturedPaise, observedInit.data.amount - 500);
    const customerObserved = await http("GET", `/api/orders/${observedOrder._id}`, undefined, custB.token);
    assert.equal(customerObserved.data.data.payment.providerRefundObservedPaise, undefined);
    assert.equal(rzpState.createRefundCalls, 0);
    assert.equal(rzpState.fetchRefundCalls, 0);
    assert.equal(rzpState.fetchPaymentRefundsCalls, 0);
});
