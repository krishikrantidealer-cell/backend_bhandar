const jwt = require("jsonwebtoken");
const { createHash } = require("node:crypto");
const { getRedisClient } = require("../config/redis");
const Customer = require("../models/Customer");

async function authenticate(req) {
    const header = req.headers.authorization;
    if (typeof header !== "string" || !/^Bearer \S+$/.test(header)) {
        throw Object.assign(new Error("Authentication required"), { status: 401 });
    }
    const secret = process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET;
    if (!secret) throw Object.assign(new Error("Authentication service is not configured"), { status: 503 });
    const token = header.slice(7);
    const decoded = jwt.verify(token, secret, { algorithms: ["HS256"] });
    if (!decoded.id || !["admin", "customer"].includes(decoded.role)) {
        throw Object.assign(new Error("Invalid account identity"), { status: 401 });
    }
    let raw;
    try {
        const redis = await getRedisClient();
        raw = await redis.get(`session:${token}`);
    } catch (cause) {
        throw Object.assign(new Error("Session lookup unavailable", { cause }), { status: 503 });
    }
    if (!raw) throw Object.assign(new Error("Session expired or revoked"), { status: 401 });
    const session = JSON.parse(raw);
    if (String(session.customerId) !== String(decoded.id) || session.role !== decoded.role) {
        throw Object.assign(new Error("Invalid session"), { status: 401 });
    }
    const account = Customer.findByAnyId(decoded.id).select("role accountStatus");
    if (decoded.role === "admin") account.select("email phoneNumber +passwordHash");
    const identity = await account.lean().catch(cause => {
        throw Object.assign(new Error("Account lookup unavailable", { cause }), { status: 503 });
    });
    if (decoded.role === "admin") {
        const admin = identity;
        if (admin?.role !== "ADMIN" || admin.accountStatus !== "ACTIVE"
            || !admin.passwordHash || session.credentialVersion !== createHash("sha256").update(admin.passwordHash).digest("hex")) {
            throw Object.assign(new Error("Invalid administrator session"), { status: 401 });
        }
    } else {
        const customer = identity;
        if (!customer || customer.role !== "CUSTOMER") {
            throw Object.assign(new Error("Customer account is not active"), { status: 403 });
        }
        if (customer.accountStatus !== "ACTIVE") {
            const statusMessages = {
                BLOCKED: ["ACCOUNT_BLOCKED", "Your account is blocked. Contact support to access."],
                SUSPENDED: ["ACCOUNT_SUSPENDED", "Your account is permanently suspended. Contact support for assistance."],
            };
            const [code, message] = statusMessages[customer.accountStatus] || ["ACCOUNT_INACTIVE", "Customer account is not active"];
            throw Object.assign(new Error(message), { status: 403, code });
        }
    }
    req.user = {
        id: String(decoded.id),
        role: decoded.role,
        phone: (decoded.role === "admin" ? identity.phoneNumber : session.phoneNumber || session.phone) || "",
        email: (decoded.role === "admin" ? identity.email : session.email) || "",
    };
    req.token = token;
}

const authMiddleware = async (req, res, next) => {
    try { await authenticate(req); return next(); }
    catch (error) {
        const status = error.status === 403 ? 403
            : error.status === 503 ? 503 : 401;
        return res.status(status).json({
            success: false,
            code: status === 503 ? "SERVICE_UNAVAILABLE"
                : error.code || (status === 403 ? "ACCOUNT_INACTIVE" : "SESSION_INVALID"),
            message: status === 503
                ? "Authentication service is temporarily unavailable"
                : status === 403 ? error.message || "Customer account is not active" : "Invalid, expired or revoked session"
        });
    }
};

const optionalAuthMiddleware = async (req, res, next) => {
    req.user = null;
    req.token = null;
    if (!req.headers.authorization) return next();
    try {
        await authenticate(req);
        return next();
    } catch (error) {
        if (error.status === 503) {
            return res.status(503).json({
                success: false,
                code: "SERVICE_UNAVAILABLE",
                message: "Authentication service is temporarily unavailable",
            });
        }
        // Allow cookie-based logout to proceed when the bearer token is expired, revoked, or invalid.
        req.user = null;
        req.token = null;
        return next();
    }
};

const adminMiddleware = (req, res, next) => req.user?.role === "admin" ? next()
    : res.status(403).json({ success: false, message: "Admin privileges required" });

module.exports = { authenticate, authMiddleware, optionalAuthMiddleware, adminMiddleware };
