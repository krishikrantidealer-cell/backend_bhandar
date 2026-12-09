const redis = require("redis");
const logger = require("./logger");

let redisClient;
let redisConnection;

function getRedisKeyHmacSecret() {
    const secret = process.env.REDIS_KEY_HMAC_SECRET
        || process.env.JWT_ACCESS_SECRET
        || process.env.JWT_SECRET;
    if (!secret || Buffer.byteLength(secret, "utf8") < 32) {
        throw new Error("Redis key HMAC secret must be configured with at least 32 bytes");
    }
    return secret;
}

function createRedisClient() {
    const socket = { connectTimeout: 5000, reconnectStrategy: retries => retries >= 3 ? false : Math.min(100 * (retries + 1), 500) };
    const redisUri = process.env.REDIS_URL || process.env.REDIS_URI;
    if (redisUri) return redis.createClient({ url: redisUri, socket, disableOfflineQueue: true });

    const hostValue = process.env.REDIS_HOST;
    const password = process.env.REDIS_PASSWORD;
    if (!hostValue || !password) return null;

    let hostUrl;
    try {
        hostUrl = new URL(hostValue.includes("://") ? hostValue : `redis://${hostValue}`);
    } catch {
        throw new Error("REDIS_HOST must be a valid Redis hostname");
    }
    if (!["redis:", "rediss:", "http:", "https:"].includes(hostUrl.protocol)
        || !hostUrl.hostname || hostUrl.username || hostUrl.password
        || (hostUrl.pathname && hostUrl.pathname !== "/") || hostUrl.search || hostUrl.hash) {
        throw new Error("REDIS_HOST must contain only a Redis hostname");
    }
    const host = hostUrl.hostname;
    const port = Number(process.env.REDIS_PORT || hostUrl.port || 6379);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error("REDIS_PORT must be an integer between 1 and 65535");
    }
    const sslSetting = String(process.env.REDIS_SSL_ENABLED || "").trim().toLowerCase();
    const secureHostScheme = ["rediss:", "https:"].includes(hostUrl.protocol);
    if (sslSetting && !["true", "false"].includes(sslSetting)) {
        throw new Error("REDIS_SSL_ENABLED must be true or false");
    }
    if (secureHostScheme && sslSetting === "false") {
        throw new Error("REDIS_SSL_ENABLED=false conflicts with a secure REDIS_HOST scheme");
    }

    return redis.createClient({
        socket: { ...socket, host, port, tls: secureHostScheme || sslSetting === "true" },
        ...(process.env.REDIS_USERNAME ? { username: process.env.REDIS_USERNAME } : {}),
        password,
        disableOfflineQueue: true,
    });
}

async function getRedisClient() {
    if (redisClient?.isReady) return redisClient;
    if (redisConnection) return redisConnection;
    if (redisClient?.isOpen) {
        const error = new Error("Redis is temporarily unavailable");
        error.status = 503;
        error.code = "SERVICE_UNAVAILABLE";
        throw error;
    }

    const client = createRedisClient();
    if (!client) throw Object.assign(new Error("Redis is not configured"), { status: 503, code: "SERVICE_UNAVAILABLE" });
    redisClient = client;
    client.on("error", (error) => {
        // Avoid connection strings, command arguments, and raw provider messages.
        logger.error("dependency.redis.client_error", { errorName: error?.name });
    });
    client.on("end", () => {
        if (redisClient === client) redisClient = undefined;
    });

    const connection = client.connect()
        .then(() => client)
        .catch(() => {
            if (redisClient === client) redisClient = undefined;
            const error = new Error("Redis is temporarily unavailable");
            error.status = 503;
            error.code = "SERVICE_UNAVAILABLE";
            throw error;
        })
        .finally(() => {
            if (redisConnection === connection) redisConnection = undefined;
        });
    redisConnection = connection;
    return connection;
}

function isRedisReady() {
    return Boolean(redisClient?.isReady);
}

async function closeRedisClient() {
    const client = redisClient;
    const connection = redisConnection;
    redisClient = undefined;
    redisConnection = undefined;

    if (!client) return;
    // Let an in-flight connect settle before closing so it cannot leave an
    // open socket behind during process shutdown.
    if (connection) await connection.catch(() => undefined);
    if (!client.isOpen) return;

    try {
        await client.quit();
    } catch (error) {
        // Shutdown must continue even if Redis is already unavailable.
        client.destroy();
        logger.warn("dependency.redis.close_failed", { errorName: error?.name });
    }
}

module.exports = { getRedisClient, isRedisReady, getRedisKeyHmacSecret, closeRedisClient };
