const mongoose = require("mongoose");
const Product = require("../models/Product");
const Category = require("../models/Category");
const Collection = require("../models/Collection");
const Order = require("../models/Order");
const InventoryAdjustment = require("../models/InventoryAdjustment");
const { randomUUID } = require("node:crypto");
const { canonicalCatalogImage } = require("../config/gcs");
const catalogImageDelivery = require("../services/catalogImageDelivery");
const { getCached, setCached } = require("../services/publicResponseCache");
const { getRedisClient } = require("../config/redis");
const withTaxonomyWrite = require("../services/taxonomyWrite");
const { getActivePricingPolicy, computeDiscountBadge } = require("../services/pricingPolicyService");

const FEATURED_LAYOUT_KEY = "catalog:featured-layout:v1";
const MAX_FEATURED_LAYOUT = 500;
const featuredVisible = { status: "ACTIVE", isDeleted: false, isFeatured: true,
    variants: { $elemMatch: { isActive: true } } };

async function readFeaturedLayout(redis) {
    const raw = await redis.get(FEATURED_LAYOUT_KEY);
    return raw ? JSON.parse(raw) : { revision: "", ids: [] };
}

async function getFeaturedLayout(_req, res, next) {
    res.set("Cache-Control", "no-store");
    try {
        const redis = await getRedisClient();
        const layout = await readFeaturedLayout(redis);
        const rows = await Product.find(featuredVisible).sort({ createdAt: -1, _id: -1 })
            .limit(MAX_FEATURED_LAYOUT + 1).lean();
        if (rows.length > MAX_FEATURED_LAYOUT) throw fail("Too many featured products to arrange", 409);
        const rank = new Map(layout.ids.map((id, index) => [id, index]));
        rows.sort((a, b) => (rank.get(String(a._id)) ?? MAX_FEATURED_LAYOUT) -
            (rank.get(String(b._id)) ?? MAX_FEATURED_LAYOUT));
        const policy = await getActivePricingPolicy();
        const products = await Promise.all(rows.map(row => withGalleryLinks(publicProduct(row, policy.discountBadgeRoundingMode))));
        return res.json({ success: true, revision: layout.revision, products });
    } catch (error) { return next(error); }
}

async function saveFeaturedLayout(req, res, next) {
    try {
        const { ids, revision } = req.body ?? {};
        if (typeof revision !== "string" || revision.length > 36 ||
            !Array.isArray(ids) || ids.length > MAX_FEATURED_LAYOUT ||
            ids.some(id => typeof id !== "string" || !/^[a-f0-9]{24}$/.test(id)) ||
            new Set(ids).size !== ids.length) throw fail("Invalid featured order");
        const current = await Product.find(featuredVisible).select("_id").limit(MAX_FEATURED_LAYOUT + 1).lean();
        const eligible = new Set(current.map(product => String(product._id)));
        if (eligible.size !== ids.length || ids.some(id => !eligible.has(id))) {
            throw fail("Featured products changed. Reopen the arranger and try again.", 409);
        }
        const updated = { revision: randomUUID(), ids };
        const redis = await getRedisClient();
        const saved = await redis.eval(`
            local raw = redis.call('GET', KEYS[1])
            local revision = ''
            if raw then revision = cjson.decode(raw).revision end
            if revision ~= ARGV[1] then return 0 end
            redis.call('SET', KEYS[1], ARGV[2])
            return 1
        `, { keys: [FEATURED_LAYOUT_KEY], arguments: [revision, JSON.stringify(updated)] });
        if (Number(saved) !== 1) throw fail("Featured order changed. Reopen the arranger and try again.", 409);
        return res.json({ success: true, revision: updated.revision });
    } catch (error) { return next(error); }
}

const visible = { status: "ACTIVE", isDeleted: false };
const escapeRegex = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const identifier = value => {
    const id = String(value || "");
    return mongoose.Types.ObjectId.isValid(id)
        ? { $or: [{ _id: { $eq: id } }, { slug: { $eq: id } }] }
        : { slug: { $eq: id } };
};
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const galleryFields = ["originalObjectName", "midObjectName", "lowObjectName"];
const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);

function productWritePayload(body) {
    if (!isRecord(body)) throw fail("Expected a product object");
    for (const key of ["_id", "createdAt", "updatedAt", "version", "averageRating", "totalReviews", "isDeleted", "deletedAt"]) {
        if (Object.hasOwn(body, key)) throw fail(`${key} is managed by the server`);
    }
    if (body.title !== undefined && (typeof body.title !== "string" || !body.title.trim())) throw fail("Invalid title");
    if (body.technicalName !== undefined && (typeof body.technicalName !== "string" || body.technicalName.trim().length > 200)) throw fail("technicalName must be a string of at most 200 characters");
    if (body.variants !== undefined && (!Array.isArray(body.variants) || !body.variants.length
        || body.variants.length > 50 || body.variants.some(variant => !isRecord(variant)))) {
        throw fail("A product must contain between 1 and 50 valid variants");
    }
    return { ...body };
}

function requireVariantDimensions(variant) {
    const dimensions = variant.dimensions;
    if (!dimensions || dimensions.unit !== "cm" ||
        ["length", "width", "height"].some(key =>
            typeof dimensions[key] !== "number" || !Number.isFinite(dimensions[key]) || dimensions[key] <= 0)) {
        throw Object.assign(fail("Enter positive length, width and height in cm for each new variant"), {
            code: "PRODUCT_DIMENSIONS_REQUIRED"
        });
    }
}

async function withGalleryLinks(product) {
    return catalogImageDelivery().withGallery(product);
}

async function withCatalogPreviewLink(product) {
    return catalogImageDelivery({ primaryImageOnly: true, includeWidths: false }).withGallery(product);
}

function withAdminProductVersion(product) {
    const version = Number.isSafeInteger(product?.version) && product.version >= 0
        ? product.version : 0;
    return { ...product, version };
}

function normalizeGallery(images, existing = []) {
    if (!Array.isArray(images) || images.length > 8) {
        throw fail("A product can contain up to 8 images");
    }
    const seen = new Set();
    return images.map(image => {
        if (!image || typeof image !== "object" || Array.isArray(image)) throw fail("Invalid product image");
        const current = existing.find(row => !seen.has(String(row._id)) &&
            (image._id ? String(row._id) === String(image._id) :
                galleryFields.some(field => row[field] && canonicalCatalogImage(row[field]) === canonicalCatalogImage(image.originalObjectName))));
        if (image._id && !current) throw fail("Image ID does not belong to this product");
        if (current) seen.add(String(current._id));
        const result = { ...current?.toObject(), ...image, altText: "product image" };
        for (const field of galleryFields) {
            if (typeof result[field] === "string") result[field] = canonicalCatalogImage(result[field].trim());
        }
        if (current && result.originalObjectName !== canonicalCatalogImage(current.originalObjectName)) {
            for (const field of galleryFields.slice(1)) {
                if (!Object.hasOwn(image, field)) result[field] = "";
            }
        }
        const generatedOriginal = /^https:\/\/storage\.googleapis\.com\/krishi-bhandar-products-media-us\/products\/[a-f0-9-]{36}-original\.(?:jpeg|png|webp)$/;
        if (generatedOriginal.test(result.originalObjectName)) {
            for (const size of ["mid", "low"]) {
                const field = `${size}ObjectName`;
                if (!result[field] || result[field] === result.originalObjectName) {
                    result[field] = result.originalObjectName.replace(/-original\.[^.]+$/, `-${size}.webp`);
                }
            }
        }
        return result;
    });
}

async function resolveReferences(Model, raw, childKey) {
    const value = String(raw).trim();
    const match = [{ slug: value }, { name: new RegExp(`^${escapeRegex(value)}$`, "i") },
        { [`${childKey}.slug`]: value }];
    if (mongoose.Types.ObjectId.isValid(value)) match.push({ _id: value }, { [`${childKey}._id`]: value });
    const parent = await Model.findOne({ isActive: true, $or: match }).lean();
    if (!parent) return [];
    const child = parent[childKey].find(row => String(row._id) === value.toLowerCase() || row.slug === value);
    return child ? (child.isActive ? [child._id] : [])
        : [parent._id, ...parent[childKey].filter(row => row.isActive).map(row => row._id)];
}

function publicVariant({
    _id, sku, label, displayOrder, isDefault, packSize, packSizeUnit, packQuantity,
    productWeight, productWeightUnit, dimensions, displayRate, printedMrp, gstPercentage,
    stock, paymentMethod, isPrepaidAllowed,
    isPartialPaymentAllowed, minimumPartialPaymentPercentage, codCharge, freeShipping,
    shippingChargeOverride, codChargeOverride, pricePerBaseUnit, isActive
}, badgeRoundingMode = "FLOOR") {
    const ratePaise = Number.isFinite(Number(displayRate)) ? Math.round(Number(displayRate) * 100) : 0;
    const mrpPaise = Number.isFinite(Number(printedMrp)) ? Math.round(Number(printedMrp) * 100) : 0;
    const savingsPaise = Math.max(0, mrpPaise - ratePaise);
    const computedSavings = savingsPaise / 100;
    const computedBadge = computeDiscountBadge(mrpPaise, ratePaise, badgeRoundingMode);
    return {
        _id, sku, label, displayOrder, isDefault, packSize, packSizeUnit, packQuantity,
        productWeight, productWeightUnit,
        dimensions: dimensions && { length: dimensions.length, width: dimensions.width, height: dimensions.height, unit: dimensions.unit },
        displayRate, printedMrp, gstPercentage,
        discountOnMrpRs: computedSavings,
        savingsAmount: computedSavings,
        discountPercentage: computedBadge,
        stock,
        paymentMethod, isPrepaidAllowed, isPartialPaymentAllowed, minimumPartialPaymentPercentage,
        codCharge, freeShipping: Boolean(freeShipping),
        shippingChargeOverride: shippingChargeOverride ?? null,
        codChargeOverride: codChargeOverride ?? null,
        pricePerBaseUnit, isActive
    };
}

function publicProduct({
    _id, hsnCode, slug, title, description, brandName, technicalName, status,
    categoryId, assignedCollections, productImages, variants, isFeatured, tags, averageRating,
    totalReviews, createdAt, updatedAt
}, badgeRoundingMode = "FLOOR") {
    return {
        _id, hsnCode, slug, handle: slug, title, description, brandName, technicalName,
        status, categoryId, assignedCollections, isFeatured, tags, averageRating, totalReviews, createdAt, updatedAt,
        productImages: [...productImages].sort((a, b) => a.displayOrder - b.displayOrder)
            .map(({ _id, originalObjectName, midObjectName, lowObjectName, displayOrder }) =>
                ({ _id, originalObjectName, midObjectName, lowObjectName, displayOrder, altText: "product image" })),
        variants: variants.filter(v => v.isActive).sort((a, b) => a.displayOrder - b.displayOrder)
            .map(v => publicVariant(v, badgeRoundingMode))
    };
}

async function validateReferences(product, session) {
    const category = await Category.exists({ $or: [{ _id: product.categoryId }, { "subCategories._id": product.categoryId }] }).session(session);
    if (!category) throw fail("categoryId does not reference a category or embedded subcategory");
    for (const id of product.assignedCollections) {
        if (!await Collection.exists({ $or: [{ _id: id }, { "subCollections._id": id }] }).session(session)) {
            throw fail("assignedCollections contains an unknown reference");
        }
    }
}

async function saveProductWithReferences(product) {
    return withTaxonomyWrite(async session => {
        await validateReferences(product, session);
        return product.save({ session });
    });
}

async function getAllProducts(req, res, next) {
    try {
        const page = Number(req.query.page || 1), limit = Number(req.query.limit || 50);
        const conditions = [visible, { variants: { $elemMatch: { isActive: true } } }];
        if (req.query.featured === "true") conditions.push({ isFeatured: true });
        const category = req.params.categoryId || req.query.categoryId || req.query.category;
        if (category) conditions.push({ categoryId: { $in: await resolveReferences(Category, category, "subCategories") } });
        const collection = req.query.collectionId || req.query.collection || (req.query.buy1get1 === "true" ? "buy-1-get-1" : null);
        if (collection) conditions.push({ assignedCollections: { $in: await resolveReferences(Collection, collection, "subCollections") } });
        if (req.query.status && String(req.query.status).toUpperCase() !== "ACTIVE") conditions.push({ _id: { $in: [] } });
        const isTechnicalSearch = req.query.technical === "true";
        if (req.query.search?.trim()) {
            const rawSearch = req.query.search.trim();
            if (isTechnicalSearch) {
                const terms = rawSearch.split(/\s+/).filter(Boolean);
                if (terms.length) {
                    const technicalMatch = {
                        $and: [
                            { technicalName: { $exists: true, $nin: ["", null] } },
                            ...terms.map(term => ({ technicalName: new RegExp(escapeRegex(term), "i") }))
                        ]
                    };
                    const fallbackMatch = {
                        $and: [
                            { $or: [{ technicalName: "" }, { technicalName: null }, { technicalName: { $exists: false } }] },
                            ...terms.map(term => ({
                                $or: ["title", "description", "brandName", "variants.sku", "variants.label"]
                                    .map(field => ({ [field]: new RegExp(escapeRegex(term), "i") }))
                            }))
                        ]
                    };
                    conditions.push({ $or: [technicalMatch, fallbackMatch] });
                }
            } else {
                conditions.push({
                    $or: ["title", "description", "brandName", "technicalName", "variants.sku", "variants.label"]
                        .map(field => ({ [field]: new RegExp(escapeRegex(rawSearch), "i") }))
                });
            }
        }
        const filter = { $and: conditions };
        const sortKey = (req.query.sort || "newest").replace(/-/g, "_");
        const sortMap = {
            price_asc: { _cataloguePrice: 1, _id: 1 },
            price_desc: { _cataloguePrice: -1, _id: 1 },
            title_asc: { title: 1, _id: 1 },
            a_z: { title: 1, _id: 1 },
            title_desc: { title: -1, _id: 1 },
            z_a: { title: -1, _id: 1 },
            oldest: { createdAt: 1, _id: 1 },
            newest: { createdAt: -1, _id: -1 },
            featured: { isFeatured: -1, createdAt: -1, _id: -1 },
            popularity: { averageRating: -1, totalReviews: -1, _id: -1 }
        };
        const sort = sortMap[sortKey] || { createdAt: -1, _id: -1 };
        const setFields = {
            _cataloguePrice: {
                $min: {
                    $map: {
                        input: { $filter: { input: "$variants", as: "v", cond: { $eq: ["$$v.isActive", true] } } },
                        as: "v",
                        in: "$$v.displayRate"
                    }
                }
            }
        };
        if (sortKey === "home" && mongoose.isValidObjectId(req.query.collectionId)) {
            const collection = await Collection.findById(req.query.collectionId).select("homeProductOrder").lean();
            const ids = (collection?.homeProductOrder || []).map(String);
            if (ids.length) {
                setFields._homeRank = { $let: {
                    vars: { rank: { $indexOfArray: [{ $literal: ids }, { $toString: "$_id" }] } },
                    in: { $cond: [{ $gte: ["$$rank", 0] }, "$$rank", ids.length] }
                } };
            }
        }
        if (sortKey === "featured") {
            let ids = [];
            try { ids = (await readFeaturedLayout(await getRedisClient())).ids; }
            catch { /* Use the default featured order when Redis is unavailable. */ }
            if (ids.length) {
                setFields._featuredRank = {
                    $let: {
                        vars: { rank: { $indexOfArray: [{ $literal: ids }, { $toString: "$_id" }] } },
                        in: { $cond: [{ $gte: ["$$rank", 0] }, "$$rank", MAX_FEATURED_LAYOUT] }
                    }
                };
            }
        }
        if (isTechnicalSearch && req.query.search?.trim()) {
            setFields._techPriority = {
                $cond: [
                    { $and: [{ $ne: ["$technicalName", ""] }, { $ne: ["$technicalName", null] }] },
                    1,
                    0
                ]
            };
        }
        const orderedSort = setFields._homeRank ? { _homeRank: 1, createdAt: -1, _id: -1 } : setFields._featuredRank
            ? { isFeatured: -1, _featuredRank: 1, createdAt: -1, _id: -1 } : sort;
        const sortPipeline = isTechnicalSearch && req.query.search?.trim()
            ? { _techPriority: -1, ...orderedSort }
            : orderedSort;
        const compact = req.query.compact === "true";
        const cacheKey = `products:list:${req.originalUrl}`;
        const cached = getCached(cacheKey);
        if (cached) {
            res.set("Cache-Control", "public, max-age=30, stale-while-revalidate=60");
            return res.json(cached);
        }
        const [rows, total] = await Promise.all([
            Product.aggregate([
                { $match: filter },
                { $set: setFields },
                { $sort: sortPipeline },
                { $skip: (page - 1) * limit },
                { $limit: limit },
                { $unset: compact ? ["description", "_cataloguePrice", "_techPriority", "_featuredRank", "_homeRank"] : ["_cataloguePrice", "_techPriority", "_featuredRank", "_homeRank"] }
            ]),
            Product.countDocuments(filter)
        ]);
        const policy = await getActivePricingPolicy();
        const products = await Promise.all(rows.map(row => withCatalogPreviewLink(publicProduct(row, policy.discountBadgeRoundingMode))));
        const payload = compact
            ? { success: true, total, page, pages: Math.ceil(total / limit), products }
            : { success: true, total, page, pages: Math.ceil(total / limit), products, data: products };
        setCached(cacheKey, payload, 30 * 1000);
        res.set("Cache-Control", "public, max-age=30, stale-while-revalidate=60");
        res.json(payload);
    } catch (error) { next(error); }
}

async function getProductByHandle(req, res, next) {
    try {
        const [row, policy] = await Promise.all([
            Product.findOne({ ...visible, variants: { $elemMatch: { isActive: true } }, ...identifier(req.params.handle) }).lean(),
            getActivePricingPolicy()
        ]);
        if (!row || !row.variants.some(v => v.isActive)) throw fail("Product not found", 404);
        const product = await withGalleryLinks(publicProduct(row, policy.discountBadgeRoundingMode));
        res.json({ success: true, product, data: product });
    } catch (error) { next(error); }
}

const ADMIN_PRODUCT_LIMIT_MAX = 500;
const ADMIN_STOCK_ADJUSTMENT_MAX = 1_000_000;
const adminProductSort = {
    newest: { createdAt: -1, _id: -1 },
    oldest: { createdAt: 1, _id: 1 },
    title_asc: { title: 1, _id: 1 },
    title_desc: { title: -1, _id: -1 },
    featured: { isFeatured: -1, createdAt: -1, _id: -1 },
    stock_asc: { "variants.stock": 1, title: 1, _id: 1 },
    stock_desc: { "variants.stock": -1, title: 1, _id: 1 },
};

function adminProductFilter(query, families = {}) {
    const conditions = [];
    if (query.includeDeleted !== "true") conditions.push({ isDeleted: false });
    if (query.status && query.status !== "ALL") conditions.push({ status: query.status });
    if (query.categoryId) {
        if (!mongoose.Types.ObjectId.isValid(query.categoryId)) throw fail("categoryId is invalid");
        conditions.push({ categoryId: families.category ? { $in: families.category } : new mongoose.Types.ObjectId(query.categoryId) });
    }
    if (query.collectionId) {
        if (!mongoose.Types.ObjectId.isValid(query.collectionId)) throw fail("collectionId is invalid");
        conditions.push({ assignedCollections: families.collection ? { $in: families.collection } : new mongoose.Types.ObjectId(query.collectionId) });
    }
    if (query.featured !== undefined) conditions.push({ isFeatured: query.featured === "true" });
    if (query.availability === "IN_STOCK") conditions.push({ variants: { $elemMatch: { isActive: true, stock: { $gt: 0 } } } });
    if (query.availability === "OUT_OF_STOCK") conditions.push({
        variants: { $not: { $elemMatch: { isActive: true, stock: { $gt: 0 } } } },
    });
    if (query.availability === "LOW_STOCK") conditions.push({ variants: { $elemMatch: { isActive: true, stock: { $lt: 10 } } } });
    if (query.search?.trim()) {
        const term = new RegExp(escapeRegex(query.search.trim()), "i");
        conditions.push({ $or: [
            { title: term }, { brandName: term }, { technicalName: term }, { tags: term },
            { "variants.sku": term }, { "variants.label": term }
        ] });
    }
    return conditions.length ? { $and: conditions } : {};
}

async function adminTaxonomyFamily(Model, id, childrenField) {
    if (!id) return null;
    const objectId = new mongoose.Types.ObjectId(id);
    const parent = await Model.findById(objectId).select(`${childrenField}._id`).lean();
    return [objectId, ...(parent?.[childrenField] || []).map(child => child._id)];
}

async function getAdminProducts(req, res, next) {
    res.set("Cache-Control", "no-store");
    try {
        const page = Number(req.query.page || 1);
        const limit = Number(req.query.limit || 50);
        const [category, collection] = await Promise.all([
            adminTaxonomyFamily(Category, req.query.categoryId, "subCategories"),
            adminTaxonomyFamily(Collection, req.query.collectionId, "subCollections"),
        ]);
        const filter = adminProductFilter(req.query, { category, collection });
        const [products, total] = await Promise.all([
            Product.find(filter).sort(adminProductSort[req.query.sort || "newest"])
                .skip((page - 1) * limit).limit(limit).lean(),
            Product.countDocuments(filter)
        ]);
        const withImages = await Promise.all(products.map(product =>
            withGalleryLinks(withAdminProductVersion(product))));
        return res.json({ success: true, total, page, limit, pages: Math.ceil(total / limit), products: withImages, data: withImages });
    } catch (error) { return next(error); }
}

async function getAdminProductById(req, res, next) {
    res.set("Cache-Control", "no-store");
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) throw fail("Product id is invalid");
        const product = await Product.findById(req.params.id).lean();
        if (!product) throw fail("Product not found", 404);
        const withImages = await withGalleryLinks(withAdminProductVersion(product));
        return res.json({ success: true, product: withImages, data: withImages });
    } catch (error) { return next(error); }
}

async function setProductFeatured(req, res, next) {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) throw fail("Product id is invalid");
        const product = await Product.findOne({ _id: req.params.id, isDeleted: false });
        if (!product) throw fail("Product not found", 404);
        product.isFeatured = req.body.isFeatured;
        await product.save();
        return res.json({ success: true, product, data: product });
    } catch (error) { return next(error); }
}

async function getInventoryAdjustments(req, res, next) {
    res.set("Cache-Control", "no-store");
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id) || !mongoose.Types.ObjectId.isValid(req.params.variantId)) {
            throw fail("Product or variant id is invalid");
        }
        const product = await Product.findOne({ _id: req.params.id, "variants._id": req.params.variantId })
            .select("_id").lean();
        if (!product) throw fail("Product variant not found", 404);
        const page = Number(req.query.page || 1);
        const limit = Number(req.query.limit || 50);
        const filter = { productId: product._id, variantId: new mongoose.Types.ObjectId(req.params.variantId) };
        const [adjustments, total] = await Promise.all([
            InventoryAdjustment.find(filter).sort({ createdAt: -1, _id: -1 })
                .skip((page - 1) * limit).limit(limit).lean(),
            InventoryAdjustment.countDocuments(filter)
        ]);
        return res.json({ success: true, total, page, limit, pages: Math.ceil(total / limit), adjustments, data: adjustments });
    } catch (error) { return next(error); }
}

async function adjustInventory(req, res, next) {
    const { delta } = req.body;
    const adjustmentId = req.body.adjustmentId.toLowerCase();
    const reason = req.body.reason.trim();
    const { id, variantId } = req.params;
    const matchesRequest = row => String(row.productId) === id.toLowerCase()
        && String(row.variantId) === variantId.toLowerCase() && row.delta === delta && row.reason === reason;
    const replay = row => res.json({ success: true, adjustment: row, data: row, idempotentReplay: true });
    const findAdjustment = () => InventoryAdjustment.findOne({
        _id: { $in: [adjustmentId, req.body.adjustmentId, adjustmentId.toUpperCase()] }
    }).lean();
    let session;
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id) || !mongoose.Types.ObjectId.isValid(req.params.variantId)) {
            throw fail("Product or variant id is invalid");
        }
        const prior = await findAdjustment();
        if (prior) {
            if (!matchesRequest(prior)) {
                throw fail("adjustmentId was already used for a different adjustment", 409);
            }
            return replay(prior);
        }

        session = await mongoose.startSession();
        let result;
        await session.withTransaction(async () => {
            const product = await Product.findOne({ _id: req.params.id, isDeleted: false,
                variants: { $elemMatch: { _id: req.params.variantId } } }).session(session);
            if (!product) throw fail("Product variant not found", 404);
            const variant = product.variants.id(req.params.variantId);
            const nextStock = variant.stock + delta;
            if (!Number.isSafeInteger(nextStock) || nextStock < 0) throw fail("Adjustment would make stock negative or invalid", 409);
            variant.stock = nextStock;
            await product.save({ session });
            const adjustment = new InventoryAdjustment({
                _id: adjustmentId,
                productId: product._id,
                variantId: variant._id,
                productTitle: product.title,
                variantSku: variant.sku,
                variantLabel: variant.label,
                delta,
                previousStock: nextStock - delta,
                newStock: nextStock,
                reason,
                adminId: String(req.user.id),
            });
            await adjustment.save({ session });
            result = { adjustment: adjustment.toObject(), stock: nextStock };
        });
        return res.status(201).json({ success: true, ...result, data: result.adjustment });
    } catch (error) {
        if (error?.code === 11000) {
            try {
                const existing = await findAdjustment();
                if (existing && matchesRequest(existing)) return replay(existing);
            } catch { /* preserve the original database error */ }
        }
        return next(error);
    } finally {
        if (session) await session.endSession();
    }
}

async function createProduct(req, res, next) {
    try {
        const payload = productWritePayload(req.body);
        if (!payload.title) throw fail("title is required");
        if (!payload.variants) throw fail("variants is required");
        if (payload.productImages !== undefined) payload.productImages = normalizeGallery(payload.productImages);
        const productId = new mongoose.Types.ObjectId();
        if (!payload.slug) {
            const base = payload.title.toLowerCase().normalize("NFKD")
                .replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 100) || "product";
            let slug = base;
            let suffix = 1;
            while (await Product.exists({ slug })) slug = `${base}-${++suffix}`;
            payload.slug = slug;
        }
        payload.variants = payload.variants.map((variant, index) => {
            requireVariantDimensions(variant);
            if (variant.stock !== undefined && variant.stock !== 0) {
                throw fail("New variants start at zero stock; use the inventory adjustment endpoint after creation");
            }
            if (variant._id) throw fail("Variant IDs are assigned by the server");
            return { ...variant, stock: 0, sku: `${productId}-v${index}` };
        });
        const product = new Product({ ...payload, _id: productId });
        await product.validate();
        await saveProductWithReferences(product);
        res.status(201).json({ success: true, product, data: product });
    } catch (error) { next(error); }
}
async function updateProduct(req, res, next) {
    try {
        const rawBody = req.body;
        let expectedVersion;
        let sanitizedBody = rawBody;
        if (isRecord(rawBody) && Object.hasOwn(rawBody, "version")) {
            if (!Number.isSafeInteger(rawBody.version) || rawBody.version < 0) {
                throw fail("Invalid product version");
            }
            expectedVersion = rawBody.version;
            const { version: _ignoredVersion, ...rest } = rawBody;
            sanitizedBody = rest;
        }
        const payload = productWritePayload(sanitizedBody);
        const product = await Product.findOne({ ...identifier(req.params.id), isDeleted: false });
        if (!product) throw fail("Product not found", 404);
        if (expectedVersion !== undefined && (product.version ?? 0) !== expectedVersion) {
            throw fail("Product was modified by another session. Reload and try again.", 409);
        }
        const previousVariants = new Map(product.variants.map(variant => [String(variant._id), variant]));
        if (payload.variants !== undefined) {
            const usedSkus = new Set(product.variants.map(variant => variant.sku));
            const skuPrefix = `${product._id}-v`;
            let nextSku = Math.max(-1, ...product.variants
                .filter(variant => variant.sku.startsWith(skuPrefix))
                .map(variant => Number(variant.sku.slice(skuPrefix.length)))
                .filter(Number.isSafeInteger)) + 1;
            payload.variants = payload.variants.map(incoming => {
                const prior = incoming._id ? previousVariants.get(String(incoming._id)) : null;
                if (incoming._id && !prior) throw fail("Variant ID does not belong to this product");
                if (!prior) requireVariantDimensions(incoming);
                const stock = prior?.stock ?? 0;
                if (incoming.stock !== undefined && Number(incoming.stock) !== stock) {
                    throw fail("Use the stock adjustment endpoint to change inventory", 409);
                }
                let sku = prior?.sku;
                if (!sku) {
                    do { sku = `${product._id}-v${nextSku++}`; }
                    while (usedSkus.has(sku));
                    usedSkus.add(sku);
                }
                return { ...prior?.toObject(), ...incoming, sku, stock };
            });
        }
        if (payload.productImages !== undefined) {
            payload.productImages = normalizeGallery(payload.productImages, product.productImages);
        }
        product.set(payload);
        const retainedIds = new Set(product.variants.map(variant => String(variant._id)));
        const removedIds = [...previousVariants.keys()].filter(id => !retainedIds.has(id));
        if (removedIds.length && await Order.exists({
            items: { $elemMatch: { productId: String(product._id), variantId: { $in: removedIds } } }
        })) {
            throw fail("Variants referenced by an order cannot be removed; deactivate them instead", 409);
        }
        if (removedIds.length && await InventoryAdjustment.exists({ productId: product._id,
            variantId: { $in: removedIds.map(id => new mongoose.Types.ObjectId(id)) } })) {
            throw fail("Variants with inventory history cannot be removed; deactivate them instead", 409);
        }
        await product.validate();
        await saveProductWithReferences(product);
        res.json({ success: true, product, data: product });
    } catch (error) { next(error); }
}
async function deleteProduct(req, res, next) {
    try {
        const product = await Product.findOne({ ...identifier(req.params.id), isDeleted: false });
        if (!product) throw fail("Product not found", 404);
        product.isDeleted = true;
        product.deletedAt = new Date();
        await product.save();
        res.json({ success: true, message: "Product deleted successfully" });
    } catch (error) { next(error); }
}
async function restoreProduct(req, res, next) {
    try {
        const product = await Product.findOne({ ...identifier(req.params.id), isDeleted: true });
        if (!product) throw fail("Deleted product not found", 404);
        const hasActiveDefault = product.variants.some(v => v.isActive && v.isDefault);
        product.isDeleted = false;
        product.deletedAt = null;
        product.isFeatured = false;
        product.status = hasActiveDefault ? "INACTIVE" : "DRAFT";
        // Legacy/raw records can contain active variants without a valid default.
        // Keep restoration non-purchasable and satisfy the model invariant; Admin
        // can explicitly reactivate/configure variants after reviewing the product.
        if (!hasActiveDefault) {
            for (const variant of product.variants) variant.isActive = false;
        }
        await product.save();
        return res.json({ success: true, product, data: product });
    } catch (error) { next(error); }
}
module.exports = {
    getAllProducts, getProductsByCategory: getAllProducts, getProductByHandle, createProduct,
    updateProduct, deleteProduct, restoreProduct, getAdminProducts, getAdminProductById, setProductFeatured,
    getInventoryAdjustments, adjustInventory, ADMIN_PRODUCT_LIMIT_MAX, ADMIN_STOCK_ADJUSTMENT_MAX,
    adminProductFilter, adminProductSort,
    getFeaturedLayout, saveFeaturedLayout,
};
