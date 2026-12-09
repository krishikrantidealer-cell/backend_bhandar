const mongoose = require("mongoose");

const normalizePlacement = value => typeof value === "string"
    ? value.trim().toUpperCase().replace(/[\s-]+/g, "_")
    : value;
const linkTypes = ["PRODUCT", "COLLECTION", "CATEGORY", "URL", "NONE"];
const uppercase = value => typeof value === "string" ? value.trim().toUpperCase() : value;
const isHttps = value => {
    if (typeof value !== "string" || !/^https:\/\/[^/]/i.test(value) || /[\s\\]/.test(value)) return false;
    try {
        const url = new URL(value);
        return url.protocol === "https:" && !url.username && !url.password;
    } catch { return false; }
};

const BannerSchema = new mongoose.Schema({
    type: { type: String, set: normalizePlacement, match: /^[A-Z0-9_]{2,40}$/, required: true },
    title: { type: String, trim: true, default: "", maxlength: 240 },
    imageUrl: { type: String, required: true, trim: true, maxlength: 4096, validate: isHttps },
    imageUrlMedium: { type: String, default: "", trim: true, maxlength: 4096, validate: value => !value || isHttps(value) },
    linkType: { type: String, enum: linkTypes, set: uppercase, default: "NONE", required: true },
    linkValue: { type: String, trim: true, default: "", maxlength: 4096 },
    // Optional click-through override; catalog linkValue remains the placement context.
    externalUrl: { type: String, trim: true, default: "", maxlength: 4096 },
    displayOrder: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger, required: true },
    isActive: { type: Boolean, default: true, required: true }
}, { timestamps: true, strict: "throw", optimisticConcurrency: true });

BannerSchema.pre("validate", function () {
    const valid = this.linkType === "NONE" ? this.linkValue === ""
        : this.linkType === "URL" ? isHttps(this.linkValue)
            : /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(this.linkValue) && this.linkValue.length <= 240;
    if (!valid) this.invalidate("linkValue", "Invalid target for banner link type");
    if (this.externalUrl && !isHttps(this.externalUrl)) {
        this.invalidate("externalUrl", "External banner URL must be a valid HTTPS URL without embedded credentials");
    }
});
BannerSchema.index({ isActive: 1, type: 1, displayOrder: 1, createdAt: 1, _id: 1 });

module.exports = mongoose.model("Banner", BannerSchema, "banners");
