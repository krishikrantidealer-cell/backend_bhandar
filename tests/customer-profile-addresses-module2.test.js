require("dotenv").config({ quiet: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, randomBytes } = require("node:crypto");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");

test("Module 2: Customer profile, address book, isolation, limits, defaults and concurrency", async (t) => {
    const run = randomUUID().replaceAll("-", "");
    const database = `kb_verify_m2_${run}`;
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
    await Customer.createIndexes();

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

    const baseAddress = {
        firstName: "Ramesh",
        lastName: "Kumar",
        phoneNumber: "+919876511111",
        addressLine1: "Plot 12, Mandi Road",
        addressLine2: "Near Canal",
        villageArea: "Taraori",
        city: "Karnal",
        state: "Haryana",
        country: "IN",
        pincode: "132001",
    };

    const custA = await signInOtp("9876511111");
    const custB = await signInOtp("9876522222");
    await Customer.create({
        email: "admin-m2@verification.invalid",
        role: "ADMIN",
        accountStatus: "ACTIVE",
        passwordHash: await bcrypt.hash("Admin2!", 4),
    });
    const adminLogin = await http("POST", "/api/auth/login", { email: "admin-m2@verification.invalid", password: "Admin2!" });
    assert.equal(adminLogin.status, 200);
    const adminToken = adminLogin.body.token;

    // 1. Initial profile & cache headers + checkout isProfileComplete=false
    const meA = await http("GET", "/api/customers/me", undefined, custA.token);
    assert.equal(meA.status, 200);
    assert.equal(meA.headers.get("cache-control"), "private, no-store");
    assert.equal(meA.body.data.isProfileComplete, false);
    assert.equal(meA.body.customer._id, custA.customer._id);

    // 2. Profile updates: protected/unknown/null/empty rejected; valid fields accepted
    for (const badBody of [
        {},
        { firstName: null },
        { role: "ADMIN" },
        { accountStatus: "SUSPENDED" },
        { isPhoneVerified: false },
        { isEmailVerified: true },
        { totalOrders: 99 },
        { note: "Injected" },
        { unknownField: "x" },
        { preferredLanguage: "fr" },
    ]) {
        assert.equal((await http("PUT", `/api/customers/${custA.customer._id}`, badBody, custA.token)).status, 400);
    }

    const profUpdate = await http("PUT", `/api/customers/${custA.customer._id}`, {
        firstName: "Ramesh",
        lastName: "Kumar",
        email: "ramesh@verification.invalid",
        preferredLanguage: "hi",
    }, custA.token);
    assert.equal(profUpdate.status, 200);
    assert.equal(profUpdate.body.data.preferredLanguage, "hi");
    assert.equal(profUpdate.body.data.isEmailVerified, false);
    assert.equal(profUpdate.body.data.isProfileComplete, false);

    // 3. Add first address -> becomes default automatically & completes profile for checkout
    const add1 = await http("POST", `/api/customers/${custA.customer._id}/addresses`, { ...baseAddress, isDefault: false }, custA.token);
    assert.equal(add1.status, 201);
    assert.equal(add1.body.addresses.length, 1);
    assert.equal(add1.body.addresses[0].isDefault, true);
    assert.equal(add1.body.customer.isProfileComplete, true);
    const addr1Id = add1.body.addresses[0]._id;

    // 4. Add second address with isDefault=true -> switches default cleanly
    const add2 = await http("POST", `/api/customers/${custA.customer._id}/addresses`, { ...baseAddress, addressLine1: "Farm 2", isDefault: true }, custA.token);
    assert.equal(add2.status, 201);
    assert.equal(add2.body.addresses.length, 2);
    assert.equal(add2.body.addresses.filter((a) => a.isDefault).length, 1);
    const addr2Id = add2.body.addresses[1]._id;
    assert.equal(add2.body.addresses.find((a) => a._id === addr2Id).isDefault, true);

    // 5. Two-customer isolation & Admin boundaries
    assert.equal((await http("GET", `/api/customers/${custB.customer._id}`, undefined, custA.token)).status, 403);
    assert.equal((await http("PUT", `/api/customers/${custB.customer._id}`, { firstName: "Hack" }, custA.token)).status, 403);
    assert.equal((await http("POST", `/api/customers/${custB.customer._id}/addresses`, baseAddress, custA.token)).status, 403);
    assert.equal((await http("PATCH", `/api/customers/${custB.customer._id}/addresses/${addr1Id}`, { city: "Delhi" }, custA.token)).status, 403);
    assert.equal((await http("DELETE", `/api/customers/${custB.customer._id}/addresses/${addr1Id}`, undefined, custA.token)).status, 403);
    // Foreign address ID in PUT rejected
    const addB = await http("POST", `/api/customers/${custB.customer._id}/addresses`, { ...baseAddress, phoneNumber: "+919876522222" }, custB.token);
    assert.equal(addB.status, 201);
    const addrBId = addB.body.addresses[0]._id;
    assert.equal((await http("PUT", `/api/customers/${custA.customer._id}`, { addresses: [{ ...baseAddress, _id: addrBId }] }, custA.token)).status, 400);
    // Customer cannot call Admin endpoints
    assert.equal((await http("GET", "/api/customers", undefined, custA.token)).status, 403);
    assert.equal((await http("PATCH", `/api/customers/${custA.customer._id}/status`, { accountStatus: "ACTIVE" }, custA.token)).status, 403);
    assert.equal((await http("PATCH", `/api/customers/${custA.customer._id}/note`, { note: "test" }, custA.token)).status, 403);
    // Admin can read customer profile with note, and cannot use /me
    const adminReadA = await http("GET", `/api/customers/${custA.customer._id}`, undefined, adminToken);
    assert.equal(adminReadA.status, 200);
    assert.equal(adminReadA.body.data.note, "");
    assert.equal((await http("GET", "/api/customers/me", undefined, adminToken)).status, 404);

    // 6. Malformed, oversized, unknown-field, stale-ID address rejections
    assert.equal((await http("POST", `/api/customers/${custA.customer._id}/addresses`, { ...baseAddress, pincode: "12345" }, custA.token)).status, 400);
    assert.equal((await http("POST", `/api/customers/${custA.customer._id}/addresses`, { ...baseAddress, city: "a".repeat(121) }, custA.token)).status, 400);
    assert.equal((await http("POST", `/api/customers/${custA.customer._id}/addresses`, { ...baseAddress, extraField: "x" }, custA.token)).status, 400);
    assert.equal((await http("PATCH", `/api/customers/${custA.customer._id}/addresses/not-an-id`, { city: "Panipat" }, custA.token)).status, 400);
    assert.equal((await http("PATCH", `/api/customers/${custA.customer._id}/addresses/aaaaaaaaaaaaaaaaaaaaaaaa`, { city: "Panipat" }, custA.token)).status, 404);

    // 7. PATCH & DELETE with uppercase hex ObjectIds + default promotion
    const patchUpper = await http("PATCH", `/api/customers/${custA.customer._id}/addresses/${addr1Id.toUpperCase()}`, { city: "Panipat", isDefault: true }, custA.token);
    assert.equal(patchUpper.status, 200);
    assert.equal(patchUpper.body.addresses.find((a) => a._id === addr1Id).city, "Panipat");
    assert.equal(patchUpper.body.addresses.filter((a) => a.isDefault).map((a) => a._id)[0], addr1Id);

    const delUpper = await http("DELETE", `/api/customers/${custA.customer._id}/addresses/${addr1Id.toUpperCase()}`, undefined, custA.token);
    assert.equal(delUpper.status, 200);
    assert.equal(delUpper.body.addresses.length, 1);
    assert.equal(delUpper.body.addresses[0]._id, addr2Id);
    assert.equal(delUpper.body.addresses[0].isDefault, true);

    // 8. Concurrent address additions trigger optimistic concurrency (409) instead of lost update / split default
    const [c1, c2] = await Promise.all([
        http("POST", `/api/customers/${custA.customer._id}/addresses`, { ...baseAddress, addressLine1: "Concurrent 1", isDefault: true }, custA.token),
        http("POST", `/api/customers/${custA.customer._id}/addresses`, { ...baseAddress, addressLine1: "Concurrent 2", isDefault: true }, custA.token),
    ]);
    assert.deepEqual([c1.status, c2.status].sort(), [201, 409]);

    // 9. 20-address cap enforced on both POST /addresses and PUT /api/customers/:id
    const currentA = (await http("GET", "/api/customers/me", undefined, custA.token)).body.data;
    const toAdd = 20 - currentA.addresses.length;
    for (let i = 0; i < toAdd; i += 1) {
        assert.equal((await http("POST", `/api/customers/${custA.customer._id}/addresses`, { ...baseAddress, addressLine1: `Cap ${i}` }, custA.token)).status, 201);
    }
    const overLimitPost = await http("POST", `/api/customers/${custA.customer._id}/addresses`, { ...baseAddress, addressLine1: "Cap 21" }, custA.token);
    assert.equal(overLimitPost.status, 400);
    assert.match(JSON.stringify(overLimitPost.body), /at most 20 addresses/);

    const twentyOne = Array.from({ length: 21 }, (_v, i) => ({ ...baseAddress, addressLine1: `Bulk ${i}`, isDefault: i === 0 }));
    assert.equal((await http("PUT", `/api/customers/${custA.customer._id}`, { addresses: twentyOne }, custA.token)).status, 400);

    // 10. Legacy numeric string _id customer compatibility
    await Customer.create({ _id: "100000000099", firstName: "Legacy", lastName: "Farmer", phoneNumber: "+919876533333", isPhoneVerified: true, accountStatus: "ACTIVE" });
    const legacyRes = await http("POST", "/api/customers/100000000099/addresses", { ...baseAddress, phoneNumber: "+919876533333" }, adminToken);
    assert.equal(legacyRes.status, 201);
    assert.equal(legacyRes.body.customer.isProfileComplete, true);
});
