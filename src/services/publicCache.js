const { createHash, randomUUID } = require("node:crypto");
const { getRedisClient, isRedisReady } = require("../config/redis");
const logger = require("../config/logger");

const REGIONS = ["products", "taxonomy", "banners", "reviews", "blogs", "coupons", "storefront"];
const revisionKey = region => `public:v1:revision:${region}`;
const cacheQueryFields = new Set([
    "featured", "page", "limit", "category", "categoryId", "collection", "collectionId",
    "technical", "status", "buy1get1", "sort", "type", "productId", "rating", "hasImages",
]);

async function redisDeadline(operation) {
    let timer;
    try {
        return await Promise.race([
            operation(),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Public Redis deadline exceeded")), 200); }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

async function invalidatePublic(...regions) {
    try {
        const redis = await getRedisClient();
        await redisDeadline(() => Promise.all(regions.map(region =>
            redis.set(revisionKey(region), randomUUID()))));
    } catch (error) {
        logger.warn("storefront.revision_unavailable", { errorName: error.name });
    }
}

async function publicRevisions() {
    if (!isRedisReady()) return null;
    const redis = await getRedisClient();
    const values = await redisDeadline(() => Promise.all(REGIONS.map(region => redis.get(revisionKey(region)))));
    return Object.fromEntries(REGIONS.map((region, index) => [region, values[index] || "0"]));
}

// Signed URLs can be present in older records as well as freshly signed responses.
function cacheSeconds(value, ttl, now = Date.now()) {
    if (value && typeof value === "object") {
        for (const child of Object.values(value)) {
            ttl = cacheSeconds(child, ttl, now);
            if (!ttl) break;
        }
    } else if (typeof value === "string" && /^https?:\/\//i.test(value) &&
        /[?&](?:X-Goog-Signature|X-Amz-Signature|Signature)=/i.test(value)) {
        let params;
        try { params = new URL(value).searchParams; } catch { return 0; }
        const date = params.get("X-Goog-Date") || params.get("X-Amz-Date");
        const duration = params.get("X-Goog-Expires") || params.get("X-Amz-Expires");
        const match = date?.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
        if (!match || !/^\d+$/.test(duration || "")) return 0;
        const [, year, month, day, hour, minute, second] = match;
        const start = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
        const remaining = Math.floor((start + Number(duration) * 1000 - now) / 1000) - 5;
        ttl = Number.isFinite(remaining) ? Math.max(0, Math.min(ttl, remaining)) : 0;
    }
    return ttl;
}

// Mount only after route validation and only on handlers with public JSON responses.
function cachePublic(region, ttl) {
    return async (req, res, next) => {
        if (req.method !== "GET" || !isRedisReady() || req.originalUrl.length > 1024 ||
            Number(req.query.page || 1) > 10 ||
            Object.keys(req.query).some(field => !cacheQueryFields.has(field))) return next();
        let redis, key, cached;
        try {
            redis = await getRedisClient();
            await redisDeadline(async () => {
                const revision = await redis.get(revisionKey(region)) || "0";
                const query = new URLSearchParams(req.originalUrl.split("?").slice(1).join("?"));
                query.sort();
                const digest = createHash("sha256").update(JSON.stringify([req.baseUrl, req.route.path, req.params, query.toString()])).digest("hex");
                key = `public:v1:${region}:${revision}:${digest}`;
                const raw = await redis.get(key);
                if (raw) cached = JSON.parse(raw);
            });
            if (cached?.success === true && cacheSeconds(cached, ttl)) return res.json(cached);
        } catch {
            // MongoDB can still serve public requests when the cache is unavailable.
            return next();
        }
        const json = res.json.bind(res);
        res.json = body => {
            if (res.statusCode === 200 && body?.success === true) {
                const seconds = cacheSeconds(body, ttl);
                if (seconds) {
                    const raw = JSON.stringify(body);
                    if (Buffer.byteLength(raw) <= 256 * 1024) void redis.setEx(key, seconds, raw).catch(() => {});
                }
            }
            return json(body);
        };
        return next();
    };
}

module.exports = { cachePublic, invalidatePublic, publicRevisions, redisDeadline };
