require("dotenv").config();
const app = require("./src/app");
const connectDB = require("./src/config/db");
const { getRedisClient } = require("./src/config/redis");
const { validateRuntimeConfig } = require("./src/config/runtimeConfig");
const { releaseExpiredRazorpayReservations, reconcilePendingRazorpayRefunds } = require("./src/controllers/orderController");
const logger = require("./src/config/logger");
const { attachAdminSessionSocket } = require("./src/services/adminSessionSocket");
const { PATH: publicSocketPath, attachPublicStorefrontSocket } = require("./src/services/publicStorefrontSocket");
const { cleanupReviewMediaBatch, startReviewMediaCleanupWorker } = require("./src/services/reviewMediaLifecycle");
const ReviewMediaAsset = require("./src/models/ReviewMediaAsset");
const Review = require("./src/models/Review");

const start = async () => {
    let runtimeConfig;
    try {
        runtimeConfig = validateRuntimeConfig();
    } catch (error) {
        logger.error("startup.configuration_invalid", { errorName: error?.name });
        process.exit(1);
    }

    // 1. Start listening IMMEDIATELY so Cloud Run health checks pass
    const server = app.listen(runtimeConfig.port, "0.0.0.0", () => {
        logger.info("startup.http_server_listening");
        logger.info("startup.mongodb_initializing");
    });
    const closePublicSocket = attachPublicStorefrontSocket(server);
    server.once("close", closePublicSocket);
    server.once("close", attachAdminSessionSocket(server, { publicPath: publicSocketPath }));

    try {
        // 2. Then connect to the database
        const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;
        if (!mongoUri) {
            logger.error("startup.mongodb_configuration_missing");
            process.exit(1);
        }

        await connectDB();
        logger.info("startup.mongodb_initialized");
        await Review.init();
        await ReviewMediaAsset.init();
        await cleanupReviewMediaBatch().catch(error => {
            logger.error("reviews.media_cleanup_startup_sweep_failed", { errorName: error?.name });
        });
        const stopReviewMediaCleanupWorker = startReviewMediaCleanupWorker(60 * 1000);
        server.once("close", stopReviewMediaCleanupWorker);

        try {
            await getRedisClient();
            logger.info("startup.redis_initialized");
        } catch (redisErr) {
            logger.error("startup.redis_initialization_failed", { errorName: redisErr?.name });
        }

        await releaseExpiredRazorpayReservations();
        await reconcilePendingRazorpayRefunds().catch(error => {
            logger.error("orders.refund_reconciliation_sweep_failed", { errorName: error?.name });
        });
        let sweepRunning = false;
        const reservationSweep = setInterval(async () => {
            if (sweepRunning) return;
            sweepRunning = true;
            try {
                await releaseExpiredRazorpayReservations().catch(error => {
                    logger.error("orders.reservation_sweep_failed", { errorName: error?.name });
                });
                await reconcilePendingRazorpayRefunds().catch(error => {
                    logger.error("orders.refund_reconciliation_sweep_failed", { errorName: error?.name });
                });
            } finally { sweepRunning = false; }
        }, 60 * 1000);
        reservationSweep.unref();
    } catch (err) {
        logger.error("startup.mongodb_initialization_failed", { errorName: err?.name });
        process.exit(1);
    }
};

start();
