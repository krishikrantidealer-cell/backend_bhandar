const express = require("express");
const validateRequest = require("../middleware/validateRequest");
const { pincodePattern, checkServiceability } = require("../services/shiprocketServiceability");

const router = express.Router();

router.get("/serviceability", validateRequest({ query: {
    pincode: { type: "string", required: true, pattern: pincodePattern },
    cod: { type: "string", enum: ["true", "false"] },
} }), async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    const { pincode } = req.query;
    const cod = req.query.cod === "true";
    try {
        const serviceable = await checkServiceability(pincode, cod);
        return res.json({ success: true, data: { pincode, cod, serviceable, indicative: true } });
    } catch (error) {
        if (error.status === 429) res.set("Retry-After", "60");
        return next(error);
    }
});

module.exports = router;
