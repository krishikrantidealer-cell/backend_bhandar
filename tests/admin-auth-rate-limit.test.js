const test = require("node:test");
const assert = require("node:assert/strict");

const redisConfig = require("../src/config/redis");
const originalGetClient = redisConfig.getRedisClient;
const originalGetSecret = redisConfig.getRedisKeyHmacSecret;
const counts = new Map();
let redisUnavailable = false;
redisConfig.getRedisKeyHmacSecret = () => "test-secret-with-at-least-32-bytes";
redisConfig.getRedisClient = async () => {
    if (redisUnavailable) throw new Error("unavailable");
    return {
        eval: async (_script, { keys }) => {
            const count = (counts.get(keys[0]) || 0) + 1;
            counts.set(keys[0], count);
            return count;
        },
    };
};
const { adminAuthIpRateLimiter } = require("../src/middleware/rateLimiter");
test.after(() => {
    redisConfig.getRedisClient = originalGetClient;
    redisConfig.getRedisKeyHmacSecret = originalGetSecret;
});

async function invoke(limiter, ip, email) {
    const result = { headers: {}, statusCode: 200 };
    const res = {
        set(name, value) { result.headers[name] = value; return this; },
        status(code) { result.statusCode = code; return this; },
        json(body) { result.body = body; return this; },
    };
    await limiter({ ip, body: { email } }, res, () => { result.allowed = true; });
    return result;
}

test("admin IP limits span accounts and are separated by operation and IP", async () => {
    const login = adminAuthIpRateLimiter("login");
    for (let i = 0; i < 60; i++) assert.equal((await invoke(login, "192.0.2.1", `a${i}@example.com`)).allowed, true);
    const blocked = await invoke(login, "192.0.2.1", "another@example.com");
    assert.equal(blocked.statusCode, 429);
    assert.equal(blocked.headers["Retry-After"], "60");
    assert.equal((await invoke(login, "192.0.2.2", "another@example.com")).allowed, true);
    assert.equal((await invoke(adminAuthIpRateLimiter("forgot-password"), "192.0.2.1", "another@example.com")).allowed, true);
    assert.ok([...counts.keys()].every(key => !key.includes("192.0.2.1")));
});

test("admin IP limit fails closed when Redis is unavailable", async () => {
    redisUnavailable = true;
    try {
        const result = await invoke(adminAuthIpRateLimiter("login"), "192.0.2.3", "a@example.com");
        assert.equal(result.statusCode, 503);
        assert.equal(result.allowed, undefined);
    } finally {
        redisUnavailable = false;
    }
});
