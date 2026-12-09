const mongoose = require("mongoose");

const ReviewSchema = new mongoose.Schema({
    productId: { type: mongoose.Schema.Types.ObjectId, ref: "Product", required: true, immutable: true },
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: "Customer", required: true, immutable: true, index: true },
    firstName: { type: String, default: "", trim: true, maxlength: 80 },
    lastName: { type: String, default: "", trim: true, maxlength: 80 },
    rating: { type: Number, required: true, min: 1, max: 5, validate: Number.isInteger, default: 5 },
    title: { type: String, required: true, trim: true, maxlength: 120 },
    comment: { type: String, required: true, trim: true, maxlength: 2000 },
    images: { type: [{ type: String, maxlength: 2048 }], default: [], validate: [(items) => items.length <= 5, "A review can contain at most 5 images"] },
    video: { type: String, default: "", maxlength: 2048 },
    isAnonymous: { type: Boolean, default: false },
    isVerifiedBuyer: { type: Boolean, default: false },
    status: { type: String, enum: ["APPROVED", "PENDING", "REJECTED"], default: "APPROVED", set: value => String(value || "APPROVED").toUpperCase(), index: true },
    isDeleted: { type: Boolean, default: false, index: true }
}, { timestamps: true, versionKey: "version", strict: "throw" });

ReviewSchema.virtual("customerName").get(function () {
    return this.isAnonymous ? "Anonymous" : ([this.firstName, this.lastName].filter(Boolean).join(" ") || "Customer");
});

ReviewSchema.index({ productId: 1, status: 1, isDeleted: 1, createdAt: -1 });
ReviewSchema.index({ productId: 1, status: 1, rating: 1 });
ReviewSchema.index({ status: 1, isDeleted: 1, createdAt: -1, _id: -1 }, { name: "review_admin_queue_sort" });
ReviewSchema.index({ customerId: 1, productId: 1 }, {
    name: "uniq_active_customer_product_review",
    unique: true,
    partialFilterExpression: { isDeleted: false }
});

module.exports = mongoose.model("Review", ReviewSchema, "reviews");
