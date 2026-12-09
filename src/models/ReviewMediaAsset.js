const mongoose = require("mongoose");

const ReviewMediaAssetSchema = new mongoose.Schema({
    objectName: { type: String, required: true, unique: true, maxlength: 1024 },
    customerId: { type: String, required: true, maxlength: 128, index: true },
    reviewId: { type: mongoose.Schema.Types.ObjectId, ref: "Review", default: null, index: true },
    contentType: { type: String, required: true, enum: ["image/webp", "video/mp4", "video/webm", "video/quicktime"] },
    size: { type: Number, required: true, min: 1 },
    status: { type: String, required: true, enum: ["STAGED", "ATTACHING", "PROMOTING", "ATTACHED", "CLEANUP_PENDING", "CLEANED"], default: "STAGED", index: true },
    expiresAt: { type: Date, default: null, index: true },
    leaseUntil: { type: Date, default: null, index: true },
    nextAttemptAt: { type: Date, default: null, index: true },
    cleanupAttempts: { type: Number, default: 0, min: 0 },
    lastCleanupError: { type: String, default: "", maxlength: 80 },
    deleteAfter: { type: Date, default: null }
}, { timestamps: true, versionKey: false, strict: "throw" });

ReviewMediaAssetSchema.index({ status: 1, expiresAt: 1 });
ReviewMediaAssetSchema.index({ status: 1, nextAttemptAt: 1, leaseUntil: 1 });
// Match the deployed index options. Only CLEANED records receive deleteAfter,
// and the partial filter protects pending cleanup jobs from TTL deletion.
ReviewMediaAssetSchema.index({ deleteAfter: 1 }, {
    expireAfterSeconds: 0,
    partialFilterExpression: { status: "CLEANED" },
});

require("./operationalRecord")(ReviewMediaAssetSchema, "review_media_asset", "counters");
module.exports = mongoose.model("ReviewMediaAsset", ReviewMediaAssetSchema);
