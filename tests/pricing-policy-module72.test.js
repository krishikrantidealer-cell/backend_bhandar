require("dotenv").config({ quiet: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, randomBytes } = require("node:crypto");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");

test("Module 7.2: Shopify financial calculations, Admin pricing policy, mixed-cart rules, and ledger parity", async (t) => {
    const run = randomUUID().replaceAll("-", "");
    const database = `kb_verify_m72_${run}`;
    const prefix = `${database}:`;
    const trackedKeys = new Set();

    const envBackup = {
        NODE_ENV: process.env.NODE_ENV,
        OTP_DELIVERY_MODE: process.env.OTP_DELIVERY_MODE,
        JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET,
        REDIS_KEY_HMAC_SECRET: process.env.REDIS_KEY_HMAC_SECRET,
        RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID,
        RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET,
    };

    process.env.NODE_ENV = "development";
    process.env.OTP_DELIVERY_MODE = "console";
    process.env.JWT_ACCESS_SECRET = randomBytes(32).toString("hex");
    process.env.REDIS_KEY_HMAC_SECRET = randomBytes(32).toString("hex");
    process.env.RAZORPAY_KEY_ID = "rzp_test_m72key";
    process.env.RAZORPAY_KEY_SECRET = "rzp_test_m72secret_32bytes_padding!";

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
    const Coupon = require("../src/models/Coupon");
    const Cart = require("../src/models/Cart");
    const Order = require("../src/models/Order");
    const CheckoutQuote = require("../src/models/CheckoutQuote");
    const PricingPolicy = require("../src/models/PricingPolicy");
    const PricingPolicyAudit = require("../src/models/PricingPolicyAudit");
    const {
        setShippingQuoteProvider,
        resetShippingQuoteProvider,
    } = require("../src/services/shippingQuoteService");
    const {
        computeDiscountBadge,
        roundPartialAdvancePaise,
        calculateCancellationDeduction,
    } = require("../src/services/pricingPolicyService");
    const {
        calculateOrderTotals,
        allocatePaise,
    } = require("../src/services/checkoutCalculator");
    const razorpayClient = require("../src/services/razorpayClient");

    await Promise.all([
        Customer.createIndexes(),
        Category.createIndexes(),
        Product.createIndexes(),
        Coupon.createIndexes(),
        Cart.createIndexes(),
        Order.createIndexes(),
        CheckoutQuote.createIndexes(),
        PricingPolicy.createIndexes(),
        PricingPolicyAudit.createIndexes(),
    ]);

    const cancellationFeePolicy = {
        cancellationGatewayFeePercentage: 3,
        cancellationGatewayFeeGstPercentage: null,
        cancellationFeeEligibleReasonCodes: [],
    };
    const disabledDeduction = calculateCancellationDeduction(79900, "NO_PROPER_REASON", cancellationFeePolicy);
    assert.equal(disabledDeduction.totalDeductionPaise, 0, "no GST rate/reason configuration means no deduction");
    const enabledDeduction = calculateCancellationDeduction(79900, "NO_PROPER_REASON", {
        ...cancellationFeePolicy,
        cancellationGatewayFeeGstPercentage: 18,
        cancellationFeeEligibleReasonCodes: ["NO_PROPER_REASON"],
    });
    assert.deepEqual(enabledDeduction, {
        enabled: true,
        eligiblePaidPaise: 79900,
        gatewayFeePaise: 2397,
        gstOnGatewayFeePaise: 431,
        totalDeductionPaise: 2828,
    });
    assert.equal(calculateCancellationDeduction(79900, "DAMAGED_ITEM", {
        ...cancellationFeePolicy,
        cancellationGatewayFeeGstPercentage: 18,
        cancellationFeeEligibleReasonCodes: ["NO_PROPER_REASON"],
    }).totalDeductionPaise, 0, "unapproved reason codes incur no deduction");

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

    // 1. Exact Shopify discount badge & partial rounding unit fixtures
    assert.equal(computeDiscountBadge(90000, 72000, "FLOOR"), 20);
    assert.equal(computeDiscountBadge(160000, 84000, "FLOOR"), 47);
    assert.equal(computeDiscountBadge(162500, 50400, "FLOOR"), 68);
    assert.equal(computeDiscountBadge(0, 0, "FLOOR"), 0);
    assert.equal(computeDiscountBadge(160000, 84000, "ROUND"), 48);
    assert.equal(computeDiscountBadge(162500, 50400, "CEIL"), 69);

    // Partial advance half-rupee boundaries
    assert.equal(roundPartialAdvancePaise(Math.round(79900 * 10 / 100), 79900, "NEAREST_RUPEE"), 8000); // ₹79.90 -> ₹80
    assert.equal(roundPartialAdvancePaise(Math.round(10500 * 10 / 100), 10500, "NEAREST_RUPEE"), 1100); // ₹10.50 -> ₹11
    assert.equal(roundPartialAdvancePaise(Math.round(10400 * 10 / 100), 10400, "NEAREST_RUPEE"), 1000); // ₹10.40 -> ₹10
    assert.equal(roundPartialAdvancePaise(Math.round(79900 * 10 / 100), 79900, "FLOOR_RUPEE"), 7900);
    assert.equal(roundPartialAdvancePaise(Math.round(10400 * 10 / 100), 10400, "CEIL_RUPEE"), 1100);
    assert.equal(roundPartialAdvancePaise(Math.round(79900 * 10 / 100), 79900, "PAISE"), 7990);

    // Setup Admin + Customer + Products + Coupons
    const adminEmail = `admin-m72-${run}@krishibhandar.test`;
    const adminPassword = `AdminPass!${run.slice(0, 8)}`;
    await Customer.create({
        phoneNumber: "+919000000729",
        email: adminEmail,
        passwordHash: await bcrypt.hash(adminPassword, 10),
        role: "ADMIN",
        accountStatus: "ACTIVE",
        firstName: "Admin",
        lastName: "M72",
    });
    const adminLogin = await http("POST", "/api/auth/login", { email: adminEmail, password: adminPassword });
    assert.equal(adminLogin.res.status, 200);
    const adminToken = adminLogin.data.token || adminLogin.data.accessToken;

    const validAddress = {
        firstName: "Asha",
        lastName: "Patel",
        phoneNumber: "+919876572001",
        addressLine1: "14 Mandi Road",
        city: "Indore",
        state: "Madhya Pradesh",
        country: "IN",
        pincode: "452001",
        isDefault: true,
    };
    const cust = await loginCustomer("+919876572001");
    await Customer.updateOne(
        { phoneNumber: "+919876572001" },
        { $set: { firstName: "Asha", lastName: "Patel", addresses: [validAddress], isProfileComplete: true } }
    );

    const category = await Category.create({ name: "Seeds", slug: `seeds-m72-${run}`, subCategories: [] });
    const prod = await Product.create({
        title: "Shopify Fixture Seed",
        slug: `shopify-fixture-${run}`,
        categoryId: category._id,
        hsnCode: "1209",
        status: "ACTIVE",
        isDeleted: false,
        variants: [
            {
                sku: `SKU-799-${run.slice(0, 6)}`,
                label: "799 Pack",
                packSize: 1,
                packSizeUnit: "kg",
                packQuantity: 1,
                productWeight: 500,
                printedMrp: 900,
                displayRate: 720,
                pricePerBaseUnit: 720,
                gstPercentage: 5,
                stock: 20,
                isActive: true,
                isDefault: true,
                paymentMethod: "BOTH",
                minimumPartialPaymentPercentage: 10,
                freeShipping: false,
            },
            {
                sku: `SKU-1600-${run.slice(0, 6)}`,
                label: "840 Pack",
                packSize: 1,
                packSizeUnit: "kg",
                packQuantity: 1,
                productWeight: 500,
                printedMrp: 1600,
                displayRate: 840,
                pricePerBaseUnit: 840,
                gstPercentage: 12,
                stock: 20,
                isActive: true,
                isDefault: false,
                paymentMethod: "BOTH",
                minimumPartialPaymentPercentage: 25,
                freeShipping: true,
                codChargeOverride: 0,
            },
            {
                sku: `SKU-1625-${run.slice(0, 6)}`,
                label: "504 Pack",
                packSize: 1,
                packSizeUnit: "kg",
                packQuantity: 1,
                productWeight: 500,
                printedMrp: 1625,
                displayRate: 504,
                pricePerBaseUnit: 504,
                gstPercentage: 5,
                stock: 20,
                isActive: true,
                isDefault: false,
                paymentMethod: "BOTH",
            },
            {
                sku: `SKU-EXACT799-${run.slice(0, 6)}`,
                label: "Exact 799",
                packSize: 1,
                packSizeUnit: "kg",
                packQuantity: 1,
                productWeight: 500,
                printedMrp: 799,
                displayRate: 799,
                pricePerBaseUnit: 799,
                gstPercentage: 5,
                stock: 20,
                isActive: true,
                isDefault: false,
                paymentMethod: "BOTH",
            },
        ],
    });
    const [v900, v1600, v1625, v799] = prod.variants;

    // 2. Verify Product model pre-validate stored FLOOR badges & public API response
    assert.equal(v900.discountOnMrpRs, 180);
    assert.equal(v900.discountPercentage, 20);
    assert.equal(v1600.discountOnMrpRs, 760);
    assert.equal(v1600.discountPercentage, 47);
    assert.equal(v1625.discountOnMrpRs, 1121);
    assert.equal(v1625.discountPercentage, 68);

    // Simulate stale fractional discountPercentage in DB and verify public API recomputes FLOOR
    await Product.collection.updateOne(
        { _id: prod._id, "variants._id": v1600._id },
        { $set: { "variants.$.discountPercentage": 47.5 } }
    );
    const pubProd = await http("GET", `/api/products/${prod.slug}`);
    assert.equal(pubProd.res.status, 200);
    const pubV1600 = pubProd.data.product.variants.find((v) => String(v._id) === String(v1600._id));
    assert.equal(pubV1600.discountPercentage, 47);
    assert.equal(pubV1600.savingsAmount, 760);

    // 3. Coupons: ₹799 x 5% = ₹39.95 discount, ₹759.05 before charges, fixed cap, 0% & 100%
    const coupon5Pct = await Coupon.create({
        code: `FIVE_${run.slice(0, 4).toUpperCase()}`,
        valueType: "PERCENTAGE",
        value: 5,
        minimumPurchase: 0,
        status: "ACTIVE",
        startDate: new Date(Date.now() - 60000),
    });
    const coupon100Pct = await Coupon.create({
        code: `FREE100_${run.slice(0, 4).toUpperCase()}`,
        valueType: "PERCENTAGE",
        value: 100,
        minimumPurchase: 0,
        status: "ACTIVE",
        startDate: new Date(Date.now() - 60000),
    });
    const couponFixedCap = await Coupon.create({
        code: `CAP2K_${run.slice(0, 4).toUpperCase()}`,
        valueType: "FIXED_AMOUNT",
        value: 2000,
        minimumPurchase: 0,
        status: "ACTIVE",
        startDate: new Date(Date.now() - 60000),
    });

    await Cart.create({
        customerId: cust.customerId,
        items: [{ productId: prod._id, variantId: v799._id, variantSku: v799.sku, quantity: 1 }],
        couponCode: coupon5Pct.code,
    });
    const cartRes = await http("GET", "/api/cart", undefined, cust.token);
    assert.equal(cartRes.res.status, 200);
    assert.equal(cartRes.data.data.subtotal, 799);
    assert.equal(cartRes.data.data.discountAmount, 39.95);
    assert.equal(cartRes.data.data.total, 759.05);

    const calc799Partial = await calculateOrderTotals(
        [{ productId: String(prod._id), variantId: String(v799._id), quantity: 1 }],
        "",
        null,
        "PARTIAL",
        null
    );
    assert.equal(calc799Partial.total, 799);
    assert.equal(calc799Partial.amountDue, 80);
    assert.equal(calc799Partial.codDue, 719);

    const calcFixedCap = await calculateOrderTotals(
        [{ productId: String(prod._id), variantId: String(v799._id), quantity: 1 }],
        couponFixedCap.code,
        null,
        "COD"
    );
    assert.equal(calcFixedCap.couponDiscountTotal, 799);
    assert.equal(calcFixedCap.total, 0);

    const calc100Pct = await calculateOrderTotals(
        [{ productId: String(prod._id), variantId: String(v799._id), quantity: 1 }],
        coupon100Pct.code,
        null,
        "COD"
    );
    assert.equal(calc100Pct.couponDiscountTotal, 799);
    assert.equal(calc100Pct.total, 0);

    // Multi-line inclusive GST & paise allocation reconciliation
    const multiCalc = await calculateOrderTotals(
        [
            { productId: String(prod._id), variantId: String(v900._id), quantity: 2 },
            { productId: String(prod._id), variantId: String(v1600._id), quantity: 1 },
        ],
        coupon5Pct.code,
        null,
        "PARTIAL",
        null
    );
    const sumLineTotalsPaise = multiCalc.verifiedItems.reduce((s, item) => s + Math.round(item.lineTotal * 100), 0);
    assert.equal(sumLineTotalsPaise, Math.round(multiCalc.merchandiseTotal * 100));
    assert.equal(multiCalc.productSavingsTotal, 180 * 2 + 760);
    assert.equal(multiCalc.advancePercentage, 25); // v1600 requires 25% minimum (> policy default 10%)
    await assert.rejects(
        () => calculateOrderTotals(
            [{ productId: String(prod._id), variantId: String(v1600._id), quantity: 1 }],
            "",
            null,
            "PARTIAL",
            15
        ),
        /between 25 and 99|at least 25%/
    );

    // 4. Admin-only pricing policy API, validation, concurrency, audit, and mixed-cart strategies
    assert.equal((await http("GET", "/api/admin/pricing-policy", undefined, cust.token)).res.status, 403);
    assert.equal((await http("PUT", "/api/admin/pricing-policy", { shippingChargeMode: "FREE" }, cust.token)).res.status, 403);
    assert.equal((await http("PUT", "/api/admin/pricing-policy", { shippingChargeMode: "INVALID" }, adminToken)).res.status, 400);
    assert.equal((await http("PUT", "/api/admin/pricing-policy", {
        cancellationGatewayFeeGstPercentage: 101,
    }, adminToken)).res.status, 400);
    assert.equal((await http("PUT", "/api/admin/pricing-policy", {
        cancellationFeeEligibleReasonCodes: ["reason with spaces"],
    }, adminToken)).res.status, 400);
    assert.equal((await http("PUT", "/api/admin/pricing-policy", {
        cancellationFeeEligibleReasonCodes: ["DUPLICATE", "duplicate"],
    }, adminToken)).res.status, 400);

    const pol1 = await http("GET", "/api/admin/pricing-policy", undefined, adminToken);
    assert.equal(pol1.res.status, 200);
    assert.equal(pol1.data.data.policyVersion, 1);
    assert.equal(pol1.data.data.cancellationGatewayFeePercentage, 3);
    assert.equal(pol1.data.data.cancellationGatewayFeeGstPercentage, null);
    assert.deepEqual(pol1.data.data.cancellationFeeEligibleReasonCodes, []);

    setShippingQuoteProvider(async () => ({
        provider: "MOCK_SHIPPING",
        carrier: "Mock Surface",
        serviceable: true,
        deliveryCharges: 80,
        codCharges: 30,
        estimatedDays: 4,
    }));

    // Create a quote under policyVersion 1
    const quoteV1 = await http("POST", "/api/checkout/quote", {
        paymentType: "COD",
        items: [{ productId: String(prod._id), variantId: String(v900._id), quantity: 1 }],
        shippingAddress: validAddress,
    }, cust.token);
    assert.equal(quoteV1.res.status, 201);
    assert.equal(quoteV1.data.data.pricing.deliveryCharges, 80);
    assert.equal(quoteV1.data.data.shipping.deliveryCharges, undefined);
    assert.equal(quoteV1.data.data.shipping.codCharges, undefined);
    assert.equal(quoteV1.data.data.shipping.provider, undefined);
    assert.equal(quoteV1.data.data.providerCosts, undefined);

    // Update policy to FLAT shipping (₹100) + FREE_IF_ANY_QUALIFIES + FLAT COD (₹40)
    const updPol = await http("PUT", "/api/admin/pricing-policy", {
        version: 0,
        shippingChargeMode: "FLAT",
        defaultShippingCharge: 100,
        mixedCartShippingStrategy: "FREE_IF_ANY_QUALIFIES",
        codChargeMode: "FLAT",
        defaultCodCharge: 40,
        mixedCartCodStrategy: "FREE_IF_ANY_QUALIFIES",
        cancellationGatewayFeePercentage: 3,
        cancellationGatewayFeeGstPercentage: 18,
        cancellationFeeEligibleReasonCodes: ["NO_PROPER_REASON"],
        reason: "Enable flat shipping with free-if-any strategy",
    }, adminToken);
    assert.equal(updPol.res.status, 200);
    assert.equal(updPol.data.data.policyVersion, 2);
    assert.equal(updPol.data.audit.previousValues.policyVersion, 1);
    assert.equal(updPol.data.audit.newValues.policyVersion, 2);
    assert.equal(updPol.data.data.cancellationGatewayFeeGstPercentage, 18);
    assert.deepEqual(updPol.data.data.cancellationFeeEligibleReasonCodes, ["NO_PROPER_REASON"]);

    // Stale version conflict returns 409
    const conflictPol = await http("PUT", "/api/admin/pricing-policy", {
        version: 99,
        defaultShippingCharge: 50,
    }, adminToken);
    assert.equal(conflictPol.res.status, 409);
    assert.equal(conflictPol.data.code, "POLICY_VERSION_CONFLICT");

    // Unused quote from policyVersion 1 is now QUOTE_STALE!
    const staleQuoteOrder = await http("POST", "/api/orders", {
        paymentType: "COD",
        quoteId: quoteV1.data.data.quoteId,
        items: [{ productId: String(prod._id), variantId: String(v900._id), quantity: 1 }],
        shippingAddress: validAddress,
    }, cust.token, { "Idempotency-Key": randomUUID() });
    assert.equal(staleQuoteOrder.res.status, 409);
    assert.equal(staleQuoteOrder.data.code, "QUOTE_STALE");

    // Mixed cart (v900 non-qualifying + v1600 freeShipping + codChargeOverride=0) under FREE_IF_ANY_QUALIFIES
    // Customer pays ₹0 shipping and ₹0 COD, while providerCosts STILL record ₹80 & ₹30!
    const mixedFreeAny = await http("POST", "/api/checkout/quote", {
        paymentType: "COD",
        items: [
            { productId: String(prod._id), variantId: String(v900._id), quantity: 1 },
            { productId: String(prod._id), variantId: String(v1600._id), quantity: 1 },
        ],
        shippingAddress: validAddress,
    }, cust.token);
    assert.equal(mixedFreeAny.res.status, 201);
    assert.equal(mixedFreeAny.data.data.pricing.deliveryCharges, 0);
    assert.equal(mixedFreeAny.data.data.pricing.codCharges, 0);

    // Place order with that quote and verify Admin vs Customer financial views
    const codOrderRes = await http("POST", "/api/orders", {
        paymentType: "COD",
        quoteId: mixedFreeAny.data.data.quoteId,
        items: [
            { productId: String(prod._id), variantId: String(v900._id), quantity: 1 },
            { productId: String(prod._id), variantId: String(v1600._id), quantity: 1 },
        ],
        shippingAddress: validAddress,
    }, cust.token, { "Idempotency-Key": randomUUID() });
    assert.equal(codOrderRes.res.status, 201);
    // Customer view must NOT leak providerDeliveryCost, providerCodCost, or pricingPolicySnapshot
    assert.equal(codOrderRes.data.order.financialSummary.providerDeliveryCost, undefined);
    assert.equal(codOrderRes.data.order.financialSummary.providerCodCost, undefined);
    assert.equal(codOrderRes.data.order.pricingPolicySnapshot, undefined);

    // Admin view MUST show internal provider costs & separated savings
    const adminOrderRes = await http("GET", `/api/orders/${codOrderRes.data.orderNumber}`, undefined, adminToken);
    assert.equal(adminOrderRes.res.status, 200);
    const adminOrder = adminOrderRes.data.data || adminOrderRes.data.order;
    assert.equal(adminOrder.financialSummary.deliveryCharges, 0);
    assert.equal(adminOrder.financialSummary.codCharges, 0);
    assert.equal(adminOrder.financialSummary.providerDeliveryCost, 80);
    assert.equal(adminOrder.financialSummary.providerCodCost, 30);
    assert.equal(adminOrder.financialSummary.productSavingsTotal, 180 + 760);

    // Switch to ALLOCATE_AND_WAIVE_QUALIFYING and verify partial waiver
    await http("PUT", "/api/admin/pricing-policy", {
        version: updPol.data.data.version,
        mixedCartShippingStrategy: "ALLOCATE_AND_WAIVE_QUALIFYING",
        mixedCartCodStrategy: "FREE_ONLY_IF_ALL_QUALIFY",
    }, adminToken);
    const allocQuote = await http("POST", "/api/checkout/quote", {
        paymentType: "COD",
        items: [
            { productId: String(prod._id), variantId: String(v900._id), quantity: 1 },
            { productId: String(prod._id), variantId: String(v1600._id), quantity: 1 },
        ],
        shippingAddress: validAddress,
    }, cust.token);
    assert.equal(allocQuote.res.status, 201);
    const expectedAllocated = allocatePaise(10000, [72000, 84000])[0] / 100;
    assert.equal(allocQuote.data.data.pricing.deliveryCharges, expectedAllocated);
    assert.equal(allocQuote.data.data.pricing.codCharges, 40); // not all qualify -> full COD surcharge

    // Product-level charge overrides changed after quote creation must be
    // re-resolved at redemption and invalidate the now-stale quote.
    const overrideQuote = await http("POST", "/api/checkout/quote", {
        paymentType: "COD",
        items: [{ productId: String(prod._id), variantId: String(v900._id), quantity: 1 }],
        shippingAddress: validAddress,
    }, cust.token);
    assert.equal(overrideQuote.res.status, 201);
    const overrideProduct = await Product.findById(prod._id);
    const overrideVariant = overrideProduct.variants.id(v900._id);
    overrideVariant.shippingChargeOverride = 50;
    overrideVariant.codChargeOverride = 20;
    await overrideProduct.save();
    const staleOverrideOrder = await http("POST", "/api/orders", {
        paymentType: "COD",
        quoteId: overrideQuote.data.data.quoteId,
        items: [{ productId: String(prod._id), variantId: String(v900._id), quantity: 1 }],
        shippingAddress: validAddress,
    }, cust.token, { "Idempotency-Key": randomUUID() });
    assert.equal(staleOverrideOrder.res.status, 409);
    assert.equal(staleOverrideOrder.data.code, "QUOTE_STALE");
    overrideVariant.shippingChargeOverride = null;
    overrideVariant.codChargeOverride = null;
    await overrideProduct.save();

    // Historical order snapshot from policyVersion 2 remains untouched after policyVersion 3 update!
    const histOrder = await Order.findOne({ orderNumber: codOrderRes.data.orderNumber }).lean();
    assert.equal(histOrder.pricingPolicySnapshot.policyVersion, 2);
    assert.equal(histOrder.financialSummary.deliveryCharges, 0);

    // 5. Razorpay initialization amount equals server-calculated integer paise (₹799 PARTIAL = ₹80 = 8000 paise)
    let capturedRzpBody = null;
    razorpayClient.setRazorpayTransport(async (url, options = {}) => {
        const parsed = new URL(url);
        if (options.method === "GET" && parsed.pathname.endsWith("/orders")) {
            return new Response(JSON.stringify({ entity: "collection", count: 0, items: [] }), { status: 200 });
        }
        if (options.method === "POST" && parsed.pathname.endsWith("/orders")) {
            capturedRzpBody = JSON.parse(options.body);
            return new Response(JSON.stringify({
                id: "order_M72TEST01",
                entity: "order",
                amount: capturedRzpBody.amount,
                currency: "INR",
                receipt: capturedRzpBody.receipt,
                status: "created",
            }), { status: 200 });
        }
        return new Response("{}", { status: 404 });
    });

    // Switch to FREE shipping so ₹799 PARTIAL initializes Razorpay for exact ₹80 (8000 paise)
    await http("PUT", "/api/admin/pricing-policy", {
        shippingChargeMode: "FREE",
        codChargeMode: "FREE",
    }, adminToken);

    const rzp799Init = await http("POST", "/api/orders/razorpay", {
        paymentType: "PARTIAL",
        items: [{ productId: String(prod._id), variantId: String(v799._id), quantity: 1 }],
        couponCode: "",
        shippingAddress: validAddress,
    }, cust.token, { "Idempotency-Key": randomUUID() });
    assert.equal(rzp799Init.res.status, 200);
    assert.equal(capturedRzpBody.amount, 8000);
    assert.equal(rzp799Init.data.amount, 8000);
});
