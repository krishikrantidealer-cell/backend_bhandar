const mongoose = require("mongoose");

const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const link = {
    type: String, maxlength: 2048, validate(value) {
        if (!value) return true;
        if (/^\/(?!\/)[^\\\s]*$/.test(value)) return true;
        try {
            const url = new URL(value);
            return url.protocol === "https:" && !url.username && !url.password;
        } catch { return false; }
    }
};
const text = maxlength => ({ type: String, trim: true, maxlength });
const embedded = { _id: false, strict: "throw" };
const media = new mongoose.Schema({ url: link, alt: text(240) }, embedded);
const menuLink = new mongoose.Schema({ label: { ...text(120), required: true }, href: { ...link, required: true } }, embedded);
const section = new mongoose.Schema({
    key: { ...text(80), required: true, match: slug },
    type: { type: String, required: true, enum: ["hero", "banner", "products", "categories", "collections", "blogs", "text", "benefits"] },
    title: text(160),
    description: text(2000),
    desktopImage: media,
    mobileImage: media,
    action: menuLink,
    references: { type: [String], validate: entries => entries.length <= 50 && entries.every(value => value.length <= 200 && slug.test(value)) },
}, embedded);
const page = new mongoose.Schema({
    slug: { ...text(120), required: true, match: slug },
    title: { ...text(160), required: true },
    description: text(320),
    body: text(20000),
    image: media,
}, embedded);
const color = { type: String, match: /^#[0-9a-fA-F]{6}$/ };
const emailField = {
    type: String,
    trim: true,
    lowercase: true,
    maxlength: 254,
    match: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
};
const phoneField = {
    type: String,
    trim: true,
    maxlength: 20,
    match: /^\+?[0-9]{10,15}$/,
};
const httpsUrl = {
    type: String,
    trim: true,
    maxlength: 2048,
    validate(value) {
        if (!value) return true;
        try {
            const url = new URL(value);
            return url.protocol === "https:" && !url.username && !url.password;
        } catch {
            return false;
        }
    },
};
const supportPhone = new mongoose.Schema({
    label: { ...text(80), required: true },
    number: { ...phoneField, required: true },
}, embedded);
const supportAndPolicies = new mongoose.Schema({
    contactEmails: {
        type: [emailField],
        default: [],
        validate: entries => entries.length <= 5 && entries.every(Boolean),
    },
    phoneNumbers: {
        type: [supportPhone],
        default: [],
        validate: entries => entries.length <= 5 && entries.every(Boolean),
    },
    whatsappNumber: { ...phoneField, default: "" },
    whatsappLink: { ...httpsUrl, default: "" },
    cancellationPolicy: new mongoose.Schema({
        summary: text(500),
        instructions: text(4000),
        gatewayFeeNote: text(1000),
        responseWindow: text(160),
    }, embedded),
    returnAndExchangePolicy: new mongoose.Schema({
        summary: text(500),
        instructions: text(4000),
        exclusionsNote: text(1000),
        conditionRequirements: text(1000),
        hubInspectionNote: text(1000),
        notAsShownWindowHours: { type: Number, min: 1, max: 720, validate: Number.isInteger },
        damagedDefectiveWindowHours: { type: Number, min: 1, max: 720, validate: Number.isInteger },
        generalClaimWindowDays: { type: Number, min: 1, max: 90, validate: Number.isInteger },
    }, embedded),
    refundPolicy: new mongoose.Schema({
        summary: text(500),
        instructions: text(4000),
        manualTransferNote: text(1000),
        kycNote: text(1000),
    }, embedded),
    paymentPolicy: new mongoose.Schema({
        codExplanation: text(1000),
        partialPaymentExplanation: text(1000),
        prepaidExplanation: text(1000),
    }, embedded),
}, embedded);
const schema = new mongoose.Schema({
    status: { type: String, enum: ["DRAFT", "PUBLISHED", "ARCHIVED"], default: "DRAFT" },
    publishedAt: Date,
    endsAt: { type: Date, default: null },
    branding: {
        name: text(120), logo: media, favicon: media, announcement: text(240),
        theme: { primary: color, accent: color, background: color, foreground: color },
    },
    navigation: { type: [menuLink], validate: entries => entries.length <= 30 && entries.every(Boolean) },
    footerLinks: { type: [menuLink], validate: entries => entries.length <= 40 && entries.every(Boolean) },
    sections: { type: [section], validate: entries => entries.length <= 30 && entries.every(Boolean) && new Set(entries.map(entry => entry.key)).size === entries.length },
    pages: { type: [page], validate: entries => entries.length <= 20 && entries.every(Boolean) && new Set(entries.map(entry => entry.slug)).size === entries.length },
    supportAndPolicies: { type: supportAndPolicies, default: undefined },
}, { timestamps: true, strict: "throw", optimisticConcurrency: true, versionKey: "version" });

schema.index({ status: 1, publishedAt: -1, _id: -1 });
schema.pre("validate", function () {
    if (this.status === "PUBLISHED" && !this.publishedAt) this.invalidate("publishedAt", "Publication date is required");
    if (this.endsAt && (!this.publishedAt || this.endsAt <= this.publishedAt)) this.invalidate("endsAt", "End time must follow publication");
});

schema.statics.findCurrent = function (now = new Date()) {
    return this.findOne({
        status: "PUBLISHED",
        publishedAt: { $lte: now },
        $or: [{ endsAt: null }, { endsAt: { $gt: now } }],
    }).sort({ publishedAt: -1, _id: -1 });
};

require("./operationalRecord")(schema, "storefront_revision");
module.exports = mongoose.model("StorefrontRevision", schema);
