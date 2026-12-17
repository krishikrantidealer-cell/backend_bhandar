const mongoose = require("mongoose");
const Collection = require("../models/Collection");
const Product = require("../models/Product");
const { canonicalTaxonomyImage, signTaxonomyImage, signCommittedTaxonomyImage } = require("../config/gcs");
const { attachAdminMedia, enqueueReplacedMedia } = require("../services/adminMediaLifecycle");
const { getCached, setCached } = require("../services/publicResponseCache");
const withTaxonomyWrite = require("../services/taxonomyWrite");

const withCollectionImages = async (collection, sign = signTaxonomyImage) => {
    const [bannerImage, stripBanner, subCollections] = await Promise.all([
        sign(collection.bannerImage),
        sign(collection.stripBanner),
        Promise.all((collection.subCollections || []).map(async child => ({
            ...child,
            image: await sign(child.image)
        }))),
    ]);
    return { ...collection, bannerImage, stripBanner, subCollections };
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
    if (!Number.isInteger(parsed) || parsed < 0) throw httpError("priority must be a non-negative integer");
    return parsed;
};

const normalizeSubCollections = (value, existing = []) => {
    if (value === undefined) return existing;
    const input = value;

    if (!Array.isArray(input)) throw httpError("subCollections must be an array");

    const existingById = new Map((existing || []).map(item => [String(item._id), item]));
    for (const entry of input) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry) || Object.keys(entry).some(key => !["_id","name","slug","image","isActive"].includes(key))) throw httpError("Invalid subCollections entry");
        if (entry._id && !mongoose.isValidObjectId(entry._id)) throw httpError("Invalid child ID");
        if (entry._id && !existingById.has(String(entry._id))) throw httpError("Subcollection ID does not belong to this collection");
        if (entry.isActive !== undefined && typeof entry.isActive !== "boolean") throw httpError("isActive must be boolean");
        if (entry.image != null && typeof entry.image !== "string") throw httpError("Invalid subcollection image");
        if (typeof entry.name !== "string" || !entry.name.trim()) throw httpError("Child name is required");
    }

    return input
        .map(entry => {
            const name = String(entry.name).trim();
            const previous = existingById.get(String(entry._id));
            const image = entry.image === undefined ? previous?.image : entry.image;
            const subCollection = {
                name,
                slug: normalizeSlug(entry.slug || previous?.slug || name),
                image: image ? canonicalTaxonomyImage(image.trim()) : null,
                isActive: entry.isActive ?? previous?.isActive ?? true
            };
            if (entry._id && mongoose.Types.ObjectId.isValid(entry._id)) subCollection._id = entry._id;
            return subCollection;
        });
};

const collectionPayload = (input, existing = null) => {
    const allowed = ["name", "slug", "description", "priority", "isActive", "showInCollections", "showOnHome", "homeOrder", "bannerTitle", "bannerImage", "stripBanner", "headingType", "subCollections"];
    if (existing) allowed.push("version");
    if (Object.keys(input).some(key => !allowed.includes(key))) throw httpError("Unsupported collection field");
    if (input.version !== undefined) {
        if (!Number.isSafeInteger(input.version) || input.version < 0) throw httpError("Invalid collection version");
        if (input.version !== (existing?.version ?? 0)) throw httpError("Collection has changed. Refresh before saving.", 409, "COLLECTION_VERSION_CONFLICT");
    }
    if (input.isActive !== undefined && typeof input.isActive !== "boolean") throw httpError("isActive must be boolean");
    if (input.showInCollections !== undefined && typeof input.showInCollections !== "boolean") throw httpError("showInCollections must be boolean");
    if (input.showOnHome !== undefined && typeof input.showOnHome !== "boolean") throw httpError("showOnHome must be boolean");
    if (input.headingType !== undefined && !["strip_banner", "text", "both"].includes(input.headingType)) throw httpError("headingType is invalid");
    const name = String(input.name ?? existing?.name ?? "").trim();
    if (!name) throw httpError("Collection name is required");

    return {
        name,
        slug: normalizeSlug(input.slug ?? existing?.slug ?? name),
        description: String(input.description ?? existing?.description ?? "").trim(),
        priority: toNonNegativeInteger(input.priority, existing?.priority ?? 0),
        isActive: input.isActive === undefined ? (existing?.isActive ?? true) : Boolean(input.isActive),
        showInCollections: input.showInCollections === undefined ? (existing?.showInCollections ?? true) : input.showInCollections,
        showOnHome: input.showOnHome ?? existing?.showOnHome ?? false,
        homeOrder: toNonNegativeInteger(input.homeOrder, existing?.homeOrder ?? 0),
        bannerTitle: String(input.bannerTitle ?? existing?.bannerTitle ?? name).trim(),
        bannerImage: canonicalTaxonomyImage(String(input.bannerImage ?? existing?.bannerImage ?? "").trim()),
        stripBanner: canonicalTaxonomyImage(String(input.stripBanner ?? existing?.stripBanner ?? "").trim()),
        headingType: input.headingType ?? existing?.headingType ?? "both",
        subCollections: normalizeSubCollections(input.subCollections, existing?.subCollections || [])
    };
};

const assertCollectionSlugsAvailable = async (payload, excludeId, session) => {
    const slugs = [payload.slug, ...payload.subCollections.map(item => item.slug)];
    if (new Set(slugs).size !== slugs.length) {
        throw httpError("Collection and subcollection slugs must be globally unique", 409, "SLUG_CONFLICT");
    }

    const query = {
        $or: [
            { slug: { $in: slugs } },
            { "subCollections.slug": { $in: slugs } }
        ]
    };
    if (excludeId) query._id = { $ne: excludeId };

    if (await Collection.exists(query).session(session)) {
        throw httpError("Collection or subcollection slug already exists", 409, "SLUG_CONFLICT");
    }
};

const collectionLookup = identifier => {
    const slug = normalizeSlug(identifier);
    const conditions = [{ slug }, { "subCollections.slug": slug }];
    if (mongoose.Types.ObjectId.isValid(identifier)) {
        const objectId = new mongoose.Types.ObjectId(identifier);
        conditions.unshift({ _id: objectId }, { "subCollections._id": objectId });
    }
    return { $or: conditions };
};

const collectionRootLookup = identifier => {
    const slug = normalizeSlug(identifier);
    return mongoose.Types.ObjectId.isValid(identifier)
        ? { $or: [{ _id: identifier }, { slug }] }
        : { slug };
};

const activeCollection = ({
    _id, name, slug, description, priority, isActive, showInCollections, bannerTitle, bannerImage, stripBanner, headingType,
    createdAt, updatedAt, version, subCollections
}) => ({
    _id, name, slug, description, priority, isActive, showInCollections: showInCollections !== false, bannerTitle, bannerImage, stripBanner, headingType,
    createdAt, updatedAt, version,
    subCollections: (subCollections || []).filter(item => item.isActive)
        .map(({ _id, name, slug, image, isActive }) => ({ _id, name, slug, image, isActive }))
});

const assignedCollectionFilter = (entity, { includeLegacyFallbacks = false } = {}) => {
    const ids = [entity._id, ...(entity.subCollections || []).filter(item => item.isActive).map(item => item._id)];
    return { status: "ACTIVE", isDeleted: false, variants: { $elemMatch: { isActive: true } }, assignedCollections: { $in: ids } };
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
        : query.sort === "oldest" ? { createdAt: 1, _id: 1 }
        : { priority: -1, name: 1, _id: 1 };
    return { page, limit, skip: (page - 1) * limit, filter, sort };
};

const attachAdminProductCounts = async collections => {
    if (!collections.length) return [];
    const ids = collections.flatMap(collection => [collection._id, ...(collection.subCollections || []).map(item => item._id)]);
    const groups = collections.map(collection => ({
        parentId: collection._id,
        memberIds: [collection._id, ...(collection.subCollections || []).map(item => item._id)]
    }));
    const [countRows, parentRows] = await Promise.all([Product.collection.aggregate([
        { $match: { isDeleted: { $ne: true }, assignedCollections: { $in: ids } } },
        { $unwind: "$assignedCollections" },
        { $match: { assignedCollections: { $in: ids } } },
        { $group: { _id: "$assignedCollections", productsCount: { $sum: 1 } } }
    ]).toArray(), Product.collection.aggregate([
        { $match: { isDeleted: { $ne: true }, assignedCollections: { $in: ids } } },
        { $project: { matchedParents: {
            $map: {
                input: { $filter: {
                    input: { $literal: groups },
                    as: "group",
                    cond: { $gt: [{ $size: { $setIntersection: ["$assignedCollections", "$$group.memberIds"] } }, 0] }
                } },
                as: "group",
                in: "$$group.parentId"
            }
        } } },
        { $unwind: "$matchedParents" },
        { $group: { _id: "$matchedParents", productsCount: { $sum: 1 } } }
    ]).toArray()]);
    const counts = new Map(countRows.map(row => [String(row._id), row.productsCount]));
    const parentCounts = new Map(parentRows.map(row => [String(row._id), row.productsCount]));
    return collections.map(collection => {
        const subCollections = (collection.subCollections || []).map(item => ({
            ...item,
            productsCount: counts.get(String(item._id)) || 0,
            count: `${counts.get(String(item._id)) || 0} ${(counts.get(String(item._id)) || 0) === 1 ? "Product" : "Products"}`
        }));
        const productsCount = parentCounts.get(String(collection._id)) || 0;
        return {
            ...collection,
            showInCollections: collection.showInCollections !== false,
            productsCount,
            count: `${productsCount} ${productsCount === 1 ? "Product" : "Products"}`,
            subCollections
        };
    });
};

// GET /api/collections/admin — includes inactive parents and embedded children.
const getAdminCollections = async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    try {
        const { page, limit, skip, filter, sort } = parseAdminListQuery(req.query);
        const [rows, total] = await Promise.all([
            Collection.find(filter).sort(sort).skip(skip).limit(limit).lean(),
            Collection.countDocuments(filter)
        ]);
        const collections = await Promise.all((await attachAdminProductCounts(rows)).map(row => withCollectionImages(row)));
        return res.json({ success: true, count: collections.length, total, page, limit,
            pages: Math.ceil(total / limit), collections, data: collections });
    } catch (error) { return next(error); }
};

// GET /api/collections/admin/:id — returns the complete editable hierarchy.
const getAdminCollectionById = async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    try {
        const collection = await Collection.findById(req.params.id).lean();
        if (!collection) return res.status(404).json({ success: false, message: "Collection not found" });
        const [row] = await attachAdminProductCounts([collection]);
        const withCounts = await withCollectionImages(row);
        return res.json({ success: true, collection: withCounts, data: withCounts });
    } catch (error) { return next(error); }
};

const productCount = (entity, includeLegacyFallbacks = false) => Product.collection.countDocuments(
    assignedCollectionFilter(entity, { includeLegacyFallbacks })
);

const attachProductCounts = async collection => {
    const subCollections = collection.subCollections || [];
    const [rootCount, subCounts] = await Promise.all([
        productCount(collection, true),
        Promise.all(subCollections.map(subCollection => productCount(subCollection)))
    ]);

    return {
        ...collection,
        productsCount: rootCount,
        count: `${rootCount} ${rootCount === 1 ? "Product" : "Products"}`,
        subCollections: subCollections.map((subCollection, index) => ({
            ...subCollection,
            productsCount: subCounts[index],
            count: `${subCounts[index]} ${subCounts[index] === 1 ? "Product" : "Products"}`
        }))
    };
};

// GET /api/collections
const getCollections = async (req, res, next) => {
    try {
        const cached = getCached("collections:all");
        if (cached) {
            res.set("Cache-Control", "public, max-age=60, stale-while-revalidate=120");
            return res.json(cached);
        }
        const rows = await Collection.find({ isActive: true, showInCollections: { $ne: false } })
            .sort({ priority: -1, name: 1, _id: 1 })
            .lean();
        const collections = await Promise.all(rows.map(async row => withCollectionImages(await attachProductCounts(activeCollection(row)))));
        const payload = { success: true, count: collections.length, collections, data: collections };
        setCached("collections:all", payload);
        res.set("Cache-Control", "public, max-age=60, stale-while-revalidate=120");
        return res.json(payload);
    } catch (error) {
        return next(error);
    }
};

const getHomeCollections = async (_req, res, next) => {
    try {
        const rows = await Collection.find({ isActive: true, showOnHome: true })
            .select("name slug description homeOrder showInCollections subCollections")
            .sort({ homeOrder: 1, name: 1, _id: 1 }).limit(40).lean();
        return res.json({ success: true, collections: rows, data: rows });
    } catch (error) { return next(error); }
};

// GET /api/collections/:slug
const getCollectionBySlug = async (req, res, next) => {
    try {
        const identifier = String(req.params.slug || "").trim();
        const row = await Collection.findOne({ isActive: true, ...collectionLookup(identifier) }).lean();
        if (!row) return res.status(404).json({ success: false, message: "Collection not found" });

        const selectedSubCollection = (row.subCollections || []).find(item => (
            String(item._id) === identifier.toLowerCase() || item.slug === normalizeSlug(identifier)
        )) || null;
        if (selectedSubCollection && !selectedSubCollection.isActive) {
            return res.status(404).json({ success: false, message: "Collection not found" });
        }

        const collection = await withCollectionImages(await attachProductCounts(activeCollection(row)));
        const response = { success: true, collection, data: collection };
        if (selectedSubCollection) {
            response.subCollection = collection.subCollections.find(item => String(item._id) === String(selectedSubCollection._id));
        }
        return res.json(response);
    } catch (error) {
        return next(error);
    }
};

// Existing protected admin route; customer work only relies on the public routes above.
const createCollection = async (req, res, next) => {
    try {
        const payload = collectionPayload(req.body || {});
        const created = await withTaxonomyWrite(async session => {
            await assertCollectionSlugsAvailable(payload, null, session);
            await attachAdminMedia("COLLECTION", null, payload, session);
            return new Collection(payload).save({ session });
        });
        const [withCount] = await attachAdminProductCounts([created.toObject()]);
        const collection = await withCollectionImages(withCount, signCommittedTaxonomyImage);
        return res.status(201).json({ success: true, collection, data: collection });
    } catch (error) {
        return next(error);
    }
};

const updateCollection = async (req, res, next) => {
    try {
        const identifier = String(req.params.id || "").trim();
        const collectionDoc = await withTaxonomyWrite(async session => {
            const doc = await Collection.findOne(collectionRootLookup(identifier)).session(session);
            if (!doc) throw httpError("Collection not found", 404);
            const previousMedia = doc.toObject();
            const payload = collectionPayload(req.body || {}, previousMedia);
            const retainedIds = new Set(payload.subCollections.map(item => String(item._id)));
            const removedIds = doc.subCollections.filter(item => !retainedIds.has(String(item._id))).map(item => item._id);
            if (removedIds.length && await Product.exists({ assignedCollections: { $in: removedIds } }).session(session)) {
                throw httpError("Referenced subcollections cannot be removed", 409, "SUBCOLLECTION_IN_USE");
            }
            await assertCollectionSlugsAvailable(payload, doc._id, session);
            await attachAdminMedia("COLLECTION", previousMedia, payload, session);
            await enqueueReplacedMedia("COLLECTION", previousMedia, payload, session);
            doc.set(payload);
            return doc.save({ session });
        });
        const savedObj = collectionDoc.toObject();
        const [withCount] = await attachAdminProductCounts([savedObj]);
        const collection = await withCollectionImages(withCount, signCommittedTaxonomyImage);
        return res.json({ success: true, collection, data: collection });
    } catch (error) {
        return next(error);
    }
};

const deleteCollection = async (req, res, next) => {
    try {
        const identifier = String(req.params.id || "").trim();
        await withTaxonomyWrite(async session => {
            const collection = await Collection.findOne(collectionRootLookup(identifier)).session(session);
            if (!collection) throw httpError("Collection not found", 404);
            const referenced = await Product.exists({ assignedCollections: {
                $in: [collection._id, ...collection.subCollections.map(item => item._id)]
            } }).session(session);
            if (referenced) {
                throw httpError("Collection cannot be deleted while products reference it", 409, "COLLECTION_IN_USE");
            }
            await enqueueReplacedMedia("COLLECTION", collection, null, session);
            await collection.deleteOne({ session });
        });
        return res.json({ success: true, message: "Collection deleted successfully" });
    } catch (error) {
        return next(error);
    }
};

// PUT /api/collections/:id/products — replace product membership for one
// collection or embedded subcollection in a single bounded transaction.
const setCollectionProducts = async (req, res, next) => {
    try {
        const targetId = new mongoose.Types.ObjectId(req.params.id);
        const rawIds = req.body?.productIds;
        if (!Array.isArray(rawIds) || rawIds.length > 3000) {
            throw httpError("productIds must be an array with no more than 3000 items");
        }
        if (rawIds.some(id => typeof id !== "string" || !mongoose.isValidObjectId(id))) {
            throw httpError("Every product ID must be a valid ObjectId");
        }
        const productIds = rawIds.map(id => new mongoose.Types.ObjectId(id));
        if (new Set(productIds.map(String)).size !== productIds.length) {
            throw httpError("Duplicate product IDs are not allowed");
        }

        const result = await withTaxonomyWrite(async session => {
            const target = await Collection.findOne({
                $or: [{ _id: targetId }, { "subCollections._id": targetId }],
            }).select("_id subCollections._id").session(session).lean();
            if (!target) throw httpError("Collection or subcollection not found", 404);

            if (productIds.length) {
                const validCount = await Product.countDocuments({
                    _id: { $in: productIds }, isDeleted: false
                }).session(session);
                if (validCount !== productIds.length) {
                    throw httpError("One or more selected products do not exist or are deleted", 409, "PRODUCT_SELECTION_CHANGED");
                }
            }

            const updatedAt = new Date();
            const removed = await Product.updateMany({
                isDeleted: false,
                assignedCollections: targetId,
                ...(productIds.length ? { _id: { $nin: productIds } } : {})
            }, {
                $pull: { assignedCollections: targetId },
                $inc: { version: 1 },
                $set: { updatedAt }
            }, { session });
            const added = productIds.length ? await Product.updateMany({
                    _id: { $in: productIds },
                    isDeleted: false,
                    assignedCollections: { $ne: targetId }
                }, {
                    $addToSet: { assignedCollections: targetId },
                    $inc: { version: 1 },
                    $set: { updatedAt }
                }, { session }) : { modifiedCount: 0 };
            return { assignedCount: productIds.length, changedCount: removed.modifiedCount + added.modifiedCount };
        });

        return res.json({ success: true, ...result, data: result });
    } catch (error) {
        return next(error);
    }
};

module.exports = {
    getCollections,
    getHomeCollections,
    getCollectionBySlug,
    getAdminCollections,
    getAdminCollectionById,
    createCollection,
    updateCollection,
    deleteCollection,
    setCollectionProducts
};
