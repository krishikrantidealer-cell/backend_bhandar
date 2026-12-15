require("dotenv").config();
const mongoose = require("mongoose");
const app = require("./src/app");
const connectDB = require("./src/config/db");
const { getRedisClient, closeRedisClient } = require("./src/config/redis");
const { validateRuntimeConfig } = require("./src/config/runtimeConfig");
const { releaseExpiredRazorpayReservations, reconcilePendingRazorpayRefunds } = require("./src/controllers/orderController");
const logger = require("./src/config/logger");
const { attachAdminSessionSocket } = require("./src/services/adminSessionSocket");
const { PATH: publicSocketPath, attachPublicStorefrontSocket } = require("./src/services/publicStorefrontSocket");
const { cleanupReviewMediaBatch, startReviewMediaCleanupWorker } = require("./src/services/reviewMediaLifecycle");
const { cleanupAdminMediaBatch, startAdminMediaCleanupWorker } = require("./src/services/adminMediaLifecycle");
const { createGracefulShutdown } = require("./src/services/gracefulShutdown");
const ReviewMediaAsset = require("./src/models/ReviewMediaAsset");
const AdminMediaCleanup = require("./src/models/AdminMediaCleanup");
const Review = require("./src/models/Review");

const SHUTDOWN_TIMEOUT_MS = 10_000;

const start = async () => {
    let runtimeConfig;
    try {
        runtimeConfig = validateRuntimeConfig();
    } catch (error) {
        logger.error("startup.configuration_invalid", { errorName: error?.name });
        process.exit(1);
    }

    // Start listening immediately so platform health checks can reach the app.
    const server = app.listen(runtimeConfig.port, "0.0.0.0", () => {
        logger.info("startup.http_server_listening");
        logger.info("startup.mongodb_initializing");
    });
    const closePublicSocket = attachPublicStorefrontSocket(server);
    const closeAdminSocket = attachAdminSessionSocket(server, { publicPath: publicSocketPath });

    let stopReviewMediaCleanupWorker;
    let stopAdminMediaCleanupWorker;
    let reservationSweep;
    let reservationSweepRunning;
    let shuttingDown = false;
    let startupTask;

    const runCleanup = (name, cleanup) => {
        try {
            return Promise.resolve(cleanup?.()).catch(error => {
                logger.error("shutdown.cleanup_failed", { cleanup: name, errorName: error?.name });
                process.exitCode = 1;
            });
        } catch (error) {
            logger.error("shutdown.cleanup_failed", { cleanup: name, errorName: error?.name });
            process.exitCode = 1;
            return Promise.resolve();
        }
    };

    const shutdown = createGracefulShutdown({
        timeoutMs: SHUTDOWN_TIMEOUT_MS,
        logger,
        onStart: () => { shuttingDown = true; },
        onTimeout: () => {
            server.closeAllConnections?.();
            process.exit(1);
        },
        cleanup: async () => {
            clearInterval(reservationSweep);
            const workerStopTasks = [
                runCleanup("review_media_worker", stopReviewMediaCleanupWorker),
                runCleanup("admin_media_worker", stopAdminMediaCleanupWorker),
            ];
            void runCleanup("public_storefront_socket", closePublicSocket);
            void runCleanup("admin_session_socket", closeAdminSocket);

            const httpCloseTask = new Promise((resolve) => {
                const close = (error) => {
                    if (error) {
                        logger.error("shutdown.http_server_close_failed", { errorName: error?.name });
                        process.exitCode = 1;
                    }
                    resolve();
                };
                const closeAfterListening = () => {
                    server.off("error", closeAfterListenError);
                    server.close(close);
                };
                const closeAfterListenError = (error) => {
                    server.off("listening", closeAfterListening);
                    close(error);
                };
                if (server.listening) return server.close(close);
                // A signal can arrive between app.listen() and the listening
                // event. Wait for the bind to settle, then close immediately.
                server.once("listening", closeAfterListening);
                server.once("error", closeAfterListenError);
            });

            // Initialization can still be completing when a signal arrives.
            // Wait for it so no dependency or worker is opened after cleanup.
            await startupTask?.catch(() => undefined);

            await Promise.all(workerStopTasks);
            await reservationSweepRunning?.catch(error => {
                logger.error("shutdown.reservation_sweep_drain_failed", { errorName: error?.name });
                process.exitCode = 1;
            });
            await httpCloseTask;

            const dependencyResults = await Promise.allSettled([
                mongoose.disconnect(),
                closeRedisClient(),
            ]);
            for (const result of dependencyResults) {
                if (result.status === "rejected") {
                    logger.error("shutdown.dependency_close_failed", { errorName: result.reason?.name });
                    process.exitCode = 1;
                }
            }
        },
    });

    process.once("SIGTERM", () => { void shutdown("SIGTERM"); });
    process.once("SIGINT", () => { void shutdown("SIGINT"); });

    startupTask = (async () => {
        // Connect and initialize data services after the HTTP listener starts.
        const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;
        if (!mongoUri) throw new Error("MongoDB configuration is missing");

        await connectDB();
        if (shuttingDown) return;
        logger.info("startup.mongodb_initialized");
        await Review.init();
        await ReviewMediaAsset.init();
        await AdminMediaCleanup.init();
        if (shuttingDown) return;
        await cleanupReviewMediaBatch().catch(error => {
            logger.error("reviews.media_cleanup_startup_sweep_failed", { errorName: error?.name });
        });
        if (shuttingDown) return;
        stopReviewMediaCleanupWorker = startReviewMediaCleanupWorker(60 * 1000);
        await cleanupAdminMediaBatch().catch(error => {
            logger.error("admin_media.cleanup_startup_sweep_failed", { errorName: error?.name });
        });
        if (shuttingDown) return;
        stopAdminMediaCleanupWorker = startAdminMediaCleanupWorker(60 * 1000);

        try {
            await getRedisClient();
            logger.info("startup.redis_initialized");
        } catch (redisErr) {
            logger.error("startup.redis_initialization_failed", { errorName: redisErr?.name });
        }
        if (shuttingDown) return;

        await releaseExpiredRazorpayReservations();
        await reconcilePendingRazorpayRefunds().catch(error => {
            logger.error("orders.refund_reconciliation_sweep_failed", { errorName: error?.name });
        });
        if (shuttingDown) return;
        reservationSweep = setInterval(() => {
            if (reservationSweepRunning) return;
            reservationSweepRunning = (async () => {
                try {
                    await releaseExpiredRazorpayReservations().catch(error => {
                        logger.error("orders.reservation_sweep_failed", { errorName: error?.name });
                    });
                    await reconcilePendingRazorpayRefunds().catch(error => {
                        logger.error("orders.refund_reconciliation_sweep_failed", { errorName: error?.name });
                    });
                } finally { reservationSweepRunning = undefined; }
            })();
        }, 60 * 1000);
        reservationSweep.unref();
    })();

    startupTask.catch(error => {
        logger.error("startup.mongodb_initialization_failed", {
            errorName: error?.name,
            errorCode: error?.code,
            errorCodeName: error?.codeName,
        });
        void shutdown("startup_failure", 1);
    });
};

start();
