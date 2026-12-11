const mongoose = require("mongoose");
const Category = require("../models/Category");
const Product = require("../models/Product");
const { canonicalTaxonomyImage, signTaxonomyImage, signCommittedTaxonomyImage } = require("../config/gcs");
const logger = require("../config/logger");
const withTaxonomyWrite = require("../services/taxonomyWrite");
const { attachAdminMedia, enqueueCategoryMediaCleanup, cleanupAdminMediaBatch } = require("../services/adminMediaLifecycle");
const { getCached, setCached } = require("../services/publicResponseCache");

async function attemptQueuedCategoryMediaCleanup() {
    try { await cleanupAdminMediaBatch(); }
    catch (error) { logger.error("category.media_cleanup_immediate_attempt_failed", { errorName: error?.name }); }
}

const withCategoryImages = async (category, sign = signTaxonomyImage) => {
    const [bannerImage, mainImage, cataloguePdf] = await Promise.all([
        sign(category.bannerImage),
        sign(category.mainImage),
        category.cataloguePdf ? sign(category.cataloguePdf) : Promise.resolve(undefined),
    ]);
    return {
        ...category,
        bannerImage,
        mainImage,
        ...(category.cataloguePdf ? { cataloguePdf } : {})
    };
};

const normalizeSlug = value => String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

const escapeRegex = value => String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const httpError = (message, status = 400, code = "BAD_REQUEST") => {
    const error = new Error(message);
    error.status = status;
    error.code = code;
    return error;
};

const toNonNegativeInteger = (value, fallback = 0) => {
    if (value === undefined || value === null || value === "") return fallback;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 0) throw httpError("displayOrder must be a non-negative integer");
    return parsed;
};

const normalizeSubCategories = (value, existing = []) => {
    if (value === undefined) return existing;
    const input = value;

    if (!Array.isArray(input)) throw httpError("subCategories must be an array");

    const existingById = new Map((existing || []).map(item => [String(item._id), item]));
    for (const entry of input) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry) || Object.keys(entry).some(key => !["_id","name","slug","displayOrder","isActive"].includes(key))) throw httpError("Invalid subCategories entry");
        if (entry._id && !mongoose.isValidObjectId(entry._id)) throw httpError("Invalid child ID");
        if (entry._id && !existingById.has(String(entry._id))) throw httpError("Subcategory ID does not belong to this category");
        if (entry.isActive !== undefined && typeof entry.isActive !== "boolean") throw httpError("isActive must be boolean");
        if (typeof entry.name !== "string" || !entry.name.trim()) throw httpError("Child name is required");
    }

    return input
        .map((entry, index) => {
            const name = String(entry.name).trim();
            const previous = existingById.get(String(entry._id));
            const subCategory = {
                name,
                slug: normalizeSlug(entry.slug || previous?.slug || name),
                displayOrder: toNonNegativeInteger(entry.displayOrder, previous?.displayOrder ?? index + 1),
                isActive: entry.isActive ?? previous?.isActive ?? true
            };
            if (entry._id && mongoose.Types.ObjectId.isValid(entry._id)) subCategory._id = entry._id;
            return subCategory;
        });
};

const categoryPayload = (input, existing = null) => {
    const allowed = ["name", "slug", "description", "displayOrder", "isActive", "bannerTitle", "bannerImage", "mainImage", "cataloguePdf", "subCategories"];
    if (existing) allowed.push("version");
    if (Object.keys(input).some(key => !allowed.includes(key))) throw httpError("Unsupported category field");
    if (input.version !== undefined) {
        if (!Number.isSafeInteger(input.version) || input.version < 0) throw httpError("Invalid category version");
        if (input.version !== (existing?.version ?? 0)) throw httpError("Category has changed. Refresh before saving.", 409, "CATEGORY_VERSION_CONFLICT");
    }
    if (input.isActive !== undefined && typeof input.isActive !== "boolean") throw httpError("isActive must be boolean");
    const name = String(input.name ?? existing?.name ?? "").trim();
    if (!name) throw httpError("Category name is required");

    return {
        name,
        slug: normalizeSlug(input.slug ?? existing?.slug ?? name),
        description: String(input.description ?? existing?.description ?? "").trim(),
        displayOrder: toNonNegativeInteger(input.displayOrder, existing?.displayOrder ?? 0),
        isActive: input.isActive === undefined ? (existing?.isActive ?? true) : Boolean(input.isActive),
        bannerTitle: String(input.bannerTitle ?? existing?.bannerTitle ?? name).trim(),
        mainImage: canonicalTaxonomyImage(String(input.mainImage ?? existing?.mainImage ?? "").trim()),
        bannerImage: canonicalTaxonomyImage(String(input.bannerImage ?? existing?.bannerImage ?? "").trim()),
        cataloguePdf: canonicalTaxonomyImage(String(input.cataloguePdf ?? existing?.cataloguePdf ?? "").trim()),
        subCategories: normalizeSubCategories(input.subCategories, existing?.subCategories || [])
    };
};

const assertCategorySlugsAvailable = async (payload, excludeId, session) => {
    const slugs = [payload.slug, ...payload.subCategories.map(item => item.slug)];
    if (new Set(slugs).size !== slugs.length) {
        throw httpError("Category and subcategory slugs must be globally unique", 409, "SLUG_CONFLICT");
    }

    const query = {
        $or: [
            { slug: { $in: slugs } },
            { "subCategories.slug": { $in: slugs } }
        ]
    };
    if (excludeId) query._id = { $ne: excludeId };

    if (await Category.exists(query).session(session)) {
        throw httpError("Category or subcategory slug already exists", 409, "SLUG_CONFLICT");
    }
};

const publicSubCategory = ({ _id, name, slug, displayOrder, isActive }) => ({
    _id, name, slug, displayOrder, isActive
});

const publicCategory = ({
    _id, name, slug, description, displayOrder, isActive, bannerTitle, bannerImage,
    mainImage, createdAt, updatedAt, version, subCategories
}) => ({
    _id, name, slug, description, displayOrder, isActive, bannerTitle, bannerImage,
    mainImage, createdAt, updatedAt, version,
    subCategories: (subCategories || [])
        .filter(item => item.isActive)
        .sort((left, right) => left.displayOrder - right.displayOrder || left.name.localeCompare(right.name))
        .map(publicSubCategory)
});

const categoryLookup = identifier => {
    const slug = normalizeSlug(identifier);
    const conditions = [{ slug }, { "subCategories.slug": slug }];
    if (mongoose.Types.ObjectId.isValid(identifier)) {
        const objectId = new mongoose.Types.ObjectId(identifier);
        conditions.unshift({ _id: objectId }, { "subCategories._id": objectId });
    }
    return { $or: conditions };
};

const categoryRootLookup = identifier => {
    const slug = normalizeSlug(identifier);
    return mongoose.Types.ObjectId.isValid(identifier)
        ? { $or: [{ _id: identifier }, { slug }] }
        : { slug };
};

const findPublicCategory = async identifier => {
    const category = await Category.findOne({ isActive: true, ...categoryLookup(identifier) }).lean();
    if (!category) return null;

    const selectedSubCategory = (category.subCategories || []).find(item => (
        String(item._id) === identifier.toLowerCase() || item.slug === normalizeSlug(identifier)
    )) || null;

    if (selectedSubCategory && !selectedSubCategory.isActive) return null;
    return { category: await withCategoryImages(publicCategory(category)), selectedSubCategory: selectedSubCategory && publicSubCategory(selectedSubCategory) };
};

const parseAdminListQuery = query => {
    const page = Number(query.page || 1);
    const limit = Number(query.limit || 100);
    const filter = {};
    if (query.status === "ACTIVE") filter.isActive = true;
    if (query.status === "INACTIVE") filter.isActive = false;
    if (query.search) {
        const search = new RegExp(escapeRegex(query.search.trim()), "i");
        filter.$or = [{ name: search }, { slug: search }];
    }
    const sort = query.sort === "name_asc" ? { name: 1, _id: 1 }
        : query.sort === "name_desc" ? { name: -1, _id: 1 }
        : query.sort === "newest" ? { createdAt: -1, _id: -1 }
        : { displayOrder: 1, name: 1, _id: 1 };
    return { page, limit, skip: (page - 1) * limit, filter, sort };
};

const attachAdminCategoryCounts = async categories => {
    if (!categories.length) return [];
    const categoryIds = categories.flatMap(category => [category._id, ...(category.subCategories || []).map(item => item._id)]);
    const countRows = await Product.collection.aggregate([
        { $match: { isDeleted: { $ne: true }, categoryId: { $in: categoryIds } } },
        { $group: { _id: "$categoryId", productsCount: { $sum: 1 } } }
    ]).toArray();
    const counts = new Map(countRows.map(row => [String(row._id), row.productsCount]));
    return categories.map(category => {
        const subCategories = (category.subCategories || []).map(item => ({
            ...item,
            productsCount: counts.get(String(item._id)) || 0
        }));
        return {
            ...category,
            productsCount: (counts.get(String(category._id)) || 0)
                + subCategories.reduce((total, item) => total + item.productsCount, 0),
            subCategories
        };
    });
};

// GET /api/categories/admin — includes inactive parents and embedded children.
const getAdminCategories = async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    try {
        const { page, limit, skip, filter, sort } = parseAdminListQuery(req.query);
        const [rows, total] = await Promise.all([
            Category.find(filter).sort(sort).skip(skip).limit(limit).lean(),
            Category.countDocuments(filter)
        ]);
        const categories = await Promise.all((await attachAdminCategoryCounts(rows)).map(row => withCategoryImages(row)));
        return res.json({ success: true, count: categories.length, total, page, limit,
            pages: Math.ceil(total / limit), categories, data: categories });
    } catch (error) { return next(error); }
};

// GET /api/categories/admin/:id — returns the complete editable hierarchy.
const getAdminCategoryById = async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    try {
        const category = await Category.findById(req.params.id).lean();
        if (!category) return res.status(404).json({ success: false, message: "Category not found" });
        const [row] = await attachAdminCategoryCounts([category]);
        const withCounts = await withCategoryImages(row);
        return res.json({ success: true, category: withCounts, data: withCounts });
    } catch (error) { return next(error); }
};

// GET /api/categories
const getAllCategories = async (req, res, next) => {
    try {
        const cached = getCached("categories:all");
        if (cached) {
            res.set("Cache-Control", "public, max-age=60, stale-while-revalidate=120");
            return res.json(cached);
        }
        const rows = await Category.find({ isActive: true })
            .sort({ displayOrder: 1, name: 1, _id: 1 })
            .lean();
        const categories = await Promise.all(rows.map(row => withCategoryImages(publicCategory(row))));
        const payload = { success: true, count: categories.length, categories, data: categories };
        setCached("categories:all", payload);
        res.set("Cache-Control", "public, max-age=60, stale-while-revalidate=120");
        return res.json(payload);
    } catch (error) {
        return next(error);
    }
};

// GET /api/categories/:id
const getCategoryById = async (req, res, next) => {
    try {
        const identifier = String(req.params.id || "").trim();
        const result = await findPublicCategory(identifier);
        if (!result) return res.status(404).json({ success: false, message: "Category not found" });

        const response = { success: true, category: result.category, data: result.category };
        if (result.selectedSubCategory) response.subCategory = result.selectedSubCategory;
        return res.json(response);
    } catch (error) {
        return next(error);
    }
};

// Existing protected admin route; customer work only relies on the public routes above.
const createCategory = async (req, res, next) => {
    try {
        const payload = categoryPayload(req.body || {});
        const created = await withTaxonomyWrite(async session => {
            await assertCategorySlugsAvailable(payload, null, session);
            await attachAdminMedia("CATEGORY", null, payload, session);
            return new Category(payload).save({ session });
        });
        const [withCount] = await attachAdminCategoryCounts([created.toObject()]);
        const category = await withCategoryImages(withCount, signCommittedTaxonomyImage);
        return res.status(201).json({ success: true, category, data: category });
    } catch (error) {
        return next(error);
    }
};

const updateCategory = async (req, res, next) => {
    try {
        const identifier = String(req.params.id || "").trim();
        let previousMedia = null;
        let queuedMediaCount = 0;
        const categoryDoc = await withTaxonomyWrite(async session => {
            const doc = await Category.findOne(categoryRootLookup(identifier)).session(session);
            if (!doc) throw httpError("Category not found", 404);
            previousMedia = doc.toObject();
            const payload = categoryPayload(req.body || {}, previousMedia);
            const retainedIds = new Set(payload.subCategories.map(item => String(item._id)));
            const removedIds = doc.subCategories.filter(item => !retainedIds.has(String(item._id))).map(item => item._id);
            if (removedIds.length && await Product.exists({ categoryId: { $in: removedIds } }).session(session)) {
                throw httpError("Referenced subcategories cannot be removed", 409, "SUBCATEGORY_IN_USE");
            }
            await assertCategorySlugsAvailable(payload, doc._id, session);
            await attachAdminMedia("CATEGORY", previousMedia, payload, session);
            queuedMediaCount = await enqueueCategoryMediaCleanup(previousMedia, payload, session);
            doc.set(payload);
            return doc.save({ session });
        });
        const savedObj = categoryDoc.toObject();
        if (queuedMediaCount) await attemptQueuedCategoryMediaCleanup();
        const [withCount] = await attachAdminCategoryCounts([savedObj]);
        const category = await withCategoryImages(withCount, signCommittedTaxonomyImage);
        return res.json({ success: true, category, data: category });
    } catch (error) {
        return next(error);
    }
};

const deleteCategory = async (req, res, next) => {
    try {
        const identifier = String(req.params.id || "").trim();
        let deletedMedia = null;
        let queuedMediaCount = 0;
        await withTaxonomyWrite(async session => {
            const category = await Category.findOne(categoryRootLookup(identifier)).session(session);
            if (!category) throw httpError("Category not found", 404);
            const categoryIds = [category._id, ...category.subCategories.map(item => item._id)];
            if (await Product.exists({ categoryId: { $in: categoryIds } }).session(session)) {
                throw httpError("Category cannot be deleted while products reference it", 409, "CATEGORY_IN_USE");
            }
            deletedMedia = category.toObject();
            queuedMediaCount = await enqueueCategoryMediaCleanup(deletedMedia, null, session);
            await category.deleteOne({ session });
        });
        if (queuedMediaCount) await attemptQueuedCategoryMediaCleanup();
        return res.json({ success: true, message: "Category deleted successfully" });
    } catch (error) {
        return next(error);
    }
};

module.exports = {
    getAllCategories,
    getCategoryById,
    getAdminCategories,
    getAdminCategoryById,
    createCategory,
    updateCategory,
    deleteCategory
};
