const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { orderDateKey } = require("../src/models/Counter");

module.exports = async function verifyCod({ http, check, admin, token, customerId, addr, makeProduct, scoped, models }) {
    const { Product, Customer, Coupon, Cart, Order, Counter } = models;
    const fixture = async (code, price = 50, stock = 100) => Product.create(makeProduct(code, { variants: [{ sku: code + "-V01", label: "Test pack", isDefault: true,
        packSize: 1, packSizeUnit: "kg", productWeight: 1, dimensions: { length: 10, width: 10, height: 10 }, displayRate: price,
        printedMrp: price + 10, pricePerBaseUnit: price, gstPercentage: 5, stock }] }));
    const product = await fixture("PCOD001");
    const extra = await fixture("PCOD002");
    const line = { productId: String(product._id), variantId: String(product.variants[0]._id), quantity: 2 };
    const extraLine = { productId: String(extra._id), variantId: String(extra.variants[0]._id), quantity: 1 };
    const body = (lines = [line], couponCode = "") => ({ paymentType: "COD", shippingAddress: addr, items: lines, couponCode });
    const submit = (payload, key = randomUUID(), session = token) => http("POST", "/api/orders", payload, session, { "Idempotency-Key": key });
    const stock = async () => (await Product.findById(product._id)).variants[0].stock;
    const orders = async () => (await Customer.findByAnyId(customerId)).totalOrders;
    const counterId = `orderNumber:${orderDateKey(new Date())}`;
    const seq = async () => (await Counter.findById(counterId))?.seq || 0;
    const cart = async () => Cart.collection.findOne({ customerId });
    const customerBefore = await orders();
    const couponBefore = (await Coupon.findOne({ code: "CHECK20" })).timesUsed;
    const seqBefore = await seq();
    await http("DELETE", "/api/cart", undefined, token);
    check((await http("POST", "/api/orders", body(), token)).status, 400, "COD checkout requires a retry key");
    check((await submit(body(), "invalid-key")).status, 400);
    check((await submit(body(), randomUUID(), admin)).status, 403);
    check((await submit(body([line], "MISSING-COUPON"))).status, 400);
    check((await submit({ ...body(), items: null })).status, 400);
    check((await submit(body([{ ...line, quantity: true }]))).status, 400);
        check((await submit(body([{ ...line, price: 1 }]))).status, 400, "Client prices are never accepted as checkout input");
    for (const coupon of [{ code: "EXPIRED6", endDate: new Date(1000) }, { code: "INACTIVE6", status: "INACTIVE" }, { code: "MINIMUM6", minimumPurchase: 1000 }]) {
        await Coupon.create({ valueType: "PERCENTAGE", value: 10, startDate: new Date(0), ...coupon });
        check((await submit(body([line], coupon.code))).status, 400);
    }
    await Product.updateOne({ _id: extra._id }, { $set: { "variants.0.paymentMethod": "ONLINE" } });
    check((await submit(body([line, extraLine]))).status, 400, "COD eligibility applies to every item");
    await Product.updateOne({ _id: extra._id }, { $set: { "variants.0.paymentMethod": "BOTH" } });
    check(await stock(), 100);
    check((await http("POST", "/api/cart/items", line, token)).status, 200);
    check((await http("POST", "/api/cart/items", extraLine, token)).status, 200);

    const key = randomUUID();
    const payload = body([line], "CHECK20");
    const duplicates = await Promise.all(Array.from({ length: 4 }, () => submit(payload, key)));
    check(duplicates.map(r => r.status), [201, 201, 201, 201], "Concurrent duplicate checkout requests succeed as one order");
    check(new Set(duplicates.map(r => r.body.order._id)).size, 1);
    check(duplicates.filter(r => !r.body.operation.replayed).length, 1);
    check(await Order.countDocuments({ customerId, idempotencyKey: key }), 1);
    check(await stock(), 98);
    check(await orders(), customerBefore + 1);
    check((await Coupon.findOne({ code: "CHECK20" })).timesUsed, couponBefore + 1);
    check(await seq(), seqBefore + 1);
    const saved = await Order.findOne({ customerId, idempotencyKey: key });
    check(saved.overallStatus, "CONFIRMED");
    check(saved.payment.status, "created");
    check(saved.financialSummary.originalOrderTotal, 80);
    check(saved.financialSummary.grossMerchandiseValue, 120);
    check(saved.financialSummary.discountTotal, 40);
    check(saved.financialSummary.taxTotal, 3.81);
    check(saved.financialSummary.codCharges, 0);
    check((await cart()).items.map(x => String(x.productId)), [String(extra._id)], "Unpurchased cart lines survive checkout");
    check((await submit(body([{ ...line, quantity: 3 }], "CHECK20"), key)).status, 409);
    check((await submit({ ...payload, shippingAddress: { ...addr, city: "Changed" } }, key)).status, 409);
    check((await submit({ ...payload, couponCode: "" }, key)).status, 409);
    check((await submit({ ...payload, note: "different" }, key)).status, 409);
    check((await submit(body([{ ...line, variantId: new mongoose.Types.ObjectId().toString() }], "CHECK20"), key)).status, 409);
    check((await submit(payload, key.toUpperCase())).body.operation.replayed, true);
    await Product.updateOne({ _id: product._id }, { $set: { status: "INACTIVE", "variants.0.stock": 0, "variants.0.displayRate": 55 } });
    check((await submit(payload)).status, 404, "A new checkout cannot buy an inactive product");
    const historicalReplay = await submit(payload, key);
    check(historicalReplay.status, 201, "A committed order replays after catalog changes");
    check(historicalReplay.body.operation.replayed, true);
    check(historicalReplay.body.order.financialSummary.originalOrderTotal, 80);
    check(await orders(), customerBefore + 1);
    await Product.updateOne({ _id: product._id }, { $set: { status: "ACTIVE", "variants.0.stock": 98, "variants.0.displayRate": 50 } });
    const duplicate = saved.toObject(); delete duplicate._id;
    await assert.rejects(Order.create({ ...duplicate, orderNumber: "DUPLICATE-KEY-MUST-FAIL" }), error => error.code === 11000);

    const second = await Customer.create({ firstName: "Second", lastName: "Buyer", phoneNumber: "9876543212", isPhoneVerified: true,
        addresses: [{ ...addr, phoneNumber: "9876543212" }] });
    const secondToken = jwt.sign({ id: String(second._id), role: "customer" }, process.env.JWT_ACCESS_SECRET, { expiresIn: "10m" });
    await scoped.setEx("session:" + secondToken, 600, JSON.stringify({ customerId: String(second._id), role: "customer" }));
    check((await submit(body([{ ...line, quantity: 1 }]), key, secondToken)).status, 201, "Keys are scoped to a customer");
    check(await Order.countDocuments({ idempotencyKey: key }), 2);

    await Coupon.create({ code: "COD10", valueType: "PERCENTAGE", value: 10, startDate: new Date(0) });
    await Product.updateOne({ _id: product._id }, { $set: { "variants.0.stock": 1 } });
    const beforeLast = { customer: await orders(), sequence: await seq() };
    const last = await Promise.all([submit(body([{ ...line, quantity: 1 }], "COD10")), submit(body([{ ...line, quantity: 1 }], "COD10"))]);
    check(last.map(r => r.status).sort(), [201, 409], "Only one checkout wins the last stock unit");
    check(await stock(), 0);
    check(await orders(), beforeLast.customer + 1);
    check(await seq(), beforeLast.sequence + 1);
    check((await Coupon.findOne({ code: "COD10" })).timesUsed, 1);

    await Product.updateOne({ _id: product._id }, { $set: { "variants.0.stock": 10 } });
    const beforeParallel = { customer: await orders(), sequence: await seq() };
    const parallel = await Promise.all(Array.from({ length: 5 }, () => submit(body([{ ...line, quantity: 1 }], "COD10"))));
    check(parallel.map(r => r.status), [201, 201, 201, 201, 201]);
    check(new Set(parallel.map(r => r.body.orderNumber)).size, 5, "Committed concurrent order numbers are unique");
    check(parallel.every(({ body }) => /^ORD-\d{8}-\d{6}$/.test(body.orderNumber)
        && body.order.items[0].itemOrderId === `${body.orderNumber}-001`), true);
    check(await stock(), 5);
    check(await orders(), beforeParallel.customer + 5);
    check(await seq(), beforeParallel.sequence + 5);
    check((await Coupon.findOne({ code: "COD10" })).timesUsed, 6);

    const lastSequence = await seq();
    await Counter.updateOne({ _id: counterId }, { $set: { seq: 0 } });
    const caughtUp = await submit(body([{ ...extraLine, quantity: 1 }]));
    check(caughtUp.status, 201);
    check(Number(caughtUp.body.orderNumber.split("-").at(-1)), lastSequence + 1, "Existing order numbers establish the minimum sequence");

    await http("DELETE", "/api/cart", undefined, token);
    check((await http("POST", "/api/cart/items", line, token)).status, 200);
    await Coupon.create({ code: "FAIL10", valueType: "PERCENTAGE", value: 10, startDate: new Date(0) });
    const beforeFailure = { stock: await stock(), customer: await orders(), sequence: await seq(), cart: await cart(), count: await Order.countDocuments({}) };
    const failureKey = randomUUID();
    const updateCoupon = Coupon.updateOne;
    try {
        Coupon.updateOne = function (filter, ...args) { if (filter.code === "FAIL10") throw new Error("Injected post-inventory failure"); return updateCoupon.call(this, filter, ...args); };
        const failed = await submit(body([line], "FAIL10"), failureKey);
        check(failed.status, 500);
        check(failed.body.message, "Internal server error");
    } finally { Coupon.updateOne = updateCoupon; }
    check(await stock(), beforeFailure.stock, "Aborted inventory changes roll back");
    check(await orders(), beforeFailure.customer);
    check(await seq(), beforeFailure.sequence, "Aborted order-number increments roll back");
    check(await cart(), beforeFailure.cart, "Aborted cart changes roll back");
    check(await Order.countDocuments({}), beforeFailure.count);
    check((await Coupon.findOne({ code: "FAIL10" })).timesUsed, 0);
    check((await submit(body([line], "FAIL10"), failureKey)).status, 201, "Same key can retry after a rolled-back attempt");
    check((await submit(body([line], "FAIL10"), failureKey)).body.operation.replayed, true);
    check((await Coupon.findOne({ code: "FAIL10" })).timesUsed, 1);

    await Coupon.create({ code: "RETRY10", valueType: "PERCENTAGE", value: 10, startDate: new Date(0) });
    const beforeRetry = { customer: await orders(), sequence: await seq(), stock: await stock() };
    let transientAttempts = 0;
    try {
        Coupon.updateOne = function (filter, ...args) {
            if (filter.code === "RETRY10" && transientAttempts++ === 0) throw new mongoose.mongo.MongoServerError({ message: "Injected transaction retry", code: 112, errorLabels: ["TransientTransactionError"] });
            return updateCoupon.call(this, filter, ...args);
        };
        check((await submit(body([{ ...line, quantity: 1 }], "RETRY10"))).status, 201);
    } finally { Coupon.updateOne = updateCoupon; }
    check(transientAttempts >= 2, true, "Transient transaction failure is retried");
    check(await orders(), beforeRetry.customer + 1);
    check(await seq(), beforeRetry.sequence + 1);
    check(await stock(), beforeRetry.stock - 1);
    check((await Coupon.findOne({ code: "RETRY10" })).timesUsed, 1, "A transaction retry increments coupon usage once");

    await http("DELETE", "/api/cart", undefined, token);
    check((await http("POST", "/api/cart/items", { ...line, quantity: 1 }, token)).status, 200);
    const editKey = randomUUID();
    const saveOrder = Order.prototype.save;
    let cartEdited = false;
    try {
        Order.prototype.save = async function (...args) {
            if (this.idempotencyKey === editKey && !cartEdited) {
                cartEdited = true;
                check((await http("POST", "/api/cart/items", { ...line, quantity: 1 }, token)).status, 200);
                check((await http("POST", "/api/cart/items", extraLine, token)).status, 200);
            }
            return saveOrder.apply(this, args);
        };
        check((await submit(body([{ ...line, quantity: 1 }]), editKey)).status, 201);
    } finally { Order.prototype.save = saveOrder; }
    check(cartEdited, true);
    check((await cart()).items.map(item => [String(item.productId), item.quantity]), [[String(product._id), 1], [String(extra._id), 1]], "Concurrent additions survive confirmation, including the purchased variant");
    const cartKey = randomUUID();
    const cartCheckout = { paymentType: "COD", shippingAddress: addr };
    let implicitEdited = false, fromCart;
    try {
        Order.prototype.save = async function (...args) {
            if (this.idempotencyKey === cartKey && !implicitEdited) {
                implicitEdited = true;
                check((await http("POST", "/api/cart/items", extraLine, token)).status, 200);
            }
            return saveOrder.apply(this, args);
        };
        fromCart = await submit(cartCheckout, cartKey);
    } finally { Order.prototype.save = saveOrder; }
    check(fromCart.status, 201);
    check(fromCart.body.order.items.length, 2);
    check(fromCart.body.order.items.every(item => item.quantity === 1), true, "A transaction retry does not expand the original cart purchase");
    check((await cart()).items.map(item => [String(item.productId), item.quantity]), [[String(extra._id), 1]], "Only quantities added during implicit checkout remain");
    check((await http("POST", "/api/cart/items", extraLine, token)).status, 200);
    const cartReplay = await submit(cartCheckout, cartKey);
    check(cartReplay.body.order._id, fromCart.body.order._id);
    check(cartReplay.body.operation.replayed, true);
    check((await cart()).items.length, 1, "A cart-checkout replay preserves items added after confirmation");
    check((await cart()).items[0].quantity, 2);
    check((await submit(cartCheckout)).status, 201);
    check((await cart()).items.length, 0, "A full cart checkout without concurrent additions clears the cart");

    const pennies = await Promise.all([fixture("PENNY001", 0.01), fixture("PENNY002", 0.01), fixture("PENNY003", 0.01)]);
    await Coupon.create({ code: "PENNY2", valueType: "FIXED_AMOUNT", value: 0.02, startDate: new Date(0) });
    const pennyLines = pennies.map(p => ({ productId: String(p._id), variantId: String(p.variants[0]._id), quantity: 1 }));
    const penny = await submit(body(pennyLines, "PENNY2"));
    check(penny.status, 201);
    check(penny.body.order.financialSummary.currentOrderTotal, 0.01);
    check(penny.body.order.items.every(item => item.lineTotal >= 0), true);
    check(Math.round(penny.body.order.items.reduce((sum, item) => sum + item.lineTotal, 0) * 100), 1, "Penny discount allocations sum to the exact order total");
    check(penny.body.order.financialSummary.codCharges, 0);
    const grouped = await require("../src/controllers/orderController").calculateOrderTotals([
        { ...extraLine, productId: extraLine.productId.toUpperCase(), variantId: extraLine.variantId.toUpperCase() },
        { productId: extraLine.productId, variantId: extraLine.variantId, quantity: 1 }
    ], "", null, "COD");
    check(grouped.verifiedItems.length, 1, "Variant-ID casing cannot split one stock identity");
    check(grouped.verifiedItems[0].quantity, 2);
};
