const mongoose = require("mongoose");

const InventoryAdjustmentSchema = new mongoose.Schema({
    // The client supplies a UUID idempotency key. Using it as _id makes the
    // deduplication guarantee independent of optional secondary-index builds.
    _id: { type: String, required: true, immutable: true, match: /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i },
    productId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true, immutable: true },
    variantId: { type: mongoose.Schema.Types.ObjectId, required: true, immutable: true },
    productCode: { type: String, required: true, immutable: true },
    productTitle: { type: String, required: true, immutable: true },
    variantSku: { type: String, required: true, immutable: true },
    variantLabel: { type: String, required: true, immutable: true },
    delta: { type: Number, required: true, immutable: true, validate: Number.isSafeInteger },
    previousStock: { type: Number, required: true, immutable: true, validate: Number.isSafeInteger },
    newStock: { type: Number, required: true, immutable: true, validate: Number.isSafeInteger },
    reason: { type: String, required: true, trim: true, maxlength: 300, immutable: true },
    source: { type: String, enum: ["ADMIN", "MIGRATION"], default: "ADMIN", required: true, immutable: true },
    adminId: { type: String, default: null, index: true, immutable: true },
}, { timestamps: true, versionKey: false, strict: "throw", collection: "inventory_adjustments" });

InventoryAdjustmentSchema.index({ productId: 1, variantId: 1, createdAt: -1 }, { name: "product_variant_inventory_history" });
InventoryAdjustmentSchema.pre("validate", function () {
    if (this.delta === 0) this.invalidate("delta", "Stock adjustment must change inventory");
    if (this.previousStock < 0 || this.newStock < 0 || this.previousStock + this.delta !== this.newStock) {
        this.invalidate("newStock", "Inventory adjustment stock values are inconsistent");
    }
    if (this.source === "ADMIN" && !this.adminId) this.invalidate("adminId", "Administrator adjustments require an actor");
    if (this.source === "MIGRATION" && this.adminId) this.invalidate("adminId", "Migration baselines do not represent an administrator action");
});
for (const operation of ["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"]) {
    InventoryAdjustmentSchema.pre(operation, function () {
        throw new Error("Inventory adjustment history is append-only");
    });
}

module.exports = mongoose.model("InventoryAdjustment", InventoryAdjustmentSchema);
