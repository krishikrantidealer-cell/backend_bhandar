const { Storage } = require("@google-cloud/storage");
const path = require("path");
const { createHmac, timingSafeEqual } = require("node:crypto");
const logger = require("./logger");

const projectId = process.env.GCS_PROJECT_ID;
const bucketName = process.env.GCS_BUCKET_NAME;
const bannerBucketName = process.env.GCS_BANNER_BUCKET_NAME || "krishi-bhandar-banners-promotions-media-us";
const reviewBucketName = process.env.GCS_REVIEW_BUCKET_NAME || "krishi-bhandar-products-reviews-media-us";
const MAX_REVIEW_IMAGE_BYTES = 5_000_000;
const MAX_REVIEW_VIDEO_BYTES = 40_000_000;
const MAX_REVIEW_BYTES = 110_000_000;
const PRODUCT_IMAGE_CACHE_CONTROL = "private, max-age=3600";
const BANNER_IMAGE_CACHE_CONTROL = "private, max-age=3600";
const PRODUCT_IMAGE_KEY = /^products\/[a-f0-9-]{36}(?:\.(?:jpeg|png|webp)|-original\.(?:jpeg|png|webp)|-(?:mid|low)\.webp)$/;
const productSignedUrls = new Map();
const bannerSignedUrls = new Map();
const productImageWidths = new Map();
const keyFilename = process.env.GCS_KEYFILE_PATH ? path.resolve(process.env.GCS_KEYFILE_PATH) : undefined;

let storage;
try {
    storage = keyFilename ? new Storage({ projectId, keyFilename }) : new Storage({ projectId });
} catch (error) {
    logger.error("dependency.gcs.initialization_failed", { errorName: error?.name });
}
const productBucket = storage?.bucket("krishi-bhandar-products-media-us");
const blogBucket = storage?.bucket("krishi-bhandar-blogs-media-us");
const bannerBucket = storage?.bucket(bannerBucketName);
const bucket = storage && bucketName && ![reviewBucketName, blogBucket?.name, bannerBucket?.name].includes(bucketName) ? storage.bucket(bucketName) : productBucket;
const reviewBucket = storage?.bucket(reviewBucketName);

function bucketForDestination(destination) {
    if (destination.startsWith("reviews/")) return reviewBucket;
    if (destination.startsWith("products/") || destination.startsWith("categories/") || destination.startsWith("collections/")) return productBucket;
    if (destination.startsWith("blogs/") || destination.startsWith("blogs_main_image/")) return blogBucket;
    return bucket;
}

const reviewOwnerHash = (customerId) => createHmac("sha256", process.env.REDIS_KEY_HMAC_SECRET || process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET || "")
    .update(String(customerId)).digest("hex");

const uploadToGCS = async (buffer, destination, contentType, options = {}) => {
    const target = options.bannerBucket ? bannerBucket : options.privateRead ? reviewBucket : bucketForDestination(destination);
    if (!target) throw new Error("GCS Bucket is not initialized. Check your credentials.");
    const file = target.file(destination);
    const signedOnly = options.privateRead || options.signedCatalogRead || target === blogBucket || target === bannerBucket;
    const cacheControl = signedOnly
        ? target === bannerBucket ? BANNER_IMAGE_CACHE_CONTROL : "private, no-store"
        : "public, max-age=31536000, immutable";
    const metadata = { contentType, cacheControl: options.signedCatalogRead && target === productBucket && PRODUCT_IMAGE_KEY.test(destination)
        ? PRODUCT_IMAGE_CACHE_CONTROL : cacheControl };
    if (options.imageWidth) metadata.metadata = { pixelWidth: String(options.imageWidth) };
    if (options.customerId) metadata.metadata = { reviewOwnerHash: reviewOwnerHash(options.customerId) };
    await file.save(buffer, { metadata, resumable: false, preconditionOpts: { ifGenerationMatch: 0 } });
    if (!signedOnly) {
        try { await file.makePublic(); } catch (error) { logger.warn("dependency.gcs.public_access_policy_managed", { errorName: error?.name }); }
    }
    return `https://storage.googleapis.com/${target.name}/${destination}`;
};

const catalogImageKey = value => {
    if (typeof value !== "string") return null;
    try {
        const url = new URL(value);
        if (url.origin !== "https://storage.googleapis.com") return null;
        const [, name, ...segments] = url.pathname.split("/");
        const key = segments.join("/");
        if (name === blogBucket?.name) {
            return /^(?:blogs|blogs_main_image)\/[a-f0-9-]{36}\.webp$/.test(key) ? { target: blogBucket, key } : null;
        }
        if (name === bannerBucket?.name) {
            const decodedKey = decodeURIComponent(key);
            return /^[a-z0-9 _-]{2,80}\/[a-f0-9-]{36}(?:_(?:full|med))?\.webp$/i.test(decodedKey)
                ? { target: bannerBucket, key: decodedKey }
                : null;
        }
        const target = name === productBucket?.name ? productBucket
            : name === bucket?.name ? bucket : name === reviewBucket?.name ? reviewBucket : null;
        if (!target) return null;
        const cataloguePdf = target !== reviewBucket && /^categories\/(?:categories_cataloguePdf|catalogue)\/[a-f0-9-]{36}\.pdf$/.test(key);
        const product = target !== reviewBucket && PRODUCT_IMAGE_KEY.test(key);
        const catalog = target !== reviewBucket && /^(?:categories(?:\/(?:categories_banners|categories_main|banner|icon))?|collections(?:\/(?:collections_mainImage|collections_banners|banner|strip|subcollection))?|crops|blogs|strip_banners|banners|storefront)\/[a-f0-9-]{36}\.webp$/.test(key);
        const banner = target !== reviewBucket && /^banners\/(?:home|category|exclusive)\/[a-f0-9-]{36}_(?:full|med)\.webp$/.test(key);
        return product || catalog || banner || cataloguePdf ? { target, key } : null;
    } catch { return null; }
};

const canonicalCatalogImage = value => {
    const asset = catalogImageKey(value);
    return asset ? `https://storage.googleapis.com/${asset.target.name}/${asset.key.split("/").map(encodeURIComponent).join("/")}` : value;
};

const signCatalogImage = async (value, expiresMs = 6 * 60 * 60 * 1000) => {
    const asset = catalogImageKey(value);
    if (!asset) return value;
    const ttl = asset.target === bannerBucket ? 7 * 24 * 60 * 60 * 1000 : expiresMs;
    const cache = asset.target === bannerBucket ? bannerSignedUrls
        : asset.target === productBucket && PRODUCT_IMAGE_KEY.test(asset.key) && ttl === 6 * 60 * 60 * 1000
            ? productSignedUrls : null;
    const cacheKey = cache ? asset.key : null;
    const now = Date.now();
    const cached = cacheKey && cache.get(cacheKey);
    if (cached && cached.reuseUntil > now) return cached.url;
    const url = (async () => {
      try {
        const [url] = await asset.target.file(asset.key).getSignedUrl({
            version: "v4", action: "read", expires: now + ttl,
            ...(asset.key.endsWith(".pdf") ? { responseDisposition: 'attachment; filename="category-catalogue.pdf"' } : {})
        });
        return url;
      } catch (cause) {
        throw Object.assign(new Error("Catalog image signing unavailable", { cause }), { status: 503 });
      }
    })();
    if (cacheKey) {
        cache.delete(cacheKey);
        if (cache.size >= 10000) cache.delete(cache.keys().next().value);
        cache.set(cacheKey, { url, reuseUntil: now + ttl - 60 * 60 * 1000 });
        void url.catch(() => { if (cache.get(cacheKey)?.url === url) cache.delete(cacheKey); });
    }
    return url;
};

const getReviewMediaDestination = (url, name = reviewBucketName) => {
    if (!name || typeof url !== "string") return null;
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== "https:" || parsed.hostname !== "storage.googleapis.com") return null;
        const prefix = `/${name}/reviews/`;
        if (!parsed.pathname.startsWith(prefix)) return null;
        const destination = `reviews/${decodeURIComponent(parsed.pathname.slice(prefix.length))}`;
        return !destination.slice("reviews/".length).split("/").some((part) => !part || part === "." || part === "..") ? destination : null;
    } catch { return null; }
};

const getReviewMediaReadUrl = async (url, expiresInHours = 24) => {
    const current = getReviewMediaDestination(url);
    const destination = current || getReviewMediaDestination(url, bucketName ?? "");
    if (!destination) return url;
    const sourceBucket = current ? reviewBucket : bucket;
    if (!sourceBucket) throw new Error("GCS Bucket is not initialized. Check your credentials.");
    try {
        const [signedUrl] = await sourceBucket.file(destination).getSignedUrl({
            version: "v4",
            action: "read",
            expires: Date.now() + expiresInHours * 60 * 60 * 1000,
        });
        return signedUrl;
    } catch (cause) {
        logger.error("dependency.gcs.review_media_signing_failed", { errorName: cause?.name });
        throw Object.assign(new Error("Review media delivery is temporarily unavailable", { cause }), { status: 503, code: "REVIEW_MEDIA_UNAVAILABLE" });
    }
};

const getGcsObjectUrl = (destination) => `https://storage.googleapis.com/${reviewBucketName}/${destination}`;

const promoteReviewMedia = async ({ source, generation }, reviewPrefix, filename) => {
    const destination = `${reviewPrefix}/${filename}${path.extname(source).toLowerCase()}`;
    // Keep the original available until the review saves, and strip ownership metadata from the served copy.
    await reviewBucket.file(source, { generation }).copy(reviewBucket.file(destination), {
        metadata: {},
        cacheControl: "private, no-store"
    });
    return { source, destination, url: getGcsObjectUrl(destination) };
};

const verifyReviewMediaOwnership = async (url, customerId, mediaType) => {
    const destination = getReviewMediaDestination(url);
    if (!reviewBucket || !destination?.startsWith("reviews/pending/") || !customerId) return null;
    try {
        const [metadata] = await reviewBucket.file(destination).getMetadata();
        if (mediaType && !metadata.contentType?.startsWith(`${mediaType}/`)) return null;
        const expected = Buffer.from(reviewOwnerHash(customerId), "hex");
        const actual = Buffer.from(metadata.metadata?.reviewOwnerHash || "", "hex");
        const size = Number(metadata.size);
        return actual.length === expected.length && timingSafeEqual(actual, expected) && Number.isSafeInteger(size) && size > 0
            ? { source: destination, size, generation: metadata.generation, contentType: metadata.contentType }
            : null;
    } catch (error) {
        if (Number(error?.code) === 404) return null;
        logger.error("dependency.gcs.review_media_metadata_failed", { errorName: error?.name, code: error?.code });
        throw Object.assign(new Error("Review media verification is temporarily unavailable", { cause: error }), { status: 503, code: "REVIEW_MEDIA_UNAVAILABLE" });
    }
};

const deleteReviewMediaIfOwned = async (url, customerId, dryRun = false) => {
    const destination = getReviewMediaDestination(url);
    if (!reviewBucket || !destination || !destination.startsWith("reviews/pending/") || !customerId) return false;
    try {
        const file = reviewBucket.file(destination);
        const [metadata] = await file.getMetadata();
        const expected = Buffer.from(reviewOwnerHash(customerId), "hex");
        const actual = Buffer.from(metadata.metadata?.reviewOwnerHash || "", "hex");
        if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return false;
        if (dryRun) return destination;
        await file.delete({ ignoreNotFound: true });
        return true;
    } catch (error) {
        if (Number(error?.code) === 404) return "__already_deleted__";
        logger.error("dependency.gcs.review_media_ownership_check_failed", { errorName: error?.name, code: error?.code });
        throw Object.assign(new Error("Review media cleanup is temporarily unavailable", { cause: error }), { status: 503, code: "REVIEW_MEDIA_UNAVAILABLE" });
    }
};

const deleteFromGCS = async (destination, options = {}) => {
    const target = options.bannerBucket ? bannerBucket : bucketForDestination(destination);
    if (!target) throw new Error("GCS Bucket is not initialized. Check your credentials.");
    await target.file(destination).delete({ ignoreNotFound: true });
};

module.exports = { storage, bucket, bannerBucket, reviewBucket, uploadToGCS, deleteFromGCS, getReviewMediaDestination, getReviewMediaReadUrl, getGcsObjectUrl, verifyReviewMediaOwnership, promoteReviewMedia, deleteReviewMediaIfOwned, MAX_REVIEW_IMAGE_BYTES, MAX_REVIEW_VIDEO_BYTES, MAX_REVIEW_BYTES };
module.exports.canonicalCatalogImage = canonicalCatalogImage;
module.exports.catalogImageKey = catalogImageKey;
module.exports.productBucket = productBucket;
module.exports.PRODUCT_IMAGE_CACHE_CONTROL = PRODUCT_IMAGE_CACHE_CONTROL;
module.exports.BANNER_IMAGE_CACHE_CONTROL = BANNER_IMAGE_CACHE_CONTROL;
module.exports.PRODUCT_IMAGE_KEY = PRODUCT_IMAGE_KEY;
module.exports.readProductImageWidth = async value => {
    const asset = catalogImageKey(value);
    if (!asset || asset.target !== productBucket || !PRODUCT_IMAGE_KEY.test(asset.key)) return undefined;
    const cached = productImageWidths.get(asset.key);
    if (cached && cached.until > Date.now()) return cached.width;
    if (productImageWidths.size >= 10000) productImageWidths.delete(productImageWidths.keys().next().value);
    const width = asset.target.file(asset.key).getMetadata()
        .then(([metadata]) => {
            const pixels = Number(metadata.metadata?.pixelWidth);
            return Number.isSafeInteger(pixels) && pixels > 0 && pixels <= 10000 ? pixels : undefined;
        }).catch(() => undefined);
    productImageWidths.set(asset.key, { width, until: Date.now() + 15 * 60 * 1000 });
    void width.then(pixels => {
        if (pixels === undefined && productImageWidths.get(asset.key)?.width === width) {
            productImageWidths.get(asset.key).until = Date.now() + 60 * 1000;
        }
    });
    return width;
};
module.exports.blogBucket = blogBucket;
module.exports.signCatalogImage = signCatalogImage;
module.exports.canonicalTaxonomyImage = canonicalCatalogImage;
module.exports.signTaxonomyImage = signCatalogImage;
module.exports.signCommittedTaxonomyImage = async value => {
    try {
        return await signCatalogImage(value);
    } catch (error) {
        logger.warn("catalog.saved_media_preview_unavailable", { errorName: error?.name });
        return value;
    }
};
