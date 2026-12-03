const { Storage } = require("@google-cloud/storage");
const path = require("path");
const { createHmac, timingSafeEqual } = require("node:crypto");
const logger = require("./logger");

const projectId = process.env.GCS_PROJECT_ID;
const bucketName = process.env.GCS_BUCKET_NAME;
const reviewBucketName = process.env.GCS_REVIEW_BUCKET_NAME || "krishi-bhandar-products-reviews-media-us";
const MAX_REVIEW_IMAGE_BYTES = 5_000_000;
const MAX_REVIEW_VIDEO_BYTES = 40_000_000;
const MAX_REVIEW_BYTES = 110_000_000;
const keyFilename = process.env.GCS_KEYFILE_PATH ? path.resolve(process.env.GCS_KEYFILE_PATH) : undefined;

let storage;
try {
    storage = keyFilename ? new Storage({ projectId, keyFilename }) : new Storage({ projectId });
} catch (error) {
    logger.error("dependency.gcs.initialization_failed", { errorName: error?.name });
}
const productBucket = storage?.bucket("krishi-bhandar-products-media-us");
const blogBucket = storage?.bucket("krishi-bhandar-blogs-media-us");
const bucket = storage && bucketName && ![reviewBucketName, blogBucket?.name].includes(bucketName) ? storage.bucket(bucketName) : productBucket;
const reviewBucket = storage?.bucket(reviewBucketName);

function bucketForDestination(destination) {
    if (destination.startsWith("reviews/")) return reviewBucket;
    if (destination.startsWith("products/")) return productBucket;
    if (destination.startsWith("blogs/")) return blogBucket;
    return bucket;
}

const reviewOwnerHash = (customerId) => createHmac("sha256", process.env.REDIS_KEY_HMAC_SECRET || process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET || "")
    .update(String(customerId)).digest("hex");

const uploadToGCS = async (buffer, destination, contentType, options = {}) => {
    const target = options.privateRead ? reviewBucket : bucketForDestination(destination);
    if (!target) throw new Error("GCS Bucket is not initialized. Check your credentials.");
    const file = target.file(destination);
    const signedOnly = options.privateRead || options.signedCatalogRead || target === blogBucket;
    const cacheControl = signedOnly
        ? "private, no-store" : "public, max-age=31536000, immutable";
    const metadata = { contentType, cacheControl };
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
            return /^blogs\/[a-f0-9-]{36}\.webp$/.test(key) ? { target: blogBucket, key } : null;
        }
        const target = name === productBucket?.name ? productBucket
            : name === bucket?.name ? bucket : name === reviewBucket?.name ? reviewBucket : null;
        if (!target) return null;
        const cataloguePdf = target !== reviewBucket && /^categories\/catalogue\/[a-f0-9-]{36}\.pdf$/.test(key);
        const product = /^products\/[a-f0-9-]{36}(?:\.(?:jpeg|png|webp)|-original\.(?:jpeg|png|webp)|-(?:mid|low)\.webp)$/.test(key);
        const catalog = target !== reviewBucket && /^(?:categories(?:\/(?:banner|icon))?|collections(?:\/(?:banner|strip|subcollection))?|crops|blogs|strip_banners|banners|storefront)\/[a-f0-9-]{36}\.webp$/.test(key);
        const banner = target !== reviewBucket && /^banners\/(?:home|category|exclusive)\/[a-f0-9-]{36}_(?:full|med)\.webp$/.test(key);
        return product || catalog || banner || cataloguePdf ? { target, key } : null;
    } catch { return null; }
};

const canonicalCatalogImage = value => {
    const asset = catalogImageKey(value);
    return asset ? `https://storage.googleapis.com/${asset.target.name}/${asset.key}` : value;
};

const signCatalogImage = async value => {
    const asset = catalogImageKey(value);
    if (!asset) return value;
    try {
        const [url] = await asset.target.file(asset.key).getSignedUrl({
            version: "v4", action: "read", expires: Date.now() + 6 * 60 * 60 * 1000,
            ...(asset.key.endsWith(".pdf") ? { responseDisposition: 'attachment; filename="category-catalogue.pdf"' } : {})
        });
        return url;
    } catch (cause) {
        throw Object.assign(new Error("Catalog image signing unavailable", { cause }), { status: 503 });
    }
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

const deleteFromGCS = async (destination) => {
    const target = bucketForDestination(destination);
    if (!target) throw new Error("GCS Bucket is not initialized. Check your credentials.");
    await target.file(destination).delete({ ignoreNotFound: true });
};

module.exports = { storage, bucket, reviewBucket, uploadToGCS, deleteFromGCS, getReviewMediaDestination, getReviewMediaReadUrl, getGcsObjectUrl, verifyReviewMediaOwnership, promoteReviewMedia, deleteReviewMediaIfOwned, MAX_REVIEW_IMAGE_BYTES, MAX_REVIEW_VIDEO_BYTES, MAX_REVIEW_BYTES };
module.exports.canonicalCatalogImage = canonicalCatalogImage;
module.exports.productBucket = productBucket;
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
