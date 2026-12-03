const mongoose = require("mongoose");

const CouponSchema = new mongoose.Schema({
    // Existing coupon IDs are retained because orders reference coupon codes,
    // not IDs; new records receive normal MongoDB ObjectIds.
    _id: { type: mongoose.Schema.Types.Mixed, required: true, default: () => new mongoose.Types.ObjectId() },
    code: { type: String, required: true, uppercase: true, trim: true, minlength: 1, maxlength: 64 },
    valueType: { type: String, enum: ["PERCENTAGE", "FIXED_AMOUNT"], required: true },
    value: { type: Number, required: true, min: 0, validate: Number.isFinite },
    minimumPurchase: { type: Number, default: 0, min: 0, validate: Number.isFinite },
    status: { type: String, enum: ["ACTIVE", "INACTIVE", "EXPIRED"], default: "ACTIVE", index: true },
    startDate: { type: Date, required: true },
    endDate: { type: Date, default: null },
    timesUsed: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger }
}, {
    timestamps: true,
    autoIndex: false,
    versionKey: "version",
    optimisticConcurrency: true,
    strict: "throw"
});

CouponSchema.index({ code: 1 }, { unique: true, name: "uniq_coupon_code" });
CouponSchema.index({ code: "text" }, { name: "coupon_code_text" });
CouponSchema.index({ status: 1, startDate: 1, endDate: 1 }, { name: "coupon_availability" });

CouponSchema.pre("validate", function validateCoupon(next) {
    if (this.valueType === "PERCENTAGE" && this.value > 100) this.invalidate("value", "Percentage coupon value must be between 0 and 100");
    if (this.endDate && this.endDate < this.startDate) this.invalidate("endDate", "Coupon endDate cannot be before startDate");
    next();
});

module.exports = mongoose.model("Coupon", CouponSchema, "coupons");
