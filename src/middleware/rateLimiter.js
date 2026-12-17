const { createHmac } = require("node:crypto");
const { getRedisClient, getRedisKeyHmacSecret } = require("../config/redis");
const logger = require("../config/logger");

function positiveIntEnv(name, fallback) {
    const raw = process.env[name];
    if (raw === undefined || raw === "") return fallback;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function hashRateKey(value) {
    return createHmac("sha256", getRedisKeyHmacSecret()).update(String(value)).digest("hex");
}

function extractNormalizedIndianPhone(req) {
    const digits = String(req.body?.phone || "").replace(/\D/g, "");
    const phone = /^91[6-9]\d{9}$/.test(digits) ? digits.slice(2) : digits;
    return /^[6-9]\d{9}$/.test(phone) ? phone : null;
}

const sendOtpThrottleScript = `
local cooldownTtl = redis.call("TTL", KEYS[1])
if cooldownTtl > 0 then return {0, "cooldown", cooldownTtl} end
if tonumber(redis.call("GET", KEYS[2]) or "0") >= tonumber(ARGV[1]) then
    local ttl = redis.call("TTL", KEYS[2])
    return {0, "phone_limit", ttl > 0 and ttl or tonumber(ARGV[2])}
end
if tonumber(redis.call("GET", KEYS[3]) or "0") >= tonumber(ARGV[4]) then
    local ttl = redis.call("TTL", KEYS[3])
    return {0, "ip_limit", ttl > 0 and ttl or tonumber(ARGV[5])}
end
if tonumber(redis.call("GET", KEYS[4]) or "0") >= tonumber(ARGV[6]) then
    local ttl = redis.call("TTL", KEYS[4])
    return {0, "global_limit", ttl > 0 and ttl or tonumber(ARGV[7])}
end
local phoneCount = redis.call("INCR", KEYS[2])
if phoneCount == 1 then redis.call("EXPIRE", KEYS[2], tonumber(ARGV[2])) end
local ipCount = redis.call("INCR", KEYS[3])
if ipCount == 1 then redis.call("EXPIRE", KEYS[3], tonumber(ARGV[5])) end
local globalCount = redis.call("INCR", KEYS[4])
if globalCount == 1 then redis.call("EXPIRE", KEYS[4], tonumber(ARGV[7])) end
if tonumber(ARGV[3]) > 0 then redis.call("SET", KEYS[1], "1", "EX", tonumber(ARGV[3])) end
return {1, "ok", 0}`;

const verifyOtpThrottleScript = `
if tonumber(redis.call("GET", KEYS[1]) or "0") >= tonumber(ARGV[1]) then
    local ttl = redis.call("TTL", KEYS[1])
    return {0, "phone_limit", ttl > 0 and ttl or tonumber(ARGV[2])}
end
if tonumber(redis.call("GET", KEYS[2]) or "0") >= tonumber(ARGV[3]) then
    local ttl = redis.call("TTL", KEYS[2])
    return {0, "ip_limit", ttl > 0 and ttl or tonumber(ARGV[4])}
end
local phoneCount = redis.call("INCR", KEYS[1])
if phoneCount == 1 then redis.call("EXPIRE", KEYS[1], tonumber(ARGV[2])) end
local ipCount = redis.call("INCR", KEYS[2])
if ipCount == 1 then redis.call("EXPIRE", KEYS[2], tonumber(ARGV[4])) end
return {1, "ok", 0}`;

const otpRateLimiter = async (req, res, next) => {
    const phone = extractNormalizedIndianPhone(req);
    if (!phone) return next();

    const maxRequests = positiveIntEnv("OTP_SEND_MAX", 5);
    const windowSeconds = positiveIntEnv("OTP_SEND_WINDOW_SECONDS", 600);
    const cooldownSeconds = positiveIntEnv("OTP_SEND_COOLDOWN_SECONDS", 60);
    const ipMax = positiveIntEnv("OTP_SEND_IP_MAX", 15);
    const ipWindowSeconds = positiveIntEnv("OTP_SEND_IP_WINDOW_SECONDS", 600);
    const globalMax = positiveIntEnv("OTP_GLOBAL_SMS_MAX", 500);
    const globalWindowSeconds = positiveIntEnv("OTP_GLOBAL_SMS_WINDOW_SECONDS", 3600);

    try {
        const phoneKey = hashRateKey(phone);
        const ipKey = hashRateKey(`send-ip:${req.ip || "unknown"}`);
        const redisClient = await getRedisClient();
        const [allowed, reason, retryAfterRaw] = await redisClient.eval(sendOtpThrottleScript, {
            keys: [
                `rate:send:cooldown:${phoneKey}`,
                `rate:send:count:${phoneKey}`,
                `rate:send:ip:${ipKey}`,
                "rate:send:global:sms",
            ],
            arguments: [
                String(maxRequests),
                String(windowSeconds),
                String(cooldownSeconds),
                String(ipMax),
                String(ipWindowSeconds),
                String(globalMax),
                String(globalWindowSeconds),
            ],
        });

        if (Number(allowed) !== 1) {
            const retryAfter = Math.max(1, Number(retryAfterRaw) || cooldownSeconds || windowSeconds);
            res.set("Retry-After", String(retryAfter));
            const isCooldown = reason === "cooldown";
            return res.status(429).json({
                success: false,
                code: isCooldown ? "OTP_COOLDOWN_ACTIVE" : "OTP_RATE_LIMITED",
                message: isCooldown
                    ? `Please wait ${cooldownSeconds} seconds before trying again.`
                    : "Too many OTP attempts. Please try again later.",
            });
        }
        return next();
    } catch (error) {
        logger.error("auth.otp_rate_limiter_unavailable", { errorName: error?.name });
        return res.status(503).json({
            success: false,
            code: "SERVICE_UNAVAILABLE",
            message: "Authentication service is temporarily unavailable",
        });
    }
};

const otpVerifyRateLimiter = async (req, res, next) => {
    const phone = extractNormalizedIndianPhone(req);
    if (!phone) return next();

    const maxRequests = positiveIntEnv("OTP_VERIFY_MAX", 10);
    const windowSeconds = positiveIntEnv("OTP_VERIFY_WINDOW_SECONDS", 600);
    const ipMax = positiveIntEnv("OTP_VERIFY_IP_MAX", 30);
    const ipWindowSeconds = positiveIntEnv("OTP_VERIFY_IP_WINDOW_SECONDS", 600);

    try {
        const phoneKey = hashRateKey(phone);
        const ipKey = hashRateKey(`verify-ip:${req.ip || "unknown"}`);
        const redisClient = await getRedisClient();
        const [allowed, _reason, retryAfterRaw] = await redisClient.eval(verifyOtpThrottleScript, {
            keys: [
                `rate:verify:count:${phoneKey}`,
                `rate:verify:ip:${ipKey}`,
            ],
            arguments: [
                String(maxRequests),
                String(windowSeconds),
                String(ipMax),
                String(ipWindowSeconds),
            ],
        });

        if (Number(allowed) !== 1) {
            const retryAfter = Math.max(1, Number(retryAfterRaw) || windowSeconds);
            res.set("Retry-After", String(retryAfter));
            return res.status(429).json({
                success: false,
                code: "OTP_RATE_LIMITED",
                message: "Too many OTP attempts. Please try again later.",
            });
        }
        return next();
    } catch (error) {
        logger.error("auth.otp_rate_limiter_unavailable", { errorName: error?.name });
        return res.status(503).json({
            success: false,
            code: "SERVICE_UNAVAILABLE",
            message: "Authentication service is temporarily unavailable",
        });
    }
};

const refreshRateLimiter = async (req, res, next) => {
    try {
        const ipKey = createHmac("sha256", getRedisKeyHmacSecret()).update(`refresh:${req.ip || "unknown"}`).digest("hex");
        const redisClient = await getRedisClient();
        const increment = `local count = redis.call("INCR", KEYS[1]); if count == 1 then redis.call("EXPIRE", KEYS[1], 60) end; return count`;
        const count = Number(await redisClient.eval(increment, { keys: [`rate:auth:refresh:${ipKey}`], arguments: [] }));
        if (count > 30) {
            res.set("Retry-After", "60");
            return res.status(429).json({ success: false, code: "RATE_LIMITED", message: "Too many refresh attempts. Please try again later." });
        }
        return next();
    } catch (error) {
        logger.error("auth.refresh_rate_limiter_unavailable", { errorName: error?.name });
        return res.status(503).json({ success: false, code: "SERVICE_UNAVAILABLE", message: "Authentication service is temporarily unavailable" });
    }
};

const createAuthAttemptRateLimiter = (getScope, maxAttempts) => async (req, res, next) => {
    try {
        const key = createHmac("sha256", getRedisKeyHmacSecret()).update(getScope(req)).digest("hex");
        const redisClient = await getRedisClient();
        const count = Number(await redisClient.eval("local c=redis.call('INCR',KEYS[1]); if c==1 then redis.call('EXPIRE',KEYS[1],60) end; return c", { keys: [`rate:auth:attempt:${key}`], arguments: [] }));
        if (count > maxAttempts) { res.set("Retry-After", "60"); return res.status(429).json({ success: false, code: "RATE_LIMITED", message: "Too many authentication attempts. Please try again later." }); }
        return next();
    } catch (error) {
        logger.error("auth.attempt_rate_limiter_unavailable", { errorName: error?.name });
        return res.status(503).json({ success: false, code: "SERVICE_UNAVAILABLE", message: "Authentication service is temporarily unavailable" });
    }
};

const authAttemptRateLimiter = createAuthAttemptRateLimiter(req => {
    const subject = String(req.body?.email || req.ip || "unknown").trim().toLowerCase();
    return `auth-attempt:${subject}`;
}, 10);

const adminAuthRateLimiter = (operation, maxAttempts = 10) => createAuthAttemptRateLimiter(req => {
    const subject = operation === "change-password" ? req.user.id : req.body.email.trim().toLowerCase();
    return `admin-auth:${operation}:${subject}`;
}, maxAttempts);

// Limit attempts across accounts as well as the per-account limit.
const adminAuthIpRateLimiter = operation => createAuthAttemptRateLimiter(
    req => `admin-auth-ip:${operation}:${req.ip || "unknown"}`, 60
);

const adminWriteRateLimiter = async (req, res, next) => {
    try {
        const key = createHmac("sha256", getRedisKeyHmacSecret())
            .update(`admin-write:${req.user.id}`).digest("hex");
        const redisClient = await getRedisClient();
        const count = Number(await redisClient.eval(
            "local c=redis.call('INCR',KEYS[1]); if c==1 then redis.call('EXPIRE',KEYS[1],60) end; return c",
            { keys: [`rate:admin:write:${key}`], arguments: [] }
        ));
        if (count > 60) {
            res.set("Retry-After", "60");
            return res.status(429).json({ success: false, message: "Too many administrator changes. Try again in one minute." });
        }
        return next();
    } catch (error) {
        logger.error("admin.write_rate_limiter_unavailable", { errorName: error?.name });
        return res.status(503).json({ success: false, message: "Administrator service is temporarily unavailable" });
    }
};

const checkoutQuoteRateLimiter = async (req, res, next) => {
    const maxCustomer = positiveIntEnv("CHECKOUT_QUOTE_MAX", 30);
    const maxIp = positiveIntEnv("CHECKOUT_QUOTE_IP_MAX", 60);
    const windowSeconds = positiveIntEnv("CHECKOUT_QUOTE_WINDOW_SECONDS", 60);
    try {
        const customerKey = createHmac("sha256", getRedisKeyHmacSecret())
            .update(`quote:customer:${req.user?.id || "anon"}`).digest("hex");
        const ipKey = createHmac("sha256", getRedisKeyHmacSecret())
            .update(`quote:ip:${req.ip || "unknown"}`).digest("hex");
        const redisClient = await getRedisClient();
        const [allowed, retryAfterRaw] = await redisClient.eval(verifyOtpThrottleScript, {
            keys: [`rate:checkout:quote:customer:${customerKey}`, `rate:checkout:quote:ip:${ipKey}`],
            arguments: [String(maxCustomer), String(windowSeconds), String(maxIp), String(windowSeconds)],
        });
        if (Number(allowed) !== 1) {
            const retryAfter = Math.max(1, Number(retryAfterRaw) || windowSeconds);
            res.set("Retry-After", String(retryAfter));
            return res.status(429).json({
                success: false,
                code: "QUOTE_RATE_LIMITED",
                message: "Too many quote requests. Please try again shortly.",
            });
        }
        return next();
    } catch (error) {
        logger.error("checkout.quote_rate_limiter_unavailable", { errorName: error?.name });
        return res.status(503).json({
            success: false,
            code: "SERVICE_UNAVAILABLE",
            message: "Checkout quote service is temporarily unavailable",
        });
    }
};

const fallbackContactHits = new Map();

const contactEnquiryRateLimiter = async (req, res, next) => {
    const maxRequests = positiveIntEnv("CONTACT_RATE_LIMIT_MAX", 5);
    const windowSeconds = positiveIntEnv("CONTACT_RATE_LIMIT_WINDOW_SECONDS", 900);
    const ip = String(req.ip || "unknown");
    try {
        const ipKey = createHmac("sha256", getRedisKeyHmacSecret())
            .update(`contact:ip:${ip}`).digest("hex");
        const redisClient = await getRedisClient();
        const count = Number(await redisClient.eval(
            "local c=redis.call('INCR',KEYS[1]); if c==1 then redis.call('EXPIRE',KEYS[1],tonumber(ARGV[1])) end; return c",
            { keys: [`rate:contact:ip:${ipKey}`], arguments: [String(windowSeconds)] }
        ));
        if (count > maxRequests) {
            res.set("Retry-After", String(windowSeconds));
            return res.status(429).json({
                success: false,
                code: "CONTACT_RATE_LIMITED",
                message: "Too many enquiries sent. Please wait a few minutes before trying again.",
            });
        }
        return next();
    } catch (error) {
        const now = Date.now();
        const entry = fallbackContactHits.get(ip);
        if (!entry || entry.expiresAt <= now) {
            fallbackContactHits.set(ip, { count: 1, expiresAt: now + windowSeconds * 1000 });
            return next();
        }
        entry.count += 1;
        if (entry.count > maxRequests) {
            res.set("Retry-After", String(Math.max(1, Math.ceil((entry.expiresAt - now) / 1000))));
            return res.status(429).json({
                success: false,
                code: "CONTACT_RATE_LIMITED",
                message: "Too many enquiries sent. Please wait a few minutes before trying again.",
            });
        }
        return next();
    }
};

module.exports = {
    otpRateLimiter,
    otpVerifyRateLimiter,
    refreshRateLimiter,
    authAttemptRateLimiter,
    adminAuthRateLimiter,
    adminAuthIpRateLimiter,
    adminWriteRateLimiter,
    checkoutQuoteRateLimiter,
    contactEnquiryRateLimiter,
};
