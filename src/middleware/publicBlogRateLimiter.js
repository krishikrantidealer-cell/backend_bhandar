const { createHmac } = require("node:crypto");
const { getRedisClient, getRedisKeyHmacSecret, isRedisReady } = require("../config/redis");
const { redisDeadline } = require("../services/publicCache");

const increment = `local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('EXPIRE', KEYS[1], 60) end
return {n, redis.call('TTL', KEYS[1])}`;

// Public reads remain available if Redis is down. The per-instance public
// read capacity guard still applies in that case.
async function publicBlogRateLimiter(req, res, next) {
    if (!isRedisReady()) return next();
    try {
        const configured = Number(process.env.BLOG_PUBLIC_READ_MAX);
        const limit = Number.isSafeInteger(configured) && configured > 0 ? configured : 600;
        const ip = createHmac("sha256", getRedisKeyHmacSecret()).update(`blog-read:${req.ip || "unknown"}`).digest("hex");
        const redis = await getRedisClient();
        const [count, ttl] = await redisDeadline(() => redis.eval(increment, {
            keys: [`rate:blogs:read:${ip}`], arguments: [],
        }));
        if (Number(count) > limit) {
            res.set("Retry-After", String(Math.max(1, Number(ttl) || 60)));
            return res.status(429).json({ success: false, code: "BLOG_RATE_LIMITED", message: "Too many blog requests. Please try again shortly." });
        }
    } catch { /* Optional public limiter; do not block reads on Redis failure. */ }
    return next();
}

module.exports = publicBlogRateLimiter;
