const test = require("node:test");
const assert = require("node:assert/strict");
const redis = require("../src/config/redis");
const original = { get: redis.getRedisClient, ready: redis.isRedisReady, secret: redis.getRedisKeyHmacSecret };
let ready = true, count = 1, fail = false, key;
redis.isRedisReady = () => ready;
redis.getRedisKeyHmacSecret = () => "test-secret-with-at-least-32-bytes";
redis.getRedisClient = async () => ({ eval: async (_script, options) => {
    if (fail) throw new Error("unavailable");
    key = options.keys[0];
    return [count, 12];
} });
const limiter = require("../src/middleware/publicBlogRateLimiter");
test.after(() => {
    redis.getRedisClient = original.get;
    redis.isRedisReady = original.ready;
    redis.getRedisKeyHmacSecret = original.secret;
});

async function invoke() {
    const result = {};
    const res = { set(k, v) { result[k] = v; return this; }, status(v) { result.status = v; return this; }, json(v) { result.body = v; return this; } };
    await limiter({ ip: "192.0.2.1" }, res, () => { result.allowed = true; });
    return result;
}

test("public blog limiter hashes IP, limits requests and fails open on Redis failure", async () => {
    const previous = process.env.BLOG_PUBLIC_READ_MAX;
    process.env.BLOG_PUBLIC_READ_MAX = "2";
    try {
        assert.equal((await invoke()).allowed, true);
        assert.match(key, /^rate:blogs:read:[a-f0-9]{64}$/);
        count = 3;
        const limited = await invoke();
        assert.equal(limited.status, 429);
        assert.equal(limited["Retry-After"], "12");
        fail = true;
        assert.equal((await invoke()).allowed, true);
        ready = false;
        assert.equal((await invoke()).allowed, true);
    } finally {
        if (previous === undefined) delete process.env.BLOG_PUBLIC_READ_MAX;
        else process.env.BLOG_PUBLIC_READ_MAX = previous;
        fail = false; ready = true;
    }
});
