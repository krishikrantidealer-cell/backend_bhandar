const express = require("express");
const { authMiddleware } = require("../middleware/auth");
const { checkoutQuoteRateLimiter } = require("../middleware/rateLimiter");
const { createCheckoutQuote } = require("../controllers/checkoutQuoteController");

const router = express.Router();

const requireCustomer = (req, res, next) => (
    req.user?.role === "customer"
        ? next()
        : res.status(403).json({ success: false, message: "Customer account required" })
);

router.post(
    "/quote",
    (_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); },
    authMiddleware,
    requireCustomer,
    checkoutQuoteRateLimiter,
    createCheckoutQuote
);

module.exports = router;
