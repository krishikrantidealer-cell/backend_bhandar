const mongoose = require("mongoose");
const Banner = require("../models/Banner");
const Product = require("../models/Product");
const Category = require("../models/Category");
const Collection = require("../models/Collection");
const { canonicalCatalogImage, catalogImageKey, signCatalogImage, signCommittedTaxonomyImage } = require("../config/gcs");
const { stageBannerImages, normalizePlacement, isPromotionalPlacement } = require("../services/adminImageUpload");
const { attachAdminMedia, enqueueReplacedMedia } = require("../services/adminMediaLifecycle");
const { getCached, setCached, invalidatePrefix } = require("../services/publicResponseCache");
const MAX_HOME_BANNERS = 6;
const { Counter } = require("../models/Counter");

async function enforceHomeBannerLimit(type, session, excludingId) {
    if (!['HOME', 'HERO'].includes(String(type || '').toUpperCase())) return;
    // Serialize concurrent Home creates/placement changes through the existing counters collection.
    await Counter.findOneAndUpdate({ _id: 'home-banner-limit-lock' }, { $inc: { seq: 1 } }, { upsert: true, session });
    const query = { type: { $in: ['HOME', 'home', 'HERO', 'hero'] } };
    if (excludingId) query._id = { $ne: excludingId };
    if (await Banner.countDocuments(query).session(session) >= MAX_HOME_BANNERS) {
        throw Object.assign(new Error('A maximum of six Home banners is allowed.'), { status: 409, code: 'HOME_BANNER_LIMIT' });
    }
}

async function enforcePromotionalPlacementLimit(type, isActive, session, excludingId) {
    const placement = normalizePlacement(type);
    if (!isPromotionalPlacement(placement) || !isActive) return;
    await Counter.findOneAndUpdate({ _id: `banner-placement:${placement}` }, { $inc: { seq: 1 } }, { upsert: true, session });
    const query = { type: { $in: [placement, placement.toLowerCase()] }, isActive: true };
    if (excludingId) query._id = { $ne: excludingId };
    if (await Banner.countDocuments(query).session(session) >= 1) {
        throw Object.assign(new Error('Only one active banner is allowed per promotional placement. Deactivate the existing banner or edit it to replace its image.'), {
            status: 409, code: 'PROMOTIONAL_PLACEMENT_ALREADY_ACTIVE'
        });
    }
}

async function withBannerImages(banner, sign = signCatalogImage) {
    const row = banner.toObject?.() ?? banner;
    const [imageUrl, imageUrlMedium] = await Promise.all([sign(row.imageUrl), sign(row.imageUrlMedium)]);
    return { ...row, imageUrl, imageUrlMedium };
}

const writableFields = new Set(["type", "title", "imageUrl", "imageUrlMedium", "linkType", "linkValue", "externalUrl", "displayOrder", "isActive"]);
const badRequest = () => Object.assign(new Error("Invalid banner data"), { status: 400 });
function validatePairedBannerAssets(banner, { placements, matchesPlacement, folder, code, message }) {
    const placement = String(banner.type || '').toUpperCase();
    if (matchesPlacement ? !matchesPlacement(placement) : !placements.includes(placement)) return;
    const full = catalogImageKey(banner.imageUrl);
    const medium = catalogImageKey(banner.imageUrlMedium);
    const fullMatch = full?.target?.name === 'krishi-bhandar-banners-promotions-media-us'
        ? full.key.match(new RegExp(`^${folder}/([a-f0-9-]{36})_full\\.webp$`, 'i'))
        : null;
    const mediumMatch = medium?.target?.name === 'krishi-bhandar-banners-promotions-media-us'
        ? medium.key.match(new RegExp(`^${folder}/([a-f0-9-]{36})_med\\.webp$`, 'i'))
        : null;
    if (!fullMatch || !mediumMatch || fullMatch[1].toLowerCase() !== mediumMatch[1].toLowerCase()) {
        throw Object.assign(new Error(message), { status: 400, code });
    }
}

function validateHomeBannerAssets(banner) {
    validatePairedBannerAssets(banner, {
        placements: ['HOME', 'HERO'],
        folder: 'home carousel_banner',
        code: 'INVALID_HOME_BANNER_ASSET',
        message: 'Home hero images must be a matching full and medium pair uploaded to the Home carousel banner folder.'
    });
}

function validatePromotionalBannerAssets(banner) {
    validatePairedBannerAssets(banner, {
        matchesPlacement: isPromotionalPlacement,
        folder: 'promotional_banners',
        code: 'INVALID_PROMOTIONAL_BANNER_ASSET',
        message: 'Promotional banners must be a matching full and medium pair uploaded to the promotional_banners folder.'
    });
}

function validateBannerAssets(banner) {
    validateHomeBannerAssets(banner);
    validatePromotionalBannerAssets(banner);
}
const handle = fn => async (req, res, next) => {
    try {
        if (req.params.id && !mongoose.isObjectIdOrHexString(req.params.id)) throw badRequest();
        return await fn(req, res);
    } catch (error) { return next(error); }
};

function bannerFields(body) {
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !writableFields.has(key))) throw badRequest();
    const fields = { ...body };
    for (const key of ["imageUrl", "imageUrlMedium"]) {
        if (typeof fields[key] === "string") fields[key] = canonicalCatalogImage(fields[key].trim());
    }
    if (typeof fields.externalUrl === "string") fields.externalUrl = fields.externalUrl.trim();
    return fields;
}

async function validateTarget(banner, { checkReference = true } = {}) {
    await banner.validate();
    if (!checkReference) return;
    const slug = banner.linkValue;
    const visibility = banner.isActive ? { isActive: true } : {};
    const queries = {
        PRODUCT: () => Product.exists({
            slug,
            isDeleted: false,
            ...(banner.isActive ? {
                status: "ACTIVE",
                variants: { $elemMatch: { isActive: true } }
            } : {})
        }),
        CATEGORY: () => Category.exists({
            $or: [
                { slug },
                { subCategories: { $elemMatch: { slug, ...visibility } } }
            ],
            ...visibility
        }),
        COLLECTION: () => Collection.exists({
            $or: [
                { slug },
                { subCollections: { $elemMatch: { slug, ...visibility } } }
            ],
            ...visibility
        })
    };
    const lookup = queries[banner.linkType];
    if (lookup && !await lookup()) {
        throw Object.assign(
            new Error(`The selected ${banner.linkType.toLowerCase()} is missing or unavailable.`),
            { status: 400, code: "INVALID_BANNER_TARGET" }
        );
    }
}

async function queryBanners(match) {
    const rows = await Banner.aggregate([
        { $match: match },
        { $project: { title: 1, imageUrl: 1, imageUrlMedium: 1, linkValue: 1, externalUrl: 1, isActive: 1, createdAt: 1, updatedAt: 1,
            type: { $toUpper: "$type" }, linkType: { $toUpper: { $ifNull: ["$linkType", "NONE"] } },
            displayOrder: { $ifNull: ["$displayOrder", { $ifNull: ["$order", 0] }] } } },
        { $sort: { displayOrder: 1, createdAt: 1, _id: 1 } }
    ]);
    return Promise.all(rows.map(row => withBannerImages(row)));
}

// Catalog targets can be deactivated after a banner is saved. Filter stale
// destinations in one query per catalog type so storefront banners never lead
// customers to unavailable product/category/collection routes.
async function filterUnavailableTargets(banners) {
    const targets = { PRODUCT: new Set(), CATEGORY: new Set(), COLLECTION: new Set() };
    for (const banner of banners) {
        if (targets[banner.linkType] && banner.linkValue) targets[banner.linkType].add(banner.linkValue);
    }
    const [products, categories, collections] = await Promise.all([
        targets.PRODUCT.size ? Product.find({
            slug: { $in: [...targets.PRODUCT] }, isDeleted: false, status: "ACTIVE",
            variants: { $elemMatch: { isActive: true } }
        }).select("slug").lean() : [],
        targets.CATEGORY.size ? Category.find({
            isActive: true,
            $or: [
                { slug: { $in: [...targets.CATEGORY] } },
                { subCategories: { $elemMatch: { slug: { $in: [...targets.CATEGORY] }, isActive: true } } }
            ]
        }).select("slug subCategories.slug subCategories.isActive").lean() : [],
        targets.COLLECTION.size ? Collection.find({
            isActive: true,
            $or: [
                { slug: { $in: [...targets.COLLECTION] } },
                { subCollections: { $elemMatch: { slug: { $in: [...targets.COLLECTION] }, isActive: true } } }
            ]
        }).select("slug subCollections.slug subCollections.isActive").lean() : []
    ]);
    const available = {
        PRODUCT: new Set(products.map(row => row.slug)),
        CATEGORY: new Set(categories.flatMap(row => [row.slug, ...(row.subCategories || []).filter(item => item.isActive).map(item => item.slug)])),
        COLLECTION: new Set(collections.flatMap(row => [row.slug, ...(row.subCollections || []).filter(item => item.isActive).map(item => item.slug)]))
    };
    return banners.filter(banner => {
        if (banner.linkType === "URL" || banner.linkType === "NONE") return true;
        return available[banner.linkType]?.has(banner.linkValue) ?? false;
    });
}

const getBanners = handle(async (req, res) => {
    const rawType = req.query.type ? normalizePlacement(req.query.type) : "";
    const type = rawType === "HERO" ? "HOME" : rawType;
    const cacheKey = `banners:${type || "ALL"}`;
    const cached = getCached(cacheKey);
    if (cached) {
        res.set("Cache-Control", "public, max-age=60, stale-while-revalidate=120");
        return res.json(cached);
    }
    const match = { isActive: true };
    if (type) match.type = { $in: [type, type.toLowerCase()] };
    const banners = await filterUnavailableTargets(await queryBanners(match));
    const result = type === 'HOME' ? banners.slice(0, MAX_HOME_BANNERS)
        : isPromotionalPlacement(type) ? banners.slice(0, 1) : banners;
    const payload = { success: true, count: result.length, banners: result, data: result };
    setCached(cacheKey, payload);
    res.set("Cache-Control", "public, max-age=60, stale-while-revalidate=120");
    return res.json(payload);
});

const getAdminBanners = handle(async (req, res) => {
    const rawType = req.query.type ? normalizePlacement(req.query.type) : "";
    const type = rawType === "HERO" ? "HOME" : rawType;
    const match = {};
    if (type) match.type = { $in: [type, type.toLowerCase()] };
    if (req.query.status === "ACTIVE") match.isActive = true;
    if (req.query.status === "INACTIVE") match.isActive = false;
    const banners = await queryBanners(match);
    return res.json({ success: true, count: banners.length, banners, data: banners });
});

const createBanner = handle(async (req, res) => {
    const banner = await saveNewBanner(bannerFields(req.body));
    invalidatePrefix("banners:");
    return res.status(201).json({ success: true, banner: await withBannerImages(banner, signCommittedTaxonomyImage) });
});

const saveNewBanner = fields => mongoose.connection.transaction(async session => {
    await enforceHomeBannerLimit(fields.type, session);
    const banner = new Banner(fields);
    await enforcePromotionalPlacementLimit(banner.type, banner.isActive, session);
    await validateTarget(banner);
    validateBannerAssets(banner);
    await attachAdminMedia("BANNER", null, banner, session);
    return banner.save({ session });
});

const updateBanner = handle(async (req, res) => {
    const data = bannerFields(req.body);
    const result = await mongoose.connection.transaction(async session => {
        const banner = await Banner.findById(req.params.id).session(session);
        if (!banner) return null;
        const previous = banner.toObject({ getters: false });
        const normalized = {
            type: previous.type,
            linkType: previous.linkType,
            imageUrl: canonicalCatalogImage(previous.imageUrl),
            imageUrlMedium: canonicalCatalogImage(previous.imageUrlMedium),
            displayOrder: banner.$isDefault("displayOrder") ? previous.order ?? previous.displayOrder : previous.displayOrder,
        };
        if (Object.hasOwn(data, "imageUrl") && data.imageUrl !== normalized.imageUrl) normalized.imageUrlMedium = "";
        banner.set({ ...normalized, ...data });
        await enforceHomeBannerLimit(banner.type, session, banner._id);
        await enforcePromotionalPlacementLimit(banner.type, banner.isActive, session, banner._id);
        banner.set("order", undefined, { strict: false });
        await validateTarget(banner);
        validateBannerAssets(banner);
        await attachAdminMedia("BANNER", previous, banner, session);
        await enqueueReplacedMedia("BANNER", previous, banner, session);
        await banner.save({ session });
        const saved = banner.toObject();
        delete saved.order;
        return saved;
    });
    if (!result) return res.status(404).json({ success: false, message: "Banner not found" });
    invalidatePrefix("banners:");
    return res.json({ success: true, banner: await withBannerImages(result, signCommittedTaxonomyImage) });
});

const deleteBanner = handle(async (req, res) => {
    const banner = await mongoose.connection.transaction(async session => {
        const current = await Banner.findByIdAndDelete(req.params.id, { session });
        if (current) await enqueueReplacedMedia("BANNER", current, null, session);
        return current;
    });
    if (!banner) return res.status(404).json({ success: false, message: "Banner not found" });
    invalidatePrefix("banners:");
    return res.json({ success: true, message: "Banner deleted" });
});

const uploadBannerImage = handle(async (req, res) => {
    if (!req.file) throw badRequest();
    const fields = bannerFields(req.body || {});
    if (fields.imageUrl !== undefined || fields.imageUrlMedium !== undefined) throw badRequest();
    const banner = new Banner({ type: "HOME", ...fields, imageUrl: "https://storage.googleapis.com/placeholder" });
    await validateTarget(banner);
    const media = await stageBannerImages(req.file.buffer, banner.type);
    const saved = await saveNewBanner({ ...fields, type: banner.type, imageUrl: media.objectUrl, imageUrlMedium: media.mediumObjectUrl });
    invalidatePrefix("banners:");
    return res.status(201).json({ success: true, banner: { ...saved.toObject(), imageUrl: media.url, imageUrlMedium: media.imageUrlMedium } });
});

const seedBanners = handle(async (req, res) => {
    const { banners } = req.body || {};
    if (!Array.isArray(banners) || banners.length > 50) throw badRequest();
    const candidates = banners.map(bannerFields);
    await Promise.all(candidates.map(fields => validateTarget(new Banner(fields))));
    const results = [];
    for (const banner of candidates) {
        const { title, imageUrl } = banner;
        if (await Banner.exists({ imageUrl })) results.push({ skipped: true, title, imageUrl });
        else {
            await saveNewBanner(banner);
            results.push({ created: true, title, imageUrl });
        }
    }
    return res.json({ success: true, results });
});

module.exports = { getBanners, getAdminBanners, createBanner, updateBanner, deleteBanner, uploadBannerImage, seedBanners, enforceHomeBannerLimit, enforcePromotionalPlacementLimit, validateTarget, validateHomeBannerAssets, validatePromotionalBannerAssets, validateBannerAssets, MAX_HOME_BANNERS };
