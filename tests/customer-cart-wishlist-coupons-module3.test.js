require("dotenv").config({ quiet: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, randomBytes } = require("node:crypto");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");

test("Module 3: Cart, Wishlist, Coupons, Migration, Idempotency Retention and Isolation", async (t) => {
    const run = randomUUID().replaceAll("-", "");
    const database = `kb_verify_m3_${run}`;
    const prefix = `${database}:`;
    const trackedKeys = new Set();

    const envBackup = {
        NODE_ENV: process.env.NODE_ENV,
        OTP_DELIVERY_MODE: process.env.OTP_DELIVERY_MODE,
        JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET,
        REDIS_KEY_HMAC_SECRET: process.env.REDIS_KEY_HMAC_SECRET,
        CART_RECEIPT_RETENTION_HOURS: process.env.CART_RECEIPT_RETENTION_HOURS,
    };

    process.env.NODE_ENV = "development";
    process.env.OTP_DELIVERY_MODE = "console";
    process.env.JWT_ACCESS_SECRET = randomBytes(32).toString("hex");
    process.env.REDIS_KEY_HMAC_SECRET = randomBytes(32).toString("hex");
    process.env.CART_RECEIPT_RETENTION_HOURS = "24";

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
    const Wishlist = require("../src/models/Wishlist");
    const Coupon = require("../src/models/Coupon");
    await Promise.all([Customer.createIndexes(), Category.createIndexes(), Product.createIndexes(), Cart.createIndexes(), Wishlist.createIndexes(), Coupon.createIndexes()]);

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

    const custA = await signInOtp("9876540001");
    const custB = await signInOtp("9876540002");
    await Customer.create({
        email: "admin-m3@verification.invalid",
        role: "ADMIN",
        accountStatus: "ACTIVE",
        passwordHash: await bcrypt.hash("Admin3!", 4),
    });
    const adminLogin = await http("POST", "/api/auth/login", { email: "admin-m3@verification.invalid", password: "Admin3!" });
    assert.equal(adminLogin.status, 200);
    const adminToken = adminLogin.body.token;

    const category = await Category.create({ name: "Seeds M3", slug: "seeds-m3", isActive: true });
    const prod1 = await Product.create({
        title: "Hybrid Maize Seed",
        slug: "hybrid-maize-seed-m3",
        categoryId: category._id,
        status: "ACTIVE",
        variants: [
            { sku: "M3-MAIZE-1KG", label: "1 kg", isDefault: true, isActive: true, packSize: 1, packSizeUnit: "kg", productWeight: 1, displayRate: 250, printedMrp: 300, pricePerBaseUnit: 250, stock: 20, paymentMethod: "COD", isPrepaidAllowed: false, isPartialPaymentAllowed: false },
            { sku: "M3-MAIZE-5KG", label: "5 kg", isDefault: false, isActive: true, packSize: 5, packSizeUnit: "kg", productWeight: 5, displayRate: 1100, printedMrp: 1300, pricePerBaseUnit: 220, stock: 10, paymentMethod: "COD", isPrepaidAllowed: false, isPartialPaymentAllowed: false },
        ],
    });
    const prod2 = await Product.create({
        title: "Neem Oil M3",
        slug: "neem-oil-m3",
        categoryId: category._id,
        status: "ACTIVE",
        variants: [
            { sku: "M3-NEEM-1L", label: "1 L", isDefault: true, isActive: true, packSize: 1, packSizeUnit: "L", productWeight: 1, displayRate: 400, printedMrp: 450, pricePerBaseUnit: 400, stock: 5, paymentMethod: "COD", isPrepaidAllowed: false, isPartialPaymentAllowed: false },
        ],
    });
    const v1 = prod1.variants[0];
    const v2 = prod1.variants[1];
    const vNeem = prod2.variants[0];

    // 1. Admin / Customer boundaries & Cache-Control: private, no-store
    assert.equal((await http("GET", "/api/cart", undefined, adminToken)).status, 403);
    assert.equal((await http("GET", "/api/wishlist", undefined, adminToken)).status, 403);
    const emptyCartA = await http("GET", "/api/cart", undefined, custA.token);
    assert.equal(emptyCartA.status, 200);
    assert.equal(emptyCartA.headers.get("cache-control"), "private, no-store");
    assert.equal((await http("POST", "/api/coupons", { code: "M3SAVE10", valueType: "PERCENTAGE", value: 10, minimumPurchase: 300, startDate: "2020-01-01" }, custA.token)).status, 403);

    // 2. Cart model MAX_CART_LINES = 100
    assert.equal(Cart.MAX_CART_LINES, 100);
    const overLines = Array.from({ length: 101 }, () => ({
        productId: new mongoose.Types.ObjectId(),
        variantId: new mongoose.Types.ObjectId(),
        quantity: 1,
    }));
    await assert.rejects(() => new Cart({ customerId: "m3-line-cap", items: overLines }).validate(), /at most 100 product lines/);

    // 3. Add to cart validation, idempotency replay, conflict, and parallel same-key
    assert.equal((await http("POST", "/api/cart/items", { productId: String(prod1._id), variantId: String(v1._id), quantity: 0 }, custA.token)).status, 400);
    assert.equal((await http("POST", "/api/cart/items", { productId: String(prod1._id), variantId: String(v1._id), quantity: 1001 }, custA.token)).status, 400);
    assert.equal((await http("POST", "/api/cart/items", { productId: String(prod1._id), variantId: String(v1._id), quantity: 1.5 }, custA.token)).status, 400);

    const addKey = randomUUID();
    const [pAdd1, pAdd2] = await Promise.all([
        http("POST", "/api/cart/items", { productId: String(prod1._id), variantId: String(v1._id), quantity: 2 }, custA.token, { "Idempotency-Key": addKey }),
        http("POST", "/api/cart/items", { productId: String(prod1._id), variantId: String(v1._id), quantity: 2 }, custA.token, { "Idempotency-Key": addKey }),
    ]);
    assert.equal(pAdd1.status, 200);
    assert.equal(pAdd2.status, 200);
    // Exactly 2 units total (not 4) even under parallel same-key requests
    const afterParallelAdd = await http("GET", "/api/cart", undefined, custA.token);
    assert.equal(afterParallelAdd.body.data.items[0].quantity, 2);
    assert.equal(afterParallelAdd.body.data.subtotal, 500);
    // Conflicting body with same Idempotency-Key -> 409 IDEMPOTENCY_KEY_REUSED
    const addConflict = await http("POST", "/api/cart/items", { productId: String(prod1._id), variantId: String(v1._id), quantity: 3 }, custA.token, { "Idempotency-Key": addKey });
    assert.equal(addConflict.status, 409);
    assert.equal(addConflict.body.code, "IDEMPOTENCY_KEY_REUSED");

    // 4. Two-customer isolation: Customer B's cart is empty & unaffected
    assert.equal((await http("GET", "/api/cart/count", undefined, custB.token)).body.itemCount, 0);

    // 5. Guest cart migration: merge quantities, reject invalid/over-stock atomically, replay, parallel duplicate
    const badMig = await http("POST", "/api/cart/migrate", {
        items: [
            { productId: String(prod1._id), variantId: String(v2._id), quantity: 1 },
            { productId: String(prod2._id), variantId: String(vNeem._id), quantity: 99 },
        ],
    }, custA.token, { "Idempotency-Key": randomUUID() });
    assert.equal(badMig.status, 409);
    assert.equal(badMig.body.code, "GUEST_CART_MIGRATION_REJECTED");
    // Atomic rollback: v2 was NOT added
    assert.equal((await http("GET", "/api/cart", undefined, custA.token)).body.data.items.length, 1);

    const migKey = randomUUID();
    const migPayload = {
        items: [
            { productId: String(prod1._id), variantId: String(v1._id), quantity: 1 },
            { productId: String(prod2._id), variantSku: vNeem.sku, quantity: 2 },
        ],
    };
    const [m1, m2] = await Promise.all([
        http("POST", "/api/cart/migrate", migPayload, custA.token, { "Idempotency-Key": migKey }),
        http("POST", "/api/cart/migrate", migPayload, custA.token, { "Idempotency-Key": migKey }),
    ]);
    assert.equal(m1.status, 200);
    assert.equal(m2.status, 200);
    const afterMig = await http("GET", "/api/cart", undefined, custA.token);
    assert.equal(afterMig.body.data.items.find((i) => i.variantId === String(v1._id)).quantity, 3);
    assert.equal(afterMig.body.data.items.find((i) => i.variantId === String(vNeem._id)).quantity, 2);

    // 6. Coupons: active, minimumPurchase, timesUsed untouched, expired/inactive rejected, and expired coupon cleared on GET /api/cart
    assert.equal((await http("POST", "/api/coupons", { code: "M3ACTIVE", valueType: "PERCENTAGE", value: 10, minimumPurchase: 500, startDate: "2020-01-01" }, adminToken)).status, 201);
    assert.equal((await http("POST", "/api/coupons", { code: "M3MINHIGH", valueType: "FIXED_AMOUNT", value: 100, minimumPurchase: 50000, startDate: "2020-01-01" }, adminToken)).status, 201);
    assert.equal((await http("POST", "/api/coupons", { code: "M3EXPIRED", valueType: "FIXED_AMOUNT", value: 50, minimumPurchase: 0, startDate: "2020-01-01", endDate: "2021-01-01" }, adminToken)).status, 201);

    assert.equal((await http("POST", "/api/cart/apply-coupon", { couponCode: "M3EXPIRED" }, custA.token)).status, 400);
    assert.equal((await http("POST", "/api/cart/apply-coupon", { couponCode: "M3MINHIGH" }, custA.token)).status, 400);
    const applied = await http("POST", "/api/cart/apply-coupon", { couponCode: "m3active" }, custA.token);
    assert.equal(applied.status, 200);
    assert.equal(applied.body.data.couponCode, "M3ACTIVE");
    assert.equal(applied.body.data.subtotal, 1550);
    assert.equal(applied.body.data.discountAmount, 155);
    assert.equal(applied.body.data.total, 1395);
    // Applying coupon to cart must NOT increment timesUsed
    const couponDoc = await Coupon.findOne({ code: "M3ACTIVE" }).lean();
    assert.equal(couponDoc.timesUsed, 0);

    // Expire coupon -> GET /api/cart immediately clears discount & couponCode in response
    await Coupon.updateOne({ code: "M3ACTIVE" }, { $set: { endDate: new Date("2021-01-01") } });
    const afterExpiry = await http("GET", "/api/cart", undefined, custA.token);
    assert.equal(afterExpiry.body.data.couponCode, "");
    assert.equal(afterExpiry.body.data.discountAmount, 0);
    assert.equal(afterExpiry.body.data.total, 1550);

    // 7. Concurrent distinct operations (updateCartItem + removeCoupon) both succeed cleanly
    const [updRes, remCpnRes] = await Promise.all([
        http("PUT", `/api/cart/items/${v1._id}`, { quantity: 4 }, custA.token),
        http("DELETE", "/api/cart/coupon", undefined, custA.token),
    ]);
    assert.equal(updRes.status, 200);
    assert.equal(remCpnRes.status, 200);
    assert.equal((await http("GET", "/api/cart", undefined, custA.token)).body.data.items.find((i) => i.variantId === String(v1._id)).quantity, 4);

    // 8. Live price change & soft-deleted product reflected on GET /api/cart
    await Product.updateOne({ _id: prod1._id, "variants._id": v1._id }, { $set: { "variants.$.displayRate": 300 } });
    const repriced = await http("GET", "/api/cart", undefined, custA.token);
    assert.equal(repriced.body.data.items.find((i) => i.variantId === String(v1._id)).price, 300);

    await Product.updateOne({ _id: prod2._id }, { $set: { isDeleted: true } });
    const withDeleted = await http("GET", "/api/cart", undefined, custA.token);
    assert.equal(withDeleted.body.data.items.find((i) => i.variantId === String(vNeem._id)).available, false);
    assert.equal(withDeleted.body.data.checkoutAllowed, false);

    // 9. clearCart preserves active receipts; expired receipts are pruned on next write
    assert.equal((await http("DELETE", "/api/cart", undefined, custA.token)).status, 200);
    const replayAfterClear = await http("POST", "/api/cart/items", { productId: String(prod1._id), variantId: String(v1._id), quantity: 2 }, custA.token, { "Idempotency-Key": addKey });
    assert.equal(replayAfterClear.status, 200);
    assert.equal(replayAfterClear.body.operation.replayed, true);
    assert.equal(replayAfterClear.body.data.items.length, 0);

    // Backdate receipt beyond 24h retention -> pruned on next write
    await Cart.updateOne({ customerId: custA.customer._id }, { $set: { "processedSingleAdds.0.createdAt": new Date(Date.now() - 25 * 60 * 60 * 1000) } });
    const afterRetention = await http("POST", "/api/cart/items", { productId: String(prod1._id), variantId: String(v1._id), quantity: 1 }, custA.token, { "Idempotency-Key": randomUUID() });
    assert.equal(afterRetention.status, 200);
    const cartDoc = await Cart.findOne({ customerId: custA.customer._id }).select("+processedSingleAdds").lean();
    assert.equal(cartDoc.processedSingleAdds.length, 1);

    // 10. Wishlist: duplicate prevention, isolation, 500-item cap, inactive/deleted removal by SKU
    assert.equal((await http("PUT", "/api/wishlist/items", { productId: String(prod1._id), variantId: String(v1._id) }, custA.token)).status, 200);
    assert.equal((await http("PUT", "/api/wishlist/items", { productId: String(prod1._id), variantId: String(v1._id) }, custA.token)).body.items.length, 1);
    assert.equal((await http("GET", "/api/wishlist", undefined, custB.token)).body.items.length, 0);

    // Disable v1 -> hidden from GET /api/wishlist, yet removable by variantSku
    await Product.updateOne({ _id: prod1._id, "variants._id": v1._id }, { $set: { "variants.$.isActive": false } });
    assert.equal((await http("GET", "/api/wishlist", undefined, custA.token)).body.items.length, 0);
    const removeDisabledBySku = await http("DELETE", "/api/wishlist/items", { productId: String(prod1._id), variantSku: v1.sku }, custA.token);
    assert.equal(removeDisabledBySku.status, 200);
    const wishlistDocAfterRemove = await Wishlist.findOne({ customerId: custA.customer._id }).lean();
    assert.equal(wishlistDocAfterRemove.items.length, 0);

    // Wishlist 500-item cap
    const maxWishItems = Array.from({ length: 500 }, () => ({ productId: new mongoose.Types.ObjectId(), variantId: new mongoose.Types.ObjectId() }));
    await Wishlist.updateOne({ customerId: custA.customer._id }, { $set: { items: maxWishItems } });
    const overWish = await http("PUT", "/api/wishlist/items", { productId: String(prod1._id), variantId: String(v2._id) }, custA.token);
    assert.equal(overWish.status, 409);
});
