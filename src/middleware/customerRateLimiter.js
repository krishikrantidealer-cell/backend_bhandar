const { createHmac } = require("node:crypto");
const { getRedisClient, getRedisKeyHmacSecret } = require("../config/redis");

// Shared across instances. Reads and writes have separate budgets so a refresh
// cannot exhaust the customer's ability to edit the resource.
const increment = `local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('EXPIRE', KEYS[1], 60) end
return {n, redis.call('TTL', KEYS[1])}`;

function createCustomerRateLimiter(resource) {
    return async function customerRateLimiter(req, res, next) {
        const read = req.method === "GET" || req.method === "HEAD";
        try {
            const subject = createHmac("sha256", getRedisKeyHmacSecret())
                .update(`${resource}:${req.user.id}`).digest("hex");
            const redis = await getRedisClient();
            const [count, ttl] = await redis.eval(increment, {
                keys: [`rate:${resource}:${read ? "read" : "write"}:${subject}`], arguments: [],
            });
            if (Number(count) > (read ? 240 : 120)) {
                res.set("Retry-After", String(Math.max(1, Number(ttl) || 60)));
                return res.status(429).json({ success: false, code: `${resource.toUpperCase()}_RATE_LIMITED`, message: `Too many ${resource} requests. Please try again shortly.` });
            }
            return next();
        } catch {
            return res.status(503).json({ success: false, code: "SERVICE_UNAVAILABLE", message: `${resource} service is temporarily unavailable.` });
        }
    };
}

module.exports = createCustomerRateLimiter;
