const express = require("express");
const router = express.Router();
const { MAX_SAVED_ADDRESSES } = require("../models/Customer");
const validateRequest = require("../middleware/validateRequest");
const { authMiddleware, adminMiddleware } = require("../middleware/auth");
const { adminWriteRateLimiter } = require("../middleware/rateLimiter");
const rejectValidation = (next, issue) => {
    const error = new Error("Request validation failed");
    error.status = 400;
    error.code = "REQUEST_VALIDATION";
    error.validationIssues = [issue];
    return next(error);
};
const {
    getAllCustomers,
    getCustomerOrderHistory,
    getCurrentCustomer,
    getCustomerById,
    updateCustomer,
    updateCustomerStatus,
    permanentlyDeleteCustomer,
    updateCustomerNote,
    addCustomerAddress,
    updateCustomerAddress,
    deleteCustomerAddress
} = require("../controllers/customerController");

// Helper middleware for self or admin authorization
const selfOrAdmin = (req, res, next) => {
    if (req.user.role !== "admin" && String(req.user.id) !== String(req.params.id).trim()) {
        return res.status(403).json({ success: false, message: "Forbidden: Access to another customer's profile is denied" });
    }
    next();
};

const profileFields = {
    firstName: { type: "string", maxLength: 255 },
    lastName: { type: "string", maxLength: 255 },
    email: { type: "string", maxLength: 254, pattern: /^(?:|[^\s@]+@[^\s@]+\.[^\s@]+)$/ },
    preferredLanguage: { type: "string", enum: ["en", "hi"] },
    addresses: { type: "array", maxItems: MAX_SAVED_ADDRESSES },
};
const validateProfileUpdate = (req, res, next) => {
    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length === 0) {
        return rejectValidation(next, "body must include at least one supported profile field");
    }
    const nullField = Object.keys(body).find((field) => body[field] === null);
    if (nullField) return rejectValidation(next, `body.${nullField} must not be null`);
    const allowedFields = ["firstName", "lastName", "email", "preferredLanguage", "addresses"];
    const unknownFields = Object.keys(body).filter((field) => !allowedFields.includes(field));
    if (unknownFields.length) return rejectValidation(next, `body.${unknownFields[0]} is not supported`);
    const schema = { body: Object.fromEntries(Object.entries(profileFields).filter(([field]) => Object.prototype.hasOwnProperty.call(body, field))) };
    return validateRequest(schema)(req, res, next);
};

const addressFields = {
    firstName: { type: "string", maxLength: 255, nonEmpty: true },
    lastName: { type: "string", maxLength: 255 },
    phoneNumber: { type: "string", maxLength: 16, nonEmpty: true },
    addressLine1: { type: "string", maxLength: 255, nonEmpty: true },
    addressLine2: { type: "string", maxLength: 255 },
    villageArea: { type: "string", maxLength: 120 },
    city: { type: "string", maxLength: 120, nonEmpty: true },
    state: { type: "string", maxLength: 120, nonEmpty: true },
    country: { type: "string", maxLength: 2, nonEmpty: true },
    pincode: { type: "string", maxLength: 6, pattern: /^[0-9]{6}$/ },
    isDefault: { type: "boolean" },
};
const validateAddress = (req, res, next) => {
    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        return rejectValidation(next, "body must be an address object");
    }
    const nullField = Object.keys(body).find((field) => body[field] === null);
    if (nullField) return rejectValidation(next, `body.${nullField} must not be null`);
    const unknownFields = Object.keys(body).filter((field) => !Object.prototype.hasOwnProperty.call(addressFields, field));
    if (unknownFields.length) return rejectValidation(next, `body.${unknownFields[0]} is not supported`);
    return validateRequest({ body: {
        ...addressFields,
        addressLine1: { ...addressFields.addressLine1, required: true },
        city: { ...addressFields.city, required: true },
        state: { ...addressFields.state, required: true },
        pincode: { ...addressFields.pincode, required: true },
        country: { ...addressFields.country, required: true },
    } })(req, res, next);
};
const validateCustomerId = validateRequest({ params: { id: { type: "string", required: true, nonEmpty: true, maxLength: 64 } } });
const validateAddressIds = validateRequest({ params: {
    id: { type: "string", required: true, nonEmpty: true, maxLength: 64 },
    addressId: { type: "string", required: true, nonEmpty: true, pattern: /^[a-f0-9]{24}$/i },
} });

router.use((_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
});

// GET /api/customers/me    — logged-in customer's own profile
router.get("/me", authMiddleware, getCurrentCustomer);

// GET /api/customers       — list all customers (admin only)
router.get("/", authMiddleware, adminMiddleware, validateRequest({ query: {
    page: { type: "integer", min: 1, max: 1000000 },
    limit: { type: "integer", min: 1, max: 100 },
    search: { type: "string", maxLength: 200 },
    accountStatus: { type: "string", pattern: /^(ACTIVE|BLOCKED|SUSPENDED)$/i },
    isPhoneVerified: { type: "string", pattern: /^(true|false)$/i },
} }), getAllCustomers);

router.get("/:id/orders", authMiddleware, adminMiddleware, validateCustomerId, validateRequest({ query: {
    page: { type: "integer", min: 1, max: 1000 },
    limit: { type: "integer", min: 1, max: 50 },
} }), getCustomerOrderHistory);

// PATCH /api/customers/:id/status — admin-only account status update
router.patch("/:id/status", authMiddleware, adminMiddleware, validateCustomerId, adminWriteRateLimiter, validateRequest({ body: {
    accountStatus: { type: "string", required: true, enum: ["ACTIVE", "BLOCKED", "SUSPENDED"] },
} }), updateCustomerStatus);

router.delete("/:id", authMiddleware, adminMiddleware, validateCustomerId, adminWriteRateLimiter, (req, res, next) => {
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)
        || Object.keys(req.body).length !== 1 || req.body.confirmation !== "DELETE") {
        const error = new Error("Request validation failed");
        error.status = 400;
        error.code = "REQUEST_VALIDATION";
        error.validationIssues = ["body must contain only confirmation: DELETE"];
        return next(error);
    }
    return next();
}, permanentlyDeleteCustomer);

// PATCH /api/customers/:id/note — admin-only internal note update
router.patch("/:id/note", authMiddleware, adminMiddleware, validateCustomerId, adminWriteRateLimiter, validateRequest({ body: {
    note: { type: "string", required: true, maxLength: 2000 },
} }), updateCustomerNote);

// GET /api/customers/:id   — single customer profile (self or admin)
router.get("/:id", authMiddleware, validateCustomerId, selfOrAdmin, getCustomerById);

// PUT /api/customers/:id   — update profile details & default address (self or admin)
router.put("/:id", authMiddleware, validateCustomerId, selfOrAdmin, validateProfileUpdate, updateCustomer);

// POST /api/customers/:id/addresses — add address to address book (self or admin)
router.post("/:id/addresses", authMiddleware, validateCustomerId, selfOrAdmin, validateAddress, addCustomerAddress);

const validateAddressPatch = (req, res, next) => {
    const allowedFields = ["firstName", "lastName", "phoneNumber", "addressLine1", "addressLine2", "villageArea", "city", "state", "pincode", "country", "isDefault"];
    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length === 0) {
        return rejectValidation(next, "body must include at least one supported address field");
    }
    const nullField = Object.keys(body).find((field) => body[field] === null);
    if (nullField) return rejectValidation(next, `body.${nullField} must not be null`);
    const unknownFields = Object.keys(body).filter((field) => !allowedFields.includes(field));
    if (unknownFields.length) return rejectValidation(next, `body.${unknownFields[0]} is not supported`);
    const schema = { body: Object.fromEntries(Object.entries(addressFields).filter(([field]) => Object.prototype.hasOwnProperty.call(body, field))) };
    return validateRequest(schema)(req, res, next);
};
router.patch("/:id/addresses/:addressId", authMiddleware, validateAddressIds, selfOrAdmin, validateAddressPatch, updateCustomerAddress);

// DELETE /api/customers/:id/addresses/:addressId — delete address (self or admin)
router.delete("/:id/addresses/:addressId", authMiddleware, validateAddressIds, selfOrAdmin, deleteCustomerAddress);

module.exports = router;
