const express = require("express");
const cors = require("cors");
const corsOptions = require("./config/corsOptions");

const productRoutes = require("./routes/products");
const categoryRoutes = require("./routes/categories");
const collectionRoutes = require("./routes/collections");
const customerRoutes = require("./routes/customers");
const orderRoutes = require("./routes/orders");
const couponRoutes = require("./routes/coupons");
const cartRoutes = require("./routes/cart");
const authRoutes = require("./routes/auth");
const bannerRoutes = require("./routes/banners");
const dashboardRoutes = require("./routes/dashboard");
const uploadRoutes = require("./routes/upload");
const reviewRoutes = require("./routes/reviews");
const wishlistRoutes = require("./routes/wishlist");
const blogRoutes = require("./routes/blogs");
const storefrontRoutes = require("./routes/storefront");
const adminStorefrontRoutes = require("./routes/adminStorefront");
const checkoutPublicRoutes = require("./routes/checkoutPublic");
const checkoutRoutes = require("./routes/checkout");
const pricingPolicyRoutes = require("./routes/pricingPolicy");
const { invalidatePublic } = require("./services/publicCache");
const createPublicReadCapacity = require("./middleware/publicReadCapacity");
const { handleRazorpayWebhook } = require("./controllers/orderController");
const { handleShiprocketWebhook, handleVelocityWebhook } = require("./controllers/shipmentController");
const { getShippingQuoteStatus, getShippingOperationsStatus, getRazorpayStatus } = require("./config/runtimeConfig");
const requestLogger = require("./middleware/requestLogger");
const errorHandler = require("./middleware/errorHandler");
const openapi = require("./docs/openapi");
const mongoose = require("mongoose");
const { isRedisReady, getRedisClient } = require("./config/redis");
const { bucket, reviewBucket } = require("./config/gcs");
const { getTrustProxySetting } = require("./config/runtimeConfig");
const { markDashboardChanged, markProductsChanged, markTaxonomyChanged, markOrdersChanged, markCustomersChanged, notifyAfterWrite } = require("./services/dashboardUpdates");

const app = express();

// ===== Middleware =====
app.disable("x-powered-by");
app.set("trust proxy", getTrustProxySetting());
app.use(requestLogger);
app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    next();
});
app.use(cors(corsOptions));
app.use(express.json({
    limit: "100kb",
    verify: (req, res, buffer) => { req.rawBody = Buffer.from(buffer); }
}));

app.get("/api/openapi.json", (req, res) => res.json(openapi));

app.use("/api", (req, res, next) => mongoose.connection.readyState === 1 ? next()
    : res.status(503).json({ success: false, message: "Database service is temporarily unavailable" }));
app.use(createPublicReadCapacity());

// ===== Routes =====
app.use([
    "/api/products", "/api/categories", "/api/customers", "/api/orders",
    "/api/coupons", "/api/banners", "/api/blogs", "/api/reviews",
    "/api/admin/storefront", "/api/admin/pricing-policy", "/api/auth/verify-otp",
    "/api/webhooks/razorpay", "/api/webhooks/shiprocket", "/api/webhooks/velocity",
], notifyAfterWrite(markDashboardChanged));
app.use(["/api/products", "/api/orders", "/api/webhooks/razorpay", "/api/categories", "/api/collections"],
    notifyAfterWrite(markProductsChanged));
app.use(["/api/products", "/api/categories", "/api/collections"], notifyAfterWrite(markTaxonomyChanged));
app.use(["/api/orders", "/api/webhooks/razorpay", "/api/webhooks/shiprocket", "/api/webhooks/velocity"], notifyAfterWrite(markOrdersChanged));
app.use(["/api/customers", "/api/auth/verify-otp"], notifyAfterWrite(markCustomersChanged));
app.use("/api/customers", (req, res, next) => {
    if (req.method === "DELETE") {
        res.once("finish", () => {
            if (res.statusCode >= 200 && res.statusCode < 300) void invalidatePublic("reviews", "products");
        });
    }
    next();
});
app.use(["/api/categories", "/api/collections"], notifyAfterWrite(() => invalidatePublic("taxonomy", "banners")));
app.use("/api/banners", notifyAfterWrite(() => invalidatePublic("banners")));
app.use("/api/reviews", notifyAfterWrite(() => invalidatePublic("reviews", "products")));
app.use("/api/products", notifyAfterWrite(() => invalidatePublic("reviews", "taxonomy", "banners")));
app.use("/api/blogs", notifyAfterWrite(() => invalidatePublic("blogs")));
app.use("/api/coupons", notifyAfterWrite(() => invalidatePublic("coupons")));
app.use("/api/products", productRoutes);
app.use("/api/categories", categoryRoutes);
app.use("/api/collections", collectionRoutes);
app.use("/api/customers", customerRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/coupons", couponRoutes);
app.use("/api/cart", cartRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/banners", bannerRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/upload", uploadRoutes);
app.use("/api/reviews", reviewRoutes);
app.use("/api/wishlist", wishlistRoutes);
app.use("/api/blogs", blogRoutes);
app.use("/api/storefront/home-sections", require("./routes/homeSections"));
app.use("/api/storefront", storefrontRoutes);
app.use("/api/admin/storefront", adminStorefrontRoutes);
app.use("/api/checkout", checkoutPublicRoutes);
app.use("/api/checkout", checkoutRoutes);
app.use("/api/admin/pricing-policy", pricingPolicyRoutes);
app.post("/api/webhooks/razorpay", handleRazorpayWebhook);
app.post("/api/webhooks/shiprocket", handleShiprocketWebhook);
app.post("/api/webhooks/velocity", handleVelocityWebhook);

// ===== Health Check =====
app.get("/", (req, res) => {
    res.json({ success: true, message: "Krishi Bhandar API is running 🌱" });
});

app.get("/health/live", (req, res) => {
    res.status(200).json({ success: true, status: "live", requestId: req.requestId });
});

app.get("/health/ready", async (req, res) => {
    if (!isRedisReady()) {
        try {
            await getRedisClient();
        } catch (e) {
            // Handled below by dependencies check
        }
    }
    const dependencies = {
        mongodb: mongoose.connection.readyState === 1,
        redis: isRedisReady(),
        gcsConfigured: Boolean(bucket),
        reviewGcsConfigured: Boolean(reviewBucket),
    };
    const ready = Object.values(dependencies).every(Boolean);
    return res.status(ready ? 200 : 503).json({
        success: ready,
        status: ready ? "ready" : "not_ready",
        storageLayout: "approved-collections-v1",
        dependencies,
        shippingQuote: getShippingQuoteStatus(process.env),
        shippingOperations: getShippingOperationsStatus(process.env),
        razorpay: getRazorpayStatus(process.env),
        requestId: req.requestId,
    });
});

// ===== 404 Handler =====
app.use((req, res) => {
    res.status(404).json({
        success: false,
        message: "Route not found",
        requestId: req.requestId,
    });
});

// ===== Global Error Handler =====
app.use(errorHandler);

module.exports = app;
