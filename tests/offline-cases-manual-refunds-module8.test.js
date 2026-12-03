require("dotenv").config({ quiet: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, randomBytes, createHmac } = require("node:crypto");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");

test("Module 8: Offline cancellation, returns, KYC checklist, offline collections, manual refunds, and customer redaction", async (t) => {
    const run = randomUUID().replaceAll("-", "");
    const database = `kb_verify_m8_${run}`;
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
    process.env.RAZORPAY_KEY_ID = "rzp_test_m8key";
    process.env.RAZORPAY_KEY_SECRET = "rzp_test_m8secret_32bytes_padding!";
    process.env.RAZORPAY_WEBHOOK_SECRET = "rzp_whsec_m8_32bytes_padding_key!";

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

    const razorpayClient = require("../src/services/razorpayClient");
    let createRefundCalls = 0;
    let fetchRefundCalls = 0;
    let rzpOrderSeq = 0;
    const rzpOrders = new Map();
    const rzpPayments = new Map();

    function jsonResponse(body, status = 200) {
        return new Response(JSON.stringify(body), {
            status,
            headers: { "Content-Type": "application/json" },
        });
    }

    razorpayClient.setRazorpayTransport(async (url, options = {}) => {
        const parsed = new URL(url);
        const path = parsed.pathname.replace(/^\/v1/, "");
        const method = String(options.method || "GET").toUpperCase();
        if (path.includes("/refund") && method === "POST") {
            createRefundCalls += 1;
            throw new Error("Razorpay refund API must never be called");
        }
        if (path.includes("/refunds")) {
            fetchRefundCalls += 1;
            return jsonResponse({ entity: "collection", count: 0, items: [] });
        }
        if (method === "GET" && path === "/orders") {
            const receipt = parsed.searchParams.get("receipt");
            const items = [...rzpOrders.values()].filter((o) => o.receipt === receipt);
            return jsonResponse({ entity: "collection", count: items.length, items });
        }
        if (method === "POST" && path === "/orders") {
            const payload = JSON.parse(options.body || "{}");
            rzpOrderSeq += 1;
            const id = `order_M8${String(rzpOrderSeq).padStart(6, "0")}`;
            const orderObj = { id, entity: "order", amount: payload.amount, currency: "INR", receipt: payload.receipt, status: "created" };
            rzpOrders.set(id, orderObj);
            return jsonResponse(orderObj);
        }
        if (method === "GET" && path.startsWith("/payments/")) {
            const payId = path.split("/")[2];
            const paymentObj = rzpPayments.get(payId);
            if (!paymentObj) return jsonResponse({ error: { description: "Not found" } }, 404);
            return jsonResponse(paymentObj);
        }
        return jsonResponse({ error: { description: "Unexpected mock route" } }, 404);
    });

    const app = require("../src/app");
    const Customer = require("../src/models/Customer");
    const Category = require("../src/models/Category");
    const Product = require("../src/models/Product");
    const Order = require("../src/models/Order");
    const OfflineCase = require("../src/models/OfflineCase");

    await Promise.all([
        Customer.createIndexes(),
        Category.createIndexes(),
        Product.createIndexes(),
        Order.createIndexes(),
        OfflineCase.createIndexes(),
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

    const http = async (method, path, body, token, headers = {}) => {
        const res = await fetch(base + path, {
            method,
            headers: {
                ...(body !== undefined ? { "content-type": "application/json" } : {}),
                ...(token ? { authorization: `Bearer ${token}` } : {}),
                ...headers,
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        return { res, data: text ? JSON.parse(text) : {} };
    };

    async function loginCustomer(phone) {
        const send = await http("POST", "/api/auth/send-otp", { phone });
        assert.equal(send.res.status, 200);
        const line = logged.filter((entry) => /otp=\d{6}/i.test(entry) && entry.includes(phone.slice(-4))).at(-1);
        const otp = line?.match(/otp=(\d{6})/i)?.[1];
        assert.ok(otp, `Expected OTP in logs for ${phone}`);
        const verify = await http("POST", "/api/auth/verify-otp", { phone, otp });
        assert.equal(verify.res.status, 200, `verify-otp failed: ${JSON.stringify(verify.data)}`);
        return {
            token: verify.data.token || verify.data.accessToken,
            customerId: verify.data.customer.id || verify.data.customer._id,
        };
    }

    const adminEmail = `admin-m8-${run}@krishibhandar.test`;
    const adminPassword = `AdminPass!${run.slice(0, 8)}`;
    await Customer.create({
        phoneNumber: "+919000000899",
        email: adminEmail,
        passwordHash: await bcrypt.hash(adminPassword, 10),
        role: "ADMIN",
        accountStatus: "ACTIVE",
        firstName: "Admin",
        lastName: "M8",
    });
    const adminLogin = await http("POST", "/api/auth/login", { email: adminEmail, password: adminPassword });
    assert.equal(adminLogin.res.status, 200);
    const adminToken = adminLogin.data.token || adminLogin.data.accessToken;

    const validAddress = {
        firstName: "Asha",
        lastName: "Patel",
        phoneNumber: "+919876580001",
        addressLine1: "14 Mandi Road",
        city: "Indore",
        state: "Madhya Pradesh",
        country: "IN",
        pincode: "452001",
        isDefault: true,
    };
    const cust = await loginCustomer("+919876580001");
    await Customer.updateOne(
        { phoneNumber: "+919876580001" },
        { $set: { firstName: "Asha", lastName: "Patel", addresses: [validAddress], isProfileComplete: true } }
    );

    const equipCat = await Category.create({ name: "Sprayers", slug: `sprayers-m8-${run}`, subCategories: [] });
    const seedCat = await Category.create({ name: "Seeds", slug: `seeds-m8-${run}`, subCategories: [] });

    const equipProd = await Product.create({
        title: "Knapsack Sprayer M8",
        slug: `sprayer-m8-${run}`,
        categoryId: equipCat._id,
        hsnCode: "8424",
        status: "ACTIVE",
        isDeleted: false,
        variants: [{
            sku: `SPR-M8-${run.slice(0, 6)}`,
            label: "16 L",
            packSize: 16,
            packSizeUnit: "l",
            packQuantity: 1,
            productWeight: 3500,
            printedMrp: 1200,
            displayRate: 1000,
            pricePerBaseUnit: 62.5,
            gstPercentage: 18,
            stock: 10,
            isActive: true,
            isDefault: true,
            paymentMethod: "BOTH",
            isPrepaidAllowed: true,
            isPartialPaymentAllowed: true,
            minimumPartialPaymentPercentage: 30,
            freeShipping: true,
        }],
    });
    const equipVar = equipProd.variants[0];

    const seedProd = await Product.create({
        title: "Hybrid Tomato Seeds M8",
        slug: `seeds-m8-${run}`,
        categoryId: seedCat._id,
        hsnCode: "1209",
        status: "ACTIVE",
        isDeleted: false,
        variants: [{
            sku: `SEED-M8-${run.slice(0, 6)}`,
            label: "500 g",
            packSize: 500,
            packSizeUnit: "g",
            packQuantity: 1,
            productWeight: 500,
            printedMrp: 500,
            displayRate: 500,
            pricePerBaseUnit: 1,
            gstPercentage: 0,
            stock: 10,
            isActive: true,
            isDefault: true,
            paymentMethod: "BOTH",
            isPrepaidAllowed: true,
            isPartialPaymentAllowed: false,
            freeShipping: true,
        }],
    });
    const seedVar = seedProd.variants[0];

    async function placePaidAndDeliver(product, variant, paymentType, payId) {
        const init = await http("POST", "/api/orders/razorpay", {
            paymentType,
            items: [{ productId: String(product._id), variantId: String(variant._id), quantity: 1 }],
            shippingAddress: validAddress,
        }, cust.token, { "Idempotency-Key": randomUUID() });
        assert.equal(init.res.status, 200);
        const rzpOrderId = init.data.razorpayOrderId;
        const rzpOrder = rzpOrders.get(rzpOrderId);
        rzpPayments.set(payId, {
            id: payId,
            entity: "payment",
            order_id: rzpOrderId,
            amount: rzpOrder.amount,
            currency: "INR",
            status: "captured",
            captured: true,
            amount_refunded: 0,
        });
        const sig = createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
            .update(`${rzpOrderId}|${payId}`)
            .digest("hex");
        const created = await http("POST", "/api/orders", {
            razorpayOrderId: rzpOrderId,
            razorpayPaymentId: payId,
            razorpaySignature: sig,
        }, cust.token);
        assert.equal(created.res.status, 201);
        const order = created.data.order;
        const itemId = order.items[0].itemOrderId;
        const actions = order.items[0].itemStatus === "CONFIRMED"
            ? ["DISPATCH", "DELIVER"]
            : ["CONFIRM", "DISPATCH", "DELIVER"];
        for (const action of actions) {
            const step = await http("POST", `/api/orders/${order._id}/fulfillments`, {
                action,
                itemOrderIds: [itemId],
            }, adminToken);
            assert.equal(step.res.status, 200, `Fulfillment ${action} failed: ${JSON.stringify(step.data)}`);
        }
        return { order, itemId };
    }

    const { order: order1, itemId: item1 } = await placePaidAndDeliver(equipProd, equipVar, "PREPAID", "pay_M800001");
    const { order: seedOrder, itemId: seedItem } = await placePaidAndDeliver(seedProd, seedVar, "PREPAID", "pay_M800002");
    const { order: partialOrder } = await placePaidAndDeliver(equipProd, equipVar, "PARTIAL", "pay_M800003");
    // Stock started at 10; 2 sprayer orders -> stock is now 8
    assert.equal((await Product.findById(equipProd._id).lean()).variants[0].stock, 8);

    // 1. Customer cannot access Admin-only Module 8 endpoints (403)
    assert.equal((await http("GET", `/api/orders/${order1._id}/cases`, undefined, cust.token)).res.status, 403);
    assert.equal((await http("POST", `/api/orders/${order1._id}/cases`, {
        caseType: "RETURN",
        reasonCode: "DAMAGED_DEFECTIVE",
        supportChannel: "PHONE",
        itemOrderIds: [item1],
    }, cust.token)).res.status, 403);
    assert.equal((await http("POST", `/api/orders/${partialOrder._id}/offline-collections`, {
        kind: "PARTIAL_BALANCE",
        amountPaise: 70000,
    }, cust.token)).res.status, 403);
    assert.equal((await http("POST", `/api/orders/${order1._id}/manual-refunds`, {
        reasonCode: "CUSTOMER_REQUEST",
    }, cust.token)).res.status, 403);

    // 2. Policy window enforcement (24h NOT_AS_SHOWN, 48h DAMAGED_DEFECTIVE, 7d general)
    const missingReceipt = await http("POST", `/api/orders/${order1._id}/cases`, {
        caseType: "RETURN",
        reasonCode: "NOT_AS_SHOWN",
        supportChannel: "WHATSAPP",
        itemOrderIds: [item1],
    }, adminToken);
    assert.equal(missingReceipt.res.status, 400);

    const receiptAt = new Date(Date.now() + 1000);
    const expired24h = await http("POST", `/api/orders/${order1._id}/cases`, {
        caseType: "RETURN",
        reasonCode: "NOT_AS_SHOWN",
        supportChannel: "WHATSAPP",
        customerReportedReceiptAt: receiptAt.toISOString(),
        supportContactedAt: new Date(receiptAt.getTime() + 25 * 3600 * 1000).toISOString(),
        itemOrderIds: [item1],
    }, adminToken);
    assert.equal(expired24h.res.status, 409);

    const expired48h = await http("POST", `/api/orders/${order1._id}/cases`, {
        caseType: "RETURN",
        reasonCode: "DAMAGED_DEFECTIVE",
        supportChannel: "PHONE",
        customerReportedReceiptAt: receiptAt.toISOString(),
        supportContactedAt: new Date(receiptAt.getTime() + 49 * 3600 * 1000).toISOString(),
        itemOrderIds: [item1],
    }, adminToken);
    assert.equal(expired48h.res.status, 409);

    // Non-refundable Seeds excluded
    const seedRejected = await http("POST", `/api/orders/${seedOrder._id}/cases`, {
        caseType: "RETURN",
        reasonCode: "CUSTOMER_REQUEST",
        supportChannel: "EMAIL",
        itemOrderIds: [seedItem],
    }, adminToken);
    assert.equal(seedRejected.res.status, 409);
    assert.equal(seedRejected.data.code, "NON_REFUNDABLE_PRODUCT");

    // Admin exception without reason rejected (400); with reason allowed (201)
    const exceptionNoReason = await http("POST", `/api/orders/${order1._id}/cases`, {
        caseType: "RETURN",
        reasonCode: "DAMAGED_DEFECTIVE",
        supportChannel: "EMAIL",
        customerReportedReceiptAt: receiptAt.toISOString(),
        supportContactedAt: new Date(receiptAt.getTime() + 49 * 3600 * 1000).toISOString(),
        adminExceptionGranted: true,
        itemOrderIds: [item1],
    }, adminToken);
    assert.equal(exceptionNoReason.res.status, 400);

    // 3. Valid return case within 48h, company hub logistics, inspection, and single-time stock restoration
    const createCase = await http("POST", `/api/orders/${order1._id}/cases`, {
        caseType: "RETURN",
        reasonCode: "DAMAGED_DEFECTIVE",
        supportChannel: "WHATSAPP",
        customerReportedReceiptAt: receiptAt.toISOString(),
        supportContactedAt: new Date(receiptAt.getTime() + 12 * 3600 * 1000).toISOString(),
        itemOrderIds: [item1],
        reasonNotes: "Nozzle cracked on unboxing",
    }, adminToken);
    assert.equal(createCase.res.status, 201);
    const caseId = createCase.data.data.caseId;

    // Approving return without full returnCondition must be rejected (409)
    assert.equal((await http("POST", `/api/orders/${order1._id}/cases/${caseId}/transition`, {
        nextStatus: "RETURN_APPROVED",
        returnCondition: { unused: false, undamaged: true, originalPackaging: true, invoiceIncluded: true },
    }, adminToken)).res.status, 409);

    assert.equal((await http("POST", `/api/orders/${order1._id}/cases/${caseId}/transition`, {
        nextStatus: "RETURN_APPROVED",
        returnCondition: { unused: true, undamaged: true, originalPackaging: true, invoiceIncluded: true },
    }, adminToken)).res.status, 200);

    // Manufacturer destination must be rejected (400)
    assert.equal((await http("POST", `/api/orders/${order1._id}/cases/${caseId}/transition`, {
        nextStatus: "MANIFEST_ISSUED",
        manifestReference: "MAN-MFG-1",
        hubLocation: "Manufacturer Factory",
    }, adminToken)).res.status, 400);

    // Approving manual refund before hub receipt & inspection must be rejected (409)
    assert.equal((await http("POST", `/api/orders/${order1._id}/manual-refunds`, {
        caseId,
        reasonCode: "DAMAGED_DEFECTIVE",
    }, adminToken, { "Idempotency-Key": randomUUID() })).res.status, 409);

    assert.equal((await http("POST", `/api/orders/${order1._id}/cases/${caseId}/transition`, {
        nextStatus: "MANIFEST_ISSUED",
        manifestReference: "DLV-M8-1",
        hubLocation: "Indore Central Hub",
    }, adminToken)).res.status, 200);

    assert.equal((await http("POST", `/api/orders/${order1._id}/cases/${caseId}/transition`, {
        nextStatus: "PARCEL_RECEIVED",
    }, adminToken)).res.status, 200);

    assert.equal((await http("POST", `/api/orders/${order1._id}/cases/${caseId}/transition`, {
        nextStatus: "INSPECTION_APPROVED",
        inspectionNotes: "Damaged nozzle verified at hub",
    }, adminToken)).res.status, 200);
    assert.equal((await Product.findById(equipProd._id).lean()).variants[0].stock, 9, "Stock restored once at hub inspection approval");

    const unlinkedRefund = await http("POST", `/api/orders/${order1._id}/manual-refunds`, {
        reasonCode: "DAMAGED_DEFECTIVE",
    }, adminToken, { "Idempotency-Key": randomUUID() });
    assert.equal(unlinkedRefund.res.status, 400);
    assert.equal(unlinkedRefund.data.code, "CASE_REQUIRED");

    // 4. KYC checklist privacy guard: reject document/bank fields, allow checklist metadata
    const kycBad = await http("PATCH", `/api/orders/${order1._id}/cases/${caseId}/kyc`, {
        identityVerified: true,
        aadhaarNumber: "1234-5678-9012",
    }, adminToken);
    assert.equal(kycBad.res.status, 400);
    assert.equal(kycBad.data.code, "KYC_DOCUMENT_STORAGE_FORBIDDEN");

    const kycIfscBad = await http("PATCH", `/api/orders/${order1._id}/cases/${caseId}/kyc`, {
        bankDetailsVerified: true,
        ifscCode: "SBIN0001234",
    }, adminToken);
    assert.equal(kycIfscBad.res.status, 400);

    const kycOk = await http("PATCH", `/api/orders/${order1._id}/cases/${caseId}/kyc`, {
        verifiedExternally: true,
        externalReference: "TICKET-8841",
        notes: "Verified via WhatsApp support",
    }, adminToken);
    assert.equal(kycOk.res.status, 200);
    assert.equal(kycOk.data.data.kycChecklist.verifiedExternally, true);

    // 5. Manual refund approval + idempotency + transfer completion (zero Razorpay calls, stock stays 9)
    const idemRefund = randomUUID();
    const approve1 = await http("POST", `/api/orders/${order1._id}/manual-refunds`, {
        caseId,
        reasonCode: "DAMAGED_DEFECTIVE",
        amountPaise: 100000,
        notes: "Approved after hub inspection",
    }, adminToken, { "Idempotency-Key": idemRefund });
    assert.equal(approve1.res.status, 201);
    assert.equal(approve1.data.data.grossEligiblePaise, 100000);
    assert.equal(approve1.data.data.deduction.totalDeductionPaise, 0);
    assert.equal(approve1.data.data.netRefundPaise, 100000);

    const approveReplay = await http("POST", `/api/orders/${order1._id}/manual-refunds`, {
        caseId,
        reasonCode: "DAMAGED_DEFECTIVE",
        amountPaise: 100000,
    }, adminToken, { "Idempotency-Key": idemRefund });
    assert.equal(approveReplay.res.status, 200);
    assert.equal(approveReplay.data.data.refundLedgerId, approve1.data.data.refundLedgerId);

    const complete1 = await http("PATCH", `/api/orders/${order1._id}/manual-refunds/${approve1.data.data.refundLedgerId}`, {
        status: "BANK_TRANSFER_COMPLETED",
        bankTransferReference: "UTR-M8-8841",
    }, adminToken);
    assert.equal(complete1.res.status, 200);
    const updatedOrder1 = await Order.findById(order1._id).lean();
    assert.equal(updatedOrder1.payment.status, "refunded");
    assert.equal(updatedOrder1.financialSummary.refundedTotal, 1000);
    assert.equal((await Product.findById(equipProd._id).lean()).variants[0].stock, 9, "Manual refund must not double-restore stock");

    // 6. Customer redaction check: offlineCollections, bankTransferReference, refundLedgerId stripped
    const custOrderRes = await http("GET", `/api/orders/${order1._id}`, undefined, cust.token);
    assert.equal(custOrderRes.res.status, 200);
    const custOrder = custOrderRes.data.data || custOrderRes.data.order;
    assert.equal(custOrder.payment.offlineCollections, undefined);
    assert.equal(custOrder.payment.refunds[0].bankTransferReference, undefined);
    assert.equal(custOrder.payment.refunds[0].refundLedgerId, undefined);

    // 7. Partial order offline collection + configured cancellation deduction
    // Partial order total is 1000, advance paid was 300, so remaining due is 700
    const overCollect = await http("POST", `/api/orders/${partialOrder._id}/offline-collections`, {
        collectionType: "PARTIAL_BALANCE",
        amount: 800,
    }, adminToken, { "Idempotency-Key": randomUUID() });
    assert.equal(overCollect.res.status, 409);

    const validCollect = await http("POST", `/api/orders/${partialOrder._id}/offline-collections`, {
        collectionType: "PARTIAL_BALANCE",
        amount: 700,
        reference: "COD-RCPT-700",
    }, adminToken, { "Idempotency-Key": randomUUID() });
    assert.equal(validCollect.res.status, 201);

    const policyUpdate = await http("PUT", "/api/admin/pricing-policy", {
        cancellationGatewayFeePercentage: 3,
        cancellationGatewayFeeGstPercentage: 18,
        cancellationFeeEligibleReasonCodes: ["CUSTOMER_REQUEST"],
    }, adminToken);
    assert.equal(policyUpdate.res.status, 200);

    // Open & approve return on partialOrder so items move to RETURNED before manual refund
    const partCase = await http("POST", `/api/orders/${partialOrder._id}/cases`, {
        caseType: "RETURN",
        reasonCode: "CUSTOMER_REQUEST",
        supportChannel: "PHONE",
        itemOrderIds: [partialOrder.items[0].itemOrderId],
    }, adminToken);
    assert.equal(partCase.res.status, 201);
    const partCaseId = partCase.data.data.caseId;
    assert.equal((await http("POST", `/api/orders/${partialOrder._id}/cases/${partCaseId}/transition`, {
        nextStatus: "RETURN_APPROVED",
        returnCondition: { unused: true, undamaged: true, originalPackaging: true, invoiceIncluded: true },
    }, adminToken)).res.status, 200);
    assert.equal((await http("POST", `/api/orders/${partialOrder._id}/cases/${partCaseId}/transition`, {
        nextStatus: "MANIFEST_ISSUED",
        manifestReference: "DLV-M8-2",
        hubLocation: "Indore Central Hub",
    }, adminToken)).res.status, 200);
    assert.equal((await http("POST", `/api/orders/${partialOrder._id}/cases/${partCaseId}/transition`, {
        nextStatus: "PARCEL_RECEIVED",
    }, adminToken)).res.status, 200);
    assert.equal((await http("POST", `/api/orders/${partialOrder._id}/cases/${partCaseId}/transition`, {
        nextStatus: "INSPECTION_APPROVED",
    }, adminToken)).res.status, 200);

    const partialRefund = await http("POST", `/api/orders/${partialOrder._id}/manual-refunds`, {
        caseId: partCaseId,
        reasonCode: "CUSTOMER_REQUEST",
        notes: "Deduct gateway fee + GST",
    }, adminToken, { "Idempotency-Key": randomUUID() });
    assert.equal(partialRefund.res.status, 201);
    assert.equal(partialRefund.data.data.grossEligiblePaise, 100000);
    assert.equal(partialRefund.data.data.deduction.totalDeductionPaise, 3540);
    assert.equal(partialRefund.data.data.netRefundPaise, 96460);

    assert.equal(createRefundCalls, 0, "Module 8 never invokes Razorpay refund creation");
    assert.equal(fetchRefundCalls, 0, "Module 8 never invokes Razorpay refund fetch");
});
