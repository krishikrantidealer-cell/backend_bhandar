const express = require("express");
const { cachePublic } = require("../services/publicCache");
const router = express.Router();
const validateRequest = require("../middleware/validateRequest");
const { authMiddleware, adminMiddleware } = require("../middleware/auth");
const {
    getAllProducts,
    getProductByHandle,
    getProductsByCategory,
    createProduct,
    updateProduct,
    deleteProduct,
    getAdminProducts,
    getAdminProductById,
    setProductFeatured,
    restoreProduct,
    getInventoryAdjustments,
    adjustInventory,
    getFeaturedLayout,
    saveFeaturedLayout,
} = require("../controllers/productController");
const { adminWriteRateLimiter } = require("../middleware/rateLimiter");

const validateProductListQuery = validateRequest({ query: {
    featured: { type: "string", enum: ["true"] },
    page: { type: "integer", min: 1, max: 10000 },
    limit: { type: "integer", min: 1, max: 500 },
    category: { type: "string", maxLength: 120 },
    categoryId: { type: "string", maxLength: 64 },
    collection: { type: "string", maxLength: 120 },
    collectionId: { type: "string", maxLength: 64 },
    search: { type: "string", maxLength: 200 },
    technical: { type: "string", enum: ["true", "false"] },
    status: { type: "string", maxLength: 32 },
    buy1get1: { type: "string", enum: ["true", "false"] },
    sort: { type: "string", enum: [
        "price_asc", "price-asc", "price_desc", "price-desc",
        "title_asc", "title-asc", "title_desc", "title-desc",
        "a-z", "z-a", "oldest", "newest", "popularity", "featured", "home"
    ] },
} });
const validateHandle = validateRequest({ params: { handle: { type: "string", required: true, nonEmpty: true, maxLength: 200 } } });
const validateAdminProductQuery = validateRequest({ query: {
    page: { type: "integer", min: 1 }, limit: { type: "integer", min: 1, max: 500 },
    status: { type: "string", enum: ["ALL", "ACTIVE", "INACTIVE", "DRAFT"] },
    availability: { type: "string", enum: ["IN_STOCK", "OUT_OF_STOCK", "LOW_STOCK"] },
    includeDeleted: { type: "string", enum: ["true", "false"] },
    featured: { type: "string", enum: ["true", "false"] },
    categoryId: { type: "string", maxLength: 24, pattern: /^[a-fA-F0-9]{24}$/ },
    collectionId: { type: "string", maxLength: 24, pattern: /^[a-fA-F0-9]{24}$/ },
    search: { type: "string", maxLength: 200 },
    sort: { type: "string", enum: ["newest", "oldest", "title_asc", "title_desc", "featured", "stock_asc", "stock_desc"] },
} });
const validateProductAndVariant = validateRequest({ params: {
    id: { type: "string", required: true, pattern: /^[a-fA-F0-9]{24}$/ },
    variantId: { type: "string", required: true, pattern: /^[a-fA-F0-9]{24}$/ },
} });
const validateProductId = validateRequest({ params: { id: { type: "string", required: true, pattern: /^[a-fA-F0-9]{24}$/ } } });
const validateFeaturedUpdate = validateRequest({ body: {
    isFeatured: { type: "boolean", required: true },
} });
const validateStockAdjustment = validateRequest({ body: {
    adjustmentId: { type: "string", required: true, pattern: /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i },
    delta: { type: "integer", required: true, min: -1000000, max: 1000000 },
    reason: { type: "string", required: true, nonEmpty: true, minLength: 3, maxLength: 300 },
} });
const validateInventoryHistoryQuery = validateRequest({ query: {
    page: { type: "integer", min: 1 }, limit: { type: "integer", min: 1, max: 100 },
} });

// Admin catalog endpoints. Keep these before the public /:handle route.
router.get("/admin", authMiddleware, adminMiddleware, validateAdminProductQuery, getAdminProducts);
router.get("/admin/featured-layout", authMiddleware, adminMiddleware, getFeaturedLayout);
router.put("/admin/featured-layout", authMiddleware, adminMiddleware, adminWriteRateLimiter, saveFeaturedLayout);
router.get("/admin/:id", authMiddleware, adminMiddleware, validateProductId, getAdminProductById);
router.patch("/admin/:id/featured", authMiddleware, adminMiddleware, adminWriteRateLimiter,
    validateProductId, validateFeaturedUpdate, setProductFeatured);
router.patch("/admin/:id/restore", authMiddleware, adminMiddleware, adminWriteRateLimiter,
    validateProductId, restoreProduct);
router.get("/admin/:id/variants/:variantId/stock-adjustments", authMiddleware, adminMiddleware,
    validateProductAndVariant, validateInventoryHistoryQuery, getInventoryAdjustments);
router.post("/admin/:id/variants/:variantId/stock-adjustments", authMiddleware, adminMiddleware,
    adminWriteRateLimiter, validateProductAndVariant, validateStockAdjustment, (req, res, next) => {
        if (req.body.delta === 0) { const error = new Error("delta must not be zero"); error.status = 400; return next(error); }
        return next();
    }, adjustInventory);

// GET /api/products                        — list all (with pagination & filters)
router.get("/", validateProductListQuery, cachePublic("products", 10), getAllProducts);

// GET /api/products/category/:categoryId   — products by category
router.get("/category/:categoryId", validateProductListQuery, cachePublic("products", 10), getProductsByCategory);

// GET /api/products/:handle                — single product by handle
router.get("/:handle", validateHandle, cachePublic("products", 10), getProductByHandle);

// ─── Admin (Protected) ──────────────────────────────────────────────────────────
// POST /api/products                       — create product
router.post("/", authMiddleware, adminMiddleware, adminWriteRateLimiter, createProduct);

// PUT /api/products/:id                    — update product
router.put("/:id", authMiddleware, adminMiddleware, adminWriteRateLimiter, updateProduct);

// DELETE /api/products/:id                 — delete product
router.delete("/:id", authMiddleware, adminMiddleware, adminWriteRateLimiter, deleteProduct);

module.exports = router;
