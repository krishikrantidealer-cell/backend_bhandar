const express = require("express");
const router = express.Router();
const { sendOtp, verifyOtp, refreshCustomerSession, adminLogin, getAdminSession, adminLogout, changeAdminPassword, requestAdminPasswordReset,
    resetAdminPassword, customerPasswordLogin, requestPasswordReset, resetPassword, logout, logoutAll } = require("../controllers/authController");
const { authMiddleware, optionalAuthMiddleware, adminMiddleware } = require("../middleware/auth");
const { otpRateLimiter, otpVerifyRateLimiter, refreshRateLimiter, authAttemptRateLimiter, adminAuthRateLimiter, adminAuthIpRateLimiter } = require("../middleware/rateLimiter");
const validateRequest = require("../middleware/validateRequest");

const normalizeOtpPhone = (req, res, next) => {
    if (req.body?.phoneNumber !== undefined) {
        try {
            const normalize = require("../models/Customer").normalizePhoneNumber;
            const phone = normalize(req.body.phoneNumber);
            if (!phone || (req.body.phone !== undefined && normalize(req.body.phone) !== phone)) throw new Error("Conflicting phone fields");
            req.body.phone = phone;
        } catch {
            return res.status(400).json({ success: false, message: "Enter one valid matching phone number" });
        }
    }
    return next();
};

const validateSendOtp = validateRequest({ body: {
    phone: { type: "string", required: true, nonEmpty: true, maxLength: 32 },
} });
const validateVerifyOtp = validateRequest({ body: {
    phone: { type: "string", required: true, nonEmpty: true, maxLength: 32 },
    otp: { type: "string", required: true, pattern: /^\d{6}$/ },
} });

const adminEmail = { type: "string", required: true, maxLength: 254, pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/ };
const adminPassword = { type: "string", required: true, nonEmpty: true, maxLength: 72 };
const commonAdminPasswords = new Set(["password", "password1", "password123", "12345678", "123456789", "abcdefgh", "qwerty123", "admin123"]);
const validateNewAdminPassword = (req, res, next) => {
    const { password } = req.body;
    const length = [...password].length;
    if (length < 8) {
        return res.status(400).json({ success: false, message: "Password must be at least 8 characters" });
    }
    if (commonAdminPasswords.has(password.toLowerCase())) {
        return res.status(400).json({ success: false, message: "Choose a less common password" });
    }
    return next();
};
const validateAdminPasswordBytes = (req, res, next) => {
    for (const field of ["password", "currentPassword"]) {
        if (req.body[field] && Buffer.byteLength(req.body[field], "utf8") > 72) {
            return res.status(400).json({ success: false, message: "Passwords must be at most 72 UTF-8 bytes" });
        }
    }
    return next();
};

router.post("/login", validateRequest({ body: {
    email: adminEmail,
    password: adminPassword,
    rememberMe: { type: ["boolean", "string"], enum: [true, false, "true", "false"] },
} }), validateAdminPasswordBytes, adminAuthIpRateLimiter("login"), adminAuthRateLimiter("login"), adminLogin);
router.get("/admin/me", authMiddleware, adminMiddleware, getAdminSession);
router.post("/admin/logout", authMiddleware, adminMiddleware, adminLogout);
router.post("/admin/change-password", authMiddleware, adminMiddleware, validateRequest({ body: {
    currentPassword: adminPassword, password: adminPassword
} }), validateNewAdminPassword, validateAdminPasswordBytes, adminAuthRateLimiter("change-password"), changeAdminPassword);
router.post("/admin/forgot-password", validateRequest({ body: { email: adminEmail } }),
    adminAuthIpRateLimiter("forgot-password"), adminAuthRateLimiter("forgot-password", 3), requestAdminPasswordReset);
router.post("/admin/reset-password", validateRequest({ body: {
    email: adminEmail, token: { type: "string", required: true, pattern: /^[A-Za-z0-9_-]{43}$/ }, password: adminPassword
} }), validateNewAdminPassword, validateAdminPasswordBytes, adminAuthIpRateLimiter("reset-password"), adminAuthRateLimiter("reset-password"), resetAdminPassword);
router.post("/customer-login", validateRequest({ body: {
    email: { type: "string", required: true, nonEmpty: true, maxLength: 254 },
    password: { type: "string", required: true, nonEmpty: true, maxLength: 200 },
} }), authAttemptRateLimiter, customerPasswordLogin);
router.post("/password-reset/request", validateRequest({ body: { email: { type: "string", required: true, nonEmpty: true, maxLength: 254 } } }), authAttemptRateLimiter, requestPasswordReset);
router.post("/password-reset/confirm", validateRequest({ body: {
    email: { type: "string", required: true, nonEmpty: true, maxLength: 254 },
    token: { type: "string", required: true, nonEmpty: true, maxLength: 256 },
    password: { type: "string", required: true, minLength: 8, maxLength: 200 },
} }), authAttemptRateLimiter, resetPassword);

// POST /api/auth/send-otp (rate limited)
router.post("/send-otp", normalizeOtpPhone, validateSendOtp, otpRateLimiter, sendOtp);

// POST /api/auth/verify-otp
router.post("/verify-otp", normalizeOtpPhone, validateVerifyOtp, otpVerifyRateLimiter, verifyOtp);

// Customer-only refresh token is held in an HttpOnly cookie and rotates on every use.
router.post("/refresh", refreshRateLimiter, refreshCustomerSession);

// POST /api/auth/logout (protected)
router.post("/logout", optionalAuthMiddleware, logout);

// POST /api/auth/logout-all (protected)
router.post("/logout-all", authMiddleware, logoutAll);

module.exports = router;
