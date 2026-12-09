const mongoose = require("mongoose");

const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const normalizeSlug = value => String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

const SubCollectionSchema = new mongoose.Schema(
    {
        name: { type: String, required: true, trim: true, maxlength: 120 },
        slug: {
            type: String,
            required: true,
            trim: true,
            lowercase: true,
            maxlength: 120,
            match: slugPattern,
            set: normalizeSlug
        },
        image: { type: String, default: null, trim: true, maxlength: 2048 },
        isActive: { type: Boolean, default: true }
    },
    { _id: true, id: false, strict: "throw", versionKey: false }
);

const CollectionSchema = new mongoose.Schema(
    {
        name: { type: String, required: true, trim: true, maxlength: 120 },
        slug: {
            type: String,
            required: true,
            trim: true,
            lowercase: true,
            maxlength: 120,
            match: slugPattern,
            set: normalizeSlug
        },
        description: { type: String, default: "", trim: true, maxlength: 5000 },
        priority: { type: Number, default: 0, min: 0, validate: Number.isInteger },
        isActive: { type: Boolean, default: true },
        showInCollections: { type: Boolean, default: true },
        bannerTitle: { type: String, default: "", trim: true, maxlength: 160 },
        bannerImage: { type: String, default: "", trim: true, maxlength: 2048 },
        stripBanner: { type: String, default: "", trim: true, maxlength: 2048 },
        headingType: { type: String, enum: ["strip_banner", "text", "both"], default: "both" },
        homepageKey: { type: String, trim: true, maxlength: 120 },
        homepageOrder: { type: Number, min: -1, validate: Number.isInteger },
        homepageProductOrder: { type: [mongoose.Schema.Types.ObjectId], default: undefined },
        subCollections: { type: [SubCollectionSchema], default: [] }
    },
    {
        timestamps: true,
        versionKey: "version",
        optimisticConcurrency: true,
        strict: "throw"
    }
);

CollectionSchema.path("subCollections").validate(function validateUniqueSubCollections(subCollections) {
    const ids = new Set();
    const slugs = new Set();

    for (const subCollection of subCollections || []) {
        const id = String(subCollection._id || "");
        const slug = normalizeSlug(subCollection.slug);
        if ((id && ids.has(id)) || (slug && slugs.has(slug)) || slug === this.slug) return false;
        if (id) ids.add(id);
        if (slug) slugs.add(slug);
    }

    return true;
}, "Subcollection IDs and slugs must be unique within their collection");

CollectionSchema.index({ slug: 1 }, { unique: true, name: "collection_slug_unique" });
CollectionSchema.index({ isActive: 1, priority: -1, _id: 1 }, { name: "collection_public_order" });
CollectionSchema.index({ "subCollections._id": 1 }, { name: "subcollection_id_lookup" });
CollectionSchema.index({ "subCollections.slug": 1 }, { name: "subcollection_slug_lookup" });

module.exports = mongoose.model("Collection", CollectionSchema, "collections");
