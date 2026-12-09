require("dotenv").config({ quiet: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, randomBytes } = require("node:crypto");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");

const { validateRuntimeConfig, getTrustProxySetting } = require("../src/config/runtimeConfig");

test("TRUST_PROXY rejects arbitrary forwarded headers and validates hop counts/CIDRs", () => {
    assert.equal(getTrustProxySetting({}), false);
    assert.equal(getTrustProxySetting({ TRUST_PROXY: "false" }), false);
    assert.equal(getTrustProxySetting({ TRUST_PROXY: "0" }), false);
    assert.equal(getTrustProxySetting({ TRUST_PROXY: "1" }), 1);
    assert.equal(getTrustProxySetting({ TRUST_PROXY: "loopback" }), "loopback");
    assert.deepEqual(getTrustProxySetting({ TRUST_PROXY: "loopback, 10.0.0.0/8" }), ["loopback", "10.0.0.0/8"]);
    assert.throws(() => getTrustProxySetting({ TRUST_PROXY: "true" }), /not permitted/);
    assert.throws(() => getTrustProxySetting({ TRUST_PROXY: "99" }), /1 and 10/);
    assert.throws(() => getTrustProxySetting({ TRUST_PROXY: "not-an-ip" }), /TRUST_PROXY/);

    const env = {
        NODE_ENV: "development",
        MONGODB_URI: "mongodb://127.0.0.1:27017/test",
        REDIS_URL: "redis://127.0.0.1:6379",
        JWT_ACCESS_SECRET: "a".repeat(32),
        GCS_BUCKET_NAME: "kb-test-bucket",
        TRUST_PROXY: "1",
    };
    assert.equal(validateRuntimeConfig(env).trustProxy, 1);
});

test("Module 1: OTP abuse controls, atomic verification, simultaneous refresh, logout and role boundaries", async (t) => {
    const run = randomUUID().replaceAll("-", "");
    const { database, connectTestDatabase, releaseTestDatabase } = require("./test-database");
    const prefix = `${database}:${run}:`;
    const trackedKeys = new Set();

    const envBackup = {
        NODE_ENV: process.env.NODE_ENV,
        OTP_DELIVERY_MODE: process.env.OTP_DELIVERY_MODE,
        JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET,
        REDIS_KEY_HMAC_SECRET: process.env.REDIS_KEY_HMAC_SECRET,
        TRUST_PROXY: process.env.TRUST_PROXY,
        OTP_SEND_IP_MAX: process.env.OTP_SEND_IP_MAX,
        OTP_GLOBAL_SMS_MAX: process.env.OTP_GLOBAL_SMS_MAX,
    };

    process.env.NODE_ENV = "development";
    process.env.OTP_DELIVERY_MODE = "console";
    process.env.JWT_ACCESS_SECRET = randomBytes(32).toString("hex");
    process.env.REDIS_KEY_HMAC_SECRET = randomBytes(32).toString("hex");
    process.env.TRUST_PROXY = "1";
    process.env.OTP_SEND_IP_MAX = "4";
    process.env.OTP_GLOBAL_SMS_MAX = "6";

    await connectTestDatabase();
    const redisConfig = require("../src/config/redis");
    const rawRedis = await redisConfig.getRedisClient();
    const originalGetRedisClient = redisConfig.getRedisClient;

    let simulateRedisOutage = false;
    const key = (value) => {
        const prefixed = prefix + value;
        trackedKeys.add(prefixed);
        return prefixed;
    };
    const scopedRedis = new Proxy(rawRedis, {
        get(target, name) {
            if (["get", "set", "setEx", "sAdd", "sRem", "sMembers", "expire"].includes(name)) {
                return (first, ...args) => {
                    if (simulateRedisOutage) throw Object.assign(new Error("Redis unavailable"), { status: 503 });
                    return target[name](key(first), ...args);
                };
            }
            if (name === "del") {
                return (...args) => {
                    if (simulateRedisOutage) throw Object.assign(new Error("Redis unavailable"), { status: 503 });
                    return target.del(args.flat().map(key));
                };
            }
            if (name === "eval") {
                return (script, options) => {
                    if (simulateRedisOutage) throw Object.assign(new Error("Redis unavailable"), { status: 503 });
                    return target.eval(
                        script.replaceAll('"session:"', JSON.stringify(`${prefix}session:`)),
                        { ...options, keys: (options?.keys || []).map(key) }
                    );
                };
            }
            const value = target[name];
            return typeof value === "function" ? value.bind(target) : value;
        },
    });
    redisConfig.getRedisClient = async () => scopedRedis;

    const app = require("../src/app");
    const Customer = require("../src/models/Customer");
    const auth = require("../src/controllers/authController");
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
        let json;
        try { json = JSON.parse(text); } catch { json = text; }
        return { status: res.status, headers: res.headers, body: json };
    }

    // 1. Equivalent phone normalization shares cooldown & quota; invalid input does not consume budget
    const invalidSend = await http("POST", "/api/auth/send-otp", { phone: "12345" }, null, { "X-Forwarded-For": "198.51.100.10" });
    assert.equal(invalidSend.status, 400);

    const p1 = await http("POST", "/api/auth/send-otp", { phone: "9876500001" }, null, { "X-Forwarded-For": "198.51.100.10" });
    assert.equal(p1.status, 200);
    const p1Equivalent = await http("POST", "/api/auth/send-otp", { phone: "+91 98765-00001" }, null, { "X-Forwarded-For": "198.51.100.10" });
    assert.equal(p1Equivalent.status, 429);
    assert.equal(p1Equivalent.body.code, "OTP_COOLDOWN_ACTIVE");
    assert.ok(Number(p1Equivalent.headers.get("retry-after")) >= 1);

    // 2. Per-IP limit across different numbers (OTP_SEND_IP_MAX=4)
    for (const num of ["9876500002", "9876500003", "9876500004"]) {
        assert.equal((await http("POST", "/api/auth/send-otp", { phone: num }, null, { "X-Forwarded-For": "198.51.100.10" })).status, 200);
    }
    const ipBlocked = await http("POST", "/api/auth/send-otp", { phone: "9876500005" }, null, { "X-Forwarded-For": "198.51.100.10" });
    assert.equal(ipBlocked.status, 429);
    assert.equal(ipBlocked.body.code, "OTP_RATE_LIMITED");
    assert.ok(Number(ipBlocked.headers.get("retry-after")) >= 1);

    // 3. Global SMS budget across different IPs (OTP_GLOBAL_SMS_MAX=6; 4 used so far)
    assert.equal((await http("POST", "/api/auth/send-otp", { phone: "9876500005" }, null, { "X-Forwarded-For": "198.51.100.11" })).status, 200);
    assert.equal((await http("POST", "/api/auth/send-otp", { phone: "9876500006" }, null, { "X-Forwarded-For": "198.51.100.12" })).status, 200);
    const globalBlocked = await http("POST", "/api/auth/send-otp", { phone: "9876500007" }, null, { "X-Forwarded-For": "198.51.100.13" });
    assert.equal(globalBlocked.status, 429);
    assert.equal(globalBlocked.body.code, "OTP_RATE_LIMITED");

    // 4. Redis outage returns 503
    simulateRedisOutage = true;
    const sendOutage = await http("POST", "/api/auth/send-otp", { phone: "9876500008" }, null, { "X-Forwarded-For": "198.51.100.14" });
    assert.equal(sendOutage.status, 503);
    assert.equal(sendOutage.body.code, "SERVICE_UNAVAILABLE");
    simulateRedisOutage = false;

    // 5. Per-challenge wrong attempt limit (5 wrong attempts invalidate challenge)
    const otp1 = logged.find((line) => line.includes("0001"))?.match(/otp=(\d{6})/)?.[1];
    assert.ok(otp1);
    const wrongOtp = otp1 === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i += 1) {
        const res = await http("POST", "/api/auth/verify-otp", { phone: "9876500001", otp: wrongOtp }, null, { "X-Forwarded-For": "198.51.100.10" });
        assert.equal(res.status, 400);
        assert.equal(res.body.code, "OTP_INVALID_OR_EXPIRED");
    }
    // Even the real OTP is now rejected because challenge was invalidated after 5 wrong attempts
    const afterMaxAttempts = await http("POST", "/api/auth/verify-otp", { phone: "9876500001", otp: otp1 }, null, { "X-Forwarded-For": "198.51.100.10" });
    assert.equal(afterMaxAttempts.status, 400);
    assert.equal(afterMaxAttempts.body.code, "OTP_INVALID_OR_EXPIRED");

    // 6. Parallel verify-otp race: only one succeeds
    const otp2 = logged.find((line) => line.includes("0002"))?.match(/otp=(\d{6})/)?.[1];
    assert.ok(otp2);
    const [v1, v2] = await Promise.all([
        http("POST", "/api/auth/verify-otp", { phone: "9876500002", otp: otp2 }, null, { "X-Forwarded-For": "198.51.100.10" }),
        http("POST", "/api/auth/verify-otp", { phone: "9876500002", otp: otp2 }, null, { "X-Forwarded-For": "198.51.100.10" }),
    ]);
    const statuses = [v1.status, v2.status].sort();
    assert.deepEqual(statuses, [200, 400]);
    const verifiedSession = v1.status === 200 ? v1 : v2;
    const cookie1 = verifiedSession.headers.get("set-cookie").split(";")[0];
    const csrf1 = verifiedSession.body.csrfToken;
    const token1 = verifiedSession.body.token;
    const customerId = verifiedSession.body.customer._id;

    // 7. Simultaneous refresh race: one succeeds (200), concurrent one gets 409 REFRESH_IN_PROGRESS without revoking fresh session
    const [r1, r2] = await Promise.all([
        http("POST", "/api/auth/refresh", {}, null, { Cookie: cookie1, "X-CSRF-Token": csrf1 }),
        http("POST", "/api/auth/refresh", {}, null, { Cookie: cookie1, "X-CSRF-Token": csrf1 }),
    ]);
    assert.deepEqual([r1.status, r2.status].sort(), [200, 409]);
    const refreshSuccess = r1.status === 200 ? r1 : r2;
    const refreshConflict = r1.status === 409 ? r1 : r2;
    assert.equal(refreshConflict.body.code, "REFRESH_IN_PROGRESS");
    assert.equal(refreshConflict.headers.get("retry-after"), "1");
    // Fresh session MUST still work!
    assert.equal((await http("GET", "/api/customers/me", undefined, refreshSuccess.body.token)).status, 200);

    // 8. Sequential replay of old cookie+CSRF after rotation revokes the family
    const replay = await http("POST", "/api/auth/refresh", {}, null, { Cookie: cookie1, "X-CSRF-Token": csrf1 });
    assert.equal(replay.status, 401);
    assert.equal(replay.body.code, "REFRESH_REPLAY_DETECTED");
    assert.equal((await http("GET", "/api/customers/me", undefined, refreshSuccess.body.token)).status, 401);

    // 9. Expired bearer token + valid refresh cookie + CSRF on logout
    const otp3 = logged.find((line) => line.includes("0003"))?.match(/otp=(\d{6})/)?.[1];
    assert.ok(otp3);
    const login3 = await http("POST", "/api/auth/verify-otp", { phone: "9876500003", otp: otp3 });
    assert.equal(login3.status, 200);
    const cookie3 = login3.headers.get("set-cookie").split(";")[0];
    const csrf3 = login3.body.csrfToken;
    const expiredBearer = jwt.sign(
        { id: login3.body.customer._id, phoneNumber: "+919876500003", role: "customer" },
        process.env.JWT_ACCESS_SECRET,
        { expiresIn: -10 }
    );
    // Missing/bad CSRF with valid cookie and expired bearer returns 403
    const badCsrfLogout = await http("POST", "/api/auth/logout", {}, expiredBearer, { Cookie: cookie3, "X-CSRF-Token": "wrong-csrf" });
    assert.equal(badCsrfLogout.status, 403);
    assert.equal(badCsrfLogout.body.code, "LOGOUT_CSRF_INVALID");
    // Valid CSRF + cookie + expired bearer succeeds, clears cookie, and revokes refresh family
    const goodLogout = await http("POST", "/api/auth/logout", {}, expiredBearer, { Cookie: cookie3, "X-CSRF-Token": csrf3 });
    assert.equal(goodLogout.status, 200);
    assert.match(goodLogout.headers.get("set-cookie") || "", /Max-Age=0/);
    assert.equal((await http("POST", "/api/auth/refresh", {}, null, { Cookie: cookie3, "X-CSRF-Token": csrf3 })).status, 401);

    // 10. Concurrent logout-all and refresh: neither old nor any refreshed session survives
    const otp4 = logged.find((line) => line.includes("0004"))?.match(/otp=(\d{6})/)?.[1];
    assert.ok(otp4);
    const login4 = await http("POST", "/api/auth/verify-otp", { phone: "9876500004", otp: otp4 });
    assert.equal(login4.status, 200);
    const cookie4 = login4.headers.get("set-cookie").split(";")[0];
    const csrf4 = login4.body.csrfToken;
    const token4 = login4.body.token;
    const [logoutAllRes, raceRefreshRes] = await Promise.all([
        http("POST", "/api/auth/logout-all", {}, token4),
        http("POST", "/api/auth/refresh", {}, null, { Cookie: cookie4, "X-CSRF-Token": csrf4 }),
    ]);
    assert.equal(logoutAllRes.status, 200);
    assert.equal((await http("GET", "/api/customers/me", undefined, token4)).status, 401);
    if (raceRefreshRes.status === 200 && raceRefreshRes.body?.token) {
        // Even if refresh finished just before logout-all, logout-all must have revoked it
        assert.equal((await http("GET", "/api/customers/me", undefined, raceRefreshRes.body.token)).status, 401);
    }
    assert.equal((await http("POST", "/api/auth/refresh", {}, null, { Cookie: cookie4, "X-CSRF-Token": csrf4 })).status, 401);

    // 11. Blocked / permanently suspended customer handling
    const otp5 = logged.find((line) => line.includes("0005"))?.match(/otp=(\d{6})/)?.[1];
    assert.ok(otp5);
    const login5 = await http("POST", "/api/auth/verify-otp", { phone: "9876500005", otp: otp5 });
    assert.equal(login5.status, 200);
    const cookie5 = login5.headers.get("set-cookie").split(";")[0];
    const csrf5 = login5.body.csrfToken;
    const token5 = login5.body.token;

    for (const status of ["BLOCKED", "SUSPENDED"]) {
        await Customer.updateOne({ _id: new mongoose.Types.ObjectId(login5.body.customer._id) }, { $set: { accountStatus: status } });
        const protectedRes = await http("GET", "/api/customers/me", undefined, token5);
        assert.equal(protectedRes.status, 403);
        assert.equal(protectedRes.body.code, status === "BLOCKED" ? "ACCOUNT_BLOCKED" : "ACCOUNT_SUSPENDED");
    }
    const blockedRefresh = await http("POST", "/api/auth/refresh", {}, null, { Cookie: cookie5, "X-CSRF-Token": csrf5 });
    assert.equal(blockedRefresh.status, 401);
    assert.equal(blockedRefresh.body.code, "ACCOUNT_SUSPENDED");

    const otp6 = logged.find((line) => line.includes("0006"))?.match(/otp=(\d{6})/)?.[1];
    assert.ok(otp6);
    await Customer.create({ phoneNumber: "+919876500006", accountStatus: "SUSPENDED", role: "CUSTOMER" });
    const blockedVerify = await http("POST", "/api/auth/verify-otp", { phone: "9876500006", otp: otp6 });
    assert.equal(blockedVerify.status, 403);
    assert.equal(blockedVerify.body.code, "ACCOUNT_SUSPENDED");

    await Customer.create({ phoneNumber: "+919876500007", accountStatus: "BLOCKED", role: "CUSTOMER" });
    await http("POST", "/api/auth/send-otp", { phone: "9876500007" });
    const otp7 = logged.find((line) => line.includes("0007"))?.match(/otp=(\d{6})/)?.[1];
    assert.ok(otp7);
    const blockedLogin = await http("POST", "/api/auth/verify-otp", { phone: "9876500007", otp: otp7 });
    assert.equal(blockedLogin.status, 403);
    assert.equal(blockedLogin.body.code, "ACCOUNT_BLOCKED");
    assert.equal(blockedLogin.body.message, "Your account is blocked. Contact support to access.");

    // 12. Customer / Admin role boundaries
    await Customer.create({
        email: "admin-m1@verification.invalid",
        role: "ADMIN",
        accountStatus: "ACTIVE",
        passwordHash: await bcrypt.hash("Admin1!", 4),
    });
    const adminLogin = await http("POST", "/api/auth/login", { email: "admin-m1@verification.invalid", password: "Admin1!" });
    assert.equal(adminLogin.status, 200);
    const adminToken = adminLogin.body.token;
    assert.equal((await http("GET", "/api/auth/admin/me", undefined, adminToken)).status, 200);
    assert.equal((await http("GET", "/api/customers/me", undefined, adminToken)).status, 404);
    assert.equal((await http("GET", "/api/auth/admin/me", undefined, token1)).status, 401);
    assert.equal((await http("GET", "/api/customers", undefined, token1)).status, 401);
    assert.equal((await http("POST", "/api/auth/admin/logout", {}, adminToken)).status, 200);
    assert.equal((await http("GET", "/api/auth/admin/me", undefined, adminToken)).status, 401);
    assert.ok(customerId);
    assert.ok(auth.generatePhoneOtp);
});
