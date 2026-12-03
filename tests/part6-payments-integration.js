const assert = require("node:assert/strict");
const { randomUUID, createHmac } = require("node:crypto");

module.exports = async function verifyPayments({ http, check, token, customerId, addr, makeProduct, models }) {
    const { Product, Customer, Coupon, Cart, Order } = models;
    const { releaseRazorpayReservation, reconcilePendingRazorpayRefunds } = require("../src/controllers/orderController");
    const originalFetch = global.fetch, previousKey = process.env.RAZORPAY_KEY_ID;
    process.env.RAZORPAY_KEY_ID = "rzp_test_settlement_only";
    const orders = new Map(), payments = new Map(), refunds = new Map(), refundKeys = new Map();
    let refundMode = "processed", paymentUnavailable = false, mutatePayment = null, refundPosts = 0;
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    global.fetch = async (url, options = {}) => {
        if (!String(url).startsWith("https://api.razorpay.com/")) return originalFetch(url, options);
        assert.ok(options.signal, "Every provider call has a timeout");
        const parsed = new URL(url), parts = parsed.pathname.split("/").filter(Boolean), method = options.method || "GET";
        if (parts[1] === "orders") {
            if (method === "GET") return json({ entity: "collection", items: [...orders.values()].filter(order => order.receipt === parsed.searchParams.get("receipt")) });
            const input = JSON.parse(options.body);
            const order = { ...input, id: "order_settle" + (orders.size + 1), entity: "order", status: "created" };
            orders.set(order.id, order); return json(order);
        }
        assert.equal(parts[1], "payments");
        const payment = payments.get(parts[2]); assert.ok(payment, "Unknown payment must not be silently accepted by the simulator");
        if (parts.length === 3) {
            if (paymentUnavailable) return json({ error: "injected" }, 500);
            return json(mutatePayment ? mutatePayment({ ...payment }) : payment);
        }
        if (parts[3] === "refunds") {
            if (parts[4]) return json(refunds.get(parts[4]));
            return json({ entity: "collection", items: [...refunds.values()].filter(refund => refund.payment_id === payment.id) });
        }
        assert.equal(parts[3], "refund"); assert.equal(method, "POST");
        refundPosts++;
        const key = options.headers["X-Refund-Idempotency"], input = JSON.parse(options.body);
        assert.match(key, /^[a-zA-Z0-9_-]{10,36}$/);
        const saved = refundKeys.get(key);
        if (saved) { assert.deepEqual(input, saved.input); return json(refunds.get(saved.id)); }
        const refund = { id: "rfnd_settle" + (refunds.size + 1), entity: "refund", payment_id: payment.id,
            amount: input.amount, currency: "INR", receipt: input.receipt, status: refundMode === "pending" ? "pending" : "processed" };
        refunds.set(refund.id, refund); refundKeys.set(key, { id: refund.id, input });
        if (refundMode === "timeout") throw new Error("Injected lost provider response after remote refund");
        return json(refund);
    };
    try {
        const product = await Product.create(makeProduct("PSETTLE", { variants: [{ sku: "PSETTLE-V01", label: "Settlement pack", isDefault: true,
            packSize: 1, packSizeUnit: "kg", productWeight: 1, dimensions: { length: 10, width: 10, height: 10 }, displayRate: 200,
            printedMrp: 250, pricePerBaseUnit: 200, gstPercentage: 5, stock: 100, minimumPartialPaymentPercentage: 20 }] }));
        const line = { productId: String(product._id), variantId: String(product.variants[0]._id), quantity: 1 };
        await Coupon.create({ code: "SETTLE10", valueType: "PERCENTAGE", value: 10, minimumPurchase: 0, status: "ACTIVE", startDate: new Date(0) });
        const counts = async () => ({ customer: (await Customer.findByAnyId(customerId)).totalOrders, coupon: (await Coupon.findOne({ code: "SETTLE10" })).timesUsed });
        const stock = async () => (await Product.findById(product._id)).variants[0].stock;
        const load = id => Order.findById(id);
        const init = async (type = "PREPAID", coupon = "") => {
            const response = await http("POST", "/api/orders/razorpay", { paymentType: type, shippingAddress: addr, items: [line], couponCode: coupon,
                ...(type === "PARTIAL" ? { advancePercentage: 20 } : {}) }, token, { "Idempotency-Key": randomUUID() });
            check(response.status, 200);
            const order = await Order.findOne({ "payment.providerOrderId": response.body.razorpayOrderId });
            const payment = { entity: "payment", id: "pay_settle" + (payments.size + 1), order_id: response.body.razorpayOrderId,
                amount: response.body.amount, currency: "INR", status: "captured", captured: true, amount_refunded: 0 };
            payments.set(payment.id, payment); return { order, payment };
        };
        const callback = payment => http("POST", "/api/orders", { razorpayOrderId: payment.order_id, razorpayPaymentId: payment.id,
            razorpaySignature: createHmac("sha256", process.env.RAZORPAY_KEY_SECRET).update(payment.order_id + "|" + payment.id).digest("hex") }, token);
        const webhook = (event, payment, { refund, id = randomUUID(), signature, path = "/api/webhooks/razorpay", extra = {} } = {}) => {
            const body = { event, payload: refund ? { refund: { entity: refund } } : { payment: { entity: payment } }, ...extra };
            return http("POST", path, body, null, { "x-razorpay-event-id": id,
                "x-razorpay-signature": signature || createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET).update(JSON.stringify(body)).digest("hex") });
        };
        await http("DELETE", "/api/cart", undefined, token);
        await http("POST", "/api/cart/items", { ...line, quantity: 3 }, token);
        const initial = await counts();
        const first = await init("PARTIAL", "SETTLE10");
        for (const mutation of [p => ({ ...p, order_id: "order_wrong" }), p => ({ ...p, id: "pay_wrong" }), p => ({ ...p, amount: p.amount + 1 }), p => ({ ...p, currency: "USD" }), p => ({ ...p, captured: false })]) {
            mutatePayment = mutation;
            check((await callback(first.payment)).status, 409);
            check((await load(first.order._id)).inventoryReservationStatus, "reserved");
        }
        mutatePayment = null;
        check((await webhook("payment.captured", first.payment, { signature: "0".repeat(64) })).status, 400);
        paymentUnavailable = true;
        check((await callback(first.payment)).status, 503);
        check(await counts(), initial);
        paymentUnavailable = false;
        first.payment.status = "authorized"; first.payment.captured = false;
        check((await callback(first.payment)).status, 202);
        check((await load(first.order._id)).payment.status, "authorized");
        check((await load(first.order._id)).overallStatus, "PENDING");
        check(await counts(), initial);
        first.payment.status = "captured"; first.payment.captured = true;
        const eventId = randomUUID();
        const concurrent = await Promise.all([callback(first.payment), callback(first.payment), webhook("payment.captured", first.payment, { id: eventId }), webhook("payment.captured", first.payment, { id: eventId })]);
        check(concurrent.map(response => response.status).sort(), [200, 200, 201, 201]);
        let saved = await load(first.order._id);
        check(saved.inventoryReservationStatus, "confirmed"); check(saved.overallStatus, "CONFIRMED");
        check(saved.items.every(item => item.itemStatus === "CONFIRMED"), true);
        check(saved.payment.status, "captured"); check(saved.payment.amountPaid, 36); check(saved.payment.remainingAmount, 144);
        check(saved.payment.transactions.filter(tx => tx.type === "ADVANCE_CAPTURE").length, 1);
        check(saved.statusHistory.filter(entry => entry.note === "Verified payment captured").length, 1);
        check(await counts(), { customer: initial.customer + 1, coupon: initial.coupon + 1 });
        check((await Cart.findOne({ customerId })).items[0].quantity, 2);
        check(await stock(), 99);
        check((await webhook("payment.failed", first.payment)).status, 200);
        check((await webhook("payment.authorized", first.payment)).status, 200);
        check((await webhook("order.paid", first.payment, { path: "/api/orders/webhook" })).status, 200);
        check(await counts(), { customer: initial.customer + 1, coupon: initial.coupon + 1 });
        check((await load(first.order._id)).payment.status, "captured");

        // A local failure rolls capture, customer, coupon and cart changes back together.
        const rollback = await init("PREPAID", "SETTLE10"), beforeRollback = await counts();
        const update = Coupon.updateOne;
        try {
            Coupon.updateOne = () => { throw new Error("Injected coupon settlement failure"); };
            check((await callback(rollback.payment)).status, 500);
        } finally { Coupon.updateOne = update; }
        check((await load(rollback.order._id)).inventoryReservationStatus, "reserved");
        check((await load(rollback.order._id)).payment.transactions.length, 0);
        check(await counts(), beforeRollback);
        check((await Cart.findOne({ customerId })).items[0].quantity, 2);
        check((await callback(rollback.payment)).status, 201);
        check(await counts(), { customer: beforeRollback.customer + 1, coupon: beforeRollback.coupon + 1 });

        // A failed attempt is retryable within the original reservation.
        const failed = await init(); failed.payment.status = "failed"; failed.payment.captured = false;
        check((await webhook("payment.failed", failed.payment)).status, 200);
        check((await load(failed.order._id)).payment.status, "failed");
        check((await load(failed.order._id)).inventoryReservationStatus, "reserved");
        failed.payment.status = "captured"; failed.payment.captured = true;
        check((await callback(failed.payment)).status, 201);
        check((await load(failed.order._id)).payment.status, "captured");

        const late = await init(), beforeLate = await counts();
        await Order.updateOne({ _id: late.order._id }, { $set: { inventoryReservationExpiresAt: new Date(0) } });
        const lateStock = await stock();
        refundMode = "timeout";
        check((await webhook("payment.captured", late.payment)).status, 503);
        saved = await load(late.order._id);
        check(saved.inventoryReservationStatus, "released"); check(saved.payment.refunds.length, 1);
        check(saved.payment.refunds[0].providerRefundId, null); check(saved.payment.refunds[0].status, "created");
        check(saved.financialSummary.onlineAmountCaptured, 200); check(saved.financialSummary.refundedTotal, 0);
        check(await stock(), lateStock + 1); check(await counts(), beforeLate);
        refundMode = "processed";
        await Promise.all([reconcilePendingRazorpayRefunds(), reconcilePendingRazorpayRefunds()]);
        saved = await load(late.order._id);
        check(saved.payment.status, "refunded"); check(saved.overallStatus, "REFUNDED");
        check(saved.payment.refunds.length, 1); check(saved.financialSummary.refundedTotal, 200); check(saved.financialSummary.netOnlineAmountRetained, 0);
        const priorRefunds = refunds.size;
        check((await callback(late.payment)).status, 409);
        check((await webhook("payment.captured", late.payment)).status, 200);
        check(refunds.size, priorRefunds); check(await counts(), beforeLate); check(await stock(), lateStock + 1);

        // Pending refund response, then duplicated/out-of-order refund webhooks.
        refundMode = "pending";
        const pending = await init();
        await releaseRazorpayReservation(pending.order._id, { expiredOnly: false, reason: "TEST_EXPIRY" });
        check((await webhook("payment.captured", pending.payment)).status, 200);
        saved = await load(pending.order._id);
        const remoteRefund = refunds.get(saved.payment.refunds[0].providerRefundId);
        check(saved.payment.status, "captured"); check(saved.financialSummary.refundedTotal, 0);
        remoteRefund.status = "processed";
        check((await webhook("refund.processed", pending.payment, { refund: remoteRefund })).status, 200);
        check((await webhook("refund.processed", pending.payment, { refund: remoteRefund })).status, 200);
        remoteRefund.status = "failed";
        check((await webhook("refund.failed", pending.payment, { refund: remoteRefund })).status, 200);
        saved = await load(pending.order._id);
        check(saved.payment.status, "refunded"); check(saved.payment.refunds.length, 1); check(saved.financialSummary.refundedTotal, 200);
        remoteRefund.status = "processed";
        refundMode = "processed";

        // Refund persistence can fail after the provider accepted the request.
        const lostSave = await init();
        await releaseRazorpayReservation(lostSave.order._id, { expiredOnly: false, reason: "TEST_EXPIRY" });
        const save = Order.prototype.save;
        try {
            Order.prototype.save = function (...args) {
                if (String(this._id) === String(lostSave.order._id) && this.payment.refunds.some(refund => refund.providerRefundId)) throw new Error("Injected refund persistence failure");
                return save.apply(this, args);
            };
            check((await webhook("payment.captured", lostSave.payment)).status, 500);
        } finally { Order.prototype.save = save; }
        check((await load(lostSave.order._id)).payment.refunds[0].providerRefundId, null);
        const beforeRecovery = refunds.size;
        await reconcilePendingRazorpayRefunds();
        check(refunds.size, beforeRecovery);
        check((await load(lostSave.order._id)).payment.status, "refunded");

        // A failed refund does not erase the capture or claim money was returned.
        refundMode = "pending";
        const failedRefund = await init();
        await releaseRazorpayReservation(failedRefund.order._id, { expiredOnly: false, reason: "TEST_EXPIRY" });
        check((await webhook("payment.captured", failedRefund.payment)).status, 200);
        const rejected = refunds.get((await load(failedRefund.order._id)).payment.refunds[0].providerRefundId);
        rejected.status = "failed";
        check((await webhook("refund.failed", failedRefund.payment, { refund: rejected })).status, 200);
        check((await webhook("refund.failed", failedRefund.payment, { refund: rejected })).status, 200);
        saved = await load(failedRefund.order._id);
        check(saved.payment.status, "captured"); check(saved.overallStatus, "HOLD"); check(saved.financialSummary.refundedTotal, 0);
        check(saved.payment.refunds.length, 1);
        refundMode = "processed";

        const concurrentLate = await init(), concurrentBefore = await counts(), concurrentStock = await stock();
        await Order.updateOne({ _id: concurrentLate.order._id }, { $set: { inventoryReservationExpiresAt: new Date(0) } });
        const concurrentLateResults = await Promise.all([callback(concurrentLate.payment), webhook("payment.captured", concurrentLate.payment), webhook("order.paid", concurrentLate.payment)]);
        check(concurrentLateResults.map(response => response.status).sort(), [200, 200, 409]);
        saved = await load(concurrentLate.order._id);
        check(saved.payment.refunds.length, 1); check(saved.payment.transactions.filter(tx => tx.type === "ADVANCE_CAPTURE").length, 1);
        check(saved.payment.status, "refunded"); check(await counts(), concurrentBefore); check(await stock(), concurrentStock + 1);

        // A refund webhook can arrive before its capture webhook.
        for (const refundedAmount of [20000, 5000]) {
            const alreadyRefunded = await init(), beforeRefund = await counts(), beforeStock = await stock();
            alreadyRefunded.payment.amount_refunded = refundedAmount;
            alreadyRefunded.payment.status = refundedAmount === 20000 ? "refunded" : "captured";
            const priorRefund = { id: "rfnd_external" + refunds.size, entity: "refund", payment_id: alreadyRefunded.payment.id,
                amount: refundedAmount, currency: "INR", status: "processed" };
            refunds.set(priorRefund.id, priorRefund);
            check((await webhook("refund.processed", alreadyRefunded.payment, { refund: priorRefund })).status, 200);
            saved = await load(alreadyRefunded.order._id);
            check(saved.inventoryReservationStatus, "released"); check(saved.payment.status, "refunded");
            check(saved.financialSummary.refundedTotal, 200); check(saved.financialSummary.netOnlineAmountRetained, 0);
            check(await counts(), beforeRefund); check(await stock(), beforeStock + 1);
        }

        // Partial refunds remain captured until all captured funds are returned.
        const partialRefund = { id: "rfnd_externalPartial", entity: "refund", payment_id: first.payment.id, amount: 1000, currency: "INR", status: "processed" };
        refunds.set(partialRefund.id, partialRefund);
        first.payment.amount_refunded = 1000;
        check((await webhook("refund.processed", first.payment, { refund: partialRefund })).status, 200);
        check((await webhook("refund.processed", first.payment, { refund: partialRefund })).status, 200);
        saved = await load(first.order._id);
        check(saved.payment.status, "captured"); check(saved.financialSummary.refundedTotal, 10); check(saved.financialSummary.netOnlineAmountRetained, 26);
        const rest = { ...partialRefund, id: "rfnd_externalRest", amount: 2600 };
        refunds.set(rest.id, rest); first.payment.amount_refunded = 3600; first.payment.status = "refunded";
        check((await webhook("refund.processed", first.payment, { refund: rest })).status, 200);
        check((await load(first.order._id)).payment.status, "refunded");
        check((await load(first.order._id)).financialSummary.refundedTotal, 36);
        const unknown = { ...first.payment, id: "pay_unknown", order_id: "order_unknown" };
        check((await webhook("payment.captured", unknown)).status, 503);
        check((await webhook("unhandled.event", first.payment)).status, 200);
        check(refundPosts >= 3, true);
        console.log("PASS: shared capture settlement, concurrent webhook/callback, rollback, pending and late refund recovery");
    } finally { global.fetch = originalFetch; if (previousKey === undefined) delete process.env.RAZORPAY_KEY_ID; else process.env.RAZORPAY_KEY_ID = previousKey; }
};
