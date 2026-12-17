const net = require("node:net");
const { getAirtelConfig } = require("../services/airtelIqSms");

function firstConfigured(...values) {
    return values.find((value) => typeof value === "string" && value.trim())?.trim();
}

const TRUSTED_PROXY_ALIASES = new Set(["loopback", "linklocal", "uniquelocal"]);

function isValidProxyToken(token) {
    if (TRUSTED_PROXY_ALIASES.has(token)) return true;
    const slash = token.indexOf("/");
    if (slash === -1) return net.isIP(token) !== 0;
    const ip = token.slice(0, slash);
    const prefix = Number(token.slice(slash + 1));
    const version = net.isIP(ip);
    if (!Number.isInteger(prefix) || prefix < 0) return false;
    if (version === 4) return prefix <= 32;
    if (version === 6) return prefix <= 128;
    return false;
}

function getTrustProxySetting(env = process.env) {
    const raw = firstConfigured(env.TRUST_PROXY);
    if (!raw || raw.toLowerCase() === "false" || raw === "0") return false;
    if (raw.toLowerCase() === "true") {
        throw new Error("TRUST_PROXY=true is not permitted; configure a hop count (1-10) or explicit trusted proxy addresses");
    }
    if (/^\d+$/.test(raw)) {
        const hops = Number(raw);
        if (!Number.isInteger(hops) || hops < 1 || hops > 10) {
            throw new Error("TRUST_PROXY hop count must be an integer between 1 and 10");
        }
        return hops;
    }
    const entries = raw.split(",").map((item) => item.trim()).filter(Boolean);
    if (!entries.length || !entries.every(isValidProxyToken)) {
        throw new Error("TRUST_PROXY must be false, a hop count (1-10), or comma-separated proxy IPs/CIDRs/loopback/linklocal/uniquelocal");
    }
    return entries.length === 1 ? entries[0] : entries;
}

function hasProtocol(value, protocols) {
    try {
        return protocols.includes(new URL(value).protocol);
    } catch {
        return false;
    }
}

function getAdminResetEmailConfig(env = process.env) {
    const smtpUrl = firstConfigured(env.ADMIN_RESET_SMTP_URL);
    const from = firstConfigured(env.ADMIN_RESET_FROM_EMAIL);
    const resetUrl = firstConfigured(env.ADMIN_PASSWORD_RESET_URL);
    if (!smtpUrl && !from && !resetUrl) return null;
    try {
        const smtp = new URL(smtpUrl);
        const page = new URL(resetUrl);
        if (!["smtp:", "smtps:"].includes(smtp.protocol) || !smtp.hostname || smtp.search || smtp.hash
            || (smtp.pathname && smtp.pathname !== "/") || Boolean(smtp.username) !== Boolean(smtp.password)
            || page.protocol !== "https:" || page.username || page.password || page.hash
            || !from || !/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(from)) {
            throw new Error();
        }
        const secure = smtp.protocol === "smtps:";
        const auth = smtp.username ? { user: decodeURIComponent(smtp.username), pass: decodeURIComponent(smtp.password) } : undefined;
        return { resetUrl: page.href, from, transport: {
            host: smtp.hostname,
            port: Number(smtp.port || (secure ? 465 : 587)),
            secure,
            requireTLS: !secure,
            auth,
            connectionTimeout: 5000,
            greetingTimeout: 5000,
            socketTimeout: 10000
        } };
    } catch {
        throw new Error("Configure ADMIN_RESET_SMTP_URL, ADMIN_RESET_FROM_EMAIL and an HTTPS ADMIN_PASSWORD_RESET_URL together");
    }
}

const DEFAULT_CONTACT_TO_EMAIL = "ashutoshshrivastav1009@gmail.com";
const simpleEmailPattern = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;

function getContactEmailConfig(env = process.env) {
    const smtpUrl = firstConfigured(env.CONTACT_SMTP_URL, env.ADMIN_RESET_SMTP_URL);
    const from = firstConfigured(env.CONTACT_FROM_EMAIL, env.ADMIN_RESET_FROM_EMAIL);
    const to = firstConfigured(env.CONTACT_TO_EMAIL) || DEFAULT_CONTACT_TO_EMAIL;
    if (!smtpUrl || !from) return null;
    try {
        const smtp = new URL(smtpUrl);
        if (!["smtp:", "smtps:"].includes(smtp.protocol) || !smtp.hostname || smtp.search || smtp.hash
            || (smtp.pathname && smtp.pathname !== "/") || Boolean(smtp.username) !== Boolean(smtp.password)
            || !simpleEmailPattern.test(from) || !simpleEmailPattern.test(to)) {
            throw new Error();
        }
        const secure = smtp.protocol === "smtps:";
        const auth = smtp.username ? { user: decodeURIComponent(smtp.username), pass: decodeURIComponent(smtp.password) } : undefined;
        return {
            from,
            to,
            transport: {
                host: smtp.hostname,
                port: Number(smtp.port || (secure ? 465 : 587)),
                secure,
                requireTLS: !secure,
                auth,
                connectionTimeout: 5000,
                greetingTimeout: 5000,
                socketTimeout: 10000,
            },
        };
    } catch {
        throw new Error("Configure valid CONTACT_SMTP_URL, CONTACT_FROM_EMAIL, and CONTACT_TO_EMAIL values");
    }
}

function validateRuntimeConfig(env = process.env) {
    const trustProxy = getTrustProxySetting(env);
    getAdminResetEmailConfig(env);
    const mongoUri = firstConfigured(env.MONGODB_URI, env.MONGO_URI);
    const redisUri = firstConfigured(env.REDIS_URL, env.REDIS_URI);
    const redisHost = firstConfigured(env.REDIS_HOST);
    const redisPassword = firstConfigured(env.REDIS_PASSWORD);
    const redisHmacSecret = firstConfigured(env.REDIS_KEY_HMAC_SECRET);
    const redisSslSetting = firstConfigured(env.REDIS_SSL_ENABLED)?.toLowerCase();
    let redisHostConfigValid = false;
    if (redisHost) {
        try {
            const parsed = new URL(redisHost.includes("://") ? redisHost : `redis://${redisHost}`);
            const port = env.REDIS_PORT === undefined || env.REDIS_PORT === "" ? Number(parsed.port || 6379) : Number(env.REDIS_PORT);
            redisHostConfigValid = ["redis:", "rediss:", "http:", "https:"].includes(parsed.protocol)
                && Boolean(parsed.hostname)
                && !parsed.username
                && !parsed.password
                && (!parsed.pathname || parsed.pathname === "/")
                && !parsed.search
                && !parsed.hash
                && Number.isInteger(port)
                && port >= 1
                && port <= 65535;
        } catch {
            redisHostConfigValid = false;
        }
    }
    const redisConfigured = Boolean(redisUri || (redisHost && redisPassword && redisHostConfigValid));
    const jwtSecret = firstConfigured(env.JWT_ACCESS_SECRET, env.JWT_SECRET);
    const otpDeliveryMode = firstConfigured(env.OTP_DELIVERY_MODE)
        || (env.NODE_ENV === "development" ? "console" : "airtel");
    if (!["console", "airtel"].includes(otpDeliveryMode)) {
        throw new Error("OTP_DELIVERY_MODE must be either console or airtel");
    }
    if (otpDeliveryMode === "console" && env.NODE_ENV !== "development") {
        throw new Error("Console OTP delivery is permitted only when NODE_ENV=development");
    }

    const required = [
        ["MONGODB_URI or MONGO_URI", mongoUri],
        ["REDIS_URL/REDIS_URI or REDIS_HOST/REDIS_PASSWORD", redisConfigured],
        ["JWT_ACCESS_SECRET or JWT_SECRET", jwtSecret],
        ["GCS_BUCKET_NAME", firstConfigured(env.GCS_BUCKET_NAME)],
    ];
    if (otpDeliveryMode === "airtel") {
        getAirtelConfig(env);
    }
    const missing = required.filter(([, value]) => !value).map(([name]) => name);

    if (jwtSecret && Buffer.byteLength(jwtSecret, "utf8") < 32) {
        throw new Error("JWT_ACCESS_SECRET/JWT_SECRET must be at least 32 bytes");
    }
    if (mongoUri && !hasProtocol(mongoUri, ["mongodb:", "mongodb+srv:"])) {
        throw new Error("MONGODB_URI/MONGO_URI must use mongodb:// or mongodb+srv://");
    }
    if (redisUri && !hasProtocol(redisUri, ["redis:", "rediss:"])) {
        throw new Error("REDIS_URL/REDIS_URI must use redis:// or rediss://");
    }
    if (!redisUri && redisHost && !redisHostConfigValid) {
        throw new Error("REDIS_HOST and REDIS_PORT must specify a valid Redis host and port");
    }
    if (!redisUri && redisHost && !redisPassword) {
        throw new Error("REDIS_PASSWORD is required when using REDIS_HOST");
    }
    if (redisSslSetting && !["true", "false"].includes(redisSslSetting)) {
        throw new Error("REDIS_SSL_ENABLED must be true or false");
    }
    if (redisHost && !redisUri) {
        try {
            const parsed = new URL(redisHost.includes("://") ? redisHost : `redis://${redisHost}`);
            const hostRequiresTls = ["rediss:", "https:"].includes(parsed.protocol);
            if (hostRequiresTls && redisSslSetting === "false") {
                throw new Error("REDIS_SSL_ENABLED=false conflicts with a secure REDIS_HOST scheme");
            }
        } catch (error) {
            if (error.message.startsWith("REDIS_SSL_ENABLED")) throw error;
        }
    }
    if (redisHmacSecret && Buffer.byteLength(redisHmacSecret, "utf8") < 32) {
        throw new Error("REDIS_KEY_HMAC_SECRET must be at least 32 bytes");
    }

    if (env.NODE_ENV === "production" && !firstConfigured(env.CORS_ALLOWED_ORIGINS)) {
        missing.push("CORS_ALLOWED_ORIGINS (production only)");
    }

    const port = env.PORT === undefined ? 8080 : Number(env.PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error("PORT must be an integer between 1 and 65535");
    }

    if (missing.length) {
        throw new Error(`Missing required runtime configuration: ${missing.join(", ")}`);
    }

    const shippingQuote = getShippingQuoteConfig(env);
    const razorpay = getRazorpayConfig(env);
    return { port, otpDeliveryMode, trustProxy, shippingQuote, razorpay };
}

function getRazorpayConfig(env = process.env) {
    const baseUrl = validateHttpsBaseUrl(env.RAZORPAY_API_URL, "https://api.razorpay.com/v1", "RAZORPAY_API_URL");
    const timeoutMs = parseBoundedInt(env.RAZORPAY_TIMEOUT_MS, 8000, 1000, 20000, "RAZORPAY_TIMEOUT_MS");
    const keyId = firstConfigured(env.RAZORPAY_KEY_ID) || "";
    const keySecret = firstConfigured(env.RAZORPAY_KEY_SECRET) || "";
    const webhookSecret = firstConfigured(env.RAZORPAY_WEBHOOK_SECRET) || "";
    const missingFields = [];
    if (!keyId) missingFields.push("RAZORPAY_KEY_ID");
    if (!keySecret) missingFields.push("RAZORPAY_KEY_SECRET");
    return {
        baseUrl,
        timeoutMs,
        keyId,
        keySecret,
        webhookSecret,
        configured: Boolean(keyId && keySecret),
        webhookConfigured: Boolean(webhookSecret),
        missingFields,
    };
}

function getRazorpayStatus(env = process.env) {
    try {
        const cfg = getRazorpayConfig(env);
        return {
            configured: cfg.configured,
            webhookConfigured: cfg.webhookConfigured,
            missingFields: cfg.missingFields,
        };
    } catch {
        return {
            configured: false,
            webhookConfigured: false,
            missingFields: ["RAZORPAY_API_URL"],
        };
    }
}

function parseBoundedInt(raw, fallback, min, max, name) {
    if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
        throw new Error(`${name} must be an integer between ${min} and ${max}`);
    }
    return parsed;
}

function validateHttpsBaseUrl(raw, fallback, name) {
    const value = firstConfigured(raw) || fallback;
    let parsed;
    try {
        parsed = new URL(value);
    } catch {
        throw new Error(`${name} must be a valid URL`);
    }
    if (parsed.protocol !== "https:" || !parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new Error(`${name} must be an HTTPS URL without credentials, query parameters, or fragments`);
    }
    return parsed.href.replace(/\/+$/, "");
}

function getShippingQuoteConfig(env = process.env) {
    const rawProvider = firstConfigured(env.CHECKOUT_SHIPPING_PROVIDER)?.toLowerCase() || "";
    if (!["", "none", "shiprocket", "velocity"].includes(rawProvider)) {
        throw new Error("CHECKOUT_SHIPPING_PROVIDER must be one of: shiprocket, velocity, none");
    }
    if (!rawProvider || rawProvider === "none") {
        return { provider: null, enabled: false, configured: false, missingFields: ["CHECKOUT_SHIPPING_PROVIDER"] };
    }

    const pincodeRe = /^[1-9]\d{5}$/;
    if (rawProvider === "shiprocket") {
        const baseUrl = validateHttpsBaseUrl(env.SHIPROCKET_API_URL, "https://apiv2.shiprocket.in/v1/external", "SHIPROCKET_API_URL");
        const email = firstConfigured(env.SHIPROCKET_API_EMAIL);
        const password = firstConfigured(env.SHIPROCKET_API_PASSWORD);
        const pickupPincode = firstConfigured(env.SHIPROCKET_PICKUP_PINCODE);
        const modeRaw = firstConfigured(env.SHIPROCKET_MODE);
        if (modeRaw && !["Surface", "Air"].includes(modeRaw)) {
            throw new Error("SHIPROCKET_MODE must be Surface or Air");
        }
        const requireDimensionsRaw = firstConfigured(env.SHIPROCKET_REQUIRE_DIMENSIONS)?.toLowerCase();
        if (requireDimensionsRaw && !["true", "false"].includes(requireDimensionsRaw)) {
            throw new Error("SHIPROCKET_REQUIRE_DIMENSIONS must be true or false");
        }
        const timeoutMs = parseBoundedInt(env.SHIPROCKET_TIMEOUT_MS, 5000, 500, 15000, "SHIPROCKET_TIMEOUT_MS");
        const missingFields = [];
        if (!email) missingFields.push("SHIPROCKET_API_EMAIL");
        if (!password) missingFields.push("SHIPROCKET_API_PASSWORD");
        if (!pickupPincode || !pincodeRe.test(pickupPincode)) missingFields.push("SHIPROCKET_PICKUP_PINCODE");
        return {
            provider: "shiprocket",
            enabled: true,
            configured: missingFields.length === 0,
            missingFields,
            baseUrl,
            email: email || "",
            password: password || "",
            pickupPincode: pickupPincode || "",
            mode: modeRaw || null,
            requireDimensions: requireDimensionsRaw === "true",
            timeoutMs,
        };
    }

    const baseUrl = validateHttpsBaseUrl(env.VELOCITY_API_URL, "https://shazam.velocity.in", "VELOCITY_API_URL");
    const apiToken = firstConfigured(env.VELOCITY_API_TOKEN);
    const pickupPincode = firstConfigured(env.VELOCITY_PICKUP_PINCODE);
    const timeoutMs = parseBoundedInt(env.VELOCITY_TIMEOUT_MS, 5000, 500, 15000, "VELOCITY_TIMEOUT_MS");
    const missingFields = [];
    if (!apiToken) missingFields.push("VELOCITY_API_TOKEN");
    if (!pickupPincode || !pincodeRe.test(pickupPincode)) missingFields.push("VELOCITY_PICKUP_PINCODE");
    return {
        provider: "velocity",
        enabled: true,
        configured: missingFields.length === 0,
        missingFields,
        baseUrl,
        apiToken: apiToken || "",
        pickupPincode: pickupPincode || "",
        timeoutMs,
    };
}

function getShippingQuoteStatus(env = process.env) {
    try {
        const cfg = getShippingQuoteConfig(env);
        return {
            provider: cfg.provider || "none",
            configured: cfg.configured,
            missingFields: cfg.missingFields,
        };
    } catch {
        return {
            provider: "invalid",
            configured: false,
            missingFields: ["CHECKOUT_SHIPPING_PROVIDER"],
        };
    }
}

function getShippingOperationsConfig(env = process.env) {
    const pincodeRe = /^[1-9]\d{5}$/;
    const shiprocketEmail = firstConfigured(env.SHIPROCKET_API_EMAIL) || "";
    const shiprocketPassword = firstConfigured(env.SHIPROCKET_API_PASSWORD) || "";
    const shiprocketPickupPincode = firstConfigured(env.SHIPROCKET_PICKUP_PINCODE) || "";
    const shiprocketWebhookSecret = firstConfigured(env.SHIPROCKET_WEBHOOK_SECRET) || "";
    const shiprocketPickupLocation = firstConfigured(env.SHIPROCKET_PICKUP_LOCATION) || "Primary";
    const shiprocketChannelId = firstConfigured(env.SHIPROCKET_CHANNEL_ID) || "";
    const shiprocketBaseUrl = validateHttpsBaseUrl(env.SHIPROCKET_API_URL, "https://apiv2.shiprocket.in/v1/external", "SHIPROCKET_API_URL");
    const shiprocketTimeoutMs = parseBoundedInt(env.SHIPROCKET_TIMEOUT_MS, 5000, 500, 15000, "SHIPROCKET_TIMEOUT_MS");
    const shiprocketMissing = [];
    if (!shiprocketEmail) shiprocketMissing.push("SHIPROCKET_API_EMAIL");
    if (!shiprocketPassword) shiprocketMissing.push("SHIPROCKET_API_PASSWORD");
    if (!shiprocketPickupPincode || !pincodeRe.test(shiprocketPickupPincode)) shiprocketMissing.push("SHIPROCKET_PICKUP_PINCODE");

    const velocityToken = firstConfigured(env.VELOCITY_API_TOKEN) || "";
    const velocityPickupPincode = firstConfigured(env.VELOCITY_PICKUP_PINCODE) || "";
    const velocityWarehouseId = firstConfigured(env.VELOCITY_WAREHOUSE_ID) || "";
    const velocityPickupLocation = firstConfigured(env.VELOCITY_PICKUP_LOCATION) || "";
    const velocityWebhookSecret = firstConfigured(env.VELOCITY_WEBHOOK_SECRET) || "";
    const velocityBaseUrl = validateHttpsBaseUrl(env.VELOCITY_API_URL, "https://shazam.velocity.in", "VELOCITY_API_URL");
    const velocityTimeoutMs = parseBoundedInt(env.VELOCITY_TIMEOUT_MS, 10000, 500, 15000, "VELOCITY_TIMEOUT_MS");
    const velocityMissing = [];
    if (!velocityToken) velocityMissing.push("VELOCITY_API_TOKEN");
    if (!velocityPickupPincode || !pincodeRe.test(velocityPickupPincode)) velocityMissing.push("VELOCITY_PICKUP_PINCODE");

    const rawProvider = firstConfigured(env.CHECKOUT_SHIPPING_PROVIDER)?.toLowerCase() || "";
    const activeProvider = ["shiprocket", "velocity"].includes(rawProvider) ? rawProvider : null;

    return {
        activeProvider,
        shiprocket: {
            provider: "shiprocket",
            configured: shiprocketMissing.length === 0,
            webhookConfigured: Boolean(shiprocketWebhookSecret),
            missingFields: shiprocketMissing,
            baseUrl: shiprocketBaseUrl,
            email: shiprocketEmail,
            password: shiprocketPassword,
            pickupPincode: shiprocketPickupPincode,
            pickupLocation: shiprocketPickupLocation,
            channelId: shiprocketChannelId,
            webhookSecret: shiprocketWebhookSecret,
            timeoutMs: shiprocketTimeoutMs,
        },
        velocity: {
            provider: "velocity",
            configured: velocityMissing.length === 0,
            webhookConfigured: Boolean(velocityWebhookSecret),
            missingFields: velocityMissing,
            baseUrl: velocityBaseUrl,
            apiToken: velocityToken,
            pickupPincode: velocityPickupPincode,
            warehouseId: velocityWarehouseId,
            pickupLocation: velocityPickupLocation,
            webhookSecret: velocityWebhookSecret,
            timeoutMs: velocityTimeoutMs,
        },
    };
}

function getShippingOperationsStatus(env = process.env) {
    try {
        const cfg = getShippingOperationsConfig(env);
        const configured = cfg.activeProvider === "shiprocket"
            ? cfg.shiprocket.configured
            : cfg.activeProvider === "velocity"
                ? cfg.velocity.configured
                : (cfg.shiprocket.configured || cfg.velocity.configured);
        return {
            activeProvider: cfg.activeProvider || "none",
            configured,
            shiprocket: {
                configured: cfg.shiprocket.configured,
                webhookConfigured: cfg.shiprocket.webhookConfigured,
                missingFields: cfg.shiprocket.missingFields,
            },
            velocity: {
                configured: cfg.velocity.configured,
                webhookConfigured: cfg.velocity.webhookConfigured,
                missingFields: cfg.velocity.missingFields,
            },
        };
    } catch {
        return {
            activeProvider: "invalid",
            configured: false,
            shiprocket: { configured: false, webhookConfigured: false, missingFields: ["SHIPROCKET_API_URL"] },
            velocity: { configured: false, webhookConfigured: false, missingFields: ["VELOCITY_API_URL"] },
        };
    }
}

module.exports = {
    validateRuntimeConfig,
    getAdminResetEmailConfig,
    getContactEmailConfig,
    getTrustProxySetting,
    getShippingQuoteConfig,
    getShippingQuoteStatus,
    getShippingOperationsConfig,
    getShippingOperationsStatus,
    getRazorpayConfig,
    getRazorpayStatus,
};
