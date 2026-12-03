const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const express = require("express");
const { WebSocket } = require("ws");

test("public reads cache by query, invalidate on revision change and fall back on Redis outage", async t => {
    const redis = require("../src/config/redis");
    const records = new Map();
    let ready = true;
    t.mock.method(redis, "isRedisReady", () => ready);
    t.mock.method(redis, "getRedisClient", async () => ({
        get: async key => records.get(key),
        set: async (key, value) => records.set(key, value),
        setEx: async (key, _ttl, value) => records.set(key, value),
    }));
    const { cachePublic, invalidatePublic } = require("../src/services/publicCache");
    const { attachPublicStorefrontSocket } = require("../src/services/publicStorefrontSocket");
    const app = express();
    let reads = 0;
    app.get("/products", cachePublic("products", 10), (_req, res) => res.json({ success: true, reads: ++reads }));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const closeSocket = attachPublicStorefrontSocket(server, { intervalMs: 30 });
    t.after(async () => { closeSocket(); await new Promise(resolve => server.close(resolve)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const read = async query => (await (await fetch(`${base}/products?${query}`)).json()).reads;
    assert.equal(await read("page=1&limit=2"), 1);
    assert.equal(await read("limit=2&page=1"), 1);
    assert.equal(await read("page=2&limit=2"), 2);
    await invalidatePublic("products");
    assert.equal(await read("page=1&limit=2"), 3);
    ready = false;
    assert.equal(await read("page=1&limit=2"), 4);
    ready = true;

    const ws = new WebSocket(base.replace("http", "ws") + "/api/storefront/ws");
    const received = once(ws, "message", { signal: AbortSignal.timeout(2000) });
    assert.equal(JSON.parse((await received)[0]).type, "storefront.ready");
    const revision = once(ws, "message", { signal: AbortSignal.timeout(2000) });
    assert.equal(JSON.parse((await revision)[0]).type, "storefront.changed");
    const closed = once(ws, "close", { signal: AbortSignal.timeout(2000) });
    ws.send("unexpected client message");
    assert.equal((await closed)[0], 1008);
});

test("published storefront serves only the active revision and omits internal fields", async t => {
    const model = require("../src/models/StorefrontRevision");
    const router = require("../src/routes/storefront");
    let revision = null;
    t.mock.method(model, "findOne", filter => {
        assert.equal(filter.status, "PUBLISHED");
        assert.ok(filter.publishedAt.$lte instanceof Date);
        assert.ok(filter.$or[1].endsAt.$gt instanceof Date);
        return { sort: () => ({ select: () => ({ lean: async () => revision }) }) };
    });
    const app = express().use("/api/storefront", router);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}/api/storefront`;
    assert.deepEqual(await (await fetch(base)).json(), { success: true, revision: null, data: null });
    revision = { _id: "revision", branding: { name: "Store", privateField: "hidden" },
        pages: [{ slug: "about", title: "About", body: "Hello", privateField: "hidden" }] };
    const result = await (await fetch(base)).json();
    assert.deepEqual(result.data.branding, { name: "Store" });
    const page = await (await fetch(base + "/pages/about")).json();
    assert.deepEqual(page.data, { slug: "about", title: "About", body: "Hello" });
    assert.equal((await fetch(base + "/pages/missing")).status, 404);
});

test("Shiprocket serviceability checks configuration and caches a verified provider response", async t => {
    const names = ["SHIPROCKET_API_EMAIL", "SHIPROCKET_API_PASSWORD", "SHIPROCKET_PICKUP_PINCODE", "SHIPROCKET_PROBE_WEIGHT_KG"];
    for (const key of names) {
        const previous = process.env[key];
        delete process.env[key];
        t.after(() => { if (previous !== undefined) process.env[key] = previous; else delete process.env[key]; });
    }
    const redis = require("../src/config/redis");
    const cache = new Map();
    t.mock.method(redis, "getRedisClient", async () => ({
        get: async key => cache.get(key),
        setEx: async (key, _ttl, value) => cache.set(key, value),
        eval: async () => 1,
    }));
    const https = t.mock.method(globalThis, "fetch", async (url, options) => {
        const target = new URL(url);
        assert.equal(target.hostname, "apiv2.shiprocket.in");
        if (target.pathname.endsWith("/auth/login")) return Response.json({ token: "test-token" });
        assert.equal(target.searchParams.get("delivery_postcode"), "132001");
        assert.equal(options.headers.Authorization, "Bearer test-token");
        return Response.json({ data: { available_courier_companies: target.searchParams.get("cod") === "1" ? [] : [{ courier_company_id: 1 }] } });
    });
    const { checkServiceability } = require("../src/services/shiprocketServiceability");
    await assert.rejects(checkServiceability("132001", false), { status: 503 });
    for (const [index, value] of ["test@example.invalid", "test-password", "110001", "1"].entries()) process.env[names[index]] = value;
    assert.equal(await checkServiceability("132001", false), true);
    assert.equal(await checkServiceability("132001", false), true);
    assert.equal(await checkServiceability("132001", true), false);
    assert.equal(https.mock.callCount(), 3);
});
