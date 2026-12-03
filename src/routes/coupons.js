const express = require("express");
const router = express.Router();
const validateRequest = require("../middleware/validateRequest");
const { authMiddleware, adminMiddleware } = require("../middleware/auth");
const { adminWriteRateLimiter } = require("../middleware/rateLimiter");
const {
    getAllCoupons,
    getAdminCoupons,
    getCouponByCode,
    createCoupon,
    updateCoupon,
    deleteCoupon
} = require("../controllers/couponController");

const validateCouponListQuery = validateRequest({ query: {
    page: { type: "integer", min: 1 },
    limit: { type: "integer", min: 1, max: 250 },
    search: { type: "string", maxLength: 200 },
    status: { type: "string", enum: ["ACTIVE", "INACTIVE", "EXPIRED", "active", "inactive", "expired"] },
} });
const validateCouponCode = validateRequest({ params: { code: { type: "string", required: true, nonEmpty: true, maxLength: 64 } } });
const validateCouponId = validateRequest({ params: { id: { type: "string", required: true, nonEmpty: true, maxLength: 64 } } });

// GET /api/coupons        — list all coupons (public)
router.get("/", validateCouponListQuery, getAllCoupons);
router.get("/admin/list", authMiddleware, adminMiddleware, validateRequest({ query: {
    page: { type: "integer", min: 1, max: 1000 },
    limit: { type: "integer", min: 1, max: 100 },
    search: { type: "string", maxLength: 64 },
    status: { type: "string", enum: ["ACTIVE", "INACTIVE", "SCHEDULED", "EXPIRED"] }
} }), (_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); }, getAdminCoupons);

// POST /api/coupons       — create a new coupon (admin only)
router.post("/", authMiddleware, adminMiddleware, adminWriteRateLimiter, createCoupon);

// PUT /api/coupons/:id    — update coupon (admin only)
router.put("/:id", authMiddleware, adminMiddleware, validateCouponId, adminWriteRateLimiter, updateCoupon);

// DELETE /api/coupons/:id — delete coupon (admin only)
router.delete("/:id", authMiddleware, adminMiddleware, validateCouponId, adminWriteRateLimiter, deleteCoupon);

// GET /api/coupons/:code  — retrieve coupon details by code (public)
router.get("/:code", validateCouponCode, getCouponByCode);

module.exports = router;
