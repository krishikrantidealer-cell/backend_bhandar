const mongoose = require("mongoose");
const { canonicalCatalogImage } = require("../config/gcs");

const inline = ["text", "hardBreak"];
const blocks = ["paragraph", "heading", "bulletList", "orderedList", "blockquote", "codeBlock", "horizontalRule", "image"];
const children = {
    doc: blocks, paragraph: inline, heading: inline, blockquote: blocks,
    bulletList: ["listItem"], orderedList: ["listItem"], listItem: blocks, codeBlock: ["text"]
};

function safeHttps(value) {
    if (typeof value !== "string" || value.length > 2048 || !/^https:\/\/[^/]/i.test(value) || /[\s\\]/.test(value)) return false;
    try {
        const url = new URL(value);
        return url.protocol === "https:" && !url.username && !url.password;
    } catch { return false; }
}

function sanitizeContent(value) {
    const invalid = () => { throw Object.assign(new Error("Invalid Tiptap content"), { status: 400 }); };
    if (!value || value.format !== "TIPTAP_JSON" || value.version !== 1 || value.body?.type !== "doc") invalid();
    if (Buffer.byteLength(JSON.stringify(value)) > 96 * 1024) invalid();
    let nodeCount = 0;
    const renderNode = (node, depth, parent) => {
        if (++nodeCount > 2000 || depth > 12 || !node || (parent && !children[parent].includes(node.type))) invalid();
        const clean = { type: node.type };
        if (node.type === "text") {
            if (typeof node.text !== "string" || !node.text.length) invalid();
            clean.text = node.text;
            if (node.marks !== undefined) {
                if (!Array.isArray(node.marks) || node.marks.length > 6 || parent === "codeBlock") invalid();
                clean.marks = node.marks.map(mark => {
                    if (mark?.type === "link" && safeHttps(mark.attrs?.href)) return { type: "link", attrs: { href: mark.attrs.href } };
                    if (!["bold", "italic", "strike", "underline", "code"].includes(mark?.type)) invalid();
                    return { type: mark.type };
                });
            }
        }
        if (node.type === "heading") {
            const level = node.attrs?.level ?? 2;
            if (!Number.isInteger(level) || level < 1 || level > 6) invalid();
            clean.attrs = { level };
        }
        if (node.type === "orderedList") {
            const start = node.attrs?.start ?? 1;
            if (!Number.isSafeInteger(start) || start < 1 || start > 1_000_000) invalid();
            clean.attrs = { start };
        }
        if (node.type === "image") {
            const src = canonicalCatalogImage(node.attrs?.src);
            if (!safeHttps(src)) invalid();
            clean.attrs = { src, alt: typeof node.attrs.alt === "string" ? node.attrs.alt.slice(0, 240) : "" };
        }
        if (node.content !== undefined) {
            if (!Object.hasOwn(children, node.type) || !Array.isArray(node.content)) invalid();
            clean.content = node.content.map(child => renderNode(child, depth + 1, node.type));
        } else if (node.type === "doc") clean.content = [];
        return clean;
    };
    return { format: "TIPTAP_JSON", version: 1, body: renderNode(value.body, 0) };
}

const BlogSchema = new mongoose.Schema({
    slug: { type: String, required: true, trim: true, lowercase: true, unique: true, maxlength: 180, match: /^[a-z0-9]+(?:-[a-z0-9]+)*$/ },
    title: { type: String, required: true, trim: true, maxlength: 240 },
    shortTitle: { type: String, trim: true, maxlength: 160, default: "" },
    englishTitle: { type: String, trim: true, maxlength: 240, default: "" },
    summary: { type: String, required: true, trim: true, maxlength: 1200 },
    content: {
        format: { type: String, enum: ["TIPTAP_JSON"], default: "TIPTAP_JSON" },
        version: { type: Number, enum: [1], default: 1 },
        body: { type: mongoose.Schema.Types.Mixed, default: () => ({ type: "doc", content: [] }) }
    },
    category: { type: String, required: true, trim: true, maxlength: 120 },
    tags: { type: [String], default: [], validate: value => value.length <= 30 },
    featuredImage: {
        url: { type: String, trim: true, set: canonicalCatalogImage, maxlength: 2048, default: "", validate: value => value === "" || safeHttps(value) },
        altText: { type: String, trim: true, maxlength: 240, default: "" }
    },
    isFeatured: { type: Boolean, default: false, index: true },
    author: { type: String, trim: true, maxlength: 160, default: "" },
    crop: { type: String, trim: true, maxlength: 120, default: "" },
    readTime: { type: String, trim: true, maxlength: 40, default: "" },
    publishedAt: { type: Date, default: null },
    createdBy: { type: String, default: null, immutable: true },
    updatedBy: { type: String, default: null },
    publishedBy: { type: String, default: null },
    statusHistory: { type: [{ _id: false, status: { type: String, enum: ["DRAFT", "PUBLISHED", "ARCHIVED"] }, actor: String, occurredAt: Date }], default: [] },
    status: { type: String, enum: ["DRAFT", "PUBLISHED", "ARCHIVED"], default: "DRAFT", index: true },
    keyPoints: { type: [String], default: [] },
    symptoms: { type: [String], default: [] },
    deficiencyTable: { type: mongoose.Schema.Types.Mixed, default: null },
    causes: { type: [mongoose.Schema.Types.Mixed], default: [] },
    treatmentTable: { type: mongoose.Schema.Types.Mixed, default: null },
    precautions: { type: [String], default: [] },
    faqs: { type: [{ q: { type: String, maxlength: 500 }, a: { type: String, maxlength: 3000 } }], default: [] },
    recommendedProductIds: { type: [String], default: [] },
    relatedPostIds: { type: [String], default: [] },
    metaTitle: { type: String, trim: true, maxlength: 240, default: "" },
    metaDescription: { type: String, trim: true, maxlength: 320, default: "" },
}, { timestamps: true, optimisticConcurrency: true, strict: "throw", collection: "blogs" });

BlogSchema.pre("validate", function () {
    this.content = sanitizeContent(this.content);
    if (this.status === "PUBLISHED" && !this.publishedAt) this.invalidate("publishedAt", "Publication date is required");
});
BlogSchema.statics.sanitizeContent = sanitizeContent;

BlogSchema.index({ status: 1, publishedAt: -1, _id: -1 });
BlogSchema.index({ category: 1, status: 1, publishedAt: -1 });
BlogSchema.index({ tags: 1, status: 1, publishedAt: -1 });
BlogSchema.index({ isFeatured: 1, status: 1, publishedAt: -1 });

// Compatibility aliases are response-only and are not persisted.
BlogSchema.virtual("image").get(function () { return this.featuredImage?.url || ""; });
BlogSchema.virtual("featured").get(function () { return this.isFeatured; });

module.exports = mongoose.models.Blog || mongoose.model("Blog", BlogSchema);
