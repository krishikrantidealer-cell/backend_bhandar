const mongoose = require("mongoose");
const ReviewMediaAsset = require("../models/ReviewMediaAsset");
const Review = require("../models/Review");
const { deleteFromGCS, getGcsObjectUrl } = require("../config/gcs");
const logger = require("../config/logger");

const STAGED_MEDIA_TTL_MS = 24 * 60 * 60 * 1000;
const ATTACH_LEASE_MS = 10 * 60 * 1000;
const CLEANUP_LEASE_MS = 60 * 1000;
const CLEANED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CLEANUP_BATCH = 25;

async function registerStagedMedia({ objectName, customerId, contentType, size }) {
    return ReviewMediaAsset.create({
        objectName, customerId: String(customerId), contentType, size,
        status: "STAGED", expiresAt: new Date(Date.now() + STAGED_MEDIA_TTL_MS)
    });
}

async function claimStagedMedia(objectNames, customerId) {
    if (!objectNames.length) return [];
    const now = new Date();
    try {
        return await mongoose.connection.transaction(async session => {
            const match = { objectName: { $in: objectNames }, customerId: String(customerId) };
            const update = await ReviewMediaAsset.updateMany({ ...match, status: "STAGED", expiresAt: { $gt: now } },
                { $set: { status: "ATTACHING", leaseUntil: new Date(now.getTime() + ATTACH_LEASE_MS) } }, { session });
            if (update.modifiedCount !== objectNames.length) {
                throw Object.assign(new Error("Review media is already in use or expired"), { code: "REVIEW_MEDIA_CLAIM_CONFLICT" });
            }
            return ReviewMediaAsset.find({ ...match, status: "ATTACHING" }).session(session).lean();
        });
    } catch (error) {
        if (error.code === "REVIEW_MEDIA_CLAIM_CONFLICT") return null;
        throw error;
    }
}

async function releaseStagedMedia(objectNames, customerId) {
    if (!objectNames.length) return;
    const now = new Date();
    await ReviewMediaAsset.updateMany({ objectName: { $in: objectNames }, customerId: String(customerId), status: "ATTACHING" }, {
        $set: { status: "STAGED" }, $unset: { leaseUntil: "" }
    });
    await ReviewMediaAsset.updateMany({ objectName: { $in: objectNames }, customerId: String(customerId), status: "STAGED", expiresAt: { $lte: now } }, {
        $set: { status: "CLEANUP_PENDING", nextAttemptAt: now }
    });
}

async function queueReviewMediaForCleanup(reviewId, session) {
    const review = await Review.findById(reviewId).session(session).select("images video productId customerId").lean();
    if (!review) return;
    const names = [...(review.images || []), ...(review.video ? [review.video] : [])]
        .map((url) => {
            try {
                const parsed = new URL(url);
                const marker = "/reviews/";
                const index = parsed.pathname.indexOf(marker);
                if (parsed.hostname !== "storage.googleapis.com" || index < 0) return null;
                const name = decodeURIComponent(parsed.pathname.slice(index + 1));
                return name.startsWith(`reviews/${review.productId}/${review._id}/`) ? name : null;
            } catch { return null; }
        }).filter(Boolean);
    if (!names.length) return;
    const now = new Date();
    await ReviewMediaAsset.updateMany({ objectName: { $in: names }, status: "ATTACHED" }, {
        $set: { status: "CLEANUP_PENDING", nextAttemptAt: now, leaseUntil: null }
    }, { session });
    const existing = new Set((await ReviewMediaAsset.find({ objectName: { $in: names } }).session(session).select("objectName").lean()).map((asset) => asset.objectName));
    const missing = names.filter((name) => !existing.has(name)).map((objectName) => ({
        objectName, customerId: String(review.customerId || "admin-deleted"), reviewId: review._id,
        contentType: objectName.endsWith(".mp4") ? "video/mp4" : objectName.endsWith(".webm") ? "video/webm" : objectName.endsWith(".mov") ? "video/quicktime" : "image/webp",
        size: 1, status: "CLEANUP_PENDING", nextAttemptAt: now
    }));
    if (missing.length) await ReviewMediaAsset.insertMany(missing, { session, ordered: false });
}

function cleanupQuery(now) {
    return {
        $or: [
            { status: "STAGED", expiresAt: { $lte: now } },
            { status: "CLEANUP_PENDING", $and: [
                { $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }] },
                { $or: [{ leaseUntil: null }, { leaseUntil: { $lte: now } }] }
            ] },
            { status: { $in: ["ATTACHING", "PROMOTING"] }, leaseUntil: { $lte: now } }
        ]
    };
}

async function cleanupReviewMediaBatch(limit = MAX_CLEANUP_BATCH) {
    const boundedLimit = Math.max(1, Math.min(MAX_CLEANUP_BATCH, Number(limit) || MAX_CLEANUP_BATCH));
    let processed = 0;
    for (let index = 0; index < boundedLimit; index += 1) {
        const now = new Date();
        const asset = await ReviewMediaAsset.findOneAndUpdate(cleanupQuery(now), {
            $set: { status: "CLEANUP_PENDING", leaseUntil: new Date(now.getTime() + CLEANUP_LEASE_MS) }
        }, { new: true, sort: { expiresAt: 1, nextAttemptAt: 1, createdAt: 1 } });
        if (!asset) break;
        processed += 1;
        try {
            if (asset.reviewId && await Review.exists({ _id: asset.reviewId, isDeleted: false, $or: [
                { images: getGcsObjectUrl(asset.objectName) }, { video: getGcsObjectUrl(asset.objectName) }
            ] })) {
                await ReviewMediaAsset.updateOne({ _id: asset._id, status: "CLEANUP_PENDING" }, {
                    $set: { status: "ATTACHED" },
                    $unset: { expiresAt: "", leaseUntil: "", nextAttemptAt: "" }
                });
                continue;
            }
            await deleteFromGCS(asset.objectName);
            await ReviewMediaAsset.updateOne({ _id: asset._id, status: "CLEANUP_PENDING" }, {
                $set: { status: "CLEANED", deleteAfter: new Date(Date.now() + CLEANED_RETENTION_MS), lastCleanupError: "" },
                $unset: { nextAttemptAt: "", expiresAt: "", leaseUntil: "" }
            });
        } catch (error) {
            const attempts = asset.cleanupAttempts + 1;
            const backoffMs = Math.min(60 * 60 * 1000, 1000 * 2 ** Math.min(attempts, 12));
            await ReviewMediaAsset.updateOne({ _id: asset._id, status: "CLEANUP_PENDING" }, {
                $set: {
                    status: "CLEANUP_PENDING", leaseUntil: null, cleanupAttempts: attempts,
                    nextAttemptAt: new Date(Date.now() + backoffMs), lastCleanupError: String(error?.code || error?.name || "GCS_ERROR").slice(0, 80)
                }
            });
            logger.error("reviews.media_cleanup_retry_scheduled", { assetId: String(asset._id), errorName: error?.name, attempt: attempts });
        }
    }
    return processed;
}

function startReviewMediaCleanupWorker(intervalMs = 60 * 1000) {
    let runningTask;
    const timer = setInterval(async () => {
        if (runningTask || mongoose.connection.readyState !== 1) return;
        runningTask = cleanupReviewMediaBatch()
            .catch(error => logger.error("reviews.media_cleanup_worker_failed", { errorName: error?.name }))
            .finally(() => { runningTask = undefined; });
    }, intervalMs);
    timer.unref();
    return async () => {
        clearInterval(timer);
        await runningTask;
    };
}

module.exports = {
    STAGED_MEDIA_TTL_MS, registerStagedMedia, claimStagedMedia, releaseStagedMedia,
    queueReviewMediaForCleanup, cleanupReviewMediaBatch, startReviewMediaCleanupWorker
};
