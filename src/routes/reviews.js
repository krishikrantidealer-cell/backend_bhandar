const express = require("express");
const { cachePublic } = require("../services/publicCache");
const router = express.Router();
const reviewController = require("../controllers/reviewController");
const { authMiddleware, optionalAuthMiddleware, adminMiddleware } = require("../middleware/auth");
const validateRequest = require("../middleware/validateRequest");
const { adminWriteRateLimiter } = require("../middleware/rateLimiter");

const validateReviewQuery = validateRequest({ query: {
    productId: { type: "string", required: true, nonEmpty: true, maxLength: 64 },
    page: { type: "integer", min: 1, max: 10000 },
    limit: { type: "integer", min: 1, max: 10 },
    rating: { type: "integer", min: 1, max: 5 },
    hasImages: { type: "string", enum: ["", "true", "false"] },
} });

const validateReviewBody = validateRequest({ body: {
    productId: { type: "string", required: true, nonEmpty: true, maxLength: 64 },
    isAnonymous: { type: ["boolean", "string"], enum: [true, false, "true", "false"] },
    rating: { type: "integer", min: 1, max: 5 },
    title: { type: "string", required: true, nonEmpty: true, maxLength: 120 },
    comment: { type: "string", required: true, minLength: 10, maxLength: 2000 },
    images: { type: "array", maxItems: 5 },
    video: { type: "string", maxLength: 2048 },
} });

const validateReviewId = validateRequest({
    params: { id: { type: "string", required: true, pattern: /^[a-fA-F0-9]{24}$/ } }
});
const customerOnly = (req, res, next) => req.user?.role === "customer" ? next()
    : res.status(403).json({ success: false, message: "Customer account required" });
const allowQueryKeys = (...allowed) => (req, res, next) => {
    const unknown = Object.keys(req.query || {}).filter((key) => !allowed.includes(key));
    if (unknown.length) return res.status(400).json({ success: false, code: "REQUEST_VALIDATION", message: "Unsupported query parameter" });
    return next();
};

const validateEligibilityQuery = validateRequest({ query: {
    productId: { type: "string", required: true, pattern: /^[a-fA-F0-9]{24}$/ }
} });

const validateAdminReviewQuery = validateRequest({ query: {
    page: { type: "integer", min: 1, max: 10000 },
    limit: { type: "integer", min: 1, max: 50 },
    status: { type: "string", enum: ["PENDING", "APPROVED", "REJECTED"] },
    productId: { type: "string", pattern: /^[a-fA-F0-9]{24}$/ },
    rating: { type: "integer", min: 1, max: 5 },
    search: { type: "string", maxLength: 100 }
} });

router.get("/eligibility", authMiddleware, customerOnly, allowQueryKeys("productId"), validateEligibilityQuery, reviewController.getReviewEligibility);
router.get("/admin", authMiddleware, adminMiddleware, allowQueryKeys("page", "limit", "status", "productId", "rating", "search"), validateAdminReviewQuery, reviewController.getAdminReviews);
const publicReviewCache = cachePublic("reviews", 15);
router.get("/", validateReviewQuery, (req, res, next) => {
    res.vary("Authorization");
    if (!req.headers.authorization) return publicReviewCache(req, res, next);
    res.set("Cache-Control", "private, no-store");
    return optionalAuthMiddleware(req, res, next);
}, reviewController.getReviews);
router.post("/", authMiddleware, validateReviewBody, reviewController.createReview);

router.patch("/:id/status", authMiddleware, adminMiddleware, adminWriteRateLimiter, validateReviewId, validateRequest({
    body: { status: { type: "string", required: true, enum: ["APPROVED", "PENDING", "REJECTED"] } }
}), reviewController.updateReviewStatus);

// Protected route: strictly admin-only deletion of reviews
router.delete("/:id", authMiddleware, adminMiddleware, adminWriteRateLimiter, validateReviewId, reviewController.deleteReview);

module.exports = router;
