const mongoose = require("mongoose");

const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const normalizeSlug = value => String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

const SubCategorySchema = new mongoose.Schema(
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
        displayOrder: { type: Number, default: 0, min: 0, validate: Number.isInteger },
        isActive: { type: Boolean, default: true }
    },
    { _id: true, id: false, strict: "throw", versionKey: false }
);

const CategorySchema = new mongoose.Schema(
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
        displayOrder: { type: Number, default: 0, min: 0, validate: Number.isInteger },
        isActive: { type: Boolean, default: true },
        bannerTitle: { type: String, default: "", trim: true, maxlength: 160 },
        bannerImage: { type: String, default: "", trim: true, maxlength: 2048 },
        iconImage: { type: String, default: "", trim: true, maxlength: 2048 },
        cataloguePdf: { type: String, default: "", trim: true, maxlength: 2048 },
        subCategories: { type: [SubCategorySchema], default: [] }
    },
    {
        timestamps: true,
        versionKey: "version",
        optimisticConcurrency: true,
        strict: "throw"
    }
);

CategorySchema.path("subCategories").validate(function validateUniqueSubCategories(subCategories) {
    const ids = new Set();
    const slugs = new Set();

    for (const subCategory of subCategories || []) {
        const id = String(subCategory._id || "");
        const slug = normalizeSlug(subCategory.slug);
        if ((id && ids.has(id)) || (slug && slugs.has(slug)) || slug === this.slug) return false;
        if (id) ids.add(id);
        if (slug) slugs.add(slug);
    }

    return true;
}, "Subcategory IDs and slugs must be unique within their category");

CategorySchema.index({ slug: 1 }, { unique: true, name: "category_slug_unique" });
CategorySchema.index({ isActive: 1, displayOrder: 1, _id: 1 }, { name: "category_public_order" });
CategorySchema.index({ "subCategories._id": 1 }, { name: "subcategory_id_lookup" });
CategorySchema.index({ "subCategories.slug": 1 }, { name: "subcategory_slug_lookup" });

module.exports = mongoose.model("Category", CategorySchema, "categories");
