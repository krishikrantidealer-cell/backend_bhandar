const { randomUUID } = require("node:crypto");
const sharp = require("sharp");
const { uploadToGCS, signCatalogImage, canonicalCatalogImage } = require("../config/gcs");
const { registerStagedAdminMedia } = require("./adminMediaLifecycle");

const normalizePlacement = value => String(value || "").trim().toUpperCase().replace(/[\s-]+/g, "_");
const isPromotionalPlacement = value => /^PROMOTIONAL(?:_|$)/.test(normalizePlacement(value));

function bannerFolderForPlacement(placement) {
    const normalized = normalizePlacement(placement);
    if (!/^[A-Z0-9_]{2,40}$/.test(normalized)) return null;
    if (normalized === "HOME" || normalized === "HERO") return "home carousel_banner";
    if (normalized === "CATEGORY") return "category_banner";
    if (normalized === "EXCLUSIVE") return "exclusive_banners";
    if (isPromotionalPlacement(normalized)) return "promotional_banners";
    return `${normalized.toLowerCase()}_banners`;
}

async function encodeAdminImages(bytes, widths, quality = 82) {
    try {
        const image = sharp(bytes, { limitInputPixels: 20_000_000, failOn: "error" });
        const { format, width, height } = await image.metadata();
        if (!["jpeg", "png", "webp"].includes(format) || !width || !height || Math.max(width, height) > 10000) {
            throw new Error("Unsupported image format or dimensions");
        }
        return await Promise.all(widths.map(size => image.clone().rotate()
            .resize(size, size, { fit: "inside", withoutEnlargement: true })
            .webp({ quality, effort: 4 }).toBuffer()));
    } catch (cause) {
        throw Object.assign(new Error("Uploaded image is invalid or corrupted"), { status: 400, code: "INVALID_IMAGE", cause });
    }
}

async function stageAdminAsset(mediaType, bytes, key, contentType = "image/webp") {
    // Record cleanup first so a disconnect or later signing failure cannot leave an untracked object.
    await registerStagedAdminMedia(mediaType, key);
    const stored = await uploadToGCS(bytes, key, contentType, { signedCatalogRead: true, bannerBucket: mediaType === "BANNER" });
    const objectUrl = canonicalCatalogImage(stored);
    return { objectUrl, url: await signCatalogImage(objectUrl) };
}

async function stageBannerImages(bytes, placement) {
    const folder = bannerFolderForPlacement(placement);
    if (!folder) throw Object.assign(new Error("Invalid banner placement name"), { status: 400 });
    const normalizedPlacement = normalizePlacement(placement);
    const widths = normalizedPlacement === "PROMOTIONAL_HOME_FOOTER" ? [2170, 1085] : [1600, 800];
    const [full, compact] = await encodeAdminImages(bytes, widths, 85);
    const base = `${folder}/${randomUUID()}`;
    const image = await stageAdminAsset("BANNER", full, `${base}_full.webp`);
    const medium = await stageAdminAsset("BANNER", compact, `${base}_med.webp`);
    return { ...image, imageUrl: image.url, imageUrlMedium: medium.url, mediumObjectUrl: medium.objectUrl, folder, placement };
}

module.exports = { encodeAdminImages, stageAdminAsset, stageBannerImages, bannerFolderForPlacement, normalizePlacement, isPromotionalPlacement };
