const express = require("express");
const { authMiddleware, adminMiddleware } = require("../middleware/auth");
const { adminWriteRateLimiter } = require("../middleware/rateLimiter");
const { getPricingPolicy, updatePricingPolicy } = require("../controllers/pricingPolicyController");

const router = express.Router();

router.use((_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
});

router.use(authMiddleware, adminMiddleware);

router.get("/", getPricingPolicy);
router.put("/", adminWriteRateLimiter, updatePricingPolicy);

module.exports = router;
