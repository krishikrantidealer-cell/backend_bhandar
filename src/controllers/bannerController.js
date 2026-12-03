const mongoose = require("mongoose");
const sharp = require("sharp");
const { randomUUID } = require("node:crypto");
const Banner = require("../models/Banner");
const Product = require("../models/Product");
const Category = require("../models/Category");
const Collection = require("../models/Collection");
const { uploadToGCS, deleteFromGCS, canonicalCatalogImage, signCatalogImage } = require("../config/gcs");

async function withBannerImages(banner) {
    const row = banner.toObject?.() ?? banner;
    return { ...row, imageUrl: await signCatalogImage(row.imageUrl), imageUrlMedium: await signCatalogImage(row.imageUrlMedium) };
}

const writableFields = new Set(["type", "title", "imageUrl", "imageUrlMedium", "linkType", "linkValue", "displayOrder", "isActive"]);
const badRequest = () => Object.assign(new Error("Invalid banner data"), { status: 400 });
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
        if (Object.hasOwn(fields, key)) fields[key] = canonicalCatalogImage(fields[key]);
    }
    return fields;
}

async function validateTarget(banner) {
    await banner.validate();
    const slug = banner.linkValue;
    const visibility = banner.isActive ? { isActive: true } : {};
    const queries = {
        PRODUCT: () => Product.exists({ slug, isDeleted: false, ...(banner.isActive ? { status: "ACTIVE" } : {}) }),
        CATEGORY: () => Category.exists({ slug, ...visibility }),
        COLLECTION: () => Collection.exists({ slug, ...visibility })
    };
    const lookup = queries[banner.linkType];
    if (lookup && !await lookup()) throw badRequest();
}

async function queryBanners(match) {
    const rows = await Banner.aggregate([
        { $match: match },
        { $project: { title: 1, imageUrl: 1, imageUrlMedium: 1, linkValue: 1, isActive: 1, createdAt: 1, updatedAt: 1,
            type: { $toUpper: "$type" }, linkType: { $toUpper: { $ifNull: ["$linkType", "NONE"] } },
            displayOrder: { $ifNull: ["$displayOrder", { $ifNull: ["$order", 0] }] } } },
        { $sort: { displayOrder: 1, createdAt: 1, _id: 1 } }
    ]);
    return Promise.all(rows.map(withBannerImages));
}

const getBanners = handle(async (req, res) => {
    const rawType = req.query.type?.toUpperCase();
    const type = rawType === "HERO" ? "HOME" : rawType;
    const match = { isActive: true };
    if (type) match.type = { $in: [type, type.toLowerCase()] };
    const banners = await queryBanners(match);
    return res.json({ success: true, count: banners.length, banners, data: banners });
});

const getAdminBanners = handle(async (req, res) => {
    const rawType = req.query.type?.toUpperCase();
    const type = rawType === "HERO" ? "HOME" : rawType;
    const match = {};
    if (type) match.type = { $in: [type, type.toLowerCase()] };
    if (req.query.status === "ACTIVE") match.isActive = true;
    if (req.query.status === "INACTIVE") match.isActive = false;
    const banners = await queryBanners(match);
    return res.json({ success: true, count: banners.length, banners, data: banners });
});

const createBanner = handle(async (req, res) => {
    const banner = new Banner(bannerFields(req.body));
    await validateTarget(banner);
    await banner.save();
    return res.status(201).json({ success: true, banner: await withBannerImages(banner) });
});

const updateBanner = handle(async (req, res) => {
    const data = bannerFields(req.body);
    const banner = await Banner.findById(req.params.id);
    if (!banner) return res.status(404).json({ success: false, message: "Banner not found" });
    // Normalize older documents as they are edited during rollout.
    const previous = banner.toObject({ getters: false });
    banner.set({
        type: previous.type,
        linkType: previous.linkType,
        displayOrder: banner.$isDefault("displayOrder") ? previous.order ?? previous.displayOrder : previous.displayOrder,
        ...data
    });
    banner.set("order", undefined, { strict: false });
    await validateTarget(banner);
    await banner.save();
    const result = banner.toObject();
    delete result.order;
    return res.json({ success: true, banner: await withBannerImages(result) });
});

const deleteBanner = handle(async (req, res) => {
    const banner = await Banner.findByIdAndDelete(req.params.id);
    if (!banner) return res.status(404).json({ success: false, message: "Banner not found" });
    return res.json({ success: true, message: "Banner deleted" });
});

const uploadBannerImage = handle(async (req, res) => {
    if (!req.file) throw badRequest();
    const fields = bannerFields(req.body);
    if (fields.imageUrl !== undefined || fields.imageUrlMedium !== undefined) throw badRequest();
    const banner = new Banner({ type: "HOME", ...fields, imageUrl: "https://storage.googleapis.com/placeholder" });
    await validateTarget(banner);
    let fullBuffer, mediumBuffer;
    try {
        const image = sharp(req.file.buffer, { limitInputPixels: 20_000_000, failOn: "error" }).rotate();
        const { format, width, height } = await image.metadata();
        if (!["jpeg", "png", "webp"].includes(format) || !width || !height || Math.max(width, height) > 10000) throw badRequest();
        [fullBuffer, mediumBuffer] = await Promise.all([
            image.clone().webp({ quality: 85 }).toBuffer(),
            image.resize({ width: 400, withoutEnlargement: true }).webp({ quality: 60 }).toBuffer()
        ]);
    } catch { throw badRequest(); }
    const base = `banners/${banner.type.toLowerCase()}/${randomUUID()}`;
    const uploaded = [];
    let responseBanner;
    try {
        const full = `${base}_full.webp`;
        const medium = `${base}_med.webp`;
        banner.imageUrl = await uploadToGCS(fullBuffer, full, "image/webp", { signedCatalogRead: true });
        uploaded.push(full);
        banner.imageUrlMedium = await uploadToGCS(mediumBuffer, medium, "image/webp", { signedCatalogRead: true });
        uploaded.push(medium);
        responseBanner = await withBannerImages(banner);
        await banner.save();
    } catch (error) {
        await Promise.allSettled(uploaded.map(deleteFromGCS));
        throw error;
    }
    return res.status(201).json({ success: true, banner: { ...responseBanner, _id: banner._id, createdAt: banner.createdAt, updatedAt: banner.updatedAt } });
});

const seedBanners = handle(async (req, res) => {
    const { banners } = req.body || {};
    if (!Array.isArray(banners) || banners.length > 50) throw badRequest();
    const candidates = banners.map(item => new Banner(bannerFields(item)));
    await Promise.all(candidates.map(validateTarget));
    const results = [];
    for (const banner of candidates) {
        const { title, imageUrl } = banner;
        if (await Banner.exists({ imageUrl })) results.push({ skipped: true, title, imageUrl });
        else {
            await banner.save();
            results.push({ created: true, title, imageUrl });
        }
    }
    return res.json({ success: true, results });
});

module.exports = { getBanners, getAdminBanners, createBanner, updateBanner, deleteBanner, uploadBannerImage, seedBanners };
