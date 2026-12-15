require("dotenv").config({ quiet: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, randomBytes } = require("node:crypto");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");

test("Module 5: checkout quote, shipping boundary, COD quote redemption, concurrency, and paise rounding", async (t) => {
    const run = randomUUID().replaceAll("-", "");
    const { database, connectTestDatabase, releaseTestDatabase } = require("./test-database");
    const prefix = `${database}:${run}:`;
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

    await connectTestDatabase();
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
    const Coupon = require("../src/models/Coupon");
    const Cart = require("../src/models/Cart");
    const Order = require("../src/models/Order");
    const CheckoutQuote = require("../src/models/CheckoutQuote");
    const {
        setShippingQuoteProvider,
        resetShippingQuoteProvider,
    } = require("../src/services/shippingQuoteService");
    const {
        calculateOrderTotals,
        buildFinancialSummary,
        buildPaymentSnapshot,
    } = require("../src/services/checkoutCalculator");

    await Promise.all([
        Customer.createIndexes(),
        Category.createIndexes(),
        Product.createIndexes(),
        Coupon.createIndexes(),
        Cart.createIndexes(),
        Order.createIndexes(),
        CheckoutQuote.createIndexes(),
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
        resetShippingQuoteProvider();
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
        await releaseTestDatabase();
    });

    async function http(method, path, body, token, headers = {}) {
        const res = await fetch(`${base}${path}`, {
            method,
            headers: {
                ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
                ...headers,
            },
            body: body !== undefined ? JSON.stringify(body) : undefined,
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

    const adminEmail = `admin-${run}@krishibhandar.test`;
    const adminPassword = `AdminPass!${run.slice(0, 8)}`;
    await Customer.create({
        phoneNumber: "+919000000099",
        email: adminEmail,
        passwordHash: await bcrypt.hash(adminPassword, 10),
        role: "ADMIN",
        accountStatus: "ACTIVE",
        firstName: "Admin",
        lastName: "User",
    });
    const adminLogin = await http("POST", "/api/auth/login", { email: adminEmail, password: adminPassword });
    assert.equal(adminLogin.res.status, 200);
    const adminToken = adminLogin.data.token || adminLogin.data.accessToken;

    const validAddress = {
        firstName: "Asha",
        lastName: "Patel",
        phoneNumber: "+919876543210",
        addressLine1: "14 Mandi Road",
        city: "Indore",
        state: "Madhya Pradesh",
        country: "IN",
        pincode: "452001",
        isDefault: true,
    };

    const custA = await loginCustomer("+919876543210");
    const updA = await Customer.updateOne(
        { phoneNumber: "+919876543210" },
        { $set: { firstName: "Asha", lastName: "Patel", addresses: [validAddress], isProfileComplete: true } }
    );
    assert.equal(updA.matchedCount, 1);

    const custB = await loginCustomer("+919876543211");
    const updB = await Customer.updateOne(
        { phoneNumber: "+919876543211" },
        { $set: { firstName: "Ravi", lastName: "Verma", addresses: [{ ...validAddress, firstName: "Ravi", lastName: "Verma", phoneNumber: "+919876543211" }], isProfileComplete: true } }
    );
    assert.equal(updB.matchedCount, 1);

    const category = await Category.create({
        name: "Seeds",
        slug: `seeds-${run}`,
        subCategories: [],
    });
    // Fixture URLs exercise catalog and order responses without touching GCS.
    const gallery = label => ({
        originalObjectName: `https://example.invalid/${label}-original.webp`,
        midObjectName: `https://example.invalid/${label}-mid.webp`,
        lowObjectName: `https://example.invalid/${label}-low.webp`,
    });
    const initialImage = gallery("initial");
    const product = await Product.create({
        title: "Hybrid Cotton Seed",
        slug: `hybrid-cotton-${run}`,
        categoryId: category._id,
        hsnCode: "1209",
        status: "ACTIVE",
        isDeleted: false,
        productImages: [initialImage],
        variants: [
            {
                sku: `SKU-A-${run.slice(0, 6)}`,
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
            },
            {
                sku: `SKU-LAST-${run.slice(0, 6)}`,
                label: "1 kg",
                packSize: 1,
                packSizeUnit: "kg",
                packQuantity: 1,
                productWeight: 1000,
                printedMrp: 900,
                displayRate: 800,
                pricePerBaseUnit: 0.8,
                gstPercentage: 5,
                stock: 1,
                isActive: true,
                paymentMethod: "COD",
                isPrepaidAllowed: false,
                isPartialPaymentAllowed: false,
            },
        ],
    });
    const variantA = product.variants[0];
    const variantLast = product.variants[1];

    const coupon = await Coupon.create({
        code: `SAVE50_${run.slice(0, 4).toUpperCase()}`,
        valueType: "FIXED_AMOUNT",
        value: 50,
        minimumPurchase: 300,
        status: "ACTIVE",
        startDate: new Date(Date.now() - 60000),
        endDate: new Date(Date.now() + 3600000),
    });

    // 1. Default runtime without configured shipping provider -> 503 SHIPPING_QUOTE_UNCONFIGURED
    resetShippingQuoteProvider();
    const unconfigured = await http("POST", "/api/checkout/quote", {
        paymentType: "COD",
        items: [{ productId: String(product._id), variantId: String(variantA._id), quantity: 2 }],
        shippingAddress: validAddress,
        couponCode: coupon.code,
    }, custA.token);
    assert.equal(unconfigured.res.status, 503, JSON.stringify(unconfigured.data));
    assert.equal(unconfigured.data.code, "SHIPPING_QUOTE_UNCONFIGURED");

    // 2. Auth and role gates
    const unauth = await http("POST", "/api/checkout/quote", { paymentType: "COD", shippingAddress: validAddress });
    assert.equal(unauth.res.status, 401);

    const adminDenied = await http("POST", "/api/checkout/quote", { paymentType: "COD", shippingAddress: validAddress }, adminToken);
    assert.equal(adminDenied.res.status, 403);

    // 3. Shipping provider failure modes
    setShippingQuoteProvider(async () => ({ serviceable: false }));
    const unserviceable = await http("POST", "/api/checkout/quote", {
        paymentType: "COD",
        items: [{ productId: String(product._id), variantId: String(variantA._id), quantity: 1 }],
        shippingAddress: validAddress,
    }, custA.token);
    assert.equal(unserviceable.res.status, 409);
    assert.equal(unserviceable.data.code, "DELIVERY_UNSERVICEABLE");

    setShippingQuoteProvider(async () => { throw new Error("provider timeout"); });
    const unavailable = await http("POST", "/api/checkout/quote", {
        paymentType: "COD",
        items: [{ productId: String(product._id), variantId: String(variantA._id), quantity: 1 }],
        shippingAddress: validAddress,
    }, custA.token);
    assert.equal(unavailable.res.status, 503);
    assert.equal(unavailable.data.code, "SHIPPING_QUOTE_UNAVAILABLE");

    setShippingQuoteProvider(async () => ({ serviceable: true, deliveryCharges: -10 }));
    const malformed = await http("POST", "/api/checkout/quote", {
        paymentType: "COD",
        items: [{ productId: String(product._id), variantId: String(variantA._id), quantity: 1 }],
        shippingAddress: validAddress,
    }, custA.token);
    assert.equal(malformed.res.status, 502);
    assert.equal(malformed.data.code, "SHIPPING_QUOTE_INVALID");

    // 4. Authoritative quote via Cart without mutating stock, cart, or coupon counters
    setShippingQuoteProvider(async (reqCtx) => ({
        provider: "MOCK_SHIPPING",
        carrier: "Mock Surface",
        serviceable: true,
        deliveryCharges: 60,
        codCharges: reqCtx.paymentType === "COD" ? 25 : 0,
        estimatedDays: 4,
    }));

    await Cart.create({
        customerId: custA.customerId,
        items: [{
            productId: product._id,
            variantId: variantA._id,
            variantSku: variantA.sku,
            quantity: 2,
        }],
        couponCode: coupon.code,
    });

    const quoteRes = await http("POST", "/api/checkout/quote", {
        paymentType: "COD",
        shippingAddress: validAddress,
    }, custA.token);
    assert.equal(quoteRes.res.status, 201);
    assert.equal(quoteRes.res.headers.get("cache-control"), "private, no-store");
    const quote = quoteRes.data.data;
    assert.ok(quote.quoteId.startsWith("QT-"));
    assert.equal(quote.pricing.subtotal, 800);
    assert.equal(quote.pricing.discountAmount, 50);
    assert.equal(quote.pricing.deliveryCharges, 0);
    assert.equal(quote.pricing.codCharges, 0);
    assert.equal(quote.pricing.total, 750);
    assert.equal(quote.pricing.amountDue, 0);
    assert.equal(quote.pricing.codDue, 750);
    assert.deepEqual(quote.allowedPaymentTypes, ["PREPAID", "PARTIAL", "COD"]);
    assert.equal(quote.packageSummary.totalWeightGrams, 1000);
    assert.equal(quote.packageSummary.hasCompleteMeasurements, false);

    // Verify non-mutation
    const productAfterQuote = await Product.findById(product._id).lean();
    assert.equal(productAfterQuote.variants[0].stock, 10);
    const couponAfterQuote = await Coupon.findById(coupon._id).lean();
    assert.equal(couponAfterQuote.timesUsed, 0);
    const cartAfterQuote = await Cart.findOne({ customerId: custA.customerId }).lean();
    assert.equal(cartAfterQuote.items.length, 1);

    // 5. Quote ownership & mismatch checks on POST /api/orders
    const crossCustomer = await http("POST", "/api/orders", {
        paymentType: "COD",
        quoteId: quote.quoteId,
        items: [{ productId: String(product._id), variantId: String(variantA._id), quantity: 2 }],
        shippingAddress: validAddress,
        couponCode: coupon.code,
    }, custB.token, { "Idempotency-Key": randomUUID() });
    assert.equal(crossCustomer.res.status, 404);
    assert.equal(crossCustomer.data.code, "QUOTE_NOT_FOUND");

    const itemMismatch = await http("POST", "/api/orders", {
        paymentType: "COD",
        quoteId: quote.quoteId,
        items: [{ productId: String(product._id), variantId: String(variantA._id), quantity: 1 }],
        shippingAddress: validAddress,
        couponCode: coupon.code,
    }, custA.token, { "Idempotency-Key": randomUUID() });
    assert.equal(itemMismatch.res.status, 409);
    assert.equal(itemMismatch.data.code, "QUOTE_MISMATCH");

    const addrMismatch = await http("POST", "/api/orders", {
        paymentType: "COD",
        quoteId: quote.quoteId,
        shippingAddress: { ...validAddress, pincode: "452002" },
    }, custA.token, { "Idempotency-Key": randomUUID() });
    assert.equal(addrMismatch.res.status, 409);
    assert.equal(addrMismatch.data.code, "QUOTE_MISMATCH");

    // 6. Stale quote when catalog price changes (transaction rolls back usedAt)
    await Product.updateOne(
        { _id: product._id, "variants._id": variantA._id },
        { $set: { "variants.$.displayRate": 450 } }
    );
    const staleRes = await http("POST", "/api/orders", {
        paymentType: "COD",
        quoteId: quote.quoteId,
        shippingAddress: validAddress,
    }, custA.token, { "Idempotency-Key": randomUUID() });
    assert.equal(staleRes.res.status, 409);
    assert.equal(staleRes.data.code, "QUOTE_STALE");
    const quoteAfterRollback = await CheckoutQuote.findOne({ quoteId: quote.quoteId }).lean();
    assert.equal(quoteAfterRollback.usedAt, null);

    // Restore original price and place COD order with quoteId + idempotent replay + reuse block
    await Product.updateOne(
        { _id: product._id, "variants._id": variantA._id },
        { $set: { "variants.$.displayRate": 400 } }
    );
    const orderIdemKey = randomUUID();
    const orderRes = await http("POST", "/api/orders", {
        paymentType: "COD",
        quoteId: quote.quoteId,
        shippingAddress: validAddress,
    }, custA.token, { "Idempotency-Key": orderIdemKey });
    assert.equal(orderRes.res.status, 201);
    assert.equal(orderRes.data.operation.replayed, false);
    assert.equal(orderRes.data.order.financialSummary.deliveryCharges, 0);
    assert.equal(orderRes.data.order.financialSummary.codCharges, 0);
    assert.equal(orderRes.data.order.financialSummary.originalOrderTotal, 750);
    assert.equal(orderRes.data.order.financialSummary.codDue, 750);
    const createdOrderId = orderRes.data.order._id || orderRes.data.order.id || orderRes.data.order.orderNumber;
    const adminPlacedOrder = await http("GET", `/api/orders/${createdOrderId}`, undefined, adminToken);
    assert.equal(adminPlacedOrder.data.data.financialSummary.providerDeliveryCost, 60);
    assert.equal(adminPlacedOrder.data.data.financialSummary.providerCodCost, 25);
    const readPlacedOrder = () => http("GET", `/api/orders/${createdOrderId}`, undefined, custA.token);
    const firstOrderDetail = await readPlacedOrder();
    assert.equal(firstOrderDetail.res.status, 200);
    assert.equal(firstOrderDetail.data.data.items[0].productSnapshot.imageObjectName, initialImage.lowObjectName);

    const replacement = gallery("replacement");
    const changedImage = await http("PUT", `/api/products/${product._id}`, {
        productImages: [{ _id: String(product.productImages[0]._id), ...replacement }],
    }, adminToken);
    assert.equal(changedImage.res.status, 200);
    const publicProduct = await http("GET", `/api/products/${product.slug}`);
    assert.equal(publicProduct.res.status, 200);
    for (const [field, url] of Object.entries(replacement)) {
        assert.equal(publicProduct.data.product.productImages[0][field], url);
    }
    const historical = await readPlacedOrder();
    assert.equal(historical.res.status, 200);
    assert.equal(historical.data.data.items[0].productSnapshot.imageObjectName, initialImage.lowObjectName);

    const replayOrder = await http("POST", "/api/orders", {
        paymentType: "COD",
        quoteId: quote.quoteId,
        shippingAddress: validAddress,
    }, custA.token, { "Idempotency-Key": orderIdemKey });
    assert.equal(replayOrder.res.status, 201);
    assert.equal(replayOrder.data.operation.replayed, true);

    const conflictKey = await http("POST", "/api/orders", {
        paymentType: "COD",
        shippingAddress: { ...validAddress, pincode: "452002" },
    }, custA.token, { "Idempotency-Key": orderIdemKey });
    assert.equal(conflictKey.res.status, 409);
    assert.equal(conflictKey.data.code, "IDEMPOTENCY_KEY_REUSED");

    const reuseQuote = await http("POST", "/api/orders", {
        paymentType: "COD",
        quoteId: quote.quoteId,
        items: [{ productId: String(product._id), variantId: String(variantA._id), quantity: 2 }],
        shippingAddress: validAddress,
        couponCode: coupon.code,
    }, custA.token, { "Idempotency-Key": randomUUID() });
    assert.equal(reuseQuote.res.status, 409);
    assert.equal(reuseQuote.data.code, "QUOTE_ALREADY_USED");

    // Expired quote check
    const expQuoteRes = await http("POST", "/api/checkout/quote", {
        paymentType: "COD",
        items: [{ productId: String(product._id), variantId: String(variantA._id), quantity: 1 }],
        shippingAddress: validAddress,
    }, custA.token);
    assert.equal(expQuoteRes.res.status, 201);
    await CheckoutQuote.updateOne(
        { quoteId: expQuoteRes.data.data.quoteId },
        { $set: { expiresAt: new Date(Date.now() - 1000) } }
    );
    const expiredOrder = await http("POST", "/api/orders", {
        paymentType: "COD",
        quoteId: expQuoteRes.data.data.quoteId,
        items: [{ productId: String(product._id), variantId: String(variantA._id), quantity: 1 }],
        shippingAddress: validAddress,
    }, custA.token, { "Idempotency-Key": randomUUID() });
    assert.equal(expiredOrder.res.status, 409);
    assert.equal(expiredOrder.data.code, "QUOTE_EXPIRED");

    // Stale package weight/dimensions invalidates quote even when price/total is unchanged
    const pkgQuoteRes = await http("POST", "/api/checkout/quote", {
        paymentType: "COD",
        items: [{ productId: String(product._id), variantId: String(variantA._id), quantity: 1 }],
        shippingAddress: validAddress,
    }, custA.token);
    assert.equal(pkgQuoteRes.res.status, 201);
    await Product.updateOne(
        { _id: product._id, "variants._id": variantA._id },
        { $set: { "variants.$.productWeight": 750 } }
    );
    const staleWeightOrder = await http("POST", "/api/orders", {
        paymentType: "COD",
        quoteId: pkgQuoteRes.data.data.quoteId,
        items: [{ productId: String(product._id), variantId: String(variantA._id), quantity: 1 }],
        shippingAddress: validAddress,
    }, custA.token, { "Idempotency-Key": randomUUID() });
    assert.equal(staleWeightOrder.res.status, 409);
    assert.equal(staleWeightOrder.data.code, "QUOTE_STALE");
    const pkgQuoteAfterRollback = await CheckoutQuote.findOne({ quoteId: pkgQuoteRes.data.data.quoteId }).lean();
    assert.equal(pkgQuoteAfterRollback.usedAt, null);
    await Product.updateOne(
        { _id: product._id, "variants._id": variantA._id },
        { $set: { "variants.$.productWeight": 500 } }
    );

    // 7. Backward compatibility without quoteId (React CheckoutPage contract)
    const legacyCod = await http("POST", "/api/orders", {
        paymentType: "COD",
        items: [{ productId: String(product._id), variantId: String(variantA._id), quantity: 1 }],
        shippingAddress: validAddress,
    }, custA.token, { "Idempotency-Key": randomUUID() });
    assert.equal(legacyCod.res.status, 201);
    assert.equal(legacyCod.data.order.financialSummary.deliveryCharges, 0);
    assert.equal(legacyCod.data.order.financialSummary.originalOrderTotal, 400);

    // 8. Concurrent last-unit checkout (only 1 succeeds, 1 gets 409)
    const [conc1, conc2] = await Promise.all([
        http("POST", "/api/orders", {
            paymentType: "COD",
            items: [{ productId: String(product._id), variantId: String(variantLast._id), quantity: 1 }],
            shippingAddress: validAddress,
        }, custA.token, { "Idempotency-Key": randomUUID() }),
        http("POST", "/api/orders", {
            paymentType: "COD",
            items: [{ productId: String(product._id), variantId: String(variantLast._id), quantity: 1 }],
            shippingAddress: validAddress,
        }, custB.token, { "Idempotency-Key": randomUUID() }),
    ]);
    const statuses = [conc1.res.status, conc2.res.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [201, 409]);
    const finalProduct = await Product.findById(product._id).lean();
    assert.equal(finalProduct.variants.find(v => String(v._id) === String(variantLast._id)).stock, 0);

    // 9. PREPAID & PARTIAL paise rounding and allocation with delivery charges
    const partialCalc = await calculateOrderTotals(
        [{ productId: String(product._id), variantId: String(variantA._id), quantity: 3 }],
        coupon.code,
        null,
        "PARTIAL",
        33,
        { deliveryCharges: 45.5, codCharges: 25 }
    );
    assert.equal(partialCalc.subtotal, 1200);
    assert.equal(partialCalc.discountAmount, 50);
    assert.equal(partialCalc.deliveryCharges, 45.5);
    assert.equal(partialCalc.codCharges, 0); // COD fee does not apply to PARTIAL
    assert.equal(partialCalc.total, 1195.5);
    const partialSummary = buildFinancialSummary(partialCalc, "PARTIAL");
    const partialPayment = buildPaymentSnapshot(partialCalc, "order_test_123");
    assert.equal(partialSummary.advanceAmountDue, partialPayment.advanceAmountDue);
    assert.equal(
        Math.round((partialSummary.advanceAmountDue + partialSummary.codDue) * 100),
        Math.round(partialSummary.originalOrderTotal * 100)
    );

    // 10. Quote rate limiter & /health/ready shippingQuote status
    const prevQuoteMax = process.env.CHECKOUT_QUOTE_MAX;
    process.env.CHECKOUT_QUOTE_MAX = "2";
    try {
        for (let i = 0; i < 2; i += 1) {
            const okQuote = await http("POST", "/api/checkout/quote", {
                paymentType: "COD",
                items: [{ productId: String(product._id), variantId: String(variantA._id), quantity: 1 }],
                shippingAddress: validAddress,
            }, custB.token);
            assert.equal(okQuote.res.status, 201);
        }
        const limitedQuote = await http("POST", "/api/checkout/quote", {
            paymentType: "COD",
            items: [{ productId: String(product._id), variantId: String(variantA._id), quantity: 1 }],
            shippingAddress: validAddress,
        }, custB.token);
        assert.equal(limitedQuote.res.status, 429);
        assert.equal(limitedQuote.data.code, "QUOTE_RATE_LIMITED");
        assert.ok(Number(limitedQuote.res.headers.get("retry-after")) >= 1);
    } finally {
        if (prevQuoteMax === undefined) delete process.env.CHECKOUT_QUOTE_MAX;
        else process.env.CHECKOUT_QUOTE_MAX = prevQuoteMax;
    }

    const readyRes = await http("GET", "/health/ready");
    assert.ok([200, 503].includes(readyRes.res.status));
    assert.deepEqual(readyRes.data.shippingQuote, {
        provider: "none",
        configured: false,
        missingFields: ["CHECKOUT_SHIPPING_PROVIDER"],
    });
});
