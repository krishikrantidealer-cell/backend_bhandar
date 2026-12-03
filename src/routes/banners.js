const express = require("express");
const { cachePublic } = require("../services/publicCache");
const router = express.Router();
const multer = require("multer");
const { authMiddleware, adminMiddleware } = require("../middleware/auth");
const { adminWriteRateLimiter } = require("../middleware/rateLimiter");
const validateRequest = require("../middleware/validateRequest");
const {
    getBanners,
    getAdminBanners,
    createBanner,
    updateBanner,
    deleteBanner,
    uploadBannerImage,
    seedBanners,
} = require("../controllers/bannerController");

const validateBannerQuery = validateRequest({ query: {
    type: { type: "string", pattern: /^(home|hero|category|exclusive|promotional|strip|popup)$/i },
    status: { type: "string", enum: ["ALL", "ACTIVE", "INACTIVE"] },
} });

// In-memory multer for GCS upload (no disk writes needed)
const upload = multer({ storage: multer.memoryStorage(), limits: {
    fileSize: 8 * 1024 * 1024, files: 1, fields: 8, fieldSize: 4096, parts: 9
} });

// ─── Public ───────────────────────────────────────────────────────────────────
// GET /api/banners?type=home    → home carousel banners
// GET /api/banners?type=category → category grid banners
// GET /api/banners              → all active banners
router.get("/", validateBannerQuery, cachePublic("banners", 45), getBanners);

// ─── Admin (Protected: Admin Only) ───────────────────────────────────────────
// GET /api/banners/admin         → all banners (active + inactive) for admin
router.get("/admin", authMiddleware, adminMiddleware, validateBannerQuery, getAdminBanners);

// POST /api/banners              → create banner (provide imageUrl manually)
router.post("/", authMiddleware, adminMiddleware, createBanner);

// POST /api/banners/upload        → upload image to GCS + create banner
router.post("/upload", authMiddleware, adminMiddleware, adminWriteRateLimiter, upload.single("image"), uploadBannerImage);

// POST /api/banners/seed          → seed banners with pre-existing imageUrls
router.post("/seed", authMiddleware, adminMiddleware, seedBanners);

// PUT  /api/banners/:id           → update banner
router.put("/:id", authMiddleware, adminMiddleware, updateBanner);

// DELETE /api/banners/:id         → delete banner
router.delete("/:id", authMiddleware, adminMiddleware, deleteBanner);

module.exports = router;
