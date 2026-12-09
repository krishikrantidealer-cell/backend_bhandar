const express = require("express");
const { cachePublic } = require("../services/publicCache");
const router = express.Router();
const validateRequest = require("../middleware/validateRequest");
const { authMiddleware, adminMiddleware } = require("../middleware/auth");
const { adminWriteRateLimiter } = require("../middleware/rateLimiter");
const {
    getAllCategories,
    getCategoryById,
    getAdminCategories,
    getAdminCategoryById,
    createCategory,
    updateCategory,
    deleteCategory
} = require("../controllers/categoryController");

const validateCategoryId = validateRequest({ params: { id: { type: "string", required: true, nonEmpty: true, maxLength: 120 } } });
const validateAdminCategoryId = validateRequest({ params: { id: { type: "string", required: true, pattern: /^[a-fA-F0-9]{24}$/ } } });
const validateAdminCategoryList = validateRequest({ query: {
    page: { type: "integer", min: 1 }, limit: { type: "integer", min: 1, max: 500 },
    status: { type: "string", enum: ["ALL", "ACTIVE", "INACTIVE"] },
    search: { type: "string", maxLength: 200 },
    sort: { type: "string", enum: ["display_order", "name_asc", "name_desc", "newest"] }
} });
const validateCategoryWrite = validateRequest({ body: {
    version: { type: "integer", min: 0 },
    name: { type: "string", required: true, nonEmpty: true, maxLength: 120 },
    slug: { type: "string", maxLength: 120 }, description: { type: "string", maxLength: 5000 },
    displayOrder: { type: "integer", min: 0 }, isActive: { type: "boolean" },
    bannerTitle: { type: "string", maxLength: 160 }, bannerImage: { type: "string", maxLength: 2048 },
    mainImage: { type: "string", maxLength: 2048 }, cataloguePdf: { type: "string", maxLength: 2048 },
    subCategories: { type: "array", maxItems: 100 }
} });

// Public
router.get("/", cachePublic("taxonomy", 45), getAllCategories);
// Admin reads must precede the public /:id route.
router.get("/admin", authMiddleware, adminMiddleware, validateAdminCategoryList, getAdminCategories);
router.get("/admin/:id", authMiddleware, adminMiddleware, validateAdminCategoryId, getAdminCategoryById);
router.get("/:id", validateCategoryId, cachePublic("taxonomy", 45), getCategoryById);

// Admin (Protected)
router.post("/", authMiddleware, adminMiddleware, adminWriteRateLimiter, validateCategoryWrite, createCategory);
router.put("/:id", authMiddleware, adminMiddleware, adminWriteRateLimiter, validateCategoryWrite, updateCategory);
router.delete("/:id", authMiddleware, adminMiddleware, adminWriteRateLimiter, deleteCategory);

module.exports = router;
