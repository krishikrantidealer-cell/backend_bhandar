const express = require("express");
const { cachePublic } = require("../services/publicCache");
const router = express.Router();
const validateRequest = require("../middleware/validateRequest");
const { authMiddleware, adminMiddleware } = require("../middleware/auth");
const { adminWriteRateLimiter } = require("../middleware/rateLimiter");
const {
    getCollections,
    getCollectionBySlug,
    getAdminCollections,
    getAdminCollectionById,
    createCollection,
    updateCollection,
    deleteCollection,
    setCollectionProducts
} = require("../controllers/collectionController");

const validateCollectionSlug = validateRequest({ params: { slug: { type: "string", required: true, nonEmpty: true, maxLength: 120 } } });
const validateAdminCollectionId = validateRequest({ params: { id: { type: "string", required: true, pattern: /^[a-fA-F0-9]{24}$/ } } });
const validateAdminCollectionList = validateRequest({ query: {
    page: { type: "integer", min: 1 }, limit: { type: "integer", min: 1, max: 500 },
    status: { type: "string", enum: ["ALL", "ACTIVE", "INACTIVE"] },
    search: { type: "string", maxLength: 200 },
    sort: { type: "string", enum: ["priority", "name_asc", "name_desc", "oldest"] }
} });
const validateCollectionWrite = validateRequest({ body: {
    version: { type: "integer", min: 0 },
    name: { type: "string", required: true, nonEmpty: true, maxLength: 120 },
    slug: { type: "string", maxLength: 120 }, description: { type: "string", maxLength: 5000 },
    priority: { type: "integer", min: 0 }, isActive: { type: "boolean" }, showInCollections: { type: "boolean" },
    showOnHome: { type: "boolean" }, homeOrder: { type: "integer", min: 0 },
    bannerTitle: { type: "string", maxLength: 160 }, bannerImage: { type: "string", maxLength: 2048 },
    stripBanner: { type: "string", maxLength: 2048 }, headingType: { type: "string", enum: ["strip_banner", "text", "both"] },
    subCollections: { type: "array", maxItems: 100 }
} });
const validateCollectionProducts = validateRequest({ body: {
    productIds: { type: "array", required: true, maxItems: 3000 }
} });

// Public
router.get("/", cachePublic("taxonomy", 45), getCollections);
router.get("/homepage/collections", cachePublic("taxonomy", 45), require("../controllers/collectionController").getHomeCollections);
// Admin reads must precede the public /:slug route.
router.get("/admin", authMiddleware, adminMiddleware, validateAdminCollectionList, getAdminCollections);
router.get("/admin/:id", authMiddleware, adminMiddleware, validateAdminCollectionId, getAdminCollectionById);
router.get("/:slug", validateCollectionSlug, cachePublic("taxonomy", 45), getCollectionBySlug);

// Admin (Protected)
router.post("/", authMiddleware, adminMiddleware, adminWriteRateLimiter, validateCollectionWrite, createCollection);
router.put("/:id/products", authMiddleware, adminMiddleware, adminWriteRateLimiter,
    validateAdminCollectionId, validateCollectionProducts, setCollectionProducts);
router.put("/:id", authMiddleware, adminMiddleware, adminWriteRateLimiter, validateCollectionWrite, updateCollection);
router.delete("/:id", authMiddleware, adminMiddleware, adminWriteRateLimiter, deleteCollection);

module.exports = router;
