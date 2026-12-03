const assert = require("node:assert/strict");
const { randomUUID, createHmac } = require("node:crypto");
const mongoose = require("mongoose");
const { orderDateKey } = require("../src/models/Counter");

module.exports = async function verifyReservations({ http, check, admin, token, customerId, addr, makeProduct, models }) {
    const { Product, Customer, Coupon, Cart, Counter, Order } = models;
    const counterId = `orderNumber:${orderDateKey(new Date())}`;
    const { releaseRazorpayReservation, releaseExpiredRazorpayReservations } = require("../src/controllers/orderController");
    const originalFetch = global.fetch;
    const previousKey = process.env.RAZORPAY_KEY_ID;
    process.env.RAZORPAY_KEY_ID = "rzp_test_verification_only";
    const remote = new Map();
    const requests = [];
    let mode = "normal", expireDuringCreate = false, expireDuringVerification = false;
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
    global.fetch = async (url, options = {}) => {
        if (!String(url).startsWith("https://api.razorpay.com/")) return originalFetch(url, options);
        const parsed = new URL(url);
        if (parsed.pathname.startsWith("/v1/payments/")) {
            const paymentId = parsed.pathname.split("/")[3];
            const order = [...remote.values()].at(-1);
            if (parsed.pathname.endsWith("/refund")) return json({ id: "rfnd_" + paymentId.slice(4), entity: "refund", payment_id: paymentId,
                amount: order.amount, currency: "INR", status: "processed", receipt: JSON.parse(options.body).receipt });
            if (expireDuringVerification) {
                expireDuringVerification = false;
                await Order.updateOne({ "payment.providerOrderId": order.id }, { $set: { inventoryReservationExpiresAt: new Date(0) } });
            }
            return json({ id: paymentId, entity: "payment", order_id: order.id, amount: order.amount, currency: "INR", status: "captured", captured: true, amount_refunded: 0 });
        }
        if (parsed.pathname.startsWith("/v1/orders/")) {
            const order = [...remote.values()].find(order => order.id === parsed.pathname.split("/").at(-1));
            assert.ok(order);
            if (expireDuringVerification) {
                expireDuringVerification = false;
                await Order.updateOne({ "payment.providerOrderId": order.id }, { $set: { inventoryReservationExpiresAt: new Date(0) } });
            }
            return json({ ...order, status: "paid", amount_paid: order.amount });
        }
        assert.equal(parsed.pathname, "/v1/orders", "Only provider order initialization is mocked in 6.3");
        const method = options.method || "GET";
        requests.push({ method, url: String(url), body: options.body && JSON.parse(options.body) });
        assert.ok(options.signal, "Provider calls carry a deadline");
        if (method === "GET") return mode === "malformed" ? json(null)
            : json({ entity: "collection", items: [...remote.values()].filter(order => order.receipt === parsed.searchParams.get("receipt")) });
        const input = JSON.parse(options.body);
        assert.ok(input.receipt.length <= 40);
        assert.ok(Number.isSafeInteger(input.amount) && input.amount >= 100);
        if (mode === "reject") return json({ error: { code: "BAD_REQUEST_ERROR" } }, 400);
        if (mode === "unavailable") return json({ error: { code: "SERVER_ERROR" } }, 500);
        if (remote.has(input.receipt)) return json({ error: { code: "BAD_REQUEST_ERROR" } }, 400);
        const data = { ...input, id: "order_mock" + (remote.size + 1), entity: "order", amount_paid: 0, amount_due: input.amount, status: "created" };
        if (mode === "wrongAmount") data.amount += 1;
        remote.set(input.receipt, data);
        if (expireDuringCreate) {
            expireDuringCreate = false;
            const id = new mongoose.Types.ObjectId(input.receipt.slice(3));
            await Order.updateOne({ _id: id }, { $set: { inventoryReservationExpiresAt: new Date(0) } });
            await releaseRazorpayReservation(id);
        }
        if (mode === "timeout") {
            await new Promise((resolve, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
        }
        return json(data);
    };
    try {
        const fixture = async (code, price = 100, extra = {}) => Product.create(makeProduct(code, { variants: [{ sku: code + "-V01", label: "Reservation pack", isDefault: true,
            packSize: 1, packSizeUnit: "kg", productWeight: 1, dimensions: { length: 10, width: 10, height: 10 }, displayRate: price,
            printedMrp: price + 20, pricePerBaseUnit: price, gstPercentage: 5, stock: 100, minimumPartialPaymentPercentage: 30, ...extra }] }));
        const first = await fixture("PRES001");
        const second = await fixture("PRES002", 200, { minimumPartialPaymentPercentage: 40 });
        const codOnly = await fixture("PRESCOD", 100, { paymentMethod: "COD", isPrepaidAllowed: false, isPartialPaymentAllowed: false });
        const prepaidOnly = await fixture("PRESONLINE", 100, { paymentMethod: "ONLINE", isPartialPaymentAllowed: false });
        const partialOnly = await fixture("PRESPART", 100, { paymentMethod: "ONLINE", isPrepaidAllowed: false });
        const line = product => ({ productId: String(product._id), variantId: String(product.variants[0]._id), quantity: 1 });
        const payload = (lines = [line(first)], type = "PREPAID", percentage) => ({ paymentType: type, shippingAddress: addr, items: lines,
            ...(percentage === undefined ? {} : { advancePercentage: percentage }) });
        const init = (body, key = randomUUID()) => http("POST", "/api/orders/razorpay", body, token, { "Idempotency-Key": key });
        const lookup = key => Order.findOne({ customerId, idempotencyKey: key });
        const stock = async product => (await Product.findById(product._id)).variants[0].stock;
        const counters = async () => ({ customer: (await Customer.findByAnyId(customerId)).totalOrders,
            coupons: (await Coupon.find({}).sort({ code: 1 }).lean()).map(c => [c.code, c.timesUsed]) });
        await http("DELETE", "/api/cart", undefined, token);
        await http("POST", "/api/cart/items", line(first), token);
        const initialCart = await Cart.collection.findOne({ customerId });
        const initialCounters = await counters();
        const providerCount = requests.length;
        check((await http("POST", "/api/orders/razorpay", payload(), token)).status, 400);
        check((await init(payload([line(first), line(second)], "PARTIAL", 39))).status, 400);
        check((await init(payload([line(first)], "PARTIAL", 100))).status, 400);
        check((await init(payload([line(first)], "PARTIAL", true))).status, 400);
        check((await init(payload([line(first), line(codOnly)]))).status, 400);
        check((await init(payload([line(partialOnly)]))).status, 400);
        check((await init(payload([line(prepaidOnly)], "PARTIAL", 40))).status, 400);
        const tiny = await fixture("PRESTINY", 1, { minimumPartialPaymentPercentage: 10 });
        check((await init(payload([line(tiny)], "PARTIAL", 10))).status, 400, "Sub-rupee online advances are rejected before calling the provider");
        check(requests.length, providerCount);
        check(await stock(first), 100);
        check(await counters(), initialCounters);

        const key = randomUUID();
        const original = payload([line(first), line(second)], "PARTIAL", 40);
        const duplicate = await Promise.all(Array.from({ length: 4 }, () => init(original, key)));
        check(duplicate.every(r => [200, 202].includes(r.status)), true);
        const ready = await init(original, key);
        check(ready.status, 200);
        check(ready.body.amount, 12000);
        const reserved = await lookup(key);
        const receipt = "kb_" + reserved._id;
        check(requests.filter(r => r.method === "POST" && r.body.receipt === receipt).length, 1);
        check(await Order.countDocuments({ customerId, idempotencyKey: key }), 1);
        check(await stock(first), 99);
        check(await stock(second), 99);
        check(reserved.payment.status, "created");
        check(reserved.payment.advanceAmountDue, 120);
        check(reserved.payment.codDue, 180);
        check(reserved.financialSummary.currentOrderTotal, 300);
        check(reserved.stockReserved, true);
        check(reserved.inventoryReservationStatus, "reserved");
        check(reserved.overallStatus, "PENDING");
        check(Math.round(reserved.items.reduce((s, i) => s + i.advanceAllocatedAtCheckout, 0) * 100), 12000);
        check(await Cart.collection.findOne({ customerId }), initialCart, "Initiation does not clear the cart");
        check(await counters(), initialCounters, "Initiation does not increment customer/coupon counters");
        const expiry = reserved.inventoryReservationExpiresAt.getTime();
        await Product.updateOne({ _id: second._id }, { $set: { "variants.0.displayRate": 210 } });
        const replay = await init(original, key);
        check(replay.status, 200);
        check(replay.body.razorpayOrderId, ready.body.razorpayOrderId);
        check((await lookup(key)).inventoryReservationExpiresAt.getTime(), expiry, "Retries do not extend expiry");
        check((await init({ ...original, advancePercentage: 41 }, key)).status, 409);
        check((await init({ ...original, paymentType: "PREPAID", advancePercentage: 100 }, key)).status, 409);
        const missingVariant = first.toObject().variants.map(({ _id, stock, ...variant }) => ({
            ...variant, sku: "REPLACED-SKU", stock: 0
        }));
        check((await http("PUT", "/api/products/" + first._id, { variants: missingVariant }, admin)).status, 409);
        await Order.updateOne({ _id: reserved._id }, { $set: { inventoryReservationExpiresAt: new Date(0) } });
        const releases = await Promise.all([releaseExpiredRazorpayReservations(), releaseExpiredRazorpayReservations()]);
        check(releases.reduce((a, b) => a + b, 0), 1);
        check(await stock(first), 100);
        check(await stock(second), 100);
        check(await releaseRazorpayReservation(reserved._id), false);
        check((await lookup(key)).financialSummary.originalOrderTotal, 300);
        check((await lookup(key)).financialSummary.currentOrderTotal, 0);
        check((await lookup(key)).stockReserved, false);
        check((await lookup(key)).statusHistory.filter(event => event.status === "CANCELLED").length, 1);
        check((await lookup(key)).items.every(item => item.itemStatus === "CANCELLED"), true);
        check((await init(original, key)).status, 409);
        const defaultKey = randomUUID();
        check((await init(payload([line(first), line(second)], "PARTIAL"), defaultKey)).status, 200);
        check((await lookup(defaultKey)).payment.advancePercentage, 40, "Omitted partial percentage selects the highest cart minimum");
        await releaseRazorpayReservation((await lookup(defaultKey))._id, { expiredOnly: false, reason: "TEST_CLEANUP" });

        // One remaining stock unit cannot back two different online checkouts.
        await Product.updateOne({ _id: first._id }, { $set: { "variants.0.stock": 1 } });
        const competing = await Promise.all([init(payload()), init(payload())]);
        check(competing.map(r => r.status).sort(), [200, 409]);
        check(await stock(first), 0);
        const winner = await Order.findOne({ "payment.providerOrderId": competing.find(r => r.status === 200).body.razorpayOrderId });
        check(winner.payment.advancePercentage, 100);
        check(winner.payment.codDue, 0);
        check(await releaseRazorpayReservation(winner._id, { expiredOnly: false, reason: "TEST_CLEANUP" }), true);
        check(await stock(first), 1);
        await Product.updateOne({ _id: first._id }, { $set: { "variants.0.stock": 100 } });

        // Remote creation succeeds but its response is lost: recover by receipt.
        const timeoutKey = randomUUID();
        mode = "timeout";
        check((await init(payload(), timeoutKey)).status, 503);
        check((await lookup(timeoutKey)).inventoryReservationStatus, "reserved");
        check(await stock(first), 99);
        mode = "normal";
        check((await init(payload(), timeoutKey)).status, 200);
        const timeoutOrder = await lookup(timeoutKey);
        check(requests.filter(r => r.method === "POST" && r.body.receipt === "kb_" + timeoutOrder._id).length, 1);
        await releaseRazorpayReservation(timeoutOrder._id, { expiredOnly: false, reason: "TEST_CLEANUP" });

        const rejectKey = randomUUID();
        mode = "reject";
        check((await init(payload(), rejectKey)).status, 502);
        check((await lookup(rejectKey)).inventoryReservationStatus, "released");
        check(await stock(first), 100);
        mode = "normal";
        check((await init(payload(), rejectKey)).status, 409);

        mode = "unavailable";
        const unavailableKey = randomUUID();
        check((await init(payload(), unavailableKey)).status, 503);
        check((await lookup(unavailableKey)).inventoryReservationStatus, "reserved");
        mode = "normal";
        check((await init(payload(), unavailableKey)).status, 200);
        await releaseRazorpayReservation((await lookup(unavailableKey))._id, { expiredOnly: false, reason: "TEST_CLEANUP" });

        mode = "malformed";
        const malformedKey = randomUUID();
        check((await init(payload(), malformedKey)).status, 503);
        mode = "normal";
        check((await init(payload(), malformedKey)).status, 200);
        await releaseRazorpayReservation((await lookup(malformedKey))._id, { expiredOnly: false, reason: "TEST_CLEANUP" });

        mode = "wrongAmount";
        const wrongKey = randomUUID();
        check((await init(payload(), wrongKey)).status, 502);
        check((await lookup(wrongKey)).payment.providerOrderId, null);
        mode = "normal";
        await releaseRazorpayReservation((await lookup(wrongKey))._id, { expiredOnly: false, reason: "TEST_CLEANUP" });

        const bindKey = randomUUID();
        const update = Order.findOneAndUpdate;
        let failBind = true;
        try {
            Order.findOneAndUpdate = function (filter, ...args) { if (filter["payment.providerOrderId"] === null && failBind) { failBind = false; throw new Error("Injected provider binding failure"); } return update.call(this, filter, ...args); };
            check((await init(payload(), bindKey)).status, 500);
        } finally { Order.findOneAndUpdate = update; }
        check((await init(payload(), bindKey)).status, 200);
        const bound = await lookup(bindKey);
        check(requests.filter(r => r.method === "POST" && r.body.receipt === "kb_" + bound._id).length, 1);
        await releaseRazorpayReservation(bound._id, { expiredOnly: false, reason: "TEST_CLEANUP" });

        const save = Order.prototype.save;
        const rollbackKey = randomUUID();
        const beforeRollback = { stock: await stock(first), sequence: (await Counter.findById(counterId)).seq, requests: requests.length };
        try {
            Order.prototype.save = function (...args) { if (this.idempotencyKey === rollbackKey) throw new Error("Injected reservation persistence failure"); return save.apply(this, args); };
            check((await init(payload(), rollbackKey)).status, 500);
        } finally { Order.prototype.save = save; }
        check(await lookup(rollbackKey), null);
        check(await stock(first), beforeRollback.stock);
        check((await Counter.findById(counterId)).seq, beforeRollback.sequence);
        check(requests.length, beforeRollback.requests);

        const retryKey = randomUUID();
        check((await init(payload(), retryKey)).status, 200);
        const retryOrder = await lookup(retryKey);
        await Order.updateOne({ _id: retryOrder._id }, { $set: { inventoryReservationExpiresAt: new Date(0) } });
        let retries = 0;
        try {
            Order.prototype.save = function (...args) { if (String(this._id) === String(retryOrder._id) && this.inventoryReservationStatus === "released" && retries++ === 0) throw new mongoose.mongo.MongoServerError({ message: "Injected expiry retry", code: 112, errorLabels: ["TransientTransactionError"] }); return save.apply(this, args); };
            check(await releaseExpiredRazorpayReservations(), 1, "Expiry count reports committed releases only");
        } finally { Order.prototype.save = save; }
        check(retries >= 2, true);
        check(await stock(first), 100);

        const failReleaseKey = randomUUID();
        await init(payload(), failReleaseKey);
        const failRelease = await lookup(failReleaseKey);
        await Order.updateOne({ _id: failRelease._id }, { $set: { inventoryReservationExpiresAt: new Date(0) } });
        try {
            Order.prototype.save = function (...args) { if (String(this._id) === String(failRelease._id) && this.inventoryReservationStatus === "released") throw new Error("Injected expiry persistence failure"); return save.apply(this, args); };
            await assert.rejects(releaseRazorpayReservation(failRelease._id), /Injected expiry/);
        } finally { Order.prototype.save = save; }
        check(await stock(first), 99);
        check((await lookup(failReleaseKey)).inventoryReservationStatus, "reserved");
        check(await releaseRazorpayReservation(failRelease._id), true);
        check(await stock(first), 100);

        const raceKey = randomUUID();
        await init(payload(), raceKey);
        const raceOrder = await lookup(raceKey);
        await Order.updateOne({ _id: raceOrder._id }, { $set: { inventoryReservationExpiresAt: new Date(0) } });
        let captured = false;
        try {
            Order.prototype.save = async function (...args) {
                if (String(this._id) === String(raceOrder._id) && this.inventoryReservationStatus === "released" && !captured) {
                    captured = true;
                    await Order.collection.updateOne({ _id: raceOrder._id }, { $set: { "payment.status": "captured", inventoryReservationStatus: "confirmed" }, $inc: { version: 1 } });
                }
                return save.apply(this, args);
            };
            check(await releaseRazorpayReservation(raceOrder._id), false, "Expiry loses to a committed capture");
        } finally { Order.prototype.save = save; }
        check(await stock(first), 99);
        check((await lookup(raceKey)).payment.status, "captured");
        check((await init(payload(), raceKey)).body.paymentAlreadyConfirmed, true);
        check(await stock(first), 99);

        expireDuringCreate = true;
        const expireKey = randomUUID();
        check((await init(payload(), expireKey)).status, 409);
        const expiredDuringInit = await lookup(expireKey);
        check(expiredDuringInit.inventoryReservationStatus, "released");
        check(typeof expiredDuringInit.payment.providerOrderId, "string", "Expired provider orders stay linked for late-payment reconciliation");
        check(await stock(first), 99);
        check(await counters(), initialCounters);
        check(await Cart.collection.findOne({ customerId }), initialCart);
        for (const duringVerification of [false, true]) {
            const deadlineKey = randomUUID();
            const beforeDeadline = await stock(first);
            const initialized = await init(payload(), deadlineKey);
            check(initialized.status, 200);
            const deadlineOrder = await lookup(deadlineKey);
            if (duringVerification) expireDuringVerification = true;
            else await Order.updateOne({ _id: deadlineOrder._id }, { $set: { inventoryReservationExpiresAt: new Date(0) } });
            const paymentId = "pay_deadline" + Number(duringVerification);
            const signature = createHmac("sha256", process.env.RAZORPAY_KEY_SECRET).update(initialized.body.razorpayOrderId + "|" + paymentId).digest("hex");
            const callback = await http("POST", "/api/orders", { razorpayOrderId: initialized.body.razorpayOrderId,
                razorpayPaymentId: paymentId, razorpaySignature: signature }, token);
            check(callback.status, 409, "Callbacks cannot confirm after the reservation deadline, even if the sweep has not run");
            check((await lookup(deadlineKey)).inventoryReservationStatus, "released");
            check(await stock(first), beforeDeadline);
        }
        check(await counters(), initialCounters);
        check(await Cart.collection.findOne({ customerId }), initialCart);
        check(requests.every(r => r.method === "GET" || r.method === "POST"), true);
        console.log("PASS: simulated Razorpay initialization, timeout recovery and transactional expiry scenarios");
    } finally {
        global.fetch = originalFetch;
        if (previousKey === undefined) delete process.env.RAZORPAY_KEY_ID; else process.env.RAZORPAY_KEY_ID = previousKey;
    }
};
