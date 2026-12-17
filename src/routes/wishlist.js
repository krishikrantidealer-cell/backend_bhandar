const express = require("express");
const router = express.Router();
const { authMiddleware } = require("../middleware/auth");
const createCustomerRateLimiter = require("../middleware/customerRateLimiter");
const validateRequest = require("../middleware/validateRequest");
const { getWishlist, addWishlistItem, removeWishlistItem, clearWishlist, addWishlistProduct, removeWishlistProduct } = require("../controllers/wishlistController");

router.use((_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); });
router.use(authMiddleware);
router.use((req, res, next) => req.user?.role === "customer"
    ? next()
    : res.status(403).json({ success: false, message: "Customer account required" }));
router.use(createCustomerRateLimiter("wishlist"));
router.get("/", getWishlist);
router.put("/items", validateRequest({ body: {
    productId: { type: "string", required: true, pattern: /^[a-fA-F0-9]{24}$/ },
    variantId: { type: "string", maxLength: 128 },
    variantSku: { type: "string", maxLength: 128 },
} }), addWishlistItem);
router.delete("/items", validateRequest({ body: {
    productId: { type: "string", required: true, pattern: /^[a-fA-F0-9]{24}$/ },
    variantId: { type: "string", maxLength: 128 },
    variantSku: { type: "string", maxLength: 128 },
} }), removeWishlistItem);
router.delete("/", clearWishlist);
router.post("/", validateRequest({ body: { productId: { type: "string", required: true, nonEmpty: true, maxLength: 64 } } }), addWishlistProduct);
router.delete("/:productId", validateRequest({ params: { productId: { type: "string", required: true, nonEmpty: true, maxLength: 64 } } }), removeWishlistProduct);
module.exports = router;
