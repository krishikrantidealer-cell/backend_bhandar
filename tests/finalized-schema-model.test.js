const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Blog = require("../src/models/Blog");
const Review = require("../src/models/Review");
const Order = require("../src/models/Order");
const ShipmentOperation = require("../src/models/ShipmentOperation");
const { orderDateKey } = require("../src/models/Counter");

test.after(async () => { await mongoose.disconnect(); });

test("shipment identifiers are unique per provider only once assigned", () => {
    const indexes = ShipmentOperation.schema.indexes();
    for (const field of ["providerShipmentId", "awbCode"]) {
        const matches = indexes.filter(([key]) => key.provider === 1 && key[field] === 1);
        assert.equal(matches.length, 1);
        const [, options] = matches[0];
        assert.equal(options.unique, true);
        assert.equal(options.sparse, undefined);
        assert.deepEqual(options.partialFilterExpression, { [field]: { $type: "string", $gt: "" } });
    }
});

test("order sequence dates roll over at midnight in India", () => {
    assert.equal(orderDateKey(new Date("2026-11-19T18:29:59.999Z")), "20261119");
    assert.equal(orderDateKey(new Date("2026-11-19T18:30:00.000Z")), "20261120");
});

function canonicalOrder(overrides = {}) {
    const now = new Date("2026-11-20T10:00:00.000Z");
    const address = { firstName: "Ramesh", lastName: "Kumar", phoneNumber: "+919876543210", addressLine1: "House 24", addressLine2: "", villageArea: "Karnal", city: "Karnal", state: "Haryana", country: "IN", pincode: "132001" };
    const item = { itemOrderId: "ORD-TEST-001", productId: "product-1", categoryId: "category-1", variantId: "variant-1", variantSku: "P000001-V01",
        productSnapshot: { title: "Neem Organic Fertilizer", variantLabel: "1 litre", hsnCode: "30029030", taxRatePercentage: 5, imageObjectName: "Products/P000001/images/mid/image.jpg", categoryName: "Fertilizers" },
        variantSnapshot: { label: "1 litre", unit: "ml", packSize: 250, packSizeUnit: "ml", packQuantity: 4 }, quantity: 1,
        listPrice: 599, discountAmount: 100, discountPercentage: 16.69, unitPrice: 499, taxAmount: 23.76, lineTotal: 499,
        advanceAllocatedAtCheckout: 0, codDueAtCheckout: 499, itemStatus: "CONFIRMED" };
    const financialSummary = { currency: "INR", grossMerchandiseValue: 599, discountTotal: 100, taxTotal: 23.76, deliveryCharges: 0, codCharges: 0,
        originalOrderTotal: 499, advanceAmountDue: 0, onlineAmountCaptured: 0, netOnlineAmountRetained: 0, codDue: 499, cancelledAmount: 0, currentOrderTotal: 499, refundedTotal: 0 };
    const payment = { paymentType: "COD", status: "created", advancePercentage: 0, amountPaid: 0, advanceAmountDue: 0, advanceAmountPaid: 0,
        codDue: 499, codCollected: 0, remainingAmount: 499, paidPercentage: 0, remainingPercentage: 100, provider: "COD", providerOrderId: null, transactions: [], refunds: [] };
    return { schemaVersion: 3, orderNumber: "ORD-TEST", idempotencyKey: "00000000-0000-4000-8000-000000000001", customerId: "customer-1",
        customerSnapshot: { firstName: "Ramesh", lastName: "Kumar", phoneNumber: "+919876543210", email: null }, shippingAddress: address, billingAddress: address,
        items: [item], fulfillments: [], financialSummary, payment, overallStatus: "CONFIRMED",
        statusHistory: [{ status: "CONFIRMED", itemOrderIds: [item.itemOrderId], occurredAt: now, actor: "SYSTEM", note: "Test order" }], placedAt: now, ...overrides };
}

test("blog uses finalized image and featured names", async () => {
    const blog = new Blog({ title: "Guide", slug: "guide", summary: "Summary", content: { format: "TIPTAP_JSON", version: 1, body: { type: "doc", content: [] } }, category: "Crop", featuredImage: { url: "https://example.com/a.webp", altText: "Guide" }, isFeatured: true, status: "PUBLISHED", publishedAt: new Date() });
    await blog.validate();
    assert.equal(blog.image, "https://example.com/a.webp");
    assert.equal(blog.featured, true);
    assert.equal(blog.status, "PUBLISHED");
    assert.equal(blog.content.format, "TIPTAP_JSON");
});

test("review uses finalized identity, status, and deletion fields", async () => {
    const review = new Review({ productId: new mongoose.Types.ObjectId(), customerId: new mongoose.Types.ObjectId(), title: "Great", comment: "Healthy growth within two weeks.", status: "APPROVED", isVerifiedBuyer: true });
    await review.validate();
    assert.ok(review.customerId instanceof mongoose.Types.ObjectId);
    assert.ok(review.productId instanceof mongoose.Types.ObjectId);
    assert.equal(review.status, "APPROVED");
    assert.equal(review.isVerifiedBuyer, true);
    assert.equal(review.isDeleted, false);
    assert.throws(() => new Review({ phoneNumber: "9876543210" }), /phoneNumber/);
    assert.throws(() => new Review({ customerEmail: "private@example.com" }), /customerEmail/);
});

test("order accepts only the final canonical representation", async () => {
    const order = new Order(canonicalOrder());
    await order.validate();
    assert.equal(order.orderNumber, "ORD-TEST");
    assert.equal(order.schemaVersion, 3);
    assert.equal(order.items.length, 1);
    assert.equal(order.items[0].variantSku, "P000001-V01");
    assert.equal(Object.hasOwn(order.items[0].toObject(), "productCode"), false);
    assert.equal(order.financialSummary.currentOrderTotal, 499);
    assert.equal(order.payment.status, "created");
    assert.equal(Object.hasOwn(order.toObject(), "lineItems"), false);
});

test("order rejects legacy root and address fields", async () => {
    assert.throws(() => new Order(canonicalOrder({ name: "legacy" })), /name/);
    const legacyAddress = { ...canonicalOrder().shippingAddress, district: "Rejected" };
    await assert.rejects(new Order(canonicalOrder({ shippingAddress: legacyAddress })).validate(), /shippingAddress/);
});

test("order payment and status transitions preserve canonical values", async () => {
    const order = new Order(canonicalOrder({ overallStatus: "PENDING", items: [{ ...canonicalOrder().items[0], itemStatus: "PENDING" }], statusHistory: [{ status: "PENDING", itemOrderIds: ["ORD-TEST-001"], occurredAt: new Date(), actor: "SYSTEM", note: "Reserved" }] }));
    order.setPaymentStatus("CAPTURED", { amountPaid: 499, advanceAmountPaid: 499, remainingAmount: 0, paidPercentage: 100, remainingPercentage: 0, provider: "RAZORPAY", paymentType: "PREPAID" });
    order.setOverallStatus("CONFIRMED", { note: "Payment captured" });
    await order.validate();
    assert.equal(order.payment.status, "captured");
    assert.equal(order.overallStatus, "CONFIRMED");
    assert.equal(order.statusHistory.at(-1).status, "CONFIRMED");
});

test("order persists only exact lowercase payment statuses", async () => {
    for (const status of ["created", "authorized", "captured", "refunded", "failed"]) {
        const order = new Order(canonicalOrder({ orderNumber: `TEST-${status}`, idempotencyKey: `00000000-0000-4000-8000-0000000000${status.length}`, payment: { ...canonicalOrder().payment, status } }));
        await order.validate();
        assert.equal(order.payment.status, status);
    }
    await assert.rejects(new Order(canonicalOrder({ payment: { ...canonicalOrder().payment, status: "CAPTURED" } })).validate(), /payment.status/);
});

test("Razorpay signature checks reject malformed signatures and tampered payloads", () => {
    const { validRazorpaySignature } = require("../src/controllers/orderController");
    const { createHmac } = require("node:crypto");
    const body = Buffer.from('{"event":"payment.captured"}');
    const secret = "verification-only-secret";
    const signature = createHmac("sha256", secret).update(body).digest("hex");
    assert.equal(validRazorpaySignature(signature, body, secret), true);
    assert.equal(validRazorpaySignature(signature + "junk", body, secret), false);
    assert.equal(validRazorpaySignature(signature, Buffer.from("changed"), secret), false);
    assert.equal(validRazorpaySignature(signature, body, "different-secret"), false);
});

test("checkout address validates only canonical customer address fields", async () => {
    const Customer = require("../src/models/Customer");
    const { checkoutAddress } = require("../src/controllers/orderController");
    const customer = new Customer({ firstName: "Ramesh", lastName: "Kumar", phoneNumber: "+919876543210" });
    await assert.rejects(checkoutAddress({}, customer), error => error.statusCode === 400);
    const address = await checkoutAddress({ firstName: "Ramesh", phoneNumber: "+919876543210", addressLine1: "House 24", city: "Karnal", state: "Haryana", pincode: "132001", country: "IN" }, customer);
    assert.equal(address.addressLine1, "House 24");
    assert.equal(address.phoneNumber, "+919876543210");
    await assert.rejects(checkoutAddress({ addressLine1: "House 24", city: "Karnal", state: "Haryana", pincode: "132001", country: "IN", district: "Rejected" }, customer), error => error.statusCode === 400);
});

test("paise allocation preserves totals without negative rounding remainders", () => {
    const { allocatePaise } = require("../src/controllers/orderController");
    assert.deepEqual(allocatePaise(2, [1, 1, 1]), [1, 1, 0]);
    assert.deepEqual(allocatePaise(1, [0, 0, 1]), [0, 0, 1]);
    assert.deepEqual(allocatePaise(100, [3, 7]), [30, 70]);
    assert.throws(() => allocatePaise(1, [0, 0]));
});

test("financial recalculation preserves original total without adding inclusive GST twice", () => {
    const base = canonicalOrder();
    const order = new Order(canonicalOrder({ items: [{ ...base.items[0], quantity: 2, listPrice: 599, lineTotal: 998, taxAmount: 47.52 }], financialSummary: { ...base.financialSummary, originalOrderTotal: 1028, codCharges: 30, cancelledAmount: 100 } }));
    assert.equal(order.recalculateFinancialSummary(), 928);
    assert.equal(order.financialSummary.originalOrderTotal, 1028);
    assert.equal(order.financialSummary.discountTotal, 200);
    assert.equal(order.financialSummary.taxTotal, 47.52);
});

test("runtime configuration permits development console OTP and rejects weak secrets", () => {
    const { validateRuntimeConfig } = require("../src/config/runtimeConfig");
    const env = { NODE_ENV: "development", OTP_DELIVERY_MODE: "console", MONGODB_URI: "mongodb://localhost/test", REDIS_URL: "redis://localhost:6379", JWT_SECRET: "verification-secret-with-at-least-32-bytes", GCS_BUCKET_NAME: "verification" };
    assert.equal(validateRuntimeConfig(env).otpDeliveryMode, "console");
    assert.throws(() => validateRuntimeConfig({ ...env, JWT_SECRET: "weak" }), /32 bytes/);
    assert.throws(() => validateRuntimeConfig({ ...env, NODE_ENV: "production" }), /Console OTP/);
    assert.throws(() => validateRuntimeConfig({ ...env, PORT: "0" }), /PORT/);
});

test("request validation enforces minimum array lengths", () => {
    const validate = require("../src/middleware/validateRequest")({ body: { items: { type: "array", minItems: 1 } } });
    let error;
    validate({ body: { items: [] } }, {}, value => { error = value; });
    assert.equal(error.status, 400);
});

test("request validation rejects integer strings outside the safe numeric range", () => {
    const validate = require("../src/middleware/validateRequest")({ query: { page: { type: "integer", min: 1 } } });
    for (const page of ["9".repeat(400), String(Number.MAX_SAFE_INTEGER + 1), Infinity]) {
        let error;
        validate({ query: { page } }, {}, value => { error = value; });
        assert.equal(error.status, 400);
    }
});

test("unavailable dependencies return 503 with sanitized errors", () => {
    const handler = require("../src/middleware/errorHandler");
    let status, body;
    handler(Object.assign(new Error("private connection information"), { status: 503 }), { headers: {}, method: "GET", requestId: "verification" }, { status(value) { status = value; return this; }, json(value) { body = value; } }, () => {});
    assert.equal(status, 503);
    assert.equal(body.message, "Service temporarily unavailable");
    assert.equal(JSON.stringify(body).includes("private connection"), false);
});

test("client-safe domain errors preserve stable conflict codes", () => {
    const handler = require("../src/middleware/errorHandler");
    let status, body;
    handler(Object.assign(new Error("duplicate taxonomy slug"), { status: 409, code: "SLUG_CONFLICT" }),
        { headers: {}, method: "POST", requestId: "verification" },
        { status(value) { status = value; return this; }, json(value) { body = value; } },
        () => {});
    assert.equal(status, 409);
    assert.equal(body.code, "SLUG_CONFLICT");
    assert.equal(body.message, "Request conflicts with the current resource state");
    assert.equal(JSON.stringify(body).includes("duplicate taxonomy slug"), false);
});
