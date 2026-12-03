const express = require("express");
const router = express.Router();
const { authMiddleware } = require("../middleware/auth");
const validateRequest = require("../middleware/validateRequest");
const {
    getCart,
    getCartItemCount,
    addToCart,
    addCartItemsBulk,
    migrateGuestCart,
    updateCartItem,
    removeFromCart,
    applyCoupon,
    removeCoupon,
    clearCart
} = require("../controllers/cartController");

// Secure all cart endpoints under authMiddleware
router.use((_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); });
router.use(authMiddleware);
router.use((req, res, next) => req.user?.role === "customer" ? next()
    : res.status(403).json({ success: false, message: "Customer account required" }));

const validateAddItem = validateRequest({ body: {
    productId: { type: "string", required: true, nonEmpty: true, maxLength: 64 },
    variantId: { type: "string", maxLength: 64 },
    variantSku: { type: "string", maxLength: 128 },
    quantity: { type: "integer", min: 1, max: 1000 },
} });
const validateQuantity = validateRequest({ body: {
    quantity: { type: "integer", required: true, min: 0, max: 1000 },
} });
const validateCoupon = validateRequest({ body: {
    couponCode: { type: "string", required: true, nonEmpty: true, maxLength: 64 },
} });
const validateMigration = validateRequest({ body: {
    items: { type: "array", required: true, minItems: 1, maxItems: 100 },
} });
const validateBulkItems = validateRequest({ body: {
    items: { type: "array", required: true, minItems: 1, maxItems: 100 },
} });
const validateVariantKey = validateRequest({ params: {
    variantIdOrSku: { type: "string", required: true, nonEmpty: true, maxLength: 128 },
} });

// GET /api/cart              — retrieve customer's cart
router.get("/", getCart);
router.get("/count", getCartItemCount);

// POST /api/cart/items/bulk — atomically add a selected set of pack variants.
router.post("/items/bulk", validateBulkItems, addCartItemsBulk);

// POST /api/cart/items        — add item to cart
router.post("/items", validateAddItem, addToCart);

// POST /api/cart/migrate — atomic guest-cart merge. Retries must reuse the same Idempotency-Key.
router.post("/migrate", validateMigration, migrateGuestCart);

// PUT /api/cart/items/:variantIdOrSku    — update item quantity in cart
router.put("/items/:variantIdOrSku", validateVariantKey, validateQuantity, updateCartItem);

// DELETE /api/cart/items/:variantIdOrSku — remove item from cart
router.delete("/items/:variantIdOrSku", validateVariantKey, removeFromCart);

// POST /api/cart/apply-coupon  — apply coupon code to cart
router.post("/apply-coupon", validateCoupon, applyCoupon);

// DELETE /api/cart/coupon     — remove coupon code from cart
router.delete("/coupon", removeCoupon);

// DELETE /api/cart            — clear entire cart
router.delete("/", clearCart);

module.exports = router;
