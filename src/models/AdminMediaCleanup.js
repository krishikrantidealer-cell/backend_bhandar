const mongoose = require("mongoose");

const AdminMediaCleanupSchema = new mongoose.Schema({
    objectName: { type: String, required: true, unique: true, maxlength: 1024 },
    mediaType: { type: String, required: true, enum: ["CATEGORY", "COLLECTION", "BANNER", "BLOG"], index: true },
    status: { type: String, required: true, enum: ["STAGED", "PENDING", "PROCESSING", "DONE"], default: "PENDING", index: true },
    expiresAt: { type: Date, default: null, index: true },
    nextAttemptAt: { type: Date, default: Date.now, index: true },
    leaseUntil: { type: Date, default: null, index: true },
    leaseToken: { type: String, default: "", maxlength: 64 },
    cleanupAttempts: { type: Number, default: 0, min: 0 },
    lastCleanupError: { type: String, default: "", maxlength: 80 },
    completedAt: { type: Date, default: null },
    deleted: { type: Boolean },
    recheck: { type: Boolean }
}, { timestamps: true, versionKey: false, strict: "throw" });

AdminMediaCleanupSchema.index({ status: 1, nextAttemptAt: 1, leaseUntil: 1 });

require("./operationalRecord")(AdminMediaCleanupSchema, "admin_media_cleanup", "counters");
module.exports = mongoose.model("AdminMediaCleanup", AdminMediaCleanupSchema);
