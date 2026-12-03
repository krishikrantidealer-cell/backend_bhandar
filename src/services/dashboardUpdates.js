const { randomUUID } = require("node:crypto");
const { getRedisClient } = require("../config/redis");
const logger = require("../config/logger");
const { invalidatePublic } = require("./publicCache");

const REVISION_KEY = "admin:dashboard:revision:v1";
const PRODUCT_REVISION_KEY = "admin:products:revision:v1";
const TAXONOMY_REVISION_KEY = "admin:taxonomy:revision:v1";
const ORDER_REVISION_KEY = "admin:orders:revision:v1";
const CUSTOMER_REVISION_KEY = "admin:customers:revision:v1";
const REVISION_TTL_SECONDS = 86400;
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

async function markChanged(key, failureEvent) {
    try {
        const redis = await getRedisClient();
        await redis.setEx(key, REVISION_TTL_SECONDS, randomUUID());
    } catch (error) {
        logger.warn(failureEvent, { errorName: error?.name });
    }
}

const markDashboardChanged = () => markChanged(REVISION_KEY, "dashboard.refresh_signal_unavailable");
const markProductsChanged = () => Promise.all([
    markChanged(PRODUCT_REVISION_KEY, "products.refresh_signal_unavailable"),
    invalidatePublic("products"),
]);
const markTaxonomyChanged = () => markChanged(TAXONOMY_REVISION_KEY, "taxonomy.refresh_signal_unavailable");
const markOrdersChanged = () => markChanged(ORDER_REVISION_KEY, "orders.refresh_signal_unavailable");
const markCustomersChanged = () => markChanged(CUSTOMER_REVISION_KEY, "customers.refresh_signal_unavailable");

async function getAdminRefreshRevisions() {
    try {
        const redis = await getRedisClient();
        const [dashboard, products, taxonomy, orders, customers] = await Promise.all([
            redis.get(REVISION_KEY), redis.get(PRODUCT_REVISION_KEY), redis.get(TAXONOMY_REVISION_KEY),
            redis.get(ORDER_REVISION_KEY),
            redis.get(CUSTOMER_REVISION_KEY),
        ]);
        return { dashboard, products, taxonomy, orders, customers };
    } catch {
        return {};
    }
}

function notifyAfterWrite(markChanged) {
    return (req, res, next) => {
        if (WRITE_METHODS.has(req.method)) {
            res.once("finish", () => {
                if (res.statusCode >= 200 && res.statusCode < 300) void markChanged();
            });
        }
        next();
    };
}

module.exports = { getAdminRefreshRevisions, markDashboardChanged, markProductsChanged, markTaxonomyChanged, markOrdersChanged, markCustomersChanged, notifyAfterWrite };
