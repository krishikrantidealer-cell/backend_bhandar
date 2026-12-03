require("dotenv").config({ quiet: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, randomBytes } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");

test("Module 9: Admin-managed support/policies, published-only public reads, cache invalidation, and React contracts", async (t) => {
    const run = randomUUID().replaceAll("-", "");
    const database = `kb_verify_m9_${run}`;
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

    const app = require("../src/app");
    const Customer = require("../src/models/Customer");
    const StorefrontRevision = require("../src/models/StorefrontRevision");

    await Promise.all([Customer.createIndexes(), StorefrontRevision.createIndexes()]);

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

    const http = async (method, urlPath, body, token) => {
        const res = await fetch(base + urlPath, {
            method,
            headers: {
                ...(body !== undefined ? { "content-type": "application/json" } : {}),
                ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        return { res, data: text ? JSON.parse(text) : {} };
    };

    const adminEmail = `admin-m9-${run}@krishibhandar.test`;
    const adminPassword = `AdminPass!${run.slice(0, 8)}`;
    await Customer.create({
        phoneNumber: "+919000000999",
        email: adminEmail,
        passwordHash: await bcrypt.hash(adminPassword, 10),
        role: "ADMIN",
        accountStatus: "ACTIVE",
        firstName: "Admin",
        lastName: "M9",
    });
    const adminLogin = await http("POST", "/api/auth/login", { email: adminEmail, password: adminPassword });
    assert.equal(adminLogin.res.status, 200);
    const adminToken = adminLogin.data.token || adminLogin.data.accessToken;

    const send = await http("POST", "/api/auth/send-otp", { phone: "+919876590001" });
    assert.equal(send.res.status, 200);
    const otp = logged.filter((entry) => /otp=\d{6}/i.test(entry) && entry.includes("0001")).at(-1)?.match(/otp=(\d{6})/i)?.[1];
    const verify = await http("POST", "/api/auth/verify-otp", { phone: "+919876590001", otp });
    assert.equal(verify.res.status, 200);
    const custToken = verify.data.token || verify.data.accessToken;

    // 1. Customer gets 403 on Admin storefront endpoints
    assert.equal((await http("GET", "/api/admin/storefront", undefined, custToken)).res.status, 403);
    assert.equal((await http("POST", "/api/admin/storefront/seed-defaults", {}, custToken)).res.status, 403);

    // 2. Public read before publishing returns null data (never drafts)
    const pubBefore = await http("GET", "/api/storefront/support");
    assert.equal(pubBefore.res.status, 200);
    assert.equal(pubBefore.res.headers.get("cache-control"), "no-store");
    assert.equal(pubBefore.data.data, null);

    // 3. Seed verified defaults into DRAFT; public still sees null
    const seeded = await http("POST", "/api/admin/storefront/seed-defaults", {}, adminToken);
    assert.equal(seeded.res.status, 201);
    const draftId = seeded.data.data._id;
    assert.equal(seeded.data.data.status, "DRAFT");
    assert.equal((await http("GET", "/api/storefront/support")).data.data, null);

    // 4. Validation rejects invalid email, phone, and non-https WhatsApp URL
    const badEmail = await http("PATCH", `/api/admin/storefront/${draftId}`, {
        version: seeded.data.data.version,
        supportAndPolicies: { contactEmails: ["not-an-email"] },
    }, adminToken);
    assert.equal(badEmail.res.status, 400);

    const badWaUrl = await http("PATCH", `/api/admin/storefront/${draftId}`, {
        version: seeded.data.data.version,
        supportAndPolicies: { whatsappLink: "javascript:alert(1)" },
    }, adminToken);
    assert.equal(badWaUrl.res.status, 400);

    // 5. Publish draft -> public reads expose published support & policy content, cache revision updated
    const published = await http("POST", `/api/admin/storefront/${draftId}/publish`, {
        version: seeded.data.data.version,
    }, adminToken);
    assert.equal(published.res.status, 200);
    const revAfterPublish = await scopedRedis.get("public:v1:revision:storefront");
    assert.ok(revAfterPublish);

    const pubAfter = await http("GET", "/api/storefront/support");
    assert.equal(pubAfter.res.status, 200);
    assert.deepEqual(pubAfter.data.data.contactEmails, ["support@krishibhandar.com", "support@essentialbiosciences.com"]);
    assert.equal(pubAfter.data.data.whatsappNumber, "+919399022060");
    assert.ok(pubAfter.data.data.paymentPolicy.codExplanation.includes("offline at delivery"));
    assert.ok(pubAfter.data.data.paymentPolicy.partialPaymentExplanation.includes("10%"));
    assert.equal(pubAfter.data.data.status, undefined);
    assert.equal(pubAfter.data.data.version, undefined);

    // 6. Unpublish invalidates cache and hides content from public endpoint
    const unpub = await http("POST", `/api/admin/storefront/${draftId}/unpublish`, {
        version: published.data.data.version,
    }, adminToken);
    assert.equal(unpub.res.status, 200);
    const revAfterUnpublish = await scopedRedis.get("public:v1:revision:storefront");
    assert.notEqual(revAfterUnpublish, revAfterPublish);
    assert.equal((await http("GET", "/api/storefront/support")).data.data, null);

    // 7. React storefront support link helpers & no-self-service contract checks
    const reactRoot = path.resolve(__dirname, "../../krishi-bhandar-web-frontend/src");
    const linksMod = await import(pathToFileURL(path.join(reactRoot, "lib/supportLinks.js")).href);
    assert.equal(linksMod.safeTelHref("+91 93990 22060"), "tel:+919399022060");
    assert.equal(linksMod.safeTelHref("javascript:alert(1)"), "");
    assert.equal(linksMod.safeMailtoHref("Support@KrishiBhandar.com"), "mailto:support@krishibhandar.com");
    assert.equal(linksMod.safeWhatsappHref("javascript:alert(1)", ""), "");
    assert.equal(linksMod.safeWhatsappHref("", "+91 93990 22060"), "https://wa.me/919399022060");

    const orderDetailSrc = fs.readFileSync(path.join(reactRoot, "pages/OrderDetailPage.jsx"), "utf8");
    assert.ok(orderDetailSrc.includes("ORDER_PLACED"));
    assert.ok(orderDetailSrc.includes("OUT_FOR_DELIVERY"));
    assert.ok(orderDetailSrc.includes("RETURN_TO_ORIGIN"));
    assert.ok(orderDetailSrc.includes("getOrderTracking"));
    assert.equal(/\bCancel Order\b|\bRequest Return\b|\bRequest Refund\b/i.test(orderDetailSrc), false);

    const aboutSrc = fs.readFileSync(path.join(reactRoot, "pages/AboutPage.jsx"), "utf8");
    const headerSrc = fs.readFileSync(path.join(reactRoot, "components/layout/SiteHeader.jsx"), "utf8");
    const contactSrc = fs.readFileSync(path.join(reactRoot, "pages/ContactPage.jsx"), "utf8");
    const footerSrc = fs.readFileSync(path.join(reactRoot, "components/layout/SiteFooter.jsx"), "utf8");
    assert.ok(aboutSrc.includes("supportContent.contactEmails"));
    assert.ok(aboutSrc.includes("supportContent.phoneNumbers"));
    assert.ok(headerSrc.includes("supportContent.phoneNumbers[0].number"));
    assert.ok(contactSrc.includes("safeTelHref(supportContent?.phoneNumbers?.[0]?.number)"));
    assert.ok(footerSrc.includes('href="/policies">Refund &amp; Return Policy'));
    for (const source of [aboutSrc, headerSrc, contactSrc]) {
        assert.equal(/support@krishibhandar\.com|support@essentialbiosciences\.com|93990 22060|tel:\+919399022060/.test(source), false);
    }

    const adminFormSrc = fs.readFileSync(path.resolve(__dirname, "../../bhandar_pannel/lib/presentation/views/support_policy_view.dart"), "utf8");
    for (const field of ["_hubInspectionCtrl", "_notAsShownHoursCtrl", "_damagedHoursCtrl", "_generalClaimDaysCtrl", "_manualTransferCtrl", "_prepaidExplainCtrl"]) {
        assert.ok(adminFormSrc.includes(field), `Admin policy editor must expose ${field}`);
    }
    assert.ok(adminFormSrc.includes("final saved = await _saveDraft()"));
});
