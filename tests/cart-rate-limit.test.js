const test = require("node:test");
const assert = require("node:assert/strict");
const redisConfig = require("../src/config/redis");
const originalClient = redisConfig.getRedisClient;
const originalSecret = redisConfig.getRedisKeyHmacSecret;
let count = 1;
let unavailable = false;
const keys = [];
redisConfig.getRedisKeyHmacSecret = () => "test-secret-with-at-least-32-bytes";
redisConfig.getRedisClient = async () => {
    if (unavailable) throw new Error("unavailable");
    return { eval: async (_script, options) => { keys.push(options.keys[0]); return [count, 23]; } };
};
const limiter = require("../src/middleware/customerRateLimiter")("cart");
test.after(() => { redisConfig.getRedisClient = originalClient; redisConfig.getRedisKeyHmacSecret = originalSecret; });

async function request(method, id = "customer") {
    const result = {};
    const res = {
        set(k, v) { result[k] = v; return this; },
        status(v) { result.status = v; return this; },
        json(v) { result.body = v; return this; },
    };
    await limiter({ method, user: { id } }, res, () => { result.allowed = true; });
    return result;
}

test("cart limits isolate customers and reads from writes", async () => {
    count = 120;
    assert.equal((await request("POST")).allowed, true);
    count = 121;
    const blocked = await request("POST");
    assert.equal(blocked.status, 429);
    assert.equal(blocked["Retry-After"], "23");
    assert.equal((await request("GET")).allowed, true);
    await request("GET", "other");
    assert.notEqual(keys[0], keys[2]);
    assert.notEqual(keys[2], keys[3]);
    count = 241;
    assert.equal((await request("GET")).status, 429);
});

test("cart limiter fails closed on Redis failure", async () => {
    unavailable = true;
    try { assert.equal((await request("POST")).status, 503); }
    finally { unavailable = false; }
});

test("wishlist uses a separate customer rate-limit namespace", async () => {
    count = 1;
    const wishlistLimiter = require("../src/middleware/customerRateLimiter")("wishlist");
    let allowed = false;
    await wishlistLimiter({ method: "GET", user: { id: "customer" } }, {}, () => { allowed = true; });
    assert.equal(allowed, true);
    assert.match(keys.at(-1), /^rate:wishlist:read:/);
    assert.notEqual(keys.at(-1), keys[2]);
});
