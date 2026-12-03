require("dotenv").config({ quiet: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, randomBytes } = require("node:crypto");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");

test("Module 4: GET /api/orders/me, compatibility history, ownership, pagination, and customer-safe fields", async (t) => {
    const run = randomUUID().replaceAll("-", "");
    const database = `kb_verify_m4_${run}`;
    const prefix = `${database}:`;
    const trackedKeys = new Set();

    const envBackup = {
        NODE_ENV: process.env.NODE_ENV,
        OTP_DELIVERY_MODE: process.env.OTP_DELIVERY_MODE,
        JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET,
        REDIS_KEY_HMAC_SECRET: process.env.REDIS_KEY_HMAC_SECRET,
    };

    process.env.NODE_ENV = "development";
    process.env.OTP_DELIVERY_MODE = "console";
    process.env.JWT_ACCESS_SECRET = randomBytes(32).toString("hex");
    process.env.REDIS_KEY_HMAC_SECRET = randomBytes(32).toString("hex");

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
    const Order = require("../src/models/Order");
    await Promise.all([Customer.createIndexes(), Order.createIndexes()]);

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

    async function http(method, path, body, token) {
        const res = await fetch(`${base}${path}`, {
            method,
            headers: {
                ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const text = await res.text();
        let json;
        try { json = JSON.parse(text); } catch { json = text; }
        return { status: res.status, headers: res.headers, body: json };
    }

    async function signInOtp(phone) {
        assert.equal((await http("POST", "/api/auth/send-otp", { phone })).status, 200);
        const otp = logged.filter((line) => line.includes(phone.slice(-4))).at(-1)?.match(/otp=(\d{6})/)?.[1];
        assert.ok(otp);
        const res = await http("POST", "/api/auth/verify-otp", { phone, otp });
        assert.equal(res.status, 200);
        return { token: res.body.token, customer: res.body.customer };
    }

    const custA = await signInOtp("9876550001");
    const custB = await signInOtp("9876550002");
    await Customer.create({
        email: "admin-m4@verification.invalid",
        role: "ADMIN",
        accountStatus: "ACTIVE",
        passwordHash: await bcrypt.hash("Admin4!", 4),
    });
    const adminLogin = await http("POST", "/api/auth/login", { email: "admin-m4@verification.invalid", password: "Admin4!" });
    assert.equal(adminLogin.status, 200);
    const adminToken = adminLogin.body.token;

    // 1. Empty GET /api/orders/me and auth checks
    assert.equal((await http("GET", "/api/orders/me")).status, 401);
    assert.equal((await http("GET", "/api/orders/me", undefined, adminToken)).status, 403);
    const emptyMe = await http("GET", "/api/orders/me", undefined, custA.token);
    assert.equal(emptyMe.status, 200);
    assert.equal(emptyMe.headers.get("cache-control"), "private, no-store");
    assert.equal(emptyMe.body.total, 0);
    assert.deepEqual(emptyMe.body.orders, []);

    // 2. Invalid pagination values rejected
    for (const q of ["page=0", "page=-1", "page=abc", "limit=0", "limit=51", "limit=bad"]) {
        assert.equal((await http("GET", `/api/orders/me?${q}`, undefined, custA.token)).status, 400);
    }

    // 3. Seed 3 orders for custA (2 sharing identical createdAt for deterministic tie-breaker), 1 for custB, and 1 unlinked/ambiguous legacy order with custA's phone
    const sharedTs = new Date("2026-11-10T10:00:00.000Z");
    const makeOrder = (overrides) => ({
        orderNumber: overrides.orderNumber,
        idempotencyKey: randomUUID(),
        customerId: overrides.customerId,
        customerSnapshot: { firstName: "Ramesh", lastName: "Kumar", phoneNumber: "+919876550001", email: null },
        shippingAddress: { firstName: "Ramesh", lastName: "Kumar", phoneNumber: "+919876550001", addressLine1: "Mandi Road", city: "Karnal", state: "Haryana", country: "IN", pincode: "132001" },
        billingAddress: { firstName: "Ramesh", lastName: "Kumar", phoneNumber: "+919876550001", addressLine1: "Mandi Road", city: "Karnal", state: "Haryana", country: "IN", pincode: "132001" },
        items: [{
            itemOrderId: `${overrides.orderNumber}-001`,
            productId: String(new mongoose.Types.ObjectId()),
            categoryId: String(new mongoose.Types.ObjectId()),
            variantId: String(new mongoose.Types.ObjectId()),
            productCode: "P1",
            variantSku: "SKU1",
            productSnapshot: { title: "Seed Pack", variantLabel: "1 kg" },
            variantSnapshot: { label: "1 kg" },
            quantity: 1,
            listPrice: 200,
            discountAmount: 0,
            discountPercentage: 0,
            unitPrice: 200,
            taxAmount: 0,
            lineTotal: 200,
            itemStatus: "CONFIRMED",
            cancellation: { status: "NOT_REQUESTED", carrierVoidStatus: "NOT_REQUIRED" },
            return: { status: "NOT_REQUESTED", stockRestored: false },
        }],
        fulfillments: [{
            fulfillmentId: "FUL-1",
            itemOrderIds: [`${overrides.orderNumber}-001`],
            status: "DISPATCHED",
            shipments: [{
                shipmentId: "SHP-1",
                bookingReference: "SECRET-BOOK-REF",
                itemOrderIds: [`${overrides.orderNumber}-001`],
                status: "DISPATCHED",
                carrier: "Shiprocket",
                trackingNumber: "TRK-123",
                labelReference: "https://internal-label.invalid/1.pdf",
                labelCreatedAt: new Date(),
            }],
        }],
        financialSummary: {
            currency: "INR", grossMerchandiseValue: 200, discountTotal: 0, taxTotal: 0, deliveryCharges: 0, codCharges: 0,
            originalOrderTotal: 200, advanceAmountDue: 0, onlineAmountCaptured: 0, netOnlineAmountRetained: 0, codDue: 200, cancelledAmount: 0, currentOrderTotal: 200, refundedTotal: 0,
        },
        payment: {
            paymentType: "PREPAID",
            status: "captured",
            provider: "RAZORPAY",
            providerOrderId: `order_rzp_${overrides.orderNumber}`,
            transactions: [{ transactionId: "TX-1", type: "ADVANCE_CAPTURE", amount: 200, status: "captured", provider: "RAZORPAY", providerPaymentId: "pay_secret_1", providerEventId: "evt_secret_1", occurredAt: sharedTs }],
            refunds: [{ refundId: "RF-1", amount: 0, reason: "Test", status: "created", providerRefundId: "rfnd_secret_1", providerPaymentId: "pay_secret_1", providerEventId: "evt_rf_1" }],
        },
        overallStatus: "CONFIRMED",
        statusHistory: [
            { status: "CONFIRMED", itemOrderIds: [`${overrides.orderNumber}-001`], occurredAt: sharedTs, actor: "ADMIN", adminId: "admin-1", note: "Internal notes updated" },
        ],
        checkoutNote: "Internal checkout note",
        notes: "Private support note",
        placedAt: overrides.placedAt || sharedTs,
        stockReserved: false,
        inventoryReservationStatus: "confirmed",
        ...overrides,
    });

    const idLow = new mongoose.Types.ObjectId();
    const idHigh = new mongoose.Types.ObjectId();
    const ordOlder = await Order.create(makeOrder({ orderNumber: "ORD-M4-001", customerId: custA.customer._id, createdAt: new Date("2026-11-01T10:00:00.000Z") }));
    const ordTieLow = await Order.create(makeOrder({ _id: idLow, orderNumber: "ORD-M4-002", customerId: custA.customer._id, createdAt: sharedTs }));
    const ordTieHigh = await Order.create(makeOrder({ _id: idHigh, orderNumber: "ORD-M4-003", customerId: custA.customer._id, createdAt: sharedTs }));
    const ordB = await Order.create(makeOrder({ orderNumber: "ORD-M4-B01", customerId: custB.customer._id, createdAt: new Date("2026-11-12T10:00:00.000Z") }));
    const ordAmbiguous = await Order.create(makeOrder({ orderNumber: "ORD-M4-UNLINKED", customerId: "unlinked-legacy-id", createdAt: new Date("2026-11-15T10:00:00.000Z") }));

    // 4. Multi-page deterministic sorting (createdAt desc, _id desc) & out-of-range page
    const page1 = await http("GET", "/api/orders/me?page=1&limit=2", undefined, custA.token);
    assert.equal(page1.status, 200);
    assert.equal(page1.body.total, 3);
    assert.equal(page1.body.pages, 2);
    assert.deepEqual(page1.body.orders.map((o) => o._id), [String(ordTieHigh._id), String(ordTieLow._id)]);
    const page2 = await http("GET", "/api/orders/me?page=2&limit=2", undefined, custA.token);
    assert.deepEqual(page2.body.orders.map((o) => o._id), [String(ordOlder._id)]);
    const page3 = await http("GET", "/api/orders/me?page=3&limit=2", undefined, custA.token);
    assert.deepEqual(page3.body.orders, []);

    // Ambiguous / unlinked order with matching phone is NOT exposed to custA
    const allA = await http("GET", "/api/orders/me?limit=50", undefined, custA.token);
    assert.equal(allA.body.orders.some((o) => o.orderNumber === "ORD-M4-UNLINKED"), false);

    // 5. Compatibility route GET /api/orders/customer/:emailOrPhone preserved & isolated
    const compat = await http("GET", `/api/orders/customer/${encodeURIComponent("9876550001")}?page=1&limit=2`, undefined, custA.token);
    assert.equal(compat.status, 200);
    assert.deepEqual(compat.body.orders.map((o) => o._id), [String(ordTieHigh._id), String(ordTieLow._id)]);
    assert.equal((await http("GET", `/api/orders/customer/${encodeURIComponent("9876550002")}`, undefined, custA.token)).status, 403);

    // 6. Two-customer detail isolation (by _id and by orderNumber) & Admin access
    assert.equal((await http("GET", `/api/orders/${ordB._id}`, undefined, custA.token)).status, 403);
    assert.equal((await http("GET", `/api/orders/${ordB.orderNumber}`, undefined, custA.token)).status, 403);
    assert.equal((await http("GET", `/api/orders/${ordAmbiguous._id}`, undefined, custA.token)).status, 403);
    assert.equal((await http("GET", `/api/orders/${ordB._id}`, undefined, adminToken)).status, 200);
    assert.equal((await http("GET", "/api/orders", undefined, custA.token)).status, 403);

    // 7. Customer-safe response strips internal operational fields while Admin retains them
    const detailA = await http("GET", `/api/orders/${ordTieHigh._id}`, undefined, custA.token);
    assert.equal(detailA.status, 200);
    const view = detailA.body.data;
    assert.equal(view.notes, undefined);
    assert.equal(view.checkoutNote, undefined);
    assert.equal(view.idempotencyKey, undefined);
    assert.equal(view.inventoryReservationStatus, undefined);
    assert.equal(view.stockReserved, undefined);
    assert.equal(view.payment.providerOrderId, undefined);
    assert.equal(view.payment.transactions[0].providerPaymentId, undefined);
    assert.equal(view.payment.transactions[0].providerEventId, undefined);
    assert.equal(view.payment.refunds[0].providerRefundId, undefined);
    assert.equal(view.statusHistory[0].adminId, undefined);
    assert.equal(view.statusHistory[0].actor, undefined);
    assert.equal(view.statusHistory[0].note, undefined);
    assert.equal(view.items[0].cancellation.carrierVoidStatus, undefined);
    assert.equal(view.items[0].return.stockRestored, undefined);
    assert.equal(view.fulfillments[0].shipments[0].labelReference, undefined);
    assert.equal(view.fulfillments[0].shipments[0].bookingReference, undefined);
    assert.equal(view.fulfillments[0].shipments[0].trackingNumber, "TRK-123");

    const adminDetail = await http("GET", `/api/orders/${ordTieHigh._id}`, undefined, adminToken);
    assert.equal(adminDetail.body.data.notes, "Private support note");
    assert.equal(adminDetail.body.data.payment.providerOrderId, "order_rzp_ORD-M4-003");

    // 8. Address book edits do not mutate historical order shippingAddress snapshot
    await Customer.updateOne({ _id: new mongoose.Types.ObjectId(custA.customer._id) }, {
        $set: { addresses: [{ firstName: "Changed", phoneNumber: "+919876550001", addressLine1: "New Road", city: "Panipat", state: "Haryana", country: "IN", pincode: "132103", isDefault: true }] },
    });
    const afterAddressEdit = await http("GET", `/api/orders/${ordTieHigh._id}`, undefined, custA.token);
    assert.equal(afterAddressEdit.body.data.shippingAddress.city, "Karnal");
});
