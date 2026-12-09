require("dotenv").config({ quiet: true });
const assert = require("node:assert/strict");
const { randomUUID, randomBytes, createHmac } = require("node:crypto");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const nodemailer = require("nodemailer");
const { once, on } = require("node:events");
const { WebSocket } = require("ws");

// Unique database and Redis prefix: this suite never writes application data.
const run = randomUUID().replaceAll("-", "");
const { database, connectTestDatabase, releaseTestDatabase } = require("./test-database");
const prefix = `${database}:${run}:`;
const releaseVerification = process.argv.includes("--release");
const part1Only = process.argv.includes("--part1");
const part3Catalog = process.argv.includes("--part3-catalog");
const part4Taxonomy = process.argv.includes("--part4-taxonomy");
const part5Orders = process.argv.includes("--part5-orders");
const part6Customers = process.argv.includes("--part6-customers");
const dashboardRealtime = part1Only && process.argv.includes("--dashboard-realtime");
const phase6Operations = process.argv.includes("--part6-operations");
const phase6Payments = process.argv.includes("--part6-payments") || phase6Operations;
const phase6Reservations = process.argv.includes("--part6-reservations") || phase6Payments;
const phase6Cod = process.argv.includes("--part6-cod") || phase6Reservations;
const phase6Foundation = process.argv.includes("--part6") || phase6Cod;
const originalFetch = global.fetch;
let providerRequests = 0;
process.env.NODE_ENV = "development";
process.env.OTP_DELIVERY_MODE = "console";
process.env.JWT_ACCESS_SECRET = randomBytes(32).toString("hex");
process.env.REDIS_KEY_HMAC_SECRET = randomBytes(32).toString("hex");
process.env.ADMIN_EMAIL = "admin@verification.invalid";
for (const name of ["ADMIN_RESET_SMTP_URL", "ADMIN_RESET_FROM_EMAIL", "ADMIN_PASSWORD_RESET_URL"]) delete process.env[name];
process.env.GCS_BUCKET_NAME ||= "kb-review-verification";
let server, redis, closeAdminSocket, dashboardPeer, closeDashboardPeer;
const keys = new Set();
let checks = 0;
let redisUnavailable = false;
function check(actual, expected, message) { assert.deepEqual(actual, expected, message); checks += 1; }

async function main() {
    await connectTestDatabase();
    assert.equal(mongoose.connection.name, database);
    const redisConfig = require("../src/config/redis");
    redis = await redisConfig.getRedisClient();
    const key = value => { const prefixed = prefix + value; keys.add(prefixed); return prefixed; };
    const scoped = new Proxy(redis, { get(target, name) {
        if (["get", "set", "setEx", "sAdd", "sRem", "sMembers", "expire"].includes(name)) {
            return (first, ...args) => {
                if (redisUnavailable) throw Object.assign(new Error("Redis is unavailable"), { status: 503 });
                return target[name](key(first), ...args);
            };
        }
        if (name === "del") return (...args) => target.del(args.flat().map(key));
        if (name === "eval") return (script, options) => target.eval(script.replaceAll('"session:"', JSON.stringify(prefix + "session:")), { ...options, keys: options.keys.map(key) });
        const value = target[name]; return typeof value === "function" ? value.bind(target) : value;
    } });
    redisConfig.getRedisClient = async () => scoped;
    const app = require("../src/app");
    const Customer = require("../src/models/Customer");
    const CustomerStatusAudit = require("../src/models/CustomerStatusAudit");
    const Product = require("../src/models/Product");
    const Category = require("../src/models/Category");
    const Collection = require("../src/models/Collection");
    const Coupon = require("../src/models/Coupon");
    const Cart = require("../src/models/Cart");
    const Wishlist = require("../src/models/Wishlist");
    const Order = require("../src/models/Order");
    const Review = require("../src/models/Review");
    const ReviewMediaAsset = require("../src/models/ReviewMediaAsset");
    const Blog = require("../src/models/Blog");
    const AdminMediaCleanup = require("../src/models/AdminMediaCleanup");
    const Banner = require("../src/models/Banner");
    const { Counter, getNextSequence } = require("../src/models/Counter");
    const auth = require("../src/controllers/authController");
    for (const model of [Customer, CustomerStatusAudit, Product, Category, Collection, Coupon, Cart, Wishlist, Counter, Order, Review, ReviewMediaAsset, AdminMediaCleanup, Blog, Banner]) await model.createIndexes();
    if (process.argv.includes("--account-preview")) {
        const password = "LocalProfilePreview!123";
        await Customer.create({
            firstName: "Preview", lastName: "Customer", email: "account-preview@verification.invalid",
            phoneNumber: "+919876543210", isPhoneVerified: true, passwordHash: await bcrypt.hash(password, 4),
            addresses: [{ firstName: "Preview", lastName: "Customer", phoneNumber: "+919876543210",
                addressLine1: "12 Verification Road", city: "Karnal", state: "Haryana", pincode: "132001", isDefault: true }]
        });
        const previewCategory = await Category.create({ name: "Checkout Verification", slug: "checkout-verification" });
        await Product.create({
            slug: "account-qa", title: "Checkout Verification Pack",
            status: "ACTIVE", categoryId: previewCategory._id,
            productImages: [{ originalObjectName: "http://127.0.0.1:3102/krishi-bhandar-logo.png" }],
            variants: [{ sku: "ACCOUNT-QA-1", label: "1 kg Pack", isDefault: true, packSize: 1, packSizeUnit: "kg",
                productWeight: 1, dimensions: { length: 10, width: 10, height: 10 }, displayRate: 100, printedMrp: 120,
                stock: 10, pricePerBaseUnit: 100, paymentMethod: "COD", isPrepaidAllowed: false, isPartialPaymentAllowed: false }]
        });
        await Coupon.create({ code: "PREVIEW10", valueType: "PERCENTAGE", value: 10, startDate: new Date() });
        server = app.listen(8182, "127.0.0.1");
        await new Promise((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
        const requests = new Map();
        server.prependListener("request", (req, res) => {
            const path = req.url.split("?")[0];
            if (!/^\/api\/(auth|customers|cart|wishlist|orders)(\/|$)/.test(path)) return;
            res.once("finish", () => {
                const route = path
                    .replace(/^(\/api\/customers\/)(?!me$)[^/]+/, "$1:customerId")
                    .replace(/(\/addresses\/|\/orders\/(?:customer\/)?)[^/]+$/, "$1:id");
                const key = `${req.method} ${route} ${res.statusCode}`;
                requests.set(key, (requests.get(key) || 0) + 1);
            });
        });
        console.log("Isolated account API ready at http://127.0.0.1:8182. Enter expire-access to expire test access sessions, or press Enter for cleanup.");
        await new Promise(resolve => {
            const input = require("node:readline").createInterface({ input: process.stdin });
            const finish = () => {
                clearTimeout(timer);
                input.close();
                for (const [key, count] of requests) console.log(`Account audit: ${key} × ${count}`);
                resolve();
            };
            const timer = setTimeout(finish, 10 * 60 * 1000);
            input.on("line", async (command) => {
                if (command.trim() !== "expire-access") return finish();
                try {
                    const accessKeys = [...keys].filter(value => value.startsWith(prefix + "session:"));
                    await Promise.all(accessKeys.map(value => redis.expire(value, 0)));
                    console.log("Expired disposable access sessions; refresh cookies remain active.");
                } catch (error) {
                    console.error("Could not expire the disposable access sessions:", error.name);
                }
            });
        });
        return;
    }
    const seedAdmin = require("../seeds/seedAdmin");
    const bootstrap = "VerificationBootstrap!123";
    const adminSeed = await seedAdmin(process.env.ADMIN_EMAIL, bootstrap);
    check(adminSeed.created, true);
    check((await seedAdmin(process.env.ADMIN_EMAIL, bootstrap)).created, false);
    const rawAdmin = await Customer.collection.findOne({ role: "ADMIN" });
    check(Object.keys(rawAdmin).sort(), ["_id", "accountStatus", "createdAt",
        "email", "passwordHash", "role", "updatedAt", "version"].sort());
    await assert.rejects(Customer.collection.insertOne({ email: "second-admin@verification.invalid", role: "ADMIN" }),
        { code: 11000 });
    const verificationAdminPhone = "+919876543218";
    await Customer.updateOne({ email: process.env.ADMIN_EMAIL, role: "ADMIN" },
        { $set: { phoneNumber: verificationAdminPhone } });
    server = app.listen(0, "127.0.0.1");
    if (part1Only || part3Catalog || part4Taxonomy || part5Orders || part6Customers) {
        const { attachAdminSessionSocket } = require("../src/services/adminSessionSocket");
        closeAdminSocket = attachAdminSessionSocket(server, { intervalMs: 100 });
        if (dashboardRealtime) {
            dashboardPeer = app.listen(0, "127.0.0.1");
            closeDashboardPeer = attachAdminSessionSocket(dashboardPeer, { intervalMs: 100 });
            await once(dashboardPeer, "listening");
        }
    }
    if (!server.listening) await once(server, "listening");
    const base = `http://127.0.0.1:${server.address().port}`;
    const storefront = releaseVerification
        ? await import(require("node:url").pathToFileURL(require("node:path").resolve(
            __dirname, "../../krishi-bhandar-web-frontend/src/lib/customerAdapters.js"
        )).href)
        : null;
    if (phase6Foundation) {
        process.env.RAZORPAY_KEY_SECRET = randomBytes(32).toString("hex");
        process.env.RAZORPAY_WEBHOOK_SECRET = randomBytes(32).toString("hex");
        global.fetch = (url, options) => {
            if (String(url).startsWith("https://api.razorpay.com/")) {
                providerRequests += 1;
                throw new Error("Provider requests are disabled in the foundation verification suite");
            }
            return originalFetch(url, options);
        };
        check((await http("POST", "/api/orders/razorpay", {})).status, 401);
    }
    async function http(method, path, body, token, headers = {}) {
        const res = await fetch(base + path, { method, headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: res.status, body: await res.json(), headers: res.headers };
    }
    const email = process.env.ADMIN_EMAIL;
    const seededLogin = await http("POST", "/api/auth/login", { email, password: bootstrap });
    check(seededLogin.status, 200);
    check(seededLogin.body.user.phone, verificationAdminPhone, "Admin login returns the stored phone");
    const changePath = "/api/auth/admin/change-password";
    const changeBody = { currentPassword: bootstrap, password: "Test" };
    check((await http("POST", changePath, changeBody)).status, 401);
    check((await http("POST", changePath, { ...changeBody, currentPassword: "Wrong" }, seededLogin.body.token)).status, 400);
    check((await http("GET", "/api/auth/admin/me", undefined, seededLogin.body.token)).status, 200);
    for (const password of ["abc", "abc123456", "abcdefgh", "12345678"]) {
        check((await http("POST", changePath, { ...changeBody, password }, seededLogin.body.token)).status, 400);
    }
    check((await http("POST", changePath, changeBody, seededLogin.body.token)).status, 200);
    check((await http("POST", changePath, changeBody, seededLogin.body.token)).status, 401);
    check((await http("POST", "/api/auth/login", { email, password: bootstrap })).status, 401);
    const firstLogin = await http("POST", "/api/auth/login", { email, password: changeBody.password });
    check(firstLogin.status, 200);
    check(firstLogin.body.user.id, adminSeed.id);
    check((await http("GET", "/api/customers", undefined, firstLogin.body.token)).body.total, 0);
    check((await http("GET", `/api/customers/${adminSeed.id}`, undefined, firstLogin.body.token)).status, 404);
    const changeLimitKey = createHmac("sha256", redisConfig.getRedisKeyHmacSecret())
        .update(`admin-auth:change-password:${adminSeed.id}`).digest("hex");
    await scoped.setEx(`rate:auth:attempt:${changeLimitKey}`, 60, "10");
    const limitedChange = await http("POST", changePath, {
        currentPassword: "Test", password: "Next1234", email: "ignored@verification.invalid"
    }, firstLogin.body.token);
    check(limitedChange.status, 429);
    check(limitedChange.headers.get("Retry-After"), "60");
    let resetToken;
    const info = console.info;
    console.info = (message, ...args) => {
        const match = /^\[development admin password reset\] token=(.+)$/.exec(message);
        if (match) resetToken = match[1];
        else info(message, ...args);
    };
    try {
        check((await http("POST", "/api/auth/admin/forgot-password", { email })).status, 200);
    } finally { console.info = info; }
    assert.match(resetToken, /^[A-Za-z0-9_-]{43}$/);
    const resetBody = { email, token: resetToken, password: "Reset123" };
    check((await http("POST", "/api/auth/admin/reset-password", { ...resetBody, password: "87654321" })).status, 400);
    check((await http("POST", "/api/auth/admin/reset-password", resetBody)).status, 200);
    check((await http("POST", "/api/auth/admin/reset-password", resetBody)).status, 400);
    check((await http("GET", "/api/customers", undefined, firstLogin.body.token)).status, 401);
    check((await http("POST", "/api/auth/login", { email, password: changeBody.password })).status, 401);
    // Exercise SMTP delivery in a fresh rate-limit window after the console flow.
    const adminAttemptKey = createHmac("sha256", redisConfig.getRedisKeyHmacSecret())
        .update(`admin-auth:forgot-password:${email}`).digest("hex");
    await scoped.del(`rate:auth:attempt:${adminAttemptKey}`);
    const createTransport = nodemailer.createTransport;
    const resetMessages = [];
    let mailFailure = false;
    process.env.ADMIN_RESET_SMTP_URL = "smtp://fixture:credential@smtp.verification.invalid:587";
    process.env.ADMIN_RESET_FROM_EMAIL = "no-reply@verification.invalid";
    process.env.ADMIN_PASSWORD_RESET_URL = "https://admin.verification.invalid/reset-password";
    nodemailer.createTransport = options => {
        check(options.secure, false);
        check(options.requireTLS, true);
        return { sendMail: async message => {
            resetMessages.push(message);
            return { accepted: mailFailure ? [] : [message.to] };
        } };
    };
    try {
        const unknown = await http("POST", "/api/auth/admin/forgot-password", { email: "absent@verification.invalid" });
        check(unknown.status, 200);
        check(resetMessages.length, 0);
        const sent = await http("POST", "/api/auth/admin/forgot-password", { email });
        check(sent.status, 200);
        check(sent.body, unknown.body);
        check(resetMessages.length, 1);
        check(resetMessages[0].from, process.env.ADMIN_RESET_FROM_EMAIL);
        check(resetMessages[0].to, email);
        const link = new URL(resetMessages[0].text.match(/https:\/\/\S+/)[0]);
        check(link.origin + link.pathname, process.env.ADMIN_PASSWORD_RESET_URL);
        check(link.hash.startsWith("#/reset-password?"), true, "Reset email opens the Flutter reset route");
        const fragment = new URLSearchParams(link.hash.slice("#/reset-password?".length));
        check(fragment.get("email"), email);
        assert.match(fragment.get("token"), /^[A-Za-z0-9_-]{43}$/);
        check(JSON.stringify(sent.body).includes(fragment.get("token")), false);
        await Customer.collection.updateOne({ email }, { $set: { passwordResetExpiresAt: new Date(Date.now() - 1000) } });
        check((await http("POST", "/api/auth/admin/reset-password", { email, token: fragment.get("token"), password: "Mail1234" })).status, 400);
        check((await http("POST", "/api/auth/admin/forgot-password", { email })).status, 200);
        const freshLink = new URL(resetMessages[1].text.match(/https:\/\/\S+/)[0]);
        const freshToken = new URLSearchParams(freshLink.hash.slice("#/reset-password?".length)).get("token");
        check((await http("POST", "/api/auth/admin/reset-password", { email, token: freshToken, password: "Mail1234" })).status, 200);
        mailFailure = true;
        const failed = await http("POST", "/api/auth/admin/forgot-password", { email });
        check(failed.body, unknown.body);
        check(resetMessages.length, 3);
        const stored = await Customer.collection.findOne({ email });
        check(Object.hasOwn(stored, "passwordResetTokenHash"), false);
        check(Object.hasOwn(stored, "passwordResetExpiresAt"), false);
        check((await http("POST", "/api/auth/admin/forgot-password", { email })).status, 429);
        check(resetMessages.length, 3);
    } finally {
        nodemailer.createTransport = createTransport;
        for (const name of ["ADMIN_RESET_SMTP_URL", "ADMIN_RESET_FROM_EMAIL", "ADMIN_PASSWORD_RESET_URL"]) delete process.env[name];
    }
    const login = await http("POST", "/api/auth/login", { email, password: "Mail1234", rememberMe: false });
    check(login.status, 200, "Admin password login");
    const admin = login.body.token;
    if (process.argv.includes("--storefront-publishing")) {
        const Revision = require("../src/models/StorefrontRevision");
        const prefix = "/api/admin/storefront";
        await Revision.createIndexes();
        check((await http("GET", prefix)).status, 401);
        check((await http("GET", "/api/storefront")).body.data, null);
        check((await http("POST", prefix, { status: "PUBLISHED" }, admin)).status, 400);
        check((await http("POST", prefix, { sections: [null] }, admin)).status, 400);
        const created = await http("POST", prefix, {
            branding: { name: "Seasonal Store", logo: { url: "/logo.webp", alt: "Store logo" } },
            pages: [{ slug: "about", title: "About", body: "About our store" }],
        }, admin);
        check(created.status, 201);
        const draftPath = `${prefix}/${created.body.data._id}`;
        check((await http("GET", draftPath + "/preview", undefined, admin)).body.pages[0].slug, "about");
        check((await http("GET", "/api/storefront/pages/about")).status, 404);
        const update = await http("PATCH", draftPath, { version: 0, branding: { name: "Updated Store" } }, admin);
        check(update.status, 200);
        check((await http("PATCH", draftPath, { version: 0, navigation: [] }, admin)).status, 409);
        check((await http("POST", draftPath + "/publish", { version: update.body.data.version }, admin)).status, 200);
        check((await http("GET", "/api/storefront")).body.data.branding.name, "Updated Store");
        check((await http("GET", "/api/storefront/pages/about")).body.data.body, "About our store");
        check((await http("PATCH", draftPath, { version: 2, navigation: [] }, admin)).status, 409);
        const clone = await http("POST", draftPath + "/clone", {}, admin);
        check(clone.status, 201);
        const clonePath = `${prefix}/${clone.body.data._id}`;
        const start = new Date(Date.now() + 30_000);
        const end = new Date(start.getTime() + 30_000);
        check((await http("POST", clonePath + "/publish", {
            version: 0, publishedAt: start.toISOString(), endsAt: end.toISOString(),
        }, admin)).status, 200);
        check((await http("GET", "/api/storefront")).body.revision, created.body.data._id);
        check(String((await Revision.findCurrent(start))._id), clone.body.data._id);
        check(String((await Revision.findCurrent(end))._id), created.body.data._id);
        check((await http("POST", clonePath + "/archive", { version: 1 }, admin)).status, 200);
        check(String((await Revision.findCurrent(start))._id), created.body.data._id);
        console.log(`PASS: ${checks} authentication and storefront publication checks in isolated MongoDB and Redis`);
        return;
    }
    check(login.headers.get("cache-control"), "no-store", "Admin login response is not cached");
    check(login.body.user.role, "admin");
    check((await http("GET", "/api/auth/admin/me")).status, 401, "Admin identity requires authentication");
    const identity = await http("GET", "/api/auth/admin/me", undefined, admin);
    check(identity.status, 200, "Admin identity is available to its session");
    check(identity.body.user.id, adminSeed.id);
    check(identity.body.user.role, "admin");
    check(identity.body.user.phone, verificationAdminPhone, "Admin identity returns the stored phone");
    check(identity.headers.get("cache-control"), "no-store", "Admin identity response is not cached");
    if (part1Only) {
        const updatedPhone = "+919876543217";
        const updatedEmail = "updated-admin@verification.invalid";
        const contactUpdate = await Customer.updateOne({ _id: rawAdmin._id }, { $set: { phoneNumber: updatedPhone, email: updatedEmail } });
        check(contactUpdate.modifiedCount, 1, "Fixture changed the stored admin contact details");
        const updatedIdentity = await http("GET", "/api/auth/admin/me", undefined, admin);
        check(updatedIdentity.body.user.phone, updatedPhone, "An existing session sees the latest admin phone");
        check(updatedIdentity.body.user.email, updatedEmail, "An existing session sees the latest admin email");
        await Customer.updateOne({ _id: rawAdmin._id }, { $set: { phoneNumber: verificationAdminPhone, email } });
        const wsUrl = base.replace("http:", "ws:") + "/api/auth/admin/session/ws";
        const protocol = "kb-admin.v1";
        const rejectedUpgrade = (url, protocols, options = {}) => new Promise((resolve, reject) => {
            const client = new WebSocket(url, protocols, { handshakeTimeout: 5000, ...options });
            client.once("error", reject);
            client.once("open", () => {
                client.terminate();
                reject(new Error("Unexpected WebSocket upgrade"));
            });
            client.once("unexpected-response", (_request, response) => {
                response.resume();
                resolve(response.statusCode);
            });
        });
        const webProtocols = [protocol, `bearer.${admin}`];
        check(await rejectedUpgrade(wsUrl, [protocol]), 401);
        check(await rejectedUpgrade(wsUrl, webProtocols, { origin: "https://elsewhere.invalid" }), 403);
        check(await rejectedUpgrade(wsUrl + "?unexpected=true", webProtocols), 404);
        check(await rejectedUpgrade(wsUrl, webProtocols, { headers: { Authorization: `Bearer ${admin}` } }), 401);
        await Customer.create({ email: "part1-customer@verification.invalid",
            passwordHash: await bcrypt.hash("CustomerPassword!123", 4) });
        const customerLogin = await http("POST", "/api/auth/customer-login", {
            email: "part1-customer@verification.invalid", password: "CustomerPassword!123"
        });
        check(customerLogin.status, 200, "Customer authentication remains available");
        check((await http("GET", "/api/auth/admin/me", undefined, customerLogin.body.token)).status, 403,
            "Customer session cannot access admin identity");
        check(await rejectedUpgrade(wsUrl, [protocol, `bearer.${customerLogin.body.token}`]), 403);
        redisUnavailable = true;
        try {
            check(await rejectedUpgrade(wsUrl, webProtocols), 503);
            check((await http("GET", "/api/auth/admin/me", undefined, admin)).status, 503);
        } finally {
            redisUnavailable = false;
        }
        const native = new WebSocket(wsUrl, [protocol], {
            handshakeTimeout: 5000,
            headers: { Authorization: `Bearer ${admin}` },
        });
        const browserUrl = dashboardRealtime ? new URL(wsUrl) : wsUrl;
        if (dashboardRealtime) browserUrl.port = dashboardPeer.address().port;
        const browser = new WebSocket(browserUrl, webProtocols, { handshakeTimeout: 5000, origin: "http://localhost:8081" });
        const signal = AbortSignal.timeout(10000);
        for (const client of [native, browser]) client.on("error", () => {});
        const ready = await Promise.all([native, browser].map(client => once(client, "message", { signal })));
        check(ready.map(([body]) => JSON.parse(body).type), ["session.ready", "session.ready"]);
        check(browser.protocol, protocol);
        if (dashboardRealtime) {
            const dashboardPath = "/api/dashboard/stats";
            check((await http("GET", dashboardPath)).status, 401);
            check((await http("GET", dashboardPath, undefined, customerLogin.body.token)).status, 403);
            const before = await http("GET", dashboardPath, undefined, admin);
            check(before.status, 200);
            check(before.headers.get("cache-control"), "no-store");
            const changes = Promise.all([native, browser].map(async client => {
                for await (const [body] of on(client, "message", { signal })) {
                    const event = JSON.parse(body);
                    if (event.type === "dashboard.changed") return event;
                }
            }));
            check((await http("POST", "/api/categories", { name: "Dashboard Fixture", slug: "dashboard-fixture", isActive: true }, admin)).status, 201);
            check(await changes, [{ type: "dashboard.changed" }, { type: "dashboard.changed" }]);
            const after = await http("GET", dashboardPath, undefined, admin);
            check(after.status, 200);
            check(after.body.data.summary.activeCategories, before.body.data.summary.activeCategories + 1);
        }
        const revoked = (async () => {
            for await (const [body] of on(browser, "message", { signal })) {
                const event = JSON.parse(body);
                if (event.type === "session.revoked") return event;
            }
        })();
        const closed = Promise.all([native, browser].map(client => once(client, "close", { signal })));
        check((await http("POST", "/api/auth/admin/logout", {}, admin)).status, 200, "Admin session can be logged out");
        check((await revoked).type, "session.revoked");
        check((await closed).map(([code]) => code), [4401, 4401]);
        check(await rejectedUpgrade(wsUrl, webProtocols), 401);
        check((await http("GET", "/api/auth/admin/me", undefined, admin)).status, 401, "Logged-out admin session is revoked");

        const remembered = await http("POST", "/api/auth/login", { email, password: "Mail1234", rememberMe: true });
        check(remembered.status, 200);
        const rememberedToken = remembered.body.token;
        const claims = jwt.decode(rememberedToken);
        check(claims.exp - claims.iat, 30 * 86400, "Remembered admin token lasts 30 days");
        const connectRemembered = async () => {
            const client = new WebSocket(wsUrl, [protocol, `bearer.${rememberedToken}`], { handshakeTimeout: 5000 });
            client.on("error", () => {});
            const [message] = await once(client, "message", { signal: AbortSignal.timeout(5000) });
            check(JSON.parse(message).type, "session.ready");
            return client;
        };
        const interruptedSocket = await connectRemembered();
        const interrupted = once(interruptedSocket, "close", { signal: AbortSignal.timeout(5000) });
        redisUnavailable = true;
        try {
            check((await interrupted)[0], 1013, "A temporary dependency failure invites a socket retry");
        } finally {
            redisUnavailable = false;
        }
        check((await http("GET", "/api/auth/admin/me", undefined, rememberedToken)).status, 200, "Temporary outage preserves the session");
        const expiringSocket = await connectRemembered();
        const expired = once(expiringSocket, "close", { signal: AbortSignal.timeout(5000) });
        await scoped.expire(`session:${rememberedToken}`, 0);
        check((await expired)[0], 4401, "Redis session expiry revokes an open socket");
        check((await http("GET", "/api/auth/admin/me", undefined, rememberedToken)).status, 401);
        console.log(`PASS: ${checks} ${dashboardRealtime ? "admin authentication and dashboard checks" : "Part 1 admin authentication checks"}, using an isolated MongoDB database and Redis namespace`);
        return;
    }
    if (phase6Foundation) check((await http("POST", "/api/orders/razorpay", {}, admin)).status, 403);
    check((await http("GET", "/api/customers", undefined, jwt.sign({ id: "admin", role: "admin" }, process.env.JWT_ACCESS_SECRET))).status, 401, "Signed admin token without session rejected");
    check((await http("GET", "/health/live")).status, 200);
    check((await http("GET", "/health/ready")).status, 200);
    check((await http("GET", "/api/products?limit=10000")).status, 400);
    check((await http("GET", `/api/products?page=${"9".repeat(400)}`)).status, 400);
    const badJson = await fetch(base + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" });
    check(badJson.status, 400);
    check((await http("GET", "/api/products", undefined, null, { Origin: "https://untrusted.invalid" })).status, 403);
    const sequence = await Promise.all(Array.from({ length: 12 }, () => getNextSequence("verification", 100)));
    check([...sequence].sort((a,b)=>a-b), Array.from({ length: 12 }, (_,i)=>100+i), "Concurrent first counter allocation stays unique");

    const cat = await http("POST", "/api/categories", { name: "Verification", slug: "verification", subCategories: [{ name: "Child", slug: "child" }] }, admin);
    check(cat.status, 201);
    const category = cat.body.data;
    const child = category.subCategories[0];
    if (part6Customers) {
        await require("./verify-phase6-customers")({ base, http, admin, categoryId: child._id, check });
        console.log(`PASS: ${checks} authentication and Phase 6 customer checks using isolated MongoDB and Redis data`);
        return;
    }
    if (part5Orders) {
        process.env.RAZORPAY_KEY_SECRET = randomBytes(32).toString("hex");
        process.env.RAZORPAY_WEBHOOK_SECRET = randomBytes(32).toString("hex");
        const addr = { firstName: "Ramesh", lastName: "Kumar", phoneNumber: "+919876543210", addressLine1: "Fixture Road",
            city: "Karnal", state: "Haryana", country: "IN", pincode: "132001", isDefault: true };
        const password = "OrdersFixture!123";
        const email = "orders@verification.invalid";
        await Customer.create({ email, firstName: addr.firstName, lastName: addr.lastName,
            phoneNumber: addr.phoneNumber, isPhoneVerified: true, addresses: [addr], passwordHash: await bcrypt.hash(password, 4) });
        const login = await http("POST", "/api/auth/customer-login", { email, password });
        check(login.status, 200);
        const makeProduct = (title, fields) => ({ title, slug: title.toLowerCase(), categoryId: child._id, status: "ACTIVE", ...fields });
        await require("./part6-operations-integration")({ base, http, check, admin, token: login.body.token, addr, makeProduct,
            models: { Product, Order } });
        console.log(`PASS: ${checks} authentication and Phase 5 order checks using isolated MongoDB and Redis data`);
        return;
    }
    if (part4Taxonomy) {
        await require("./verify-phase4-taxonomy")({ base, http, admin, category, check });
        console.log(`PASS: ${checks} admin authentication and Phase 4 taxonomy checks using isolated MongoDB and Redis data`);
        return;
    }
    if (part3Catalog) {
        await require("./verify-phase3-catalog")({ base, http, admin, categoryId: child._id, check });
        console.log(`PASS: ${checks} admin authentication and Phase 3 catalog checks using isolated MongoDB and Redis data`);
        return;
    }
    const col = await http("POST", "/api/collections", { name: "Crops", slug: "crops", subCollections: [{ name: "Wheat", slug: "wheat" }] }, admin);
    check(col.status, 201);
    const collection = col.body.data;
    check((await http("POST", "/api/categories", { name: "Rejected", stripBanner: "old" }, admin)).status, 400);
    check((await http("POST", "/api/categories", { name: "Duplicate", slug: "verification" }, admin)).status, 409);
    const variant = (sku, extra = {}) => ({ sku, label: sku, isDefault: true, packSize: 1, packSizeUnit: "kg", productWeight: 1, dimensions: { length: 10, width: 10, height: 10 }, displayRate: 99.95, printedMrp: 120, stock: 100, pricePerBaseUnit: 99.95, ...extra });
    const makeProduct = (code, extra = {}) => ({ title: code, slug: code.toLowerCase(), status: "ACTIVE", categoryId: child._id, assignedCollections: [collection.subCollections[0]._id], productImages: [{ originalObjectName: "https://example.invalid/image.webp", displayOrder: 1 }], variants: [variant(`${code}-V01`)], ...extra });
    async function createCatalogFixture(input) {
        const openingStocks = input.variants.map(item => item.stock);
        const response = await http("POST", "/api/products", {
            ...input, variants: input.variants.map(item => ({ ...item, stock: 0 }))
        }, admin);
        check(response.status, 201);
        const document = response.body.data;
        for (const [index, variant] of document.variants.entries()) {
            if (!openingStocks[index]) continue;
            const adjustment = await http("POST", `/api/products/admin/${document._id}/variants/${variant._id}/stock-adjustments`, {
                adjustmentId: randomUUID(), delta: openingStocks[index], reason: "Isolated integration fixture"
            }, admin);
            check(adjustment.status, 201);
        }
        return response;
    }
    const created = await createCatalogFixture(makeProduct("PTEST01"));
    check(created.status, 201);
    const product = created.body.data;
    const productId = String(product._id), variantId = String(product.variants[0]._id);
    const created2 = await createCatalogFixture(makeProduct("PTEST02", { variants: [variant("PTEST02-V01", { minimumPartialPaymentPercentage: 30 })] }));
    check(created2.status, 201);
    const product2 = created2.body.data;
    const blogPath = "/api/blogs/field-guide";
    const textNode = { type: "text", text: "<script>literal text</script>", marks: [{ type: "bold", attrs: { onclick: "ignored" } }] };
    const blogPayload = {
        slug: "field-guide", title: "Field Guide", category: "Growing", tags: ["wheat"], summary: "A practical guide",
        readTime: "3 min read", isFeatured: true, recommendedProductIds: [productId],
        featuredImage: { url: "https://example.invalid/field.webp?rev=4", altText: "Field" },
        content: { format: "TIPTAP_JSON", version: 1, body: { type: "doc", content: [{ type: "paragraph", content: [textNode] }] } }
    };
    check((await http("POST", "/api/blogs", blogPayload)).status, 401);
    check((await http("GET", "/api/blogs/admin")).status, 401);
    check((await http("POST", "/api/blogs", { ...blogPayload, createdBy: "spoof" }, admin)).status, 400);
    check((await http("POST", "/api/blogs", { ...blogPayload, deficiencyTable: { title: "Incomplete", headers: ["Only one"], rows: [] } }, admin)).status, 400);
    check((await http("POST", "/api/blogs", { ...blogPayload, causes: [{ title: "Cause", desc: "Text", extra: "not supported" }] }, admin)).status, 400);
    const invalidBlog = structuredClone(blogPayload);
    invalidBlog.content.body.content[0].content[0].marks = [{ type: "link", attrs: { href: "javascript:void(0)" } }];
    check((await http("POST", "/api/blogs", invalidBlog, admin)).status, 400);
    check((await http("POST", "/api/blogs", { ...blogPayload, recommendedProductIds: [String(new mongoose.Types.ObjectId())] }, admin)).status, 400);
    const newBlog = await http("POST", "/api/blogs", blogPayload, admin);
    check(newBlog.status, 201, JSON.stringify(newBlog.body));
    const blogId = newBlog.body.blog._id;
    const blogVersion = newBlog.body.blog.__v;
    check((await http("PUT", `/api/blogs/${blogId}`, { version: blogVersion, summary: "Versioned summary" }, admin)).status, 200);
    check((await http("PUT", `/api/blogs/${blogId}`, { version: blogVersion, summary: "Stale overwrite" }, admin)).status, 409);
    const publishPath = `/api/blogs/${blogId}/publish`;
    check(newBlog.body.blog.status, "DRAFT");
    check(newBlog.body.blog.createdBy, adminSeed.id);
    check((await http("GET", blogPath)).status, 404);
    check((await http("GET", "/api/blogs?featured=true")).body.total, 0);
    check((await http("PATCH", publishPath, { publishedAt: "2099-01-01T00:00:00.000Z" }, admin)).status, 200);
    check((await http("GET", blogPath)).status, 404);
    check((await http("GET", "/api/blogs/categories")).body.categories, []);
    const soon = new Date(Date.now() + 20_000).toISOString();
    check((await http("PATCH", publishPath, { publishedAt: soon }, admin)).status, 200);
    check((await http("GET", "/api/blogs?category=Growing")).body.total, 0);
    const scheduledBlogs = await http("GET", "/api/blogs/admin?status=SCHEDULED&search=field-guide&size=10", undefined, admin);
    check(scheduledBlogs.status, 200);
    check(scheduledBlogs.body.total, 1);
    check((await http("GET", "/api/blogs/admin?status=NOT_A_STATUS", undefined, admin)).status, 400);
    const nextPublicationCache = [...keys].filter(value => value.includes("cache:blogs:v2:") && value.includes(":list:")).at(-1);
    const expiry = await redis.ttl(nextPublicationCache);
    check(expiry >= 0 && expiry < 20, true, "A cached list expires before the next scheduled publication");
    check((await http("PATCH", publishPath, {}, admin)).status, 200);
    const published = await http("GET", blogPath);
    check(published.status, 200);
    check((await http("GET", "/api/blogs/admin?status=PUBLISHED&featured=true", undefined, admin)).body.total, 1);
    check(published.body.blog.content.body.content[0].content[0].marks, [{ type: "bold" }]);
    check(published.body.blog.recommendedProductIds, [productId]);
    check(Object.hasOwn(published.body.blog, "publishedBy"), false);
    check((await http("GET", "/api/blogs/categories")).body.categories, ["Growing"]);
    check((await http("GET", "/api/blogs?featured=true")).body.total, 1);
    check((await http("PUT", `/api/blogs/${blogId}`, { summary: "Edited summary" }, admin)).status, 200);
    check((await http("GET", blogPath)).body.blog.summary, "Edited summary");
    check((await http("PATCH", publishPath, { status: "ARCHIVED" }, admin)).status, 200);
    check((await http("GET", blogPath)).status, 404);
    check((await http("GET", "/api/blogs/tags")).body.tags, []);
    check((await http("GET", `/api/blogs/admin/${blogId}`, undefined, admin)).body.blog.statusHistory.length, 5);
    check((await http("DELETE", `/api/blogs/${blogId}`, undefined, admin)).status, 200);

    const bannerData = { type: "category", imageUrl: "https://storage.googleapis.com/test/banner.webp?v=1&x=2", linkType: "category", linkValue: "verification", displayOrder: 2 };
    check((await http("POST", "/api/banners", bannerData)).status, 401);
    check((await http("POST", "/api/banners", { ...bannerData, linkValue: "missing" }, admin)).status, 400);
    check((await http("POST", "/api/banners", { ...bannerData, linkType: "URL", linkValue: "javascript:void(0)" }, admin)).status, 400);
    check((await http("POST", "/api/banners", { ...bannerData, imageUrl: "https:example.invalid/banner.webp" }, admin)).status, 400);
    check((await http("POST", "/api/banners", { ...bannerData, order: 1 }, admin)).status, 400);
    const savedBanner = await http("POST", "/api/banners", bannerData, admin);
    check(savedBanner.status, 201, JSON.stringify(savedBanner.body));
    check(savedBanner.body.banner.type, "CATEGORY");
    check(savedBanner.body.banner.linkType, "CATEGORY");
    check(savedBanner.body.banner.imageUrl, bannerData.imageUrl);
    const bannerEndpoint = `/api/banners/${savedBanner.body.banner._id}`;
    check((await http("PUT", bannerEndpoint, { linkType: "NONE" }, admin)).status, 400);
    check((await http("PUT", bannerEndpoint, { linkType: "NONE", linkValue: "" }, admin)).status, 200);
    const tie = await Banner.collection.insertOne({
        ...bannerData, type: "CATEGORY", linkType: "CATEGORY", isActive: true,
        createdAt: new Date(savedBanner.body.banner.createdAt)
    });
    check((await http("POST", "/api/banners", { ...bannerData, isActive: false }, admin)).status, 201);
    const legacyBanner = await Banner.collection.insertOne({ ...bannerData, displayOrder: undefined, order: 1, isActive: true, createdAt: new Date() });
    const bannerList = (await http("GET", "/api/banners?type=CATEGORY")).body.banners;
    check(bannerList.map(banner => banner.displayOrder), [1, 2, 2]);
    check(bannerList.slice(1).map(banner => banner._id), [savedBanner.body.banner._id, String(tie.insertedId)].sort());
    check(bannerList.some(banner => Object.hasOwn(banner, "order")), false);
    check((await http("PUT", `/api/banners/${legacyBanner.insertedId}`, { displayOrder: 3 }, admin)).status, 200);
    check((await http("GET", "/api/banners?type=category")).body.banners.map(banner => banner.displayOrder), [2, 2, 3]);
    check((await http("DELETE", bannerEndpoint, undefined, admin)).status, 200);
    check((await http("GET", "/api/products?category=child")).body.total, 2);
    check((await http("GET", "/api/products?collection=wheat")).body.total, 2);
    check((await http("GET", "/api/products?category=missing")).body.total, 0);
    check((await http("PUT", `/api/categories/${category._id}`, { name: category.name, subCategories: [] }, admin)).status, 409, "Cannot orphan referenced child category");
    check((await http("PUT", `/api/collections/${collection._id}`, { name: collection.name, subCollections: [] }, admin)).status, 409);
    check((await http("DELETE", `/api/categories/${category._id}`, undefined, admin)).status, 409);
    check((await http("DELETE", `/api/collections/${collection._id}`, undefined, admin)).status, 409);
    check((await http("PUT", `/api/products/${productId}`, { handle: "legacy" }, admin)).status, 400);
    check((await http("POST", "/api/products", makeProduct("PTEST03", { categoryId: new mongoose.Types.ObjectId() }), admin)).status, 400);

    const originalInfo = console.info;
    const logged = [];
    console.info = (...args) => logged.push(args.join(" "));
    let otpResult, verified, resetRequest;
    try {
        const phone = "9876543210";
        check((await http("POST", "/api/auth/verify-otp", { phone, otp: auth.generatePhoneOtp("91" + phone) })).status, 400, "OTP cannot be verified without requesting it");
        check((await http("POST", "/api/auth/send-otp", { phone, phoneNumber: "9876543211" })).status, 400);
        otpResult = await http("POST", "/api/auth/send-otp", { phoneNumber: phone });
        check(otpResult.status, 200);
        check((await http("POST", "/api/auth/send-otp", { phone })).status, 429, "OTP resend cooldown enforced");
        const otp = logged.find(x => x.includes("development OTP"))?.match(/otp=(\d{6})/)?.[1];
        assert.ok(otp, "OTP delivered only to console");
        check(Object.hasOwn(otpResult.body, "otp"), false);
        verified = await http("POST", "/api/auth/verify-otp", { phoneNumber: phone, otp });
        check(verified.status, 200);
        check((await http("POST", "/api/auth/verify-otp", { phone, otp })).status, 400, "OTP replay rejected");
        const token = verified.body.token, id = String(verified.body.customer._id);
        check((await http("GET", "/api/customers/me", undefined, token)).status, 200);
        if (phase6Foundation) check((await http("POST", "/api/orders/razorpay", {}, token)).status, 409);
        redisUnavailable = true;
        try { check((await http("GET", "/api/customers/me", undefined, token)).status, 503, "Redis failure cannot authorize a customer"); }
        finally { redisUnavailable = false; }
        await Customer.updateOne({ _id: { $in: Customer.idValues(id) } }, { $set: { accountStatus: "BLOCKED" } });
        check((await http("GET", "/api/customers/me", undefined, token)).status, 403);
        await Customer.updateOne({ _id: { $in: Customer.idValues(id) } }, { $set: { accountStatus: "ACTIVE" } });
        check((await http("GET", "/api/customers", undefined, token)).status, 403);
        check((await http("GET", "/api/cart", undefined, admin)).status, 403);
        const addr = { firstName: "Ramesh", lastName: "Kumar", phoneNumber: phone, addressLine1: "Test Road", city: "Karnal", state: "Haryana", country: "IN", pincode: "132001", isDefault: true };
        const address = await http("POST", `/api/customers/${id}/addresses`, addr, token);
        check(address.status, 201);
        const aid = address.body.data[0]._id;
        check((await http("PATCH", `/api/customers/${id}/addresses/${aid}`, { city: "Panipat" }, token)).status, 200);
        const secondAddress = await http("POST", `/api/customers/${id}/addresses`, { ...addr, addressLine1: "Farm Road", villageArea: "Test Village", isDefault: false }, token);
        check(secondAddress.status, 201);
        const secondAid = secondAddress.body.customer.addresses[1]._id;
        check(secondAddress.body.customer.addresses.filter(row => row.isDefault).map(row => row._id), [aid]);
        const switched = await http("PATCH", `/api/customers/${id}/addresses/${secondAid}`, { isDefault: true }, token);
        check(switched.status, 200);
        check(switched.body.customer.addresses.filter(row => row.isDefault).map(row => row._id), [secondAid]);
        const persistedAddressBook = await Customer.findByAnyId(id);
        check(persistedAddressBook.addresses.id(secondAid).villageArea, "Test Village");
        check(persistedAddressBook.addresses.id(secondAid).isDefault, true);
        check((await http("PATCH", `/api/customers/${id}/addresses/${secondAid}`, { pincode: "123" }, token)).status, 400);
        const removedAddress = await http("DELETE", `/api/customers/${id}/addresses/${secondAid}`, undefined, token);
        check(removedAddress.status, 200);
        check(removedAddress.body.customer.addresses.filter(row => row.isDefault).map(row => row._id), [aid]);
        check((await Customer.findByAnyId(id)).addresses.id(secondAid), null);
        check((await http("PUT", `/api/customers/${id}`, { role: "ADMIN" }, token)).status, 400);
        check((await http("PUT", `/api/customers/${id}`, { firstName: "Ramesh", lastName: "Kumar", email: "buyer@verification.invalid" }, token)).status, 200);
        check((await http("PUT", `/api/customers/${id}`, { preferredLanguage: "hi" }, token)).status, 200);
        const selfProfile = await http("GET", `/api/customers/${id}`, undefined, token);
        check(selfProfile.status, 200);
        check(selfProfile.headers.get("cache-control"), "private, no-store");
        check(selfProfile.body.customer.isProfileComplete, true);
        check(selfProfile.body.customer.preferredLanguage, "hi");
        check((await Customer.findByAnyId(id)).preferredLanguage, "hi");
        await Customer.updateOne({ _id: { $in: Customer.idValues(id) } }, { $set: { passwordHash: await bcrypt.hash("CustomerPassword!123", 4) } });
        check((await http("POST", "/api/auth/customer-login", { email: "buyer@verification.invalid", password: "wrong" })).status, 401);
        const passLogin = await http("POST", "/api/auth/customer-login", { email: "buyer@verification.invalid", password: "CustomerPassword!123" });
        check(passLogin.status, 200);
        check(passLogin.body.customer.passwordHash, undefined);
        const other = await Customer.create({ phoneNumber: "9876543211" });
        check((await http("GET", `/api/customers/${other._id}`, undefined, token)).status, 403);
        check((await http("PUT", `/api/customers/${other._id}`, { firstName: "Denied" }, token)).status, 403);
        check((await http("POST", `/api/customers/${other._id}/addresses`, addr, token)).status, 403);
        check((await http("PATCH", `/api/customers/${other._id}/addresses/${aid}`, { isDefault: true }, token)).status, 403);
        check((await http("DELETE", `/api/customers/${other._id}/addresses/${aid}`, undefined, token)).status, 403);
        check((await http("DELETE", `/api/customers/${id}/addresses/${aid}`)).status, 401);
        if (phase6Foundation) {
            check((await http("POST", "/api/orders/razorpay", { shippingAddress: {} }, token)).status, 400);
            await Order.create({ schemaVersion: 3, orderNumber: "OTHER-CUSTOMER", idempotencyKey: randomUUID(), customerId: String(other._id),
                customerSnapshot: { firstName: "Second", lastName: "Buyer", phoneNumber: other.phoneNumber, email: null },
                shippingAddress: { firstName: "Second", lastName: "Buyer", phoneNumber: other.phoneNumber, addressLine1: "Other Road", addressLine2: "", villageArea: "", city: "Karnal", state: "Haryana", country: "IN", pincode: "132001" },
                billingAddress: { firstName: "Second", lastName: "Buyer", phoneNumber: other.phoneNumber, addressLine1: "Other Road", addressLine2: "", villageArea: "", city: "Karnal", state: "Haryana", country: "IN", pincode: "132001" },
                items: [{ itemOrderId: "OTHER-CUSTOMER-001", productId, categoryId: String(child._id), variantId, variantSku: product.variants[0].sku,
                    productSnapshot: { title: "PTEST01", variantLabel: product.variants[0].label, hsnCode: "", taxRatePercentage: 0, imageObjectName: "", categoryName: "Child" }, variantSnapshot: { label: product.variants[0].label, unit: "kg", packSize: 1, packSizeUnit: "kg", packQuantity: 1 },
                    quantity: 1, listPrice: 100, discountAmount: 0, discountPercentage: 0, unitPrice: 100, taxAmount: 0, lineTotal: 100, advanceAllocatedAtCheckout: 100, codDueAtCheckout: 0, itemStatus: "PENDING" }],
                fulfillments: [], financialSummary: { currency: "INR", grossMerchandiseValue: 100, discountTotal: 0, taxTotal: 0, deliveryCharges: 0, codCharges: 0, originalOrderTotal: 100, advanceAmountDue: 100, onlineAmountCaptured: 0, netOnlineAmountRetained: 0, codDue: 0, cancelledAmount: 0, currentOrderTotal: 100, refundedTotal: 0 },
                payment: { status: "created", paymentType: "PREPAID", provider: "RAZORPAY", providerOrderId: "order_other", advanceAmountDue: 100, advancePercentage: 100, amountPaid: 0, advanceAmountPaid: 0, codDue: 0, codCollected: 0, remainingAmount: 100, paidPercentage: 0, remainingPercentage: 100, transactions: [], refunds: [] },
                overallStatus: "PENDING", statusHistory: [{ status: "PENDING", itemOrderIds: ["OTHER-CUSTOMER-001"], occurredAt: new Date(), actor: "SYSTEM", note: "Ownership test" }], placedAt: new Date() });
            const paymentId = "pay_other";
            const signature = require("node:crypto").createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
                .update(`order_other|${paymentId}`).digest("hex");
            check((await http("POST", "/api/orders", { razorpayOrderId: "order_other", razorpayPaymentId: paymentId,
                razorpaySignature: signature }, token)).status, 403);
            check((await http("POST", "/api/orders", { razorpayOrderId: "order_other", razorpayPaymentId: paymentId,
                razorpaySignature: signature + "trailing" }, token)).status, 400);
            const body = { event: "verification.ignored", payload: {} };
            const webhookSignature = require("node:crypto").createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
                .update(JSON.stringify(body)).digest("hex");
            check((await http("POST", "/api/webhooks/razorpay", body, null, { "x-razorpay-signature": webhookSignature })).status, 200);
            check((await http("POST", "/api/webhooks/razorpay", { ...body, event: "tampered" }, null,
                { "x-razorpay-signature": webhookSignature })).status, 400);
        }

        const coupon = await http("POST", "/api/coupons", { code: "check20", valueType: "PERCENTAGE", value: 20, minimumPurchase: 100, startDate: "2020-01-01" }, admin);
        check(coupon.status, 201);
        check((await http("PUT", `/api/coupons/${coupon.body.data._id}`, { value: 101 }, admin)).status, 400);
        check((await http("PUT", `/api/coupons/${coupon.body.data._id}`, { endDate: "2019-01-01" }, admin)).status, 400);
        check((await http("PUT", `/api/coupons/${coupon.body.data._id}`, { timesUsed: 100 }, admin)).status, 400);
        const couponList = "/api/coupons/admin/list";
        check((await http("GET", couponList)).status, 401);
        check((await http("GET", couponList, undefined, token)).status, 403);
        check((await http("GET", couponList + "?limit=101", undefined, admin)).status, 400);
        const promotion = { valueType: "FIXED_AMOUNT", value: 25.5, minimumPurchase: 100, startDate: "2020-01-01" };
        const promotionCases = [
            { code: "QAPROMO-INACTIVE", status: "INACTIVE" },
            { code: "QAPROMO-EXPIRED", endDate: "2020-12-31" },
            { code: "QAPROMO-SCHEDULED", startDate: "2099-01-01" },
        ];
        for (const fields of promotionCases) {
            const saved = await http("POST", "/api/coupons", { ...promotion, ...fields }, admin);
            check(saved.status, 201);
            const status = fields.code.split("-").at(-1);
            const results = await http("GET", couponList + "?search=qapromo&status=" + status, undefined, admin);
            check(results.body.data.map(row => [row.code, row.effectiveStatus, row.timesUsed]), [[fields.code, status, 0]]);
            check((await http("GET", "/api/coupons/" + fields.code)).status, 404);
        }
        const promotionPage = await http("GET", couponList + "?search=qapromo&limit=2&page=2", undefined, admin);
        check(promotionPage.body.total, 3);
        check(promotionPage.body.data.length, 1);
        check(promotionPage.headers.get("cache-control"), "private, no-store");
        check((await http("GET", couponList + "?search=%2E%2A", undefined, admin)).body.total, 0);
        check((await http("POST", "/api/coupons", { ...promotion, code: "QAPROMO-INACTIVE" }, admin)).status, 409);
        check((await http("POST", "/api/coupons", { ...promotion, code: "QAPROMO-DATE", startDate: "2020-02-31" }, admin)).status, 400);
        check((await http("PUT", "/api/coupons/QAPROMO-INACTIVE", { status: "ACTIVE", value: 26.75 }, admin)).body.data.value, 26.75);
        const publicPromotion = await http("GET", "/api/coupons/QAPROMO-INACTIVE");
        check(publicPromotion.status, 200);
        check(Object.hasOwn(publicPromotion.body.data, "timesUsed"), false);
        check((await http("DELETE", "/api/coupons/QAPROMO-INACTIVE", undefined, admin)).status, 200);
        check((await http("GET", "/api/coupons/QAPROMO-INACTIVE")).status, 404);
        const item = { productId, variantId, quantity: 2 };
        const key = randomUUID();
        const add = await http("POST", "/api/cart/items", item, token, { "Idempotency-Key": key });
        check(add.status, 200);
        check(add.body.data.subtotal, 199.9);
        check((await http("GET", "/api/cart/count", undefined, token)).body.itemCount, 2);
        check((await http("GET", "/api/cart/count")).status, 401);
        check((await http("PUT", `/api/cart/items/${product.variants[0].sku}`, { quantity: 2 }, token)).status, 200, "Legacy SKU URLs resolve against the current catalogue");
        check((await http("POST", "/api/cart/items", item, token, { "Idempotency-Key": key })).body.operation.replayed, true);
        check((await http("POST", "/api/cart/items", { ...item, quantity: 3 }, token, { "Idempotency-Key": key })).status, 409);
        check((await http("POST", "/api/cart/apply-coupon", { couponCode: "CHECK20" }, token)).body.data.total, 159.92);
        const removedCoupon = await http("DELETE", "/api/cart/coupon", undefined, token);
        check(removedCoupon.status, 200);
        check(removedCoupon.body.data.total, 199.9);
        check(removedCoupon.body.data.discountAmount, 0);
        check((await http("POST", "/api/cart/apply-coupon", { couponCode: "CHECK20" }, token)).body.data.total, 159.92);
        const { stock: initialStock, ...variantDetails } = product.variants[0];
        check((await http("PUT", `/api/products/${productId}`, {
            variants: [{ ...variantDetails, displayRate: 110 }]
        }, admin)).status, 200);
        check((await http("GET", "/api/cart", undefined, token)).body.data.total, 176, "Cart uses changed price");
        const line2 = { productId: String(product2._id), variantId: String(product2.variants[0]._id), quantity: 1 };
        const migKey = randomUUID();
        check((await http("POST", "/api/cart/migrate", { items: [line2] }, token, { "Idempotency-Key": migKey })).status, 200);
        check((await http("POST", "/api/cart/migrate", { items: [line2] }, token, { "Idempotency-Key": migKey })).body.migration.replayed, true);
        const cart = await http("GET", "/api/cart", undefined, token);
        check(cart.body.data.minimumPartialPaymentPercentage, 30);
        check(cart.body.data.paymentOptions, ["PREPAID", "PARTIAL", "COD"]);
        const rawCart = await Cart.collection.findOne({ customerId: id });
        check(Object.keys(rawCart.items[0]).sort(), ["_id", "productId", "quantity", "variantId"].sort());
        check(Object.hasOwn(rawCart, "total"), false);
        const invalidBatch = await http("POST", "/api/cart/items/bulk", { items: [{ ...item, quantity: 1 }, { productId, variantId: new mongoose.Types.ObjectId().toString(), quantity: 1 }] }, token, { "Idempotency-Key": randomUUID() });
        check(invalidBatch.status, 409);
        check((await Cart.findOne({ customerId: id })).items[0].quantity, 2, "Invalid batch makes no partial changes");
        const bulkKey = randomUUID();
        const batch = { items: [{ ...item, quantity: 1 }, { ...line2, quantity: 1 }] };
        const bulk = await http("POST", "/api/cart/items/bulk", batch, token, { "Idempotency-Key": bulkKey });
        check(bulk.status, 200);
        check(bulk.body.data.items.map(row => row.quantity), [3, 2]);
        check((await http("POST", "/api/cart/items/bulk", batch, token, { "Idempotency-Key": bulkKey })).body.operation.replayed, true);
        check((await http("PUT", `/api/cart/items/${variantId}`, { quantity: 2 }, token)).status, 200);
        check((await http("PUT", `/api/cart/items/${line2.variantId}`, { quantity: 1 }, token)).status, 200);
        check((await http("POST", "/api/orders", { paymentType: "COD", shippingAddress: { ...addr, district: "Rejected" }, items: [item], couponCode: "CHECK20" }, token, { "Idempotency-Key": randomUUID() })).status, 400);
        const checkoutKey = randomUUID();
        const checkout = storefront
            ? storefront.checkoutOrderPayload({ paymentType: "COD", shippingAddress: addr, items: [{ ...item, sku: "ignored", price: 1 }],
                couponCode: "CHECK20", note: "", idempotencyKey: checkoutKey })
            : { paymentType: "COD", shippingAddress: addr, items: [item], couponCode: "CHECK20" };
        const cod = await http("POST", "/api/orders", checkout, token, { "Idempotency-Key": checkoutKey });
        check(cod.status, 201, JSON.stringify(cod.body));
        const { orderDateKey } = require("../src/models/Counter");
        check(cod.body.orderNumber, `ORD-${orderDateKey(new Date(cod.body.order.placedAt))}-000001`);
        check(cod.body.order.items[0].itemOrderId, `${cod.body.orderNumber}-001`);
        if (storefront) {
            const order = storefront.getOrderFromResponse(cod.body);
            check(order.name, cod.body.orderNumber);
            check(order.shippingAddress.address1, addr.addressLine1);
            check(order.lineItems[0].name, product.title);
            check(order.total, 176);
            check(storefront.getOrderFromResponse({ success: true, orderNumber: order.name, paymentStatus: "authorized" }), null);
            const history = await http("GET", `/api/orders/customer/${encodeURIComponent(addr.phoneNumber)}`, undefined, token);
            check(history.status, 200);
            check(storefront.getOrdersFromResponse(history.body).some(entry => entry.name === order.name), true);
        }
        const persistedOrder = await mongoose.connection.collection("orders").findOne({ _id: new mongoose.Types.ObjectId(cod.body.order._id) });
        const directoryResponse = await http("GET", "/api/customers?search=9876543210&limit=1", undefined, admin);
        check(directoryResponse.status, 200);
        check(directoryResponse.body.total, 1);
        check(String(directoryResponse.body.data[0]._id), id);
        check(Object.hasOwn(directoryResponse.body.data[0], "addresses"), false);
        check(Object.hasOwn(directoryResponse.body.data[0], "passwordHash"), false);
        check((await http("GET", "/api/customers?search=%2E%2A", undefined, admin)).body.total, 0);
        check((await http("GET", "/api/customers?limit=101", undefined, admin)).status, 400);
        const profile = await http("GET", `/api/customers/${id}`, undefined, admin);
        check(profile.status, 200);
        check(profile.body.data.addresses.length > 0, true);
        check(Object.hasOwn(profile.body.data, "passwordHash"), false);
        const historyEndpoint = `/api/customers/${id}/orders`;
        check((await http("GET", historyEndpoint)).status, 401);
        check((await http("GET", historyEndpoint, undefined, token)).status, 403);
        check((await http("GET", `${historyEndpoint}?page=0`, undefined, admin)).status, 400);
        const history = await http("GET", `${historyEndpoint}?limit=1`, undefined, admin);
        check(history.status, 200);
        check(history.headers.get("cache-control"), "private, no-store");
        check(history.body.data[0].orderNumber, persistedOrder.orderNumber);
        check(Object.hasOwn(history.body.data[0], "customerSnapshot"), false);
        const otherHistory = await http("GET", `/api/customers/${other._id}/orders`, undefined, admin);
        check(otherHistory.body.data.map(order => order.orderNumber), phase6Foundation ? ["OTHER-CUSTOMER"] : []);
        check((await http("GET", `/api/customers/${new mongoose.Types.ObjectId()}/orders`, undefined, admin)).status, 404);
        const blockCustomer = await http("PATCH", `/api/customers/${id}/status`, { accountStatus: "BLOCKED" }, admin);
        check(blockCustomer.status, 200);
        check(blockCustomer.body.data.accountStatus, "BLOCKED");
        const statusAudit = await CustomerStatusAudit.findOne({ customerId: String(id), newStatus: "BLOCKED" }).lean();
        check(statusAudit?.previousStatus, "ACTIVE", "Admin status transition must persist its prior status");
        check(statusAudit?.actorRole, "ADMIN", "Admin status audit must identify its actor role");
        check((await http("GET", "/api/customers/me", undefined, token)).status, 401, "Blocking must revoke the customer's access token");
        const refreshCookie = verified.headers.get("set-cookie");
        check(Boolean(refreshCookie), true, "OTP verification must create a refresh cookie for the revocation check");
        const refreshBlocked = await fetch(`${baseUrl}/api/auth/refresh`, {
            method: "POST",
            headers: {
                cookie: refreshCookie.split(";")[0],
                "X-CSRF-Token": verified.body.csrfToken,
            }
        });
        check(refreshBlocked.status, 401, "Inactive customer refresh must be rejected after valid CSRF verification");
        check(refreshBlocked.body.code, "REFRESH_INVALID", "Blocking must revoke the customer's refresh session");
        const historyAfterDelete = await http("GET", `${historyEndpoint}?limit=1`, undefined, admin);
        check(historyAfterDelete.status, 200);
        check(historyAfterDelete.body.data[0].orderNumber, persistedOrder.orderNumber);
        const suspended = await http("PATCH", `/api/customers/${id}/status`, { accountStatus: "SUSPENDED" }, admin);
        check(suspended.status, 200);
        check(suspended.body.data.accountStatus, "SUSPENDED");
        const noRestore = await http("PATCH", `/api/customers/${id}/status`, { accountStatus: "ACTIVE" }, admin);
        check(noRestore.status, 409, "Permanent suspension cannot be restored");
        const missingConfirmation = await http("DELETE", `/api/customers/${id}`, {}, admin);
        check(missingConfirmation.status, 400, "Permanent deletion requires explicit confirmation");
        const deletedCustomer = await http("DELETE", `/api/customers/${id}`, { confirmation: "DELETE" }, admin);
        check(deletedCustomer.status, 204, "Only a suspended customer can be permanently deleted");
        check(await Customer.findByAnyId(id), null, "Permanent deletion removes the customer record");
        const retainedOrder = await Order.findOne({ orderNumber: persistedOrder.orderNumber }).lean();
        check(retainedOrder.customerSnapshot.phoneNumber, phone, "Permanent deletion retains the order customer snapshot");
        const deletionAudit = await CustomerStatusAudit.findOne({ customerId: String(id), newStatus: "DELETED" }).lean();
        check(deletionAudit?.previousStatus, "SUSPENDED", "Permanent deletion is audited");
        check(persistedOrder.coupon.discountAmount, 44);
        check(persistedOrder.financialSummary.currentOrderTotal, 176);
        check(persistedOrder.items[0].categoryId, String(child._id));
        check(persistedOrder.items[0].productId, productId);
        check(persistedOrder.items[0].variantSku, product.variants[0].sku);
        check(Object.hasOwn(persistedOrder.items[0], "productSku"), false);
        check(Object.hasOwn(cod.body.order.items[0], "productSku"), false);
        check(persistedOrder.items[0].productSnapshot.categoryName, "Child");
        check(Object.hasOwn(persistedOrder, "lineItems"), false);
        check(Object.hasOwn(persistedOrder.shippingAddress, "district"), false);
        check(Object.hasOwn(persistedOrder.billingAddress, "district"), false);
        if (phase6Foundation) {
            check(persistedOrder.payment.status, "created");
            check(persistedOrder.overallStatus, "CONFIRMED");
            check(persistedOrder.customerId, id);
            check(persistedOrder.fulfillments, []);
            check(persistedOrder.customerSnapshot.firstName, "Ramesh");
            check((await http("PUT", `/api/orders/${persistedOrder._id}`, { status: "CANCELLED" }, token)).status, 404);
            check((await http("POST", `/api/orders/${persistedOrder._id}/cancel`, { itemOrderIds: [persistedOrder.items[0].itemOrderId] }, token)).status, 403);
            check((await http("POST", `/api/orders/${persistedOrder._id}/returns`, { action: "REQUEST", itemOrderIds: [persistedOrder.items[0].itemOrderId] }, token)).status, 403);
            await mongoose.connection.collection("orders").updateOne({ _id: persistedOrder._id },
                { $set: { "items.0.productSnapshot.imageObjectName": "", "items.0.productSku": "PTEST01" } });
            const beforeRead = await mongoose.connection.collection("orders").findOne({ _id: persistedOrder._id });
            const historicalOrder = await http("GET", `/api/orders/${persistedOrder._id}`, undefined, token);
            check(historicalOrder.status, 200);
            check(Object.hasOwn(historicalOrder.body.data.items[0], "productSku"), false);
            const afterRead = await mongoose.connection.collection("orders").findOne({ _id: persistedOrder._id });
            check(afterRead.items, beforeRead.items, "Order reads preserve historical snapshots");
        }
        check((await Coupon.findOne({ code: "CHECK20" })).timesUsed, 1, "Coupon usage changes only on committed order creation");
        check((await http("GET", couponList + "?search=check20&status=ACTIVE", undefined, admin)).body.data[0].timesUsed, 1);
        check((await Cart.findOne({ customerId: id })).items.length, 1, "Checkout preserves the unrelated cart line");
        check((await http("POST", "/api/cart/items", item, token)).status, 200);
        const stockBeforeAdjustment = (await Product.findById(productId)).variants.id(variantId).stock;
        check((await http("POST", `/api/products/admin/${productId}/variants/${variantId}/stock-adjustments`, {
            adjustmentId: randomUUID(), delta: -stockBeforeAdjustment, reason: "Isolated cart availability test"
        }, admin)).status, 201);
        const unavailable = await http("GET", "/api/cart", undefined, token);
        check(unavailable.body.data.checkoutAllowed, false);
        check(unavailable.body.data.total, null);
        check(unavailable.body.data.items.find(item => item.productId === productId).available, false);
        check((await http("DELETE", `/api/cart/items/${product.variants[0].sku}`, undefined, token)).status, 200, "Unavailable line can be removed by SKU");
        const wish = { productId: String(product2._id), variantId: String(product2.variants[0]._id) };
        const adds = await Promise.all(Array.from({ length: 4 }, () => http("PUT", "/api/wishlist/items", wish, token)));
        check(adds.map(x=>x.status), [200,200,200,200]);
        check((await Wishlist.findOne({ customerId: id })).items.length, 1, "Concurrent adds stay unique");
        check((await http("POST", "/api/wishlist", { productId: wish.productId }, token)).body.items.length, 1);
        check((await http("DELETE", `/api/wishlist/${wish.productId}`, undefined, token)).body.items.length, 0);
        check((await http("POST", "/api/wishlist", { productId: wish.productId }, token)).status, 200);
        check((await http("DELETE", "/api/wishlist", undefined, token)).body.items.length, 0);
        check(await Wishlist.findOne({ customerId: id }), null);
        check((await http("PUT", "/api/wishlist/items", wish)).status, 401);
        check((await http("PUT", "/api/wishlist/items", wish, token)).status, 200);
        await http("PUT", `/api/products/${product2._id}`, { status: "INACTIVE" }, admin);
        check((await http("GET", "/api/wishlist", undefined, token)).body.items.length, 0);
        check((await http("DELETE", "/api/wishlist/items", wish, token)).status, 200);
        const otherHash = await bcrypt.hash("IsolatedShopper!123", 4);
        await Customer.updateOne({ _id: other._id }, { $set: { email: "isolated-shopper@verification.invalid", passwordHash: otherHash } });
        const otherLogin = await http("POST", "/api/auth/customer-login", { email: "isolated-shopper@verification.invalid", password: "IsolatedShopper!123" });
        check(otherLogin.status, 200);
        check((await http("GET", "/api/cart/count", undefined, otherLogin.body.token)).body.itemCount, 0);
        check((await http("GET", "/api/wishlist", undefined, otherLogin.body.token)).body.items, []);
        const clearedCart = await http("DELETE", "/api/cart", undefined, token);
        check(clearedCart.status, 200);
        check(clearedCart.body.data.items, []);
        check(clearedCart.body.data.couponCode, "");
        check((await Cart.findOne({ customerId: id })).items.length, 0);
        if (phase6Cod) await require("./part6-cod-integration")({ http, check, admin, token, customerId: id, addr, makeProduct, scoped,
            models: { Customer, Product, Category, Collection, Coupon, Cart, Wishlist, Counter, Order } });
        if (phase6Reservations) await require("./part6-reservations-integration")({ http, check, admin, token, customerId: id, addr, makeProduct, scoped,
            models: { Customer, Product, Category, Collection, Coupon, Cart, Wishlist, Counter, Order } });
        if (phase6Payments) await require("./part6-payments-integration")({ http, check, token, customerId: id, addr, makeProduct,
            models: { Customer, Product, Coupon, Cart, Order } });
        if (phase6Operations) await require("./part6-operations-integration")({ http, check, admin, token, customerId: id, addr, makeProduct,
            models: { Product, Order } });
        const reviewPayload = { productId, title: "A useful product", comment: "I tested this product in my garden.", rating: 5 };
        const listReviews = () => http("GET", `/api/reviews?productId=${productId}`);
        const submitReview = fields => http("POST", "/api/reviews", { ...reviewPayload, ...fields }, token);
        check((await http("GET", "/api/reviews/me")).status, 401);
        check((await http("GET", "/api/reviews/me", undefined, admin)).status, 403);
        const eligibilityBefore = await http("GET", `/api/reviews/eligibility?productId=${productId}`, undefined, token);
        check(eligibilityBefore.status, 200);
        check(eligibilityBefore.headers.get("cache-control"), "private, no-store");
        check(eligibilityBefore.body.eligibility, { canSubmit: true, isVerifiedBuyer: false, existingReview: null, reason: "ELIGIBLE" });
        check((await submitReview({ images: ["https://example.com/not-owned.webp"] })).status, 400);
        check((await submitReview({ video: "https://example.com/not-owned.mp4" })).status, 400);
        const submissions = await Promise.all([submitReview({ customerName: "Spoofed" }), submitReview({ customerName: "Spoofed" })]);
        check(submissions.map(result => result.status).sort(), [201, 409]);
        const firstReview = submissions.find(result => result.status === 201).body.review;
        check(firstReview.customerName, "Ramesh Kumar");
        check(firstReview.isVerifiedBuyer, false);
        const myReviews = await http("GET", "/api/reviews/me", undefined, token);
        check(myReviews.status, 200);
        check(myReviews.headers.get("cache-control"), "private, no-store");
        check(myReviews.body.reviews[0].status, "PENDING");
        check((await http("GET", "/api/reviews/me", undefined, otherLogin.body.token)).body.total, 0, "Review history is scoped to the signed-in customer");
        check((await http("GET", `/api/reviews/eligibility?productId=${productId}`, undefined, token)).body.eligibility.reason, "REVIEW_ALREADY_EXISTS");
        check((await http("GET", "/api/reviews/admin", undefined, token)).status, 403);
        const reviewQueue = await http("GET", "/api/reviews/admin?status=PENDING", undefined, admin);
        check(reviewQueue.status, 200);
        check(reviewQueue.headers.get("cache-control"), "private, no-store");
        check(reviewQueue.body.reviews[0].id, firstReview.id);
        check(reviewQueue.body.reviews[0].product.title, product.title);
        check((await listReviews()).body.total, 0);
        const reviewPath = `/api/reviews/${firstReview.id}`;
        check((await http("PATCH", `${reviewPath}/status`, { status: "APPROVED" }, token)).status, 403);
        check((await http("PATCH", `${reviewPath}/status`, { status: "APPROVED" }, admin)).status, 200);
        check((await Product.findById(productId)).averageRating, 5);
        check((await listReviews()).body.stats.totalReviews, 1);
        check((await http("PATCH", `${reviewPath}/status`, { status: "REJECTED" }, admin)).status, 200);
        check((await Product.findById(productId)).totalReviews, 0);
        check((await http("GET", "/api/reviews/me", undefined, token)).body.reviews[0].status, "REJECTED");
        check((await submitReview()).status, 409);
        check((await http("DELETE", reviewPath, undefined, admin)).status, 200);
        check((await Review.findById(firstReview.id)).isDeleted, true);
        check((await http("PATCH", `${reviewPath}/status`, { status: "APPROVED" }, admin)).status, 404);
        await Order.updateOne({ _id: persistedOrder._id }, { $set: { "items.0.itemStatus": "DELIVERED" } });
        const anonymousReview = await submitReview({ isAnonymous: true, customerEmail: "unused@example.com" });
        check(anonymousReview.status, 201);
        check(anonymousReview.body.review.isVerifiedBuyer, true);
        const anonymousPath = `/api/reviews/${anonymousReview.body.review.id}`;
        check((await http("PATCH", `${anonymousPath}/status`, { status: "APPROVED" }, admin)).status, 200);
        const publicReview = (await listReviews()).body.reviews[0];
        check(publicReview.customerName, "Anonymous");
        check(publicReview.isVerifiedBuyer, true);
        for (const field of ["customerId", "firstName", "lastName", "phoneNumber", "customerEmail"]) {
            check(Object.hasOwn(publicReview, field), false);
        }
        const rawReview = await Review.collection.findOne({ _id: new mongoose.Types.ObjectId(publicReview.id) });
        check(rawReview.customerId instanceof mongoose.Types.ObjectId, true);
        check(rawReview.productId instanceof mongoose.Types.ObjectId, true);
        check(Object.hasOwn(rawReview, "phoneNumber") || Object.hasOwn(rawReview, "customerEmail"), false);
        check((await http("DELETE", anonymousPath, undefined, admin)).status, 200);
        const productAfterDeletion = await Product.findById(productId);
        check([productAfterDeletion.averageRating, productAfterDeletion.totalReviews], [0, 0]);

        const { reviewBucket: bucket, getGcsObjectUrl } = require("../src/config/gcs");
        const reservedUpload = new FormData();
        reservedUpload.set("folder", "reviews/pending");
        reservedUpload.set("file", new Blob(["placeholder"], { type: "image/webp" }), "test.webp");
        const reservedResponse = await fetch(base + "/api/upload", {
            method: "POST", body: reservedUpload, headers: { Authorization: `Bearer ${token}` }
        });
        check(reservedResponse.status, 400);
        check((await reservedResponse.json()).message, "Use the reviews folder for review uploads");
        const originalFile = bucket.file;
        const ownerHash = createHmac("sha256", process.env.REDIS_KEY_HMAC_SECRET).update(id).digest("hex");
        const imagePath = "reviews/pending/test.webp";
        const videoPath = "reviews/pending/test.mp4";
        const otherPath = "reviews/pending/other.webp";
        const staged = (contentType, hash = ownerHash, size = 100) => ({ contentType, size: String(size), metadata: { reviewOwnerHash: hash } });
        const objects = new Map([
            [imagePath, staged("image/webp")], [videoPath, staged("video/mp4")],
            [otherPath, staged("image/webp", "00".repeat(32))]
        ]);
        await ReviewMediaAsset.create([
            { objectName: imagePath, customerId: id, contentType: "image/webp", size: 100, status: "STAGED", expiresAt: new Date(Date.now() + 60_000) },
            { objectName: videoPath, customerId: id, contentType: "video/mp4", size: 100, status: "STAGED", expiresAt: new Date(Date.now() + 60_000) },
            { objectName: otherPath, customerId: String(new mongoose.Types.ObjectId()), contentType: "image/webp", size: 100, status: "STAGED", expiresAt: new Date(Date.now() + 60_000) },
        ]);
        let failSigning = false;
        let failDeleteName = "";
        let failDeleteCount = 0;
        let mockedReviewFile;
        let mediaReview;
        try {
            mockedReviewFile = name => ({
                name,
                async save(buffer, { metadata }) {
                    objects.set(name, { ...metadata, size: String(buffer.length) });
                },
                async getMetadata() { return [objects.get(name)]; },
                async copy(target, options) {
                    objects.set(target.name, { ...objects.get(name), ...options });
                },
                async getSignedUrl() {
                    if (failSigning) throw new Error("Simulated signing failure");
                    return [getGcsObjectUrl(name) + "?mock-signed=1"];
                },
                async delete() {
                    if (name === failDeleteName && failDeleteCount > 0) {
                        failDeleteCount -= 1;
                        throw Object.assign(new Error("Simulated transient storage outage"), { code: 503 });
                    }
                    objects.delete(name);
                }
            });
            bucket.file = mockedReviewFile;
            check((await submitReview({ images: [getGcsObjectUrl(otherPath)] })).status, 400);
            check((await submitReview({ images: [getGcsObjectUrl(videoPath)] })).status, 400);
            const media = { images: [getGcsObjectUrl(imagePath)], video: getGcsObjectUrl(videoPath), rating: 4 };
            objects.set(imagePath, staged("image/webp", ownerHash, 5_000_001));
            check((await submitReview(media)).status, 413);
            objects.set(imagePath, staged("image/webp", ownerHash, 5_000_000));
            objects.set(videoPath, staged("video/mp4", ownerHash, 40_000_001));
            check((await submitReview(media)).status, 413);
            objects.set(videoPath, staged("video/mp4", ownerHash, 40_000_000));
            failSigning = true;
            check((await submitReview(media)).status, 503);
            check([...objects.keys()].sort(), [imagePath, videoPath, otherPath].sort());
            failSigning = false;
            const { MAX_REVIEW_IMAGE_BYTES, MAX_REVIEW_VIDEO_BYTES } = require("../src/config/gcs");
            const png = await require("sharp")({
                create: { width: 1, height: 1, channels: 3, background: "green" }
            }).png().toBuffer();
            const imageBytes = Buffer.alloc(MAX_REVIEW_IMAGE_BYTES);
            png.copy(imageBytes);
            const videoBytes = Buffer.alloc(MAX_REVIEW_VIDEO_BYTES);
            videoBytes.writeUInt32BE(16, 0);
            videoBytes.write("ftypisom", 4);
            const photo = new Blob([imageBytes], { type: "image/png" });
            const clip = new Blob([videoBytes], { type: "video/mp4" });
            const uploadReview = async (images, video) => {
                const form = new FormData();
                form.set("folder", "reviews");
                images.forEach(image => form.append("reviewImage", image, "photo.png"));
                if (video) form.set("video", video, "clip.mp4");
                const response = await fetch(base + "/api/upload", {
                    method: "POST", body: form, headers: { Authorization: `Bearer ${token}` }
                });
                return { status: response.status, body: await response.json() };
            };
            check((await uploadReview([new Blob([photo, "x"], { type: photo.type })])).status, 413);
            check((await uploadReview([], new Blob([clip, "x"], { type: clip.type }))).status, 413);
            const upload = await uploadReview(Array(5).fill(photo), clip);
            check(upload.status, 201, JSON.stringify(upload.body));
            check(upload.body.images.length, 5);
            check(new Set(upload.body.images).size, 5);
            check(upload.body.video.startsWith(getGcsObjectUrl("reviews/pending/")), true);
            const submitted = await submitReview({ images: upload.body.images, video: upload.body.video, rating: 4 });
            check(submitted.status, 201);
            mediaReview = submitted.body.review;
            const prefix = `reviews/${productId}/${mediaReview.id}`;
            check(mediaReview.images, Array.from({ length: 5 }, (_, i) =>
                getGcsObjectUrl(`${prefix}/images/image-${i + 1}.webp`) + "?mock-signed=1"));
            check(mediaReview.video, getGcsObjectUrl(`${prefix}/video/video.mp4`) + "?mock-signed=1");
            check([...objects.keys()].filter(name => name.startsWith("reviews/pending/")).sort(), [imagePath, videoPath, otherPath].sort());
            const finalObjects = [...objects.entries()].filter(([name]) => name.startsWith(prefix + "/"));
            check(finalObjects.length, 6);
            check(finalObjects.every(([, info]) => info.cacheControl === "private, no-store" && !Object.keys(info.metadata).length), true);
            check(await ReviewMediaAsset.countDocuments({ reviewId: mediaReview.id, status: "ATTACHED" }), 6);
            check(await ReviewMediaAsset.countDocuments({ objectName: { $in: upload.body.images.map(url => new URL(url).pathname.split("/").slice(2).join("/")) }, status: "CLEANED" }), 5);
            const abandonedPath = "reviews/pending/abandoned.webp";
            objects.set(abandonedPath, staged("image/webp"));
            const abandoned = await ReviewMediaAsset.create({ objectName: abandonedPath, customerId: id, contentType: "image/webp", size: 100, status: "STAGED", expiresAt: new Date(Date.now() - 1000) });
            failDeleteName = abandonedPath;
            failDeleteCount = 1;
            await require("../src/services/reviewMediaLifecycle").cleanupReviewMediaBatch(1);
            const queuedCleanup = await ReviewMediaAsset.findById(abandoned._id).lean();
            check(queuedCleanup.status, "CLEANUP_PENDING");
            check(queuedCleanup.cleanupAttempts, 1);
            await ReviewMediaAsset.updateOne({ _id: abandoned._id }, { $set: { nextAttemptAt: new Date(Date.now() - 1000) } });
            await require("../src/services/reviewMediaLifecycle").cleanupReviewMediaBatch(1);
            check((await ReviewMediaAsset.findById(abandoned._id)).status, "CLEANED");
            check(objects.has(abandonedPath), false);
        } finally {
            bucket.file = originalFile;
        }

        const secondReviewer = await Customer.create({ email: "reviewer@verification.invalid" });
        const secondReview = await Review.create({ productId, customerId: secondReviewer._id, title: "Second review", comment: "A second rating to reconcile.", rating: 1 });
        const moderationPaths = [mediaReview.id, secondReview.id].map(reviewId => `/api/reviews/${reviewId}`);
        const approve = await Promise.all(moderationPaths.map(path => http("PATCH", `${path}/status`, { status: "APPROVED" }, admin)));
        check(approve.map(result => result.status), [200, 200]);
        const combined = await Product.findById(productId);
        check([combined.averageRating, combined.totalReviews], [2.5, 2]);
        const deleted = await Promise.all(moderationPaths.map(path => http("DELETE", path, undefined, admin)));
        check(deleted.map(result => result.status), [200, 200]);
        check((await http("DELETE", moderationPaths[0], undefined, admin)).body.duplicate, true, "Admin delete retry is idempotent after a lost response");
        check((await Review.findById(mediaReview.id)).isDeleted, true);
        check((await ReviewMediaAsset.find({ reviewId: mediaReview.id }).select("status").lean()).map(asset => asset.status), Array(6).fill("CLEANUP_PENDING"));
        bucket.file = mockedReviewFile;
        await require("../src/services/reviewMediaLifecycle").cleanupReviewMediaBatch();
        check((await ReviewMediaAsset.find({ reviewId: mediaReview.id }).select("status").lean()).map(asset => asset.status), Array(6).fill("CLEANED"));
        check([...objects.keys()].some(name => name.startsWith(`reviews/${productId}/${mediaReview.id}/`)), false, "Admin review deletion queues and removes associated GCS media");
        bucket.file = originalFile;
        const cleared = await Product.findById(productId);
        check([cleared.averageRating, cleared.totalReviews], [0, 0]);
        const cookie = verified.headers.get("set-cookie").split(";")[0];
        check((await http("POST", "/api/auth/refresh", {}, null, { Cookie: cookie })).status, 403);
        const refreshed = await http("POST", "/api/auth/refresh", {}, null, { Cookie: cookie, "X-CSRF-Token": verified.body.csrfToken });
        check(refreshed.status, 200);
        check(refreshed.body.token !== token, true, "Refresh issues a distinct access token");
        check((await http("POST", "/api/auth/refresh", {}, null, { Cookie: cookie, "X-CSRF-Token": verified.body.csrfToken })).status, 401, "Refresh replay revokes family");
        check((await http("GET", "/api/customers/me", undefined, refreshed.body.token)).status, 401);
        const passToken = passLogin.body.token;
        resetRequest = await http("POST", "/api/auth/password-reset/request", { email: "buyer@verification.invalid" });
        check(resetRequest.status, 200);
        const reset = logged.find(x=>x.includes("development password reset"))?.match(/token=(\S+)/)?.[1];
        assert.ok(reset);
        check((await http("POST", "/api/auth/password-reset/confirm", { email: "buyer@verification.invalid", token: reset, password: "NewPassword!123" })).status, 200);
        check((await http("GET", "/api/customers/me", undefined, passToken)).status, 401, "Password reset revokes prior sessions");
        check((await http("POST", "/api/auth/password-reset/confirm", { email: "buyer@verification.invalid", token: reset, password: "AnotherPassword!123" })).status, 400);
        const cooldowns = [...keys].filter(key => key.includes("rate:send:cooldown:"));
        if (cooldowns.length) await redis.del(cooldowns);
        check((await http("POST", "/api/auth/send-otp", { phone })).status, 200);
        const freshOtp = logged.filter(x => x.includes("development OTP")).at(-1).match(/otp=(\d{6})/)[1];
        const freshLogin = await http("POST", "/api/auth/verify-otp", { phone, otp: freshOtp });
        check(freshLogin.status, 200, "A fresh requested code works after the previous code was consumed");
        const secondSession = await http("POST", "/api/auth/customer-login", { email: "buyer@verification.invalid", password: "NewPassword!123" });
        check(secondSession.status, 200);
        check((await http("POST", "/api/auth/logout", {}, secondSession.body.token)).status, 200);
        check((await http("GET", "/api/customers/me", undefined, secondSession.body.token)).status, 401);
        check((await http("GET", "/api/customers/me", undefined, freshLogin.body.token)).status, 200);
        check((await http("POST", "/api/auth/logout-all", {}, freshLogin.body.token)).status, 200);
        check((await http("GET", "/api/customers/me", undefined, freshLogin.body.token)).status, 401);
        check((await http("POST", "/api/auth/logout", {}, admin)).status, 200);
        check((await http("GET", "/api/customers", undefined, admin)).status, 401);
        check((await http("GET", "/api/auth/admin/me", undefined, admin)).status, 401, "Admin logout revokes the current session");
    } finally { console.info = originalInfo; }
    if (releaseVerification) {
        const { promisify } = require("node:util");
        const execFile = promisify(require("node:child_process").execFile);
        const childEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
            /^(path|systemroot|localappdata|appdata|userprofile|home|tmp|temp|comspec)$/i.test(key)));
        try {
            const { stdout } = await execFile("postman", [
                "collection", "run", require("node:path").resolve(__dirname, "../Krishi_Bhandar_API.postman_collection2.json"),
                "-i", "Part 9 release regression", "--env-var", `baseUrl=${base}`, "--no-report-events"
            ], { timeout: 45_000, env: childEnvironment });
            console.log(stdout);
        } catch (error) {
            console.error(error.stdout || error.stderr || error.message);
            throw new Error("Postman release regression failed");
        }
    }
    if (phase6Foundation) check(providerRequests, 0, "No provider requests were made by the foundation checks");
    console.log(`PASS: ${checks} checks for ${phase6Operations ? "Parts 1–8" : phase6Payments ? "Parts 1–5, 6.4, 7 and 8" : phase6Reservations ? "Parts 1–5, 6.3, 7 and 8" : phase6Cod ? "Parts 1–5, 6.2, 7 and 8" : phase6Foundation ? "Parts 1–5, Part 6 foundation, 7 and 8" : "Parts 1–5, 7 and 8"}, using an isolated MongoDB database and Redis namespace`);
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
    global.fetch = originalFetch;
    closeAdminSocket?.();
    closeDashboardPeer?.();
    if (dashboardPeer) await new Promise(resolve => dashboardPeer.close(resolve));
    if (server) await new Promise(resolve => server.close(resolve));
    if (redis?.isReady) { if (keys.size) await redis.del([...keys]); await redis.quit(); }
    await releaseTestDatabase();
});
