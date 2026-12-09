const express = require("express");
const router = express.Router();
const multer = require("multer");
const mongoose = require("mongoose");
const {
    uploadToGCS, deleteFromGCS, getReviewMediaReadUrl, deleteReviewMediaIfOwned, signCatalogImage,
    MAX_REVIEW_BYTES, MAX_REVIEW_IMAGE_BYTES, MAX_REVIEW_VIDEO_BYTES
} = require("../config/gcs");
const { encodeAdminImages, stageAdminAsset, stageBannerImages, normalizePlacement } = require("../services/adminImageUpload");
const { authMiddleware, adminMiddleware } = require("../middleware/auth");
const { adminWriteRateLimiter } = require("../middleware/rateLimiter");
const Review = require("../models/Review");
const ReviewMediaAsset = require("../models/ReviewMediaAsset");
const { registerStagedMedia } = require("../services/reviewMediaLifecycle");
const sharp = require("sharp");

const MAX_GENERIC_BYTES = 8 * 1024 * 1024;
const MAX_CATALOGUE_PDF_BYTES = 10 * 1024 * 1024;
const ADMIN_IMAGE_FOLDERS = new Set(["products", "categories", "collections", "crops", "banners", "blogs", "blogs_main_image", "strip_banners", "storefront"]);
const TAXONOMY_IMAGE_PREFIXES = new Map([
    ["category-banner", "categories/categories_banners"],
    ["category-main", "categories/categories_main"],
    ["category-icon", "categories/categories_main"],
    ["collection-banner", "collections/collections_mainImage"],
    ["collection-main", "collections/collections_mainImage"],
    ["collection-strip", "collections/collections_banners"],
    ["subcollection-image", "collections/subcollection"]
]);
const compactTaxonomySlots = new Set(["category-main", "category-icon", "collection-main", "subcollection-image"]);

const boundedMemoryStorage = {
    _handleFile(req, file, callback) {
        const limit = file.fieldname === "reviewImage" ? MAX_REVIEW_IMAGE_BYTES : file.fieldname === "video" ? MAX_REVIEW_VIDEO_BYTES : MAX_GENERIC_BYTES;
        let size = 0;
        const chunks = [];
        let settled = false;
        file.stream.on("data", (chunk) => {
            if (settled) return;
            size += chunk.length;
            req.reviewMediaBytes = (req.reviewMediaBytes || 0) + chunk.length;
            if (size > limit || req.reviewMediaBytes > MAX_REVIEW_BYTES) {
                const error = new multer.MulterError("LIMIT_FILE_SIZE", file.fieldname);
                error.statusCode = 413;
                settled = true;
                callback(error);
                return;
            }
            chunks.push(chunk);
        });
        file.stream.on("error", (error) => { if (!settled) { settled = true; callback(error); } });
        file.stream.on("end", () => { if (!settled) { settled = true; callback(null, { buffer: Buffer.concat(chunks), size }); } });
    },
    _removeFile(_req, file, callback) { delete file.buffer; callback(null); }
};

const upload = multer({
    storage: boundedMemoryStorage,
    limits: { files: 7, fields: 2, fieldSize: 4096, parts: 9 }
});

const hasImageSignature = (buffer, mime) => {
    if (mime === "image/jpeg") return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    if (mime === "image/png") return buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    if (mime === "image/webp") return buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP";
    return false;
};
const hasVideoSignature = (buffer, mime) => {
    if (mime === "video/webm") return buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    if (mime === "video/mp4" || mime === "video/quicktime") return buffer.toString("ascii", 4, 8) === "ftyp";
    return false;
};

const safeFolder = (value) => {
    const folder = String(value || "images").replace(/\\/g, "/").split("/").filter(Boolean);
    if (!folder.length || folder.some((part) => part === "." || part === ".." || !/^[a-zA-Z0-9_-]+$/.test(part))) return null;
    return folder.join("/");
};

const parseUpload = upload.fields([
    { name: "file", maxCount: 1 },
    { name: "image", maxCount: 1 },
    { name: "reviewImage", maxCount: 5 },
    { name: "video", maxCount: 1 }
]);

router.delete("/reviews", authMiddleware, async (req, res, next) => {
    try {
        if (req.user.role !== "customer") return res.status(403).json({ success: false, message: "Review media removal requires a customer account" });
        const { images = [], video = "" } = req.body || {};
        if (!Array.isArray(images) || images.length > 5 || (video && typeof video !== "string") || images.length + (video ? 1 : 0) > 6) return res.status(400).json({ success: false, message: "Invalid review media cleanup request" });
        const urls = [...images, ...(video ? [video] : [])];
        if (urls.some((url) => typeof url !== "string" || !url) || new Set(urls).size !== urls.length || !urls.length) return res.status(400).json({ success: false, message: "Review media URLs are required and must be unique" });
        if (await Review.exists({ $or: [{ images: { $in: urls } }, { video: { $in: urls } }] })) {
            return res.status(409).json({ success: false, message: "Media already attached to a review cannot be removed here" });
        }
        const ownership = await Promise.all(urls.map((url) => deleteReviewMediaIfOwned(url, req.user.id, true)));
        if (ownership.some((result) => !result)) return res.status(403).json({ success: false, message: "Review media does not belong to this customer" });
        const destinations = ownership.filter((destination) => destination !== "__already_deleted__");
        if (new Set(destinations).size !== destinations.length) return res.status(400).json({ success: false, message: "Review media must be unique" });
        if (destinations.length) {
            const conflict = () => Object.assign(new Error("Review media is currently being submitted or is already attached"), { status: 409 });
            await mongoose.connection.transaction(async session => {
                const match = { objectName: { $in: destinations }, customerId: String(req.user.id) };
                const registered = await ReviewMediaAsset.find(match).session(session).select("status").lean();
                if (registered.some(asset => asset.status !== "STAGED")) throw conflict();
                const queued = await ReviewMediaAsset.updateMany({ ...match, status: "STAGED" }, {
                    $set: { status: "CLEANUP_PENDING", nextAttemptAt: new Date() }, $unset: { expiresAt: "" }
                }, { session });
                if (queued.modifiedCount !== registered.length) throw conflict();
            });
        }
        try {
            await Promise.all(destinations.map((destination) => deleteFromGCS(destination)));
            await ReviewMediaAsset.updateMany({ objectName: { $in: destinations }, customerId: String(req.user.id), status: "CLEANUP_PENDING" }, {
                $set: { status: "CLEANED", deleteAfter: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000) },
                $unset: { nextAttemptAt: "", leaseUntil: "", expiresAt: "" }
            });
            return res.status(200).json({ success: true, message: "Review media removed" });
        } catch (error) {
            return res.status(202).json({ success: true, code: "MEDIA_CLEANUP_QUEUED", message: "Review media removal is queued for retry" });
        }
    } catch (error) { return next(error); }
});

const parseImageRequest = (req, res, next) => parseUpload(req, res, (error) => {
    if (!error) return next();
    if (error.statusCode) error.status = error.statusCode;
    else if (!(error instanceof multer.MulterError)) error.status = 400;
    return next(error);
});

const handleUpload = async (req, res, next) => {
    const uploadedDestinations = [];
    try {
        const files = req.files || {};
        const folder = req.taxonomyImagePrefix || safeFolder(req.body?.folder);
        if (!folder) return res.status(400).json({ success: false, message: "Invalid upload folder" });
        const isReviewUpload = folder === "reviews";
        if (!isReviewUpload && folder.split("/")[0].toLowerCase() === "reviews") {
            return res.status(400).json({ success: false, message: "Use the reviews folder for review uploads" });
        }
        if (isReviewUpload && req.user.role !== "customer") return res.status(403).json({ success: false, message: "Review media uploads require a customer account" });
        if (!isReviewUpload && req.user.role !== "admin") return res.status(403).json({ success: false, message: "Catalog image uploads require the administrator account" });
        if (!isReviewUpload && !req.taxonomyImagePrefix && !ADMIN_IMAGE_FOLDERS.has(folder)) return res.status(400).json({ success: false, message: "Unsupported administrator image folder" });
        const images = [...(files.reviewImage || []), ...(files.image || []), ...(files.file || [])];
        const videos = files.video || [];
        if (!images.length && !videos.length) return res.status(400).json({ success: false, message: "No file provided" });
        if (!isReviewUpload && (images.length !== 1 || videos.length)) return res.status(400).json({ success: false, message: "Generic uploads accept one image only" });
        if (isReviewUpload && (images.length > 5 || videos.length > 1 || images.length + videos.length > 6)) return res.status(400).json({ success: false, message: "A review can contain up to 5 images and 1 video" });
        if (isReviewUpload && (files.file || files.image) && images.length > 1) return res.status(400).json({ success: false, message: "Use reviewImage fields for review photos" });
        if (isReviewUpload && images.some(file => file.size > MAX_REVIEW_IMAGE_BYTES)) {
            return res.status(413).json({ success: false, message: "Review images may be up to 5 MB each" });
        }
        if (isReviewUpload && images.some(file => !hasImageSignature(file.buffer, file.mimetype))) {
            return res.status(400).json({ success: false, message: "Review photos must be valid JPEG, PNG, or WebP files" });
        }
        const catalogImageType = isReviewUpload ? null : ["image/jpeg", "image/png", "image/webp"]
            .find(type => hasImageSignature(images[0].buffer, type));
        if (!isReviewUpload && !catalogImageType) {
            return res.status(400).json({ success: false, message: "Catalog images must be valid JPEG, PNG, or WebP files" });
        }
        if (videos.length) {
            const file = videos[0];
            if (!["video/mp4", "video/webm", "video/quicktime"].includes(file.mimetype) || !hasVideoSignature(file.buffer, file.mimetype)) {
                return res.status(400).json({ success: false, message: "Review video must be valid MP4, WebM, or MOV" });
            }
        }

        if (folder === "products") {
            const original = images[0].buffer;
            if (original.length > 8 * 1024 * 1024) {
                return res.status(413).json({ success: false, message: "Product images may be up to 8 MB" });
            }
            const processor = sharp(original, { limitInputPixels: 20_000_000, failOn: "error" });
            let mid, low, originalWidth;
            try {
                const { width, height, orientation } = await processor.metadata();
                if (!width || !height || Math.max(width, height) > 10000) throw new Error("Invalid dimensions");
                originalWidth = orientation >= 5 && orientation <= 8 ? height : width;
                const resize = (size, quality) => processor.clone().rotate()
                    .resize(size, size, { fit: "inside", withoutEnlargement: true }).webp({ quality }).toBuffer({ resolveWithObject: true });
                [mid, low] = await Promise.all([resize(1200, 82), resize(400, 65)]);
            } catch {
                return res.status(400).json({ success: false, message: "Invalid product image or dimensions" });
            }
            const productImage = {};
            const previews = {};
            const imageId = require("node:crypto").randomUUID();
            for (const [field, bytes, type, imageWidth] of [
                ["originalObjectName", original, catalogImageType, originalWidth],
                ["midObjectName", mid.data, "image/webp", mid.info.width],
                ["lowObjectName", low.data, "image/webp", low.info.width],
            ]) {
                const size = field.replace("ObjectName", "");
                const key = `products/${imageId}-${size}.${type.split("/")[1]}`;
                productImage[field] = await uploadToGCS(bytes, key, type, { signedCatalogRead: true, imageWidth });
                uploadedDestinations.push(key);
                previews[field] = await signCatalogImage(productImage[field]);
            }
            const url = previews.originalObjectName;
            return res.status(201).json({ success: true, productImage, previews, url, imageUrl: url,
                fileUrl: url, location: url, images: [url], video: "", media: { images: [url], video: "" } });
        }

        if (!isReviewUpload) {
            const [bytes] = await encodeAdminImages(images[0].buffer, [req.adminImageSize || 1600]);
            const destination = `${folder}/${require("node:crypto").randomUUID()}.webp`;
            const prefix = folder.split("/")[0];
            const mediaType = prefix === "categories" ? "CATEGORY" : prefix === "collections" ? "COLLECTION"
                : ["blogs", "blogs_main_image"].includes(prefix) ? "BLOG" : null;
            const asset = mediaType ? await stageAdminAsset(mediaType, bytes, destination) : null;
            const objectUrl = asset?.objectUrl || await uploadToGCS(bytes, destination, "image/webp", { signedCatalogRead: true });
            if (!asset) uploadedDestinations.push(destination);
            const url = asset?.url || await signCatalogImage(objectUrl);
            return res.status(201).json({ success: true, objectUrl, url, imageUrl: url, fileUrl: url,
                location: url, images: [url], video: "", media: { images: [url], video: "" } });
        }

        const imageUrls = [];
        for (const file of images) {
            let buffer;
            try {
                const image = sharp(file.buffer, { limitInputPixels: 20_000_000, failOn: "error" });
                const { width, height } = await image.metadata();
                if (!width || !height || Math.max(width, height) > 10000) throw new Error("Invalid dimensions");
                buffer = await image.rotate().resize(1600, 1600, { fit: "inside", withoutEnlargement: true })
                    .webp({ quality: 82, effort: 4 }).toBuffer();
            } catch {
                throw Object.assign(new Error("Uploaded image is invalid or corrupted"), { status: 400, code: "INVALID_IMAGE" });
            }
            if (buffer.length > MAX_REVIEW_IMAGE_BYTES) {
                throw Object.assign(new Error("Processed review images may be up to 5 MB each"), { status: 413 });
            }
            const destination = `reviews/pending/${require("node:crypto").randomUUID()}.webp`;
            const url = await uploadToGCS(buffer, destination, "image/webp", { customerId: req.user.id, privateRead: true });
            uploadedDestinations.push(destination);
            await registerStagedMedia({ objectName: destination, customerId: req.user.id, contentType: "image/webp", size: buffer.length });
            imageUrls.push(await getReviewMediaReadUrl(url));
        }

        let videoUrl = "";
        if (videos.length) {
            const file = videos[0];
            const ext = file.mimetype === "video/webm" ? "webm" : file.mimetype === "video/quicktime" ? "mov" : "mp4";
            const destination = `reviews/pending/${require("node:crypto").randomUUID()}.${ext}`;
            const storedUrl = await uploadToGCS(file.buffer, destination, file.mimetype, { customerId: req.user.id, privateRead: true });
            uploadedDestinations.push(destination);
            await registerStagedMedia({ objectName: destination, customerId: req.user.id, contentType: file.mimetype, size: file.size });
            videoUrl = await getReviewMediaReadUrl(storedUrl);
        }
        return res.status(201).json({ success: true, images: imageUrls, video: videoUrl, media: { images: imageUrls, video: videoUrl }, ...(imageUrls.length === 1 && !videoUrl ? { url: imageUrls[0], imageUrl: imageUrls[0], fileUrl: imageUrls[0], location: imageUrls[0] } : {}) });
    } catch (error) {
        await Promise.allSettled(uploadedDestinations.map((destination) => deleteFromGCS(destination)));
        const pendingReviewMedia = uploadedDestinations.filter((destination) => destination.startsWith("reviews/pending/"));
        if (pendingReviewMedia.length) await ReviewMediaAsset.updateMany({ objectName: { $in: pendingReviewMedia }, status: "STAGED" }, {
            $set: { status: "CLEANUP_PENDING", nextAttemptAt: new Date() }, $unset: { expiresAt: "" }
        }).catch(() => {});
        if (error.statusCode) error.status = error.statusCode;
        return next(error);
    }
};

router.post("/banner", authMiddleware, adminMiddleware, adminWriteRateLimiter,
    (req, res, next) => parseUpload(req, res, err => {
        if (err) {
            err.status = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
            return next(err);
        }
        return next();
    }),
    async (req, res, next) => {
        const files = [...(req.files?.file || []), ...(req.files?.image || [])];
        const file = files[0];
        if (!file || files.length !== 1) return res.status(400).json({ success: false, message: "Upload one banner image" });
        if (!["image/jpeg", "image/png", "image/webp"].some(type => hasImageSignature(file.buffer, type))) {
            return res.status(400).json({ success: false, message: "Invalid banner image file" });
        }
        const placement = normalizePlacement(req.body?.placement || req.body?.type || "HOME");
        try {
            if (req.files?.reviewImage || req.files?.video) return res.status(400).json({ success: false, message: "Upload one banner image" });
            return res.status(201).json({ success: true, ...await stageBannerImages(file.buffer, placement) });
        } catch (error) { return next(error); }
    });

router.post("/taxonomy/category-catalogue", authMiddleware, adminMiddleware, adminWriteRateLimiter,
    multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_CATALOGUE_PDF_BYTES, files: 1, fields: 0 } }).single("file"),
    async (req, res, next) => {
        const bytes = req.file?.buffer;
        if (!bytes || !/^%PDF-[12]\.\d(?:\r|\n)/.test(bytes.toString("ascii", 0, 12)) ||
            !/%%EOF\s*$/.test(bytes.subarray(-1024).toString("latin1"))) {
            return res.status(400).json({ success: false, message: "Upload a valid PDF catalogue" });
        }
        const key = `categories/categories_cataloguePdf/${require("node:crypto").randomUUID()}.pdf`;
        try {
            return res.status(201).json({ success: true, ...await stageAdminAsset("CATEGORY", bytes, key, "application/pdf") });
        } catch (error) { return next(error); }
    });

router.post("/taxonomy/:slot", authMiddleware, adminMiddleware, adminWriteRateLimiter,
    (req, res, next) => {
        req.taxonomyImagePrefix = TAXONOMY_IMAGE_PREFIXES.get(req.params.slot);
        if (!req.taxonomyImagePrefix) {
            return res.status(404).json({ success: false, message: "Unknown catalog image slot" });
        }
        req.adminImageSize = compactTaxonomySlots.has(req.params.slot) ? 800 : 1600;
        return next();
    }, parseImageRequest, handleUpload);

router.post("/", authMiddleware, (req, res, next) =>
    req.user.role === "admin" ? adminWriteRateLimiter(req, res, next) : next(), parseImageRequest, handleUpload);

module.exports = router;
