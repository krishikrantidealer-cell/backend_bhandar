const mongoose = require("mongoose");

// Shared by catalogue writes and migration reconciliation.
function validatePaymentConfiguration(variant) {
    if (!["ONLINE", "COD", "BOTH"].includes(variant.paymentMethod)) return "Invalid paymentMethod";
    const minimum = variant.minimumPartialPaymentPercentage;
    if (!Number.isFinite(minimum) || minimum < 10 || minimum > 99) return "Partial payment minimum must be between 10 and 99";
    if (variant.paymentMethod === "COD" && (variant.isPrepaidAllowed || variant.isPartialPaymentAllowed)) {
        return "COD variants must disable prepaid and partial payment";
    }
    if (variant.paymentMethod === "ONLINE" && !variant.isPrepaidAllowed && !variant.isPartialPaymentAllowed) {
        return "ONLINE variants must permit at least one online payment mode";
    }
    return null;
}

const VariantSchema = new mongoose.Schema(
    {
        sku: { type: String, required: true, trim: true },
        label: { type: String, required: true, trim: true },
        displayOrder: { type: Number, min: 0, default: 0, validate: Number.isSafeInteger },
        isDefault: { type: Boolean, default: false },
        packSize: { type: Number, min: 0, required: true },
        packSizeUnit: { type: String, required: true, trim: true },
        packQuantity: { type: Number, min: 1, default: 1, validate: Number.isSafeInteger },
        productWeight: { type: Number, min: 0, required: true },
        productWeightUnit: { type: String, enum: ["g"], default: "g" },
        dimensions: { type: new mongoose.Schema({
            length: { type: Number, min: 0, required: true },
            width: { type: Number, min: 0, required: true },
            height: { type: Number, min: 0, required: true },
            unit: { type: String, enum: ["cm"], default: "cm" }
        }, { _id: false, strict: "throw" }) },
        displayRate: { type: Number, min: 0, required: true },
        costPrice: { type: Number, min: 0, default: null, validate: value => value == null || Number.isFinite(value) },
        printedMrp: { type: Number, min: 0, required: true },
        gstPercentage: { type: Number, min: 0, max: 100, default: 0 },
        discountOnMrpRs: { type: Number, min: 0, default: 0 },
        discountPercentage: { type: Number, min: 0, max: 100, default: 0 },
        stock: { type: Number, min: 0, required: true, validate: Number.isSafeInteger },
        paymentMethod: { type: String, enum: ["ONLINE", "COD", "BOTH"], default: "BOTH" },
        isPrepaidAllowed: { type: Boolean, default: true },
        isPartialPaymentAllowed: { type: Boolean, default: true },
        minimumPartialPaymentPercentage: { type: Number, min: 10, max: 99, default: 10 },
        codCharge: { type: Number, min: 0, default: 0 },
        freeShipping: { type: Boolean, default: false },
        shippingChargeOverride: { type: Number, min: 0, default: null },
        codChargeOverride: { type: Number, min: 0, default: null },
        pricePerBaseUnit: { type: Number, min: 0, required: true },
        isActive: { type: Boolean, default: true }
    },
    { strict: "throw" }
);

VariantSchema.pre("validate", function () {
    if (this.productWeightUnit === "kg" && Number.isFinite(this.productWeight)) {
        this.productWeight = Number((this.productWeight * 1000).toPrecision(15));
        this.productWeightUnit = "g";
    }
    const error = validatePaymentConfiguration(this);
    if (error) this.invalidate("paymentMethod", error);
    if (this.displayRate > this.printedMrp) this.invalidate("displayRate", "displayRate cannot exceed printedMrp");
    const mrpPaise = Number.isFinite(this.printedMrp) ? Math.round(this.printedMrp * 100) : 0;
    const ratePaise = Number.isFinite(this.displayRate) ? Math.round(this.displayRate * 100) : 0;
    if (Number.isFinite(this.displayRate) && Number.isFinite(this.printedMrp)) {
        const savingsPaise = Math.max(0, mrpPaise - ratePaise);
        this.discountOnMrpRs = savingsPaise / 100;
        this.discountPercentage = mrpPaise > 0
            ? Math.max(0, Math.min(100, Math.floor((savingsPaise * 100) / mrpPaise)))
            : 0;
    }
    if (this.isDefault && !this.isActive) this.invalidate("isDefault", "Default variant must be active");
    for (const field of ["length", "width", "height"]) {
        if (this.dimensions && !Number.isFinite(this.dimensions[field])) this.invalidate(`dimensions.${field}`, "Must be a finite number");
    }
    for (const field of ["packSize", "productWeight", "displayRate", "printedMrp", "gstPercentage", "discountOnMrpRs", "discountPercentage", "codCharge", "pricePerBaseUnit"]) {
        if (!Number.isFinite(this[field])) this.invalidate(field, "Must be a finite number");
    }
});

const ProductSchema = new mongoose.Schema(
    {
        hsnCode: { type: String, default: "", trim: true },
        slug: { type: String, required: true, trim: true, lowercase: true, match: /^[a-z0-9]+(?:-[a-z0-9]+)*$/ },
        title: { type: String, required: true, trim: true },
        description: { type: String, default: "" },
        brandName: { type: String, default: "", trim: true },
        technicalName: { type: String, default: "", trim: true, maxlength: 200 },
        tags: [{ type: String, trim: true, maxlength: 256 }],
        status: { type: String, enum: ["ACTIVE", "INACTIVE", "DRAFT"], default: "DRAFT" },
        categoryId: { type: mongoose.Schema.Types.ObjectId, ref: "Category", required: true },
        assignedCollections: [{ type: mongoose.Schema.Types.ObjectId }],
        variants: [VariantSchema],
        productImages: [
            {
                originalObjectName: { type: String, required: true, trim: true },
                midObjectName: { type: String, default: "", trim: true },
                lowObjectName: { type: String, default: "", trim: true },
                displayOrder: { type: Number, min: 0, default: 0, validate: Number.isSafeInteger },
                altText: { type: String, default: "product image", trim: true }
            }
        ],
        isFeatured: { type: Boolean, default: false },
        averageRating: { type: Number, min: 0, max: 5, default: 0 },
        totalReviews: { type: Number, min: 0, default: 0, validate: Number.isSafeInteger },
        isDeleted: { type: Boolean, default: false },
        deletedAt: { type: Date, default: null }
    },
    { timestamps: true, strict: "throw", versionKey: "version", optimisticConcurrency: true }
);

// Text index for search
ProductSchema.index({ title: "text", brandName: "text", technicalName: "text", description: "text" });

// Compound & Performance Indexes
ProductSchema.index({ slug: 1 }, { unique: true, name: "product_slug_unique" });
ProductSchema.index({ "variants.sku": 1 }, { unique: true, name: "variant_sku_unique" });
ProductSchema.index({ status: 1, isDeleted: 1, createdAt: -1 });
ProductSchema.index({ categoryId: 1, status: 1, isDeleted: 1 });
ProductSchema.index({ assignedCollections: 1, status: 1, isDeleted: 1 });
ProductSchema.index({ isFeatured: -1, createdAt: -1, _id: -1 }, { name: "featured_catalog_sort" });
ProductSchema.pre("validate", function () {
    const activeVariants = this.variants.filter(variant => variant.isActive);
    const requiresDefault = this.status === "ACTIVE" || activeVariants.length > 0;
    if (requiresDefault && activeVariants.filter(variant => variant.isDefault).length !== 1) {
        this.invalidate("variants", "Exactly one active default variant is required");
    }
    if (new Set(this.variants.map(v => v.sku)).size !== this.variants.length) this.invalidate("variants", "Variant SKUs must be unique within a product");
    if (new Set(this.variants.map(v => String(v._id))).size !== this.variants.length) this.invalidate("variants", "Variant IDs must be unique within a product");
    if (this.isDeleted !== Boolean(this.deletedAt)) this.invalidate("deletedAt", "Soft deletion fields must agree");
    if (new Set(this.assignedCollections.map(String)).size !== this.assignedCollections.length) this.invalidate("assignedCollections", "Collection references must be unique");
    this.productImages.sort((a, b) => a.displayOrder - b.displayOrder);
    this.variants.sort((a, b) => a.displayOrder - b.displayOrder);
});

module.exports = mongoose.model("Product", ProductSchema, "products");
module.exports.validatePaymentConfiguration = validatePaymentConfiguration;
module.exports.validatePaymentEligibility = function (variants, paymentType, percentage) {
    if (!variants.length) return "Cannot pay for an empty cart";
    for (const variant of variants) {
        if (!variant.isActive) return "Inactive variant cannot be purchased";
        const configurationError = validatePaymentConfiguration(variant);
        if (configurationError) return configurationError;
        if (paymentType === "COD" && !["COD", "BOTH"].includes(variant.paymentMethod)) return "A selected variant does not permit COD";
        if (["PREPAID", "PARTIAL"].includes(paymentType)) {
            if (!["ONLINE", "BOTH"].includes(variant.paymentMethod)) return "A selected variant does not permit online payment";
            if (paymentType === "PREPAID" && !variant.isPrepaidAllowed) return "Prepaid payment is disabled";
            if (paymentType === "PARTIAL" && !variant.isPartialPaymentAllowed) return "Partial payment is disabled";
        }
    }
    if (!["COD", "PREPAID", "PARTIAL"].includes(paymentType)) return "Invalid payment type";
    if (paymentType === "PARTIAL") {
        const minimum = Math.max(10, ...variants.map(v => v.minimumPartialPaymentPercentage));
        if (!Number.isFinite(percentage) || percentage < minimum || percentage > 99) return `Advance percentage must be between ${minimum} and 99`;
    }
    return null;
};
module.exports.refreshRatingSummary = async function (productId, session) {
    const rows = await mongoose.connection.collection("reviews").aggregate([
        { $match: { productId, status: "APPROVED", isDeleted: false } },
        { $group: { _id: null, averageRating: { $avg: "$rating" }, totalReviews: { $sum: 1 } } }
    ], { session }).toArray();
    const summary = rows[0] || { averageRating: 0, totalReviews: 0 };
    await this.updateOne({ _id: productId }, { $set: {
        averageRating: Math.round(summary.averageRating * 100) / 100, totalReviews: summary.totalReviews
    }, $inc: { version: 1 } }, { session });
};
