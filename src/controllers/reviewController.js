const mongoose = require("mongoose");
const Review = require("../models/Review");
const Product = require("../models/Product");
const Customer = require("../models/Customer");
const Order = require("../models/Order");
const ReviewMediaAsset = require("../models/ReviewMediaAsset");
const {
    verifyReviewMediaOwnership, getReviewMediaReadUrl, promoteReviewMedia, getGcsObjectUrl,
    MAX_REVIEW_IMAGE_BYTES, MAX_REVIEW_VIDEO_BYTES, MAX_REVIEW_BYTES
} = require("../config/gcs");
const {
    claimStagedMedia, releaseStagedMedia, queueReviewMediaForCleanup, cleanupReviewMediaBatch
} = require("../services/reviewMediaLifecycle");

const MAX_PAGE_SIZE = 10;
const MAX_REVIEW_JSON_BYTES = 32 * 1024;
const validUrl = (value) => {
    if (typeof value !== "string" || value.length > 2048) return false;
    try { return new URL(value).protocol === "https:"; } catch { return false; }
};

const reviewView = async (review, { includeStatus = false, isVerifiedCustomer = false } = {}) => ({
    id: String(review._id),
    productId: String(review.productId),
    customerName: review.isAnonymous ? "Anonymous" : ([review.firstName, review.lastName].filter(Boolean).join(" ") || "Customer"),
    isAnonymous: Boolean(review.isAnonymous),
    isVerifiedBuyer: Boolean(review.isVerifiedBuyer),
    isVerifiedCustomer: Boolean(isVerifiedCustomer),
    rating: Number(review.rating) || 5,
    title: review.title || "",
    comment: review.comment || "",
    images: await Promise.all((Array.isArray(review.images) ? review.images : []).map((url) => getReviewMediaReadUrl(url))),
    video: review.video ? await getReviewMediaReadUrl(review.video) : "",
    ...(includeStatus ? { status: review.status, version: review.version || 0 } : {}),
    createdAt: review.createdAt ? review.createdAt.toISOString() : new Date().toISOString(),
    updatedAt: review.updatedAt ? review.updatedAt.toISOString() : null
});

async function loadVerifiedCustomerIds(reviews) {
    const rawIds = [...new Set((reviews || []).map((review) => review?.customerId).filter(Boolean).map((id) => String(id)))];
    if (!rawIds.length) return new Set();
    const idValues = rawIds.flatMap((id) => Customer.idValues(id));
    const customers = await Customer.find({ _id: { $in: idValues } })
        .select("_id isPhoneVerified isProfileComplete")
        .lean();
    return new Set(
        customers
            .filter((customer) => Boolean(customer.isPhoneVerified && customer.isProfileComplete))
            .map((customer) => String(customer._id))
    );
}

async function isVerifiedBuyer(customerId, productId) {
    return Boolean(await Order.exists({
        customerId: String(customerId),
        items: { $elemMatch: { productId: String(productId), itemStatus: "DELIVERED" } }
    }));
}

function pagination(query, maxLimit = 50) {
    const page = Math.min(10000, Math.max(1, Number(query.page) || 1));
    const limit = Math.min(maxLimit, Math.max(1, Number(query.limit) || 10));
    return { page, limit, skip: (page - 1) * limit };
}

exports.getReviewEligibility = async (req, res, next) => {
    try {
        res.set("Cache-Control", "private, no-store");
        if (!mongoose.isObjectIdOrHexString(req.query.productId)) return res.status(400).json({ success: false, message: "A valid productId is required" });
        const [product, customer] = await Promise.all([
            Product.findOne({ _id: req.query.productId, status: "ACTIVE", isDeleted: false }).select("_id").lean(),
            Customer.findByAnyId(req.user.id).select("_id accountStatus").lean()
        ]);
        if (!customer || customer.accountStatus !== "ACTIVE") return res.status(403).json({ success: false, message: "An active customer account is required" });
        if (!product) return res.status(404).json({ success: false, message: "Product not found" });
        const [existing, verifiedBuyer] = await Promise.all([
            Review.findOne({ customerId: customer._id, productId: product._id, isDeleted: false }).select("_id status createdAt").lean(),
            isVerifiedBuyer(customer._id, product._id)
        ]);
        return res.json({ success: true, eligibility: {
            canSubmit: !existing,
            isVerifiedBuyer: verifiedBuyer,
            existingReview: existing ? { id: String(existing._id), status: existing.status, createdAt: existing.createdAt } : null,
            reason: existing ? "REVIEW_ALREADY_EXISTS" : "ELIGIBLE"
        } });
    } catch (error) { return next(error); }
};

exports.getAdminReviews = async (req, res, next) => {
    try {
        res.set("Cache-Control", "private, no-store");
        const { page, limit, skip } = pagination(req.query, 50);
        const filter = { isDeleted: false };
        if (typeof req.query.status === "string" && req.query.status.trim()) filter.status = req.query.status.trim();
        if (req.query.productId !== undefined && req.query.productId !== "") {
            if (typeof req.query.productId !== "string" || !mongoose.isObjectIdOrHexString(req.query.productId)) {
                return res.status(400).json({ success: false, message: "A valid productId is required" });
            }
            filter.productId = new mongoose.Types.ObjectId(req.query.productId);
        }
        if (req.query.rating) filter.rating = Number(req.query.rating);
        const searchTerm = typeof req.query.search === "string" ? req.query.search.trim() : "";
        if (searchTerm) {
            const escaped = searchTerm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const searchRegex = new RegExp(escaped, "i");
            const matchingProducts = await Product.find({ title: searchRegex }).select("_id").lean();
            const matchingProductIds = matchingProducts.map((item) => item._id);
            filter.$or = [
                { title: searchRegex },
                { comment: searchRegex },
                { firstName: searchRegex },
                { lastName: searchRegex },
                ...(matchingProductIds.length ? [{ productId: { $in: matchingProductIds } }] : [])
            ];
        }
        const [total, rows] = await Promise.all([
            Review.countDocuments(filter),
            Review.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean()
        ]);
        const productIds = [...new Set(rows.map((review) => String(review.productId)))];
        const [products, verifiedCustomerIds] = await Promise.all([
            Product.find({ _id: { $in: productIds } }).select("title slug").lean(),
            loadVerifiedCustomerIds(rows)
        ]);
        const productById = new Map(products.map((product) => [String(product._id), product]));
        const reviews = await Promise.all(rows.map(async (review) => ({
            ...await reviewView(review, { includeStatus: true, isVerifiedCustomer: verifiedCustomerIds.has(String(review.customerId)) }),
            customerId: String(review.customerId),
            product: productById.get(String(review.productId)) || null
        })));
        return res.json({ success: true, total, page, limit, pages: Math.ceil(total / limit), reviews });
    } catch (error) { return next(error); }
};

exports.getReviews = async (req, res, next) => {
    try {
        const { productId, rating, hasImages } = req.query;
        if (!mongoose.isObjectIdOrHexString(productId)) {
            return res.status(400).json({ success: false, message: "A valid productId is required" });
        }
        if (!await Product.exists({ _id: productId, status: "ACTIVE", isDeleted: false, variants: { $elemMatch: { isActive: true } } })) {
            return res.status(404).json({ success: false, message: "Product not found" });
        }
        const approved = { productId: new mongoose.Types.ObjectId(productId), status: "APPROVED", isDeleted: false };
        const filter = { ...approved };
        if (rating !== undefined && rating !== "") {
            const ratingNum = Number(rating);
            if (!Number.isInteger(ratingNum) || ratingNum < 1 || ratingNum > 5) {
                return res.status(400).json({ success: false, message: "rating must be an integer from 1 to 5" });
            }
            filter.rating = ratingNum;
        }
        if (hasImages === "true") filter["images.0"] = { $exists: true };

        const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
        const limit = Math.max(1, Math.min(MAX_PAGE_SIZE, Number.parseInt(req.query.limit, 10) || MAX_PAGE_SIZE));
        const ownReview = req.user?.role === "customer" && mongoose.isObjectIdOrHexString(req.user.id)
            ? await Review.findOne({ ...filter, customerId: req.user.id }).lean()
            : null;
        const offset = (page - 1) * limit;
        const otherFilter = ownReview ? { ...filter, _id: { $ne: ownReview._id } } : filter;
        const otherLimit = limit - (ownReview && page === 1 ? 1 : 0);
        const [total, otherReviews, aggregates] = await Promise.all([
            Review.countDocuments(filter),
            otherLimit > 0
                ? Review.find(otherFilter).sort({ createdAt: -1, _id: -1 })
                    .skip(Math.max(0, offset - (ownReview ? 1 : 0))).limit(otherLimit).lean()
                : Promise.resolve([]),
            Review.aggregate([
                { $match: approved },
                { $group: { _id: "$rating", count: { $sum: 1 }, sum: { $sum: "$rating" } } }
            ])
        ]);
        const reviews = ownReview && page === 1 ? [ownReview, ...otherReviews] : otherReviews;

        const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
        let sum = 0;
        let totalReviews = 0;
        for (const row of aggregates) {
            const value = Math.round(Number(row._id));
            if (value >= 1 && value <= 5) distribution[value] = row.count;
            totalReviews += row.count;
            sum += row.sum;
        }
        const stats = {
            averageRating: totalReviews ? Math.round(sum / totalReviews * 100) / 100 : 0,
            totalReviews,
            distribution
        };
        const verifiedCustomerIds = await loadVerifiedCustomerIds(reviews);
        const formatted = await Promise.all(reviews.map(async (review) => ({
            id: review._id.toString(),
            ...(ownReview && String(review._id) === String(ownReview._id) ? { isOwnReview: true } : {}),
            productId: review.productId,
            customerName: review.isAnonymous ? "Anonymous" : ([review.firstName, review.lastName].filter(Boolean).join(" ") || "Customer"),
            isAnonymous: Boolean(review.isAnonymous),
            isVerifiedBuyer: Boolean(review.isVerifiedBuyer),
            isVerifiedCustomer: verifiedCustomerIds.has(String(review.customerId)),
            rating: Number(review.rating) || 5,
            title: review.title || "",
            comment: review.comment || "",
            images: await Promise.all((Array.isArray(review.images) ? review.images : []).map((url) => getReviewMediaReadUrl(url))),
            video: review.video ? await getReviewMediaReadUrl(review.video) : "",
            createdAt: review.createdAt ? review.createdAt.toISOString() : new Date().toISOString()
        })));

        return res.status(200).json({ success: true, count: formatted.length, total, page, limit, pages: Math.ceil(total / limit), stats, reviews: formatted, data: formatted });
    } catch (error) {
        return next(error);
    }
};

exports.createReview = async (req, res, next) => {
    let claimedObjectNames = [];
    let promotionObjectNames = [];
    let ownerId = null;
    try {
        if (!req.user || req.user.role !== "customer" || !req.user.id) return res.status(403).json({ success: false, message: "A customer account is required to submit a review" });
        if (Buffer.byteLength(JSON.stringify(req.body || {}), "utf8") > MAX_REVIEW_JSON_BYTES) {
            return res.status(413).json({ success: false, message: "Review payload exceeds the 32 KB limit" });
        }
        const { productId, isAnonymous = false, rating = 5, title, comment, images = [], video = "" } = req.body || {};
        const anonymous = isAnonymous === true || isAnonymous === "true";
        const reviewTitle = typeof title === "string" ? title.trim() : "";
        const reviewComment = typeof comment === "string" ? comment.trim() : "";
        const ratingNum = Number(rating);

        if (!productId || typeof productId !== "string" || !productId.trim()) return res.status(400).json({ success: false, message: "productId is required" });
        if (!mongoose.isValidObjectId(productId.trim())) return res.status(400).json({ success: false, message: "productId is invalid" });
        const [product, customer] = await Promise.all([
            Product.exists({ _id: productId.trim(), status: "ACTIVE", isDeleted: false }),
            Customer.findByAnyId(req.user.id).select("firstName lastName accountStatus isPhoneVerified isProfileComplete").lean()
        ]);
        if (!product) return res.status(404).json({ success: false, message: "Product not found" });
        if (customer?.accountStatus !== "ACTIVE") return res.status(403).json({ success: false, message: "An active customer account is required" });
        if (!(customer._id instanceof mongoose.Types.ObjectId)) return res.status(409).json({ success: false, message: "This legacy customer account must be migrated before submitting a review" });
        if (!Number.isInteger(ratingNum) || ratingNum < 1 || ratingNum > 5) return res.status(400).json({ success: false, message: "rating must be an integer from 1 to 5" });
        if (!reviewTitle || reviewTitle.length > 120) return res.status(400).json({ success: false, message: "title is required and must be 120 characters or fewer" });
        if (reviewComment.length < 10 || reviewComment.length > 2000) return res.status(400).json({ success: false, message: "comment must be between 10 and 2000 characters" });
        if (!Array.isArray(images) || images.length > 5 || images.some((image) => !validUrl(image))) return res.status(400).json({ success: false, message: "images must contain up to 5 valid HTTPS URLs" });
        if (video && !validUrl(video)) return res.status(400).json({ success: false, message: "video must be a valid HTTPS URL" });
        await Review.init();
        if (await Review.exists({ customerId: customer._id, productId: product._id, isDeleted: false })) {
            return res.status(409).json({ success: false, code: "REVIEW_ALREADY_EXISTS", message: "You already have a review for this product" });
        }

        const submittedMediaUrls = images.map(url => ({ url, type: "image" }));
        if (video) submittedMediaUrls.push({ url: video, type: "video" });
        ownerId = String(customer._id);
        const isVerifiedCustomer = Boolean(customer.isPhoneVerified && customer.isProfileComplete);
        const isVerifiedBuyer = await isVerifiedBuyerForReview(customer._id, product._id);
        const stagedMedia = await Promise.all(submittedMediaUrls.map(({ url, type }) => verifyReviewMediaOwnership(url, req.user.id, type)));
        if (stagedMedia.some(media => !media)) return res.status(400).json({ success: false, message: "Review media must be uploaded by this customer and match its image or video field" });
        if (new Set(stagedMedia.map(media => media.source)).size !== stagedMedia.length) return res.status(400).json({ success: false, message: "Each media upload may only be attached once" });
        const mediaBytes = stagedMedia.reduce((total, media) => total + media.size, 0);
        if (stagedMedia.some(({ size }, index) => size > (index < images.length ? MAX_REVIEW_IMAGE_BYTES : MAX_REVIEW_VIDEO_BYTES))
            || mediaBytes + MAX_REVIEW_JSON_BYTES > MAX_REVIEW_BYTES) {
            return res.status(413).json({ success: false, message: "Review media exceeds the 5 MB image, 40 MB video, or 110 MB total limit" });
        }
        claimedObjectNames = stagedMedia.map((media) => media.source);
        const claimed = await claimStagedMedia(claimedObjectNames, req.user.id);
        if (!claimed) return res.status(400).json({ success: false, message: "Review media is expired, already attached, or no longer available" });
        const reviewId = new mongoose.Types.ObjectId();
        const reviewPrefix = `reviews/${product._id}/${reviewId}`;
        const reviewMedia = stagedMedia.map((media, index) => {
            const filename = index < images.length ? `images/image-${index + 1}` : "video/video";
            const extension = require("node:path").extname(media.source).toLowerCase();
            return { ...media, filename, destination: `${reviewPrefix}/${filename}${extension}` };
        });
        promotionObjectNames = reviewMedia.map(({ destination }) => destination);
        if (reviewMedia.length) await ReviewMediaAsset.insertMany(reviewMedia.map((media) => ({
            objectName: media.destination, customerId: ownerId, reviewId,
            contentType: media.contentType === "image/webp" ? "image/webp" : media.contentType,
            size: media.size, status: "PROMOTING", leaseUntil: new Date(Date.now() + 10 * 60 * 1000)
        })));
        const promotions = await Promise.allSettled(reviewMedia.map((media) =>
            promoteReviewMedia(media, reviewPrefix, media.filename)));
        const promotedMedia = promotions.filter((result) => result.status === "fulfilled" && result.value).map((result) => result.value);
        if (promotions.some((result) => result.status === "rejected" || !result.value)) throw new Error("Review media could not be finalized");
        const finalizedImages = promotedMedia.slice(0, images.length).map((media) => media.url);
        const finalizedVideo = video ? promotedMedia[promotedMedia.length - 1].url : "";
        const responseImages = await Promise.all(finalizedImages.map((url) => getReviewMediaReadUrl(url)));
        const responseVideo = finalizedVideo ? await getReviewMediaReadUrl(finalizedVideo) : "";

        let review;
        await mongoose.connection.transaction(async (session) => {
            [review] = await Review.create([{
                _id: reviewId,
                productId: product._id,
                customerId: customer._id,
                firstName: customer.firstName,
                lastName: customer.lastName,
                isAnonymous: anonymous,
                rating: ratingNum,
                title: reviewTitle,
                comment: reviewComment,
                images: finalizedImages,
                video: finalizedVideo,
                status: "APPROVED",
                isVerifiedBuyer,
                isDeleted: false
            }], { session });
            await Product.refreshRatingSummary(product._id, session);
            if (promotionObjectNames.length) {
                const attached = await ReviewMediaAsset.updateMany({ objectName: { $in: promotionObjectNames }, reviewId, status: "PROMOTING" }, {
                    $set: { status: "ATTACHED" }, $unset: { leaseUntil: "" }
                }, { session });
                const released = await ReviewMediaAsset.updateMany({ objectName: { $in: claimedObjectNames }, customerId: ownerId, status: "ATTACHING" }, {
                    $set: { status: "CLEANUP_PENDING", nextAttemptAt: new Date() },
                    $unset: { leaseUntil: "", expiresAt: "" }
                }, { session });
                if (attached.modifiedCount !== promotionObjectNames.length || released.modifiedCount !== claimedObjectNames.length) {
                    throw Object.assign(new Error("Review media expired while saving. Upload it again."), { status: 409, code: "REVIEW_MEDIA_CLAIM_CONFLICT" });
                }
            }
        });
        await cleanupReviewMediaBatch().catch(() => {});
        return res.status(201).json({ success: true, review: {
            id: review._id.toString(), productId: review.productId,
            customerName: review.customerName, isAnonymous: review.isAnonymous, isVerifiedBuyer, isVerifiedCustomer, status: review.status,
            rating: review.rating, title: review.title, comment: review.comment,
            images: responseImages, video: responseVideo, createdAt: review.createdAt.toISOString()
        } });
    } catch (error) {
        if (promotionObjectNames.length) {
            await ReviewMediaAsset.updateMany({ objectName: { $in: promotionObjectNames }, status: "PROMOTING" }, {
                $set: { status: "CLEANUP_PENDING", nextAttemptAt: new Date() }, $unset: { leaseUntil: "" }
            }).catch(() => {});
        }
        if (claimedObjectNames.length && ownerId) await releaseStagedMedia(claimedObjectNames, ownerId).catch(() => {});
        await cleanupReviewMediaBatch().catch(() => {});
        if (error.code === 11000 && error.keyPattern?.customerId && error.keyPattern?.productId) {
            return res.status(409).json({ success: false, code: "REVIEW_ALREADY_EXISTS", message: "You already have a review for this product" });
        }
        return next(error);
    }
};

async function isVerifiedBuyerForReview(customerId, productId) {
    return Boolean(await Order.exists({
        customerId: String(customerId),
        items: { $elemMatch: { productId: String(productId), itemStatus: "DELIVERED" } }
    }));
}

exports.updateReviewStatus = async (req, res, next) => {
    try {
        const review = await moderateReview(req.params.id, { status: req.body.status });
        if (!review) return res.status(404).json({ success: false, message: "Review not found" });
        return res.json({ success: true, review: { id: String(review._id), status: review.status } });
    } catch (error) { return next(error); }
};

// Deletion remains exclusively available to authenticated administrators in routes/reviews.js.
exports.deleteReview = async (req, res, next) => {
    try {
        const review = await moderateReview(req.params.id, { isDeleted: true });
        if (!review) {
            const deleted = await Review.exists({ _id: req.params.id, isDeleted: true });
            if (deleted) return res.status(200).json({ success: true, duplicate: true, message: "Review was already deleted" });
            return res.status(404).json({ success: false, message: "Review not found" });
        }
        await cleanupReviewMediaBatch().catch(() => {});
        return res.status(200).json({ success: true, message: "Review deleted successfully" });
    } catch (error) {
        return next(error);
    }
};

function moderateReview(id, changes) {
    return mongoose.connection.transaction(async session => {
        const review = await Review.findOneAndUpdate(
            { _id: id, isDeleted: false },
            { $set: changes, $inc: { version: 1 } },
            { session, new: true, runValidators: true }
        );
        if (review) {
            await Product.refreshRatingSummary(review.productId, session);
            if (changes.isDeleted) await queueReviewMediaForCleanup(review._id, session);
        }
        return review;
    });
}
