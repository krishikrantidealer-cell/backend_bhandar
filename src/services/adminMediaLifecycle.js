const crypto = require("node:crypto");
const mongoose = require("mongoose");
const Category = require("../models/Category");
const Blog = require("../models/Blog");
const Banner = require("../models/Banner");
const Collection = require("../models/Collection");
const Product = require("../models/Product");
const Order = require("../models/Order");
const AdminMediaCleanup = require("../models/AdminMediaCleanup");
const { canonicalTaxonomyImage, catalogImageKey, deleteFromGCS, productBucket, blogBucket, bannerBucket } = require("../config/gcs");
const logger = require("../config/logger");

const CATEGORY_FIELDS = ["mainImage", "bannerImage", "cataloguePdf"];
const CLEANUP_LEASE_MS = 60 * 1000;
const MAX_CLEANUP_BATCH = 25;
const ADMIN_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
const BANNER_FIELDS = ["imageUrl", "imageUrlMedium"];
const COLLECTION_FIELDS = ["bannerImage", "stripBanner", "subCollections.image"];
const bucketForMedia = type => type === "BLOG" ? blogBucket : type === "BANNER" ? bannerBucket : productBucket;
const assetUrl = (type, key) => `https://storage.googleapis.com/${bucketForMedia(type)?.name || ""}/${key.split("/").map(encodeURIComponent).join("/")}`;

function collectBlogImageUrls(blog) {
    const urls = new Set();
    if (typeof blog?.featuredImage?.url === "string" && blog.featuredImage.url) urls.add(blog.featuredImage.url);
    const visit = value => {
        if (!value || typeof value !== "object") return;
        if (Array.isArray(value)) { value.forEach(visit); return; }
        if (value.type === "image" && typeof value.attrs?.src === "string" && value.attrs.src) urls.add(value.attrs.src);
        Object.values(value).forEach(visit);
    };
    visit(blog?.content?.body);
    return [...urls];
}

function mediaObjectKey(mediaType, value) {
    const canonical = canonicalTaxonomyImage(String(value || "").trim());
    const asset = canonical ? catalogImageKey(canonical) : null;
    if (!asset) return null;
    if (mediaType === "CATEGORY" && asset.target === productBucket && asset.key.startsWith("categories/")) return asset.key;
    if (mediaType === "COLLECTION" && asset.target === productBucket && asset.key.startsWith("collections/")) return asset.key;
    if (mediaType === "BANNER" && asset.target === bannerBucket) return asset.key;
    if (mediaType === "BLOG" && asset.target === blogBucket && /^(?:blogs|blogs_main_image)\//.test(asset.key)) return asset.key;
    return null;
}

const MANAGED_TYPES = ["CATEGORY", "COLLECTION", "BANNER", "BLOG"];
function mediaEntries(type, doc) {
    const values = type === "CATEGORY" ? CATEGORY_FIELDS.map(field => doc?.[field])
        : type === "BANNER" ? BANNER_FIELDS.map(field => doc?.[field])
            : type === "COLLECTION" ? [doc?.bannerImage, doc?.stripBanner, ...(doc?.subCollections || []).map(child => child.image)]
                : collectBlogImageUrls(doc);
    const entries = new Map();
    for (const value of values) {
        if (!value) continue;
        for (const mediaType of MANAGED_TYPES) {
            const objectName = mediaObjectKey(mediaType, value);
            if (objectName) {
                entries.set(objectName, mediaType);
                break;
            }
        }
    }
    return entries;
}

function collectReplacedMediaKeys(type, previousDoc, nextDoc = null) {
    return [...removedMedia(type, previousDoc, nextDoc).keys()];
}

function removedMedia(type, previousDoc, nextDoc) {
    const kept = mediaEntries(type, nextDoc);
    return new Map([...mediaEntries(type, previousDoc)].filter(([key]) => !kept.has(key)));
}

async function enqueueReplacedMedia(type, previousDoc, nextDoc = null, session = null) {
    const removed = removedMedia(type, previousDoc, nextDoc);
    for (const [objectName, mediaType] of removed) {
        const options = session ? { session } : {};
        const busy = await AdminMediaCleanup.updateOne({ objectName, status: "PROCESSING" },
            { $set: { recheck: true } }, options);
        if (busy?.matchedCount) continue;
        try {
            await AdminMediaCleanup.updateOne(
                { objectName, status: { $ne: "PROCESSING" } },
                { $set: { mediaType, status: "PENDING", nextAttemptAt: new Date(), leaseUntil: null, leaseToken: "", lastCleanupError: "" }, $unset: { recheck: "" }, $setOnInsert: { objectName } },
                { upsert: true, ...options }
            );
        } catch (error) {
            // A concurrent worker may already hold this unique object key.
            if (error?.code !== 11000 || session) throw error;
            await AdminMediaCleanup.updateOne({ objectName, status: "PROCESSING" }, { $set: { recheck: true } });
        }
    }
    return removed.size;
}

async function registerStagedAdminMedia(mediaType, objectName) {
    if (mediaObjectKey(mediaType, assetUrl(mediaType, objectName)) !== objectName) {
        throw Object.assign(new Error("Invalid managed image object name"), { code: "INVALID_OBJECT_NAME" });
    }
    await AdminMediaCleanup.updateOne({ objectName, status: { $ne: "PROCESSING" } }, {
        $set: { mediaType, status: "STAGED", expiresAt: new Date(Date.now() + ADMIN_UPLOAD_TTL_MS), leaseUntil: null, leaseToken: "", lastCleanupError: "" },
        $setOnInsert: { objectName }
    }, { upsert: true });
}

const registerStagedBlogMedia = objectName => registerStagedAdminMedia("BLOG", objectName);

async function attachAdminMedia(type, previousDoc, nextDoc, session) {
    for (const [objectName, mediaType] of removedMedia(type, nextDoc, previousDoc)) {
        const job = await AdminMediaCleanup.findOne({ objectName, mediaType }).session(session).lean();
        if (!job) continue; // Existing URLs may predate staging.
        if (job.status === "PROCESSING" || job.deleted) {
            throw Object.assign(new Error("This upload is no longer available. Upload it again."), { status: 409, code: "MEDIA_UPLOAD_UNAVAILABLE" });
        }
        // Share a document write with the cleanup worker, so attachment and cleanup cannot claim it together.
        await AdminMediaCleanup.updateOne({ _id: job._id }, {
            $set: { status: "DONE", deleted: false, completedAt: new Date(), leaseUntil: null, leaseToken: "" },
            $unset: { nextAttemptAt: "", expiresAt: "" },
        }, { session });
    }
}

const enqueueCategoryMediaCleanup = (previousDoc, nextDoc, session) => enqueueReplacedMedia("CATEGORY", previousDoc, nextDoc, session);
const enqueueBlogMediaCleanup = (previousDoc, nextDoc, session) => enqueueReplacedMedia("BLOG", previousDoc, nextDoc, session);

function eligibleCleanupQuery(now) {
    return { $or: [
        { status: "PENDING", $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }] },
        { status: "STAGED", expiresAt: { $lte: now } },
        { status: "PROCESSING", leaseUntil: { $lte: now } }
    ] };
}

async function isMediaStillReferenced(_job, canonicalUrl) {
    // Include historical signed URLs and references pasted into a different media slot.
    const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const incoming = [...new Set([canonicalUrl, decodeURI(canonicalUrl)])].map(escape);
    const match = new RegExp(`^(?:${incoming.join("|")})(?:\\?|$)`);
    const check = (model, fields) => model.exists({ $or: fields.map(field => ({ [field]: match })) });
    const references = await Promise.all([
        check(Category, CATEGORY_FIELDS),
        check(Collection, COLLECTION_FIELDS),
        check(Banner, BANNER_FIELDS),
        check(Product, ["productImages.originalObjectName", "productImages.midObjectName", "productImages.lowObjectName"]),
        check(Order, ["items.productSnapshot.imageObjectName"]),
    ]);
    if (references.some(Boolean)) return true;
    if (await Blog.exists({ "featuredImage.url": match })) return true;
    // Inline images can be nested in rich content. Stream the projection so
    // cleanup does not load every article into memory. Query failure aborts deletion.
    const rows = Blog.find({ "content.body": { $exists: true } })
        .select("content.body").maxTimeMS(5000).lean().cursor({ batchSize: 32 });
    for await (const blog of rows) {
        if (collectBlogImageUrls(blog).some(url => canonicalTaxonomyImage(url) === canonicalUrl)) return true;
    }
    return false;
}

async function cleanupAdminMediaBatch(limit = MAX_CLEANUP_BATCH) {
    const boundedLimit = Math.max(1, Math.min(MAX_CLEANUP_BATCH, Number(limit) || MAX_CLEANUP_BATCH));
    let processed = 0;
    for (let i = 0; i < boundedLimit; i += 1) {
        const now = new Date();
        const leaseToken = crypto.randomUUID();
        const job = await AdminMediaCleanup.findOneAndUpdate(eligibleCleanupQuery(now), {
            $set: { status: "PROCESSING", leaseUntil: new Date(now.getTime() + CLEANUP_LEASE_MS), leaseToken }
        }, { new: true, sort: { nextAttemptAt: 1, createdAt: 1 } });
        if (!job) break;
        processed += 1;
        try {
            const canonical = assetUrl(job.mediaType, job.objectName);
            if (mediaObjectKey(job.mediaType, canonical) !== job.objectName) {
                throw Object.assign(new Error("Invalid managed media object"), { code: "INVALID_OBJECT_NAME" });
            }
            const deleted = !await isMediaStillReferenced(job, canonical);
            if (deleted) await deleteFromGCS(job.objectName, job.mediaType === "BANNER" ? { bannerBucket: true } : undefined);
            const lease = { _id: job._id, status: "PROCESSING", leaseToken };
            const finished = await AdminMediaCleanup.updateOne({ ...lease, ...(!deleted ? { recheck: { $ne: true } } : {}) }, {
                $set: { status: "DONE", deleted, completedAt: new Date(), leaseUntil: null, leaseToken: "", lastCleanupError: "" },
                $unset: { nextAttemptAt: "", expiresAt: "", recheck: "" }
            });
            if (!deleted && finished?.matchedCount === 0) {
                await AdminMediaCleanup.updateOne({ ...lease, recheck: true }, {
                    $set: { status: "PENDING", nextAttemptAt: new Date(), leaseUntil: null, leaseToken: "" },
                    $unset: { recheck: "" },
                });
            }
        } catch (error) {
            const attempts = (job.cleanupAttempts || 0) + 1;
            const backoffMs = Math.min(60 * 60 * 1000, 1000 * (2 ** Math.min(attempts, 12)));
            await AdminMediaCleanup.updateOne({ _id: job._id, status: "PROCESSING", leaseToken }, {
                $set: {
                    status: "PENDING", leaseUntil: null, leaseToken: "", cleanupAttempts: attempts,
                    nextAttemptAt: new Date(Date.now() + backoffMs),
                    lastCleanupError: String(error?.code || error?.name || "GCS_ERROR").slice(0, 80)
                }
            });
            logger.error("admin_media.cleanup_retry_scheduled", { cleanupId: String(job._id), mediaType: job.mediaType, attempt: attempts, errorName: error?.name });
        }
    }
    return processed;
}

function startAdminMediaCleanupWorker(intervalMs = 60 * 1000) {
    let runningTask;
    const timer = setInterval(async () => {
        if (runningTask || mongoose.connection.readyState !== 1) return;
        runningTask = cleanupAdminMediaBatch()
            .catch(error => logger.error("admin_media.cleanup_worker_failed", { errorName: error?.name }))
            .finally(() => { runningTask = undefined; });
    }, intervalMs);
    timer.unref();
    return async () => {
        clearInterval(timer);
        await runningTask;
    };
}

module.exports = {
    collectBlogImageUrls, collectReplacedMediaKeys, enqueueCategoryMediaCleanup, enqueueBlogMediaCleanup, registerStagedBlogMedia,
    enqueueReplacedMedia, registerStagedAdminMedia, attachAdminMedia,
    cleanupAdminMediaBatch, startAdminMediaCleanupWorker
};
