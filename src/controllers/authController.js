const Customer = require("../models/Customer");
const { getRedisClient, getRedisKeyHmacSecret } = require("../config/redis");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const nodemailer = require("nodemailer");
const { getAdminResetEmailConfig } = require("../config/runtimeConfig");
const logger = require("../config/logger");
const { getAirtelConfig, sendAirtelOtp } = require("../services/airtelIqSms");
const { randomBytes, createHash, createHmac, timingSafeEqual } = require("node:crypto");

const ACCESS_TTL_SECONDS = 15 * 60;
const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;
const REFRESH_COOKIE_NAME = "kb_customer_refresh";
const OTP_WINDOW_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const REFRESH_LOCK_TTL_MS = 5000;
const ADMIN_RESET_TTL_MINUTES = 15;
// Match the bcrypt cost for requests to unknown or inactive admin accounts.
const ADMIN_LOGIN_DUMMY_HASH = "$2b$12$yBNfeK5zxh1kWk26AUk/4eD7h0r6N7nYW4m.MKov2PYxnKdCK/Qc2";
const { normalizePhoneNumber, normalizeEmail } = Customer;

function customerPublic(customer) {
    return customer.toJSON();
}

function isActiveCustomer(customer) {
    return customer && customer.role === "CUSTOMER" && customer.accountStatus === "ACTIVE";
}

function safeEqual(left, right) {
    const a = Buffer.from(String(left || ""));
    const b = Buffer.from(String(right || ""));
    return a.length === b.length && timingSafeEqual(a, b);
}

function hashRefreshToken(token) {
    return createHmac("sha256", getRedisKeyHmacSecret()).update(`customer-refresh:v1:${token}`).digest("hex");
}

function refreshCookie(token, maxAge = REFRESH_TTL_SECONDS) {
    const sameSite = process.env.NODE_ENV === "production" ? "None" : "Lax";
    const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
    return `${REFRESH_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/api/auth; HttpOnly; SameSite=${sameSite}; Max-Age=${maxAge}${secure}`;
}

function readCookie(req, name) {
    const raw = req.headers.cookie || "";
    for (const part of raw.split(";")) {
        const index = part.indexOf("=");
        if (index < 0 || part.slice(0, index).trim() !== name) continue;
        try { return decodeURIComponent(part.slice(index + 1).trim()); } catch { return null; }
    }
    return null;
}

async function createCustomerSession(customer, req, res, redisClient) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");
    const familyId = randomBytes(16).toString("hex");
    const refreshToken = `${familyId}.${randomBytes(32).toString("base64url")}`;
    const csrfToken = randomBytes(32).toString("base64url");
    const token = jwt.sign(
        { id: String(customer._id), phoneNumber: customer.phoneNumber, role: "customer", sessionId: familyId },
        process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET,
        { expiresIn: ACCESS_TTL_SECONDS, jwtid: randomBytes(16).toString("hex") }
    );
    const family = {
        familyId,
        customerId: String(customer._id),
        phoneNumber: customer.phoneNumber || "",
        phone: customer.phoneNumber || "",
        email: customer.email || "",
        role: "customer",
        refreshDigest: hashRefreshToken(refreshToken),
        csrfToken,
        deviceInfo: req.headers["user-agent"] || "",
        ipAddress: req.ip || "",
        createdAt: new Date().toISOString(),
    };
    const sessionData = { ...family, refreshDigest: undefined, csrfToken: undefined };
    await redisClient.setEx(`session:${token}`, ACCESS_TTL_SECONDS, JSON.stringify(sessionData));
    await redisClient.setEx(`refresh_family:${familyId}`, REFRESH_TTL_SECONDS, JSON.stringify(family));
    await redisClient.sAdd(`user_sessions:${customer._id}`, token);
    await redisClient.expire(`user_sessions:${customer._id}`, ACCESS_TTL_SECONDS);
    await redisClient.sAdd(`customer_refresh_families:${customer._id}`, familyId);
    await redisClient.expire(`customer_refresh_families:${customer._id}`, REFRESH_TTL_SECONDS);
    await redisClient.sAdd(`family_sessions:${familyId}`, token);
    await redisClient.expire(`family_sessions:${familyId}`, ACCESS_TTL_SECONDS);
    res.setHeader("Set-Cookie", refreshCookie(refreshToken));
    return { token, csrfToken };
}

async function revokeCustomerFamily(redisClient, familyId, customerId) {
    // Delete refresh_family first so any concurrent refresh aborts before minting a new access token.
    await redisClient.del(`refresh_family:${familyId}`);
    const accessTokens = await redisClient.sMembers(`family_sessions:${familyId}`);
    if (accessTokens?.length) {
        for (const token of accessTokens) {
            await redisClient.del(`session:${token}`);
            if (customerId) await redisClient.sRem(`user_sessions:${customerId}`, token);
        }
    }
    await redisClient.del(`family_sessions:${familyId}`);
    if (customerId) await redisClient.sRem(`customer_refresh_families:${customerId}`, familyId);
}

function generatePhoneOtp(phone, timestamp = Date.now(), nonce = "") {
    const timeWindow = Math.floor(timestamp / OTP_WINDOW_MS);
    const digest = createHmac("sha256", getRedisKeyHmacSecret())
        .update(`customer-otp:v2:${phone}:${timeWindow}:${nonce}`)
        .digest();
    return String(digest.readUInt32BE(0) % 1000000).padStart(6, "0");
}

function isPhoneOtpValid(phone, otp, timestamp = Date.now(), nonce = "") {
    return safeEqual(generatePhoneOtp(phone, timestamp, nonce), String(otp || "").trim());
}

function getOtpChallengeKey(phone) {
    const phoneHash = createHmac("sha256", getRedisKeyHmacSecret()).update(phone).digest("hex");
    return `otp-requested:v2:${phoneHash}`;
}

function getOtpAttemptsKey(phone, nonce) {
    const phoneHash = createHmac("sha256", getRedisKeyHmacSecret()).update(phone).digest("hex");
    return `otp-attempts:v2:${phoneHash}:${nonce}`;
}

// POST /api/auth/send-otp
const sendOtp = async (req, res, next) => {
    try {
        const { phone, phoneNumber } = req.body;
        if (!phone && !phoneNumber) {
            return res.status(400).json({ success: false, message: "Phone number is required" });
        }

        let normalizedPhone;
        try { normalizedPhone = normalizePhoneNumber(phoneNumber || phone); } catch { return res.status(400).json({ success: false, message: "Enter a valid mobile number" }); }
        const cleanPhone = normalizedPhone.slice(1);

        const otpDeliveryMode = process.env.OTP_DELIVERY_MODE
            || (process.env.NODE_ENV === "development" ? "console" : "airtel");
        const consoleDelivery = otpDeliveryMode === "console" && process.env.NODE_ENV === "development";
        if (!consoleDelivery && otpDeliveryMode !== "airtel") {
            return res.status(503).json({ success: false, code: "OTP_DELIVERY_UNAVAILABLE", message: "SMS OTP delivery is unavailable" });
        }
        const airtel = consoleDelivery ? null : getAirtelConfig();
        const redisClient = await getRedisClient();
        const challenge = { issuedAt: Date.now(), nonce: randomBytes(16).toString("hex") };
        const code = generatePhoneOtp(cleanPhone, challenge.issuedAt, challenge.nonce);
        const key = getOtpChallengeKey(cleanPhone);
        const challengeRaw = JSON.stringify(challenge);
        await redisClient.set(key, challengeRaw, { EX: OTP_WINDOW_MS / 1000 });
        res.setHeader("Cache-Control", "no-store");
        if (consoleDelivery) {
            console.info(`[development OTP] phone=******${cleanPhone.slice(-4)} otp=${code}`);
            return res.status(200).json({ success: true, message: "Development OTP generated. Check the backend console." });
        }
        const outcome = await sendAirtelOtp(airtel, cleanPhone, code);
        if (outcome === "rejected") {
            // Never remove a newer challenge if this request finishes late.
            await redisClient.eval(`
                if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
                return 0`, { keys: [key], arguments: [challengeRaw] });
            return res.status(502).json({ success: false, code: "OTP_PROVIDER_REJECTED", message: "Unable to send the OTP. Please try again later." });
        }
        // A timeout can occur after Airtel has accepted the SMS. Keep the challenge valid.
        const message = outcome === "accepted" ? "OTP requested."
            : "SMS delivery is unconfirmed. Enter the code if it arrives or retry after the cooldown.";
        return res.status(outcome === "accepted" ? 200 : 202).json({ success: true, message });
    } catch (error) {
        return next(error);
    }
};

// POST /api/auth/verify-otp
const verifyOtp = async (req, res, next) => {
    try {
        const { phone, otp } = req.body;
        if (!phone || !otp) {
            return res.status(400).json({ success: false, message: "Phone and OTP are required" });
        }

        let normalizedPhone;
        try { normalizedPhone = normalizePhoneNumber(phone); } catch { return res.status(400).json({ success: false, message: "Enter a valid mobile number" }); }
        const cleanPhone = normalizedPhone.slice(1);
        const cleanOtp = String(otp).trim();

        const redisClient = await getRedisClient();
        const challengeKey = getOtpChallengeKey(cleanPhone);
        const challengeRaw = await redisClient.get(challengeKey);
        const challenge = challengeRaw ? JSON.parse(challengeRaw) : null;
        if (!challenge || Date.now() - challenge.issuedAt >= OTP_WINDOW_MS) {
            return res.status(400).json({ success: false, code: "OTP_INVALID_OR_EXPIRED", message: "Invalid or expired OTP" });
        }
        const attemptsKey = getOtpAttemptsKey(cleanPhone, challenge.nonce);
        if (!isPhoneOtpValid(cleanPhone, cleanOtp, challenge.issuedAt, challenge.nonce)) {
            const attemptOutcome = Number(await redisClient.eval(`
                if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
                local attempts = redis.call('INCR', KEYS[2])
                if attempts == 1 then redis.call('EXPIRE', KEYS[2], tonumber(ARGV[3])) end
                if attempts >= tonumber(ARGV[2]) then
                    redis.call('DEL', KEYS[1], KEYS[2])
                    return -1
                end
                return attempts`, {
                keys: [challengeKey, attemptsKey],
                arguments: [challengeRaw, String(OTP_MAX_ATTEMPTS), String(OTP_WINDOW_MS / 1000)],
            }));
            return res.status(400).json({
                success: false,
                code: "OTP_INVALID_OR_EXPIRED",
                message: attemptOutcome === -1
                    ? "Maximum OTP verification attempts exceeded. Please request a new OTP."
                    : "Invalid or expired OTP",
            });
        }
        const accepted = Number(await redisClient.eval(`
            if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
            redis.call('DEL', KEYS[1], KEYS[2])
            return 1`, { keys: [challengeKey, attemptsKey], arguments: [challengeRaw] }));
        if (accepted !== 1) return res.status(400).json({ success: false, code: "OTP_INVALID_OR_EXPIRED", message: "Invalid or expired OTP" });
        let customer = await Customer.findOne({ phoneNumber: normalizedPhone });

        if (!customer) {
            customer = new Customer({
                _id: new (require("mongoose").Types.ObjectId)(),
                firstName: "",
                lastName: "",
                phoneNumber: normalizedPhone,
                isPhoneVerified: true,
                email: null,
                role: "CUSTOMER",
                accountStatus: "ACTIVE"
            });
        }

        if (!isActiveCustomer(customer)) {
            return res.status(403).json({ success: false, code: "ACCOUNT_INACTIVE", message: "This account cannot sign in as a customer" });
        }

        customer.isPhoneVerified = true;
        await customer.save();

        const jwtSecret = process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET;
        if (!jwtSecret) return res.status(503).json({ success: false, message: "Authentication service is not configured" });
        const session = await createCustomerSession(customer, req, res, redisClient);
        res.status(200).json({ success: true, message: "Authentication successful", ...session, customer: customerPublic(customer) });
    } catch (error) {
        return next(error);
    }
};

// POST /api/auth/refresh (customer-only rotating refresh session)
const refreshCustomerSession = async (req, res, next) => {
    const cookieToken = readCookie(req, REFRESH_COOKIE_NAME);
    const clearCookie = () => res.setHeader("Set-Cookie", refreshCookie("", 0));
    try {
        if (!cookieToken) return res.status(401).json({ success: false, code: "REFRESH_MISSING", message: "Refresh session is missing" });
        const [familyId, secret, extra] = cookieToken.split(".");
        if (!/^[a-f0-9]{32}$/.test(familyId || "") || !secret || extra) {
            clearCookie();
            return res.status(401).json({ success: false, code: "REFRESH_INVALID", message: "Refresh session is invalid" });
        }
        const redisClient = await getRedisClient();
        const lockKey = `refresh_lock:${familyId}`;
        const lockValue = randomBytes(16).toString("hex");
        const lockAcquired = await redisClient.set(lockKey, lockValue, { NX: true, PX: REFRESH_LOCK_TTL_MS });
        if (!lockAcquired) {
            res.setHeader("Retry-After", "1");
            return res.status(409).json({
                success: false,
                code: "REFRESH_IN_PROGRESS",
                message: "Session refresh is already in progress. Please retry.",
            });
        }
        try {
            const familyKey = `refresh_family:${familyId}`;
            const familyJson = await redisClient.get(familyKey);
            if (!familyJson) {
                clearCookie();
                return res.status(401).json({ success: false, code: "REFRESH_INVALID", message: "Refresh session has expired or was revoked" });
            }
            const current = JSON.parse(familyJson);
            const suppliedCsrf = req.get("X-CSRF-Token") || "";
            const oldDigest = hashRefreshToken(cookieToken);
            if (current.role !== "customer") {
                return res.status(403).json({ success: false, code: "REFRESH_CSRF_INVALID", message: "Refresh request could not be verified" });
            }
            if (current.refreshDigest === oldDigest && !safeEqual(current.csrfToken, suppliedCsrf)) {
                return res.status(403).json({ success: false, code: "REFRESH_CSRF_INVALID", message: "Refresh request could not be verified" });
            }

            const Customer = require("../models/Customer");
            const customer = await Customer.findByAnyId(current.customerId);
            if (!isActiveCustomer(customer)) {
                await revokeCustomerFamily(redisClient, familyId, current.customerId);
                clearCookie();
                return res.status(401).json({ success: false, code: "ACCOUNT_INACTIVE", message: "Customer session is no longer active" });
            }

            const newRefreshToken = `${familyId}.${randomBytes(32).toString("base64url")}`;
            const newDigest = hashRefreshToken(newRefreshToken);
            const newCsrfToken = randomBytes(32).toString("base64url");
            const token = jwt.sign(
                { id: String(customer._id), phoneNumber: customer.phoneNumber, role: "customer", sessionId: familyId },
                process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET,
                { expiresIn: ACCESS_TTL_SECONDS, jwtid: randomBytes(16).toString("hex") }
            );
            const nextFamily = { ...current, phoneNumber: customer.phoneNumber || "", phone: customer.phoneNumber || "", email: customer.email || "", refreshDigest: newDigest, csrfToken: newCsrfToken };
            const nextSession = { ...nextFamily, refreshDigest: undefined, csrfToken: undefined };
            const rotate = `
                local value = redis.call("GET", KEYS[1])
                if not value then return 0 end
                local family = cjson.decode(value)
                if family.refreshDigest ~= ARGV[1] then
                    local usedRaw = redis.call("GET", KEYS[2])
                    local used = usedRaw and cjson.decode(usedRaw) or nil
                    if used and used.familyId == ARGV[2] and used.csrfToken == ARGV[8] then
                        local sessions = redis.call("SMEMBERS", KEYS[3])
                        for _, token in ipairs(sessions) do
                            redis.call("DEL", "session:" .. token)
                            redis.call("SREM", KEYS[4], token)
                        end
                        redis.call("DEL", KEYS[3], KEYS[1])
                        redis.call("SREM", KEYS[5], ARGV[2])
                        return -1
                    end
                    return 0
                end
                if family.csrfToken ~= ARGV[8] then return -2 end
                redis.call("SET", KEYS[1], ARGV[3], "EX", ARGV[4])
                redis.call("SET", KEYS[2], cjson.encode({familyId = ARGV[2], csrfToken = family.csrfToken}), "EX", ARGV[4])
                redis.call("SET", KEYS[6], ARGV[5], "EX", ARGV[6])
                redis.call("SADD", KEYS[4], ARGV[7])
                redis.call("EXPIRE", KEYS[4], ARGV[6])
                redis.call("SADD", KEYS[3], ARGV[7])
                redis.call("EXPIRE", KEYS[3], ARGV[6])
                redis.call("EXPIRE", KEYS[5], ARGV[4])
                return 1
            `;
            const rotated = Number(await redisClient.eval(rotate, {
                keys: [familyKey, `refresh_used:${oldDigest}`, `family_sessions:${familyId}`, `user_sessions:${customer._id}`, `customer_refresh_families:${customer._id}`, `session:${token}`],
                arguments: [oldDigest, familyId, JSON.stringify(nextFamily), String(REFRESH_TTL_SECONDS), JSON.stringify(nextSession), String(ACCESS_TTL_SECONDS), token, suppliedCsrf],
            }));
            if (rotated !== 1) {
                if (rotated === -2) return res.status(403).json({ success: false, code: "REFRESH_CSRF_INVALID", message: "Refresh request could not be verified" });
                clearCookie();
                return res.status(401).json({
                    success: false,
                    code: rotated === -1 ? "REFRESH_REPLAY_DETECTED" : "REFRESH_INVALID",
                    message: rotated === -1 ? "Refresh token reuse detected; this session was revoked" : "Refresh session has expired or was revoked",
                });
            }
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("Pragma", "no-cache");
            res.setHeader("Set-Cookie", refreshCookie(newRefreshToken));
            return res.json({ success: true, token, csrfToken: newCsrfToken, customer: customerPublic(customer) });
        } finally {
            await redisClient.eval(
                "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0",
                { keys: [lockKey], arguments: [lockValue] }
            ).catch(() => {});
        }
    } catch (error) {
        if (error.message === "Redis is not configured") { error.status = 503; error.code = "SERVICE_UNAVAILABLE"; }
        return next(error);
    }
};

async function findActiveAdmin(email) {
    return Customer.findOne({ email, role: "ADMIN", accountStatus: "ACTIVE" })
        .select("+passwordHash +passwordResetTokenHash +passwordResetExpiresAt");
}

function adminResetDigest(token) {
    return createHmac("sha256", getRedisKeyHmacSecret()).update(`admin-password-reset:${token}`).digest("hex");
}

const changeAdminPassword = async (req, res, next) => {
    try {
        const { currentPassword, password } = req.body;
        const admin = await Customer.findByAnyId(req.user.id).where({ role: "ADMIN", accountStatus: "ACTIVE" }).select("+passwordHash");
        if (!admin?.passwordHash) {
            return res.status(401).json({ success: false, message: "Invalid administrator session" });
        }
        if (!(await bcrypt.compare(currentPassword, admin.passwordHash))) {
            return res.status(400).json({ success: false, message: "Invalid current password" });
        }
        if (await bcrypt.compare(password, admin.passwordHash)) {
            return res.status(400).json({ success: false, message: "Choose a password different from the current password" });
        }
        const result = await Customer.updateOne({
            _id: admin._id, role: "ADMIN", accountStatus: "ACTIVE", passwordHash: admin.passwordHash
        }, {
            $set: { passwordHash: await bcrypt.hash(password, 12) },
            $unset: { passwordResetTokenHash: 1, passwordResetExpiresAt: 1 },
            $inc: { version: 1 }
        });
        if (!result.modifiedCount) return res.status(409).json({ success: false, message: "Administrator credentials changed. Sign in again." });
        return res.json({ success: true, message: "Administrator password changed. Sign in again." });
    } catch (error) { return next(error); }
};

const adminLogin = async (req, res, next) => {
    try {
        const { email, password, rememberMe } = req.body;
        const admin = await findActiveAdmin(normalizeEmail(email));
        const matches = await bcrypt.compare(password, admin?.passwordHash || ADMIN_LOGIN_DUMMY_HASH);
        if (!admin?.passwordHash || !matches) {
            return res.status(401).json({ success: false, message: "Invalid administrator credentials" });
        }
        const isRemember = rememberMe === true || rememberMe === "true";
        const sessionTTL = isRemember ? 30 * 86400 : 86400;
        const secret = process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET;
        if (!secret) return res.status(503).json({ success: false, message: "Authentication service is not configured" });
        const id = String(admin._id);
        const token = jwt.sign({ id, email: admin.email, role: "admin", rememberMe: isRemember }, secret,
            { expiresIn: sessionTTL, jwtid: randomBytes(16).toString("hex") });
        const redis = await getRedisClient();
        await redis.setEx(`session:${token}`, sessionTTL, JSON.stringify({
            customerId: id, email: admin.email, phoneNumber: admin.phoneNumber || "", role: "admin",
            credentialVersion: createHash("sha256").update(admin.passwordHash).digest("hex")
        }));
        await redis.sAdd(`user_sessions:${id}`, token);
        // Keep the set alive for any remembered session, including after shorter sign-ins.
        await redis.expire(`user_sessions:${id}`, 30 * 86400);
        res.set("Cache-Control", "no-store");
        return res.json({ success: true, message: "Admin login successful", token, rememberMe: isRemember,
            user: { id, name: "Admin", email: admin.email, phone: admin.phoneNumber || "", role: "admin", userType: "admin" } });
    } catch (error) { return next(error); }
};

const getAdminSession = (req, res) => {
    res.set("Cache-Control", "no-store");
    return res.json({
        success: true,
        user: {
            id: String(req.user.id),
            name: "Admin",
            email: req.user.email,
            phone: req.user.phone || "",
            role: "admin",
            userType: "admin",
        },
    });
};

const adminLogout = async (req, res, next) => {
    try {
        const redisClient = await getRedisClient();
        await redisClient.del(`session:${req.token}`);
        if (redisClient.sRem) {
            await redisClient.sRem(`user_sessions:${req.user.id}`, req.token);
        }
        res.set("Cache-Control", "no-store");
        return res.json({ success: true, message: "Admin logged out successfully" });
    } catch (error) {
        return next(error);
    }
};

const requestAdminPasswordReset = async (req, res, next) => {
    try {
        const mail = getAdminResetEmailConfig();
        if (!mail && process.env.NODE_ENV !== "development") {
            return res.status(503).json({ success: false, message: "Password reset delivery is not configured" });
        }
        const admin = await findActiveAdmin(normalizeEmail(req.body.email));
        if (admin?.passwordHash) {
            const token = randomBytes(32).toString("base64url");
            const digest = adminResetDigest(token);
            const updated = await Customer.updateOne({ _id: admin._id, role: "ADMIN", accountStatus: "ACTIVE", passwordHash: admin.passwordHash },
                { $set: { passwordResetTokenHash: digest, passwordResetExpiresAt: new Date(Date.now() + ADMIN_RESET_TTL_MINUTES * 60 * 1000) },
                    $inc: { version: 1 } });
            if (updated.modifiedCount && !mail) console.info(`[development admin password reset] token=${token}`);
            if (updated.modifiedCount && mail) {
                try {
                    const link = new URL(mail.resetUrl);
                    link.hash = `/reset-password?${new URLSearchParams({ email: admin.email, token }).toString()}`;
                    const delivery = await nodemailer.createTransport(mail.transport).sendMail({
                        from: mail.from,
                        to: admin.email,
                        subject: "Reset your Krishi Bhandar admin password",
                        text: `Use this link within ${ADMIN_RESET_TTL_MINUTES} minutes to reset your admin password:\n\n${link.href}\n\nIf you did not request a reset, you can ignore this email.`
                    });
                    if (!delivery.accepted?.length) {
                        throw Object.assign(new Error("SMTP did not accept the reset recipient"), { code: "EENVELOPE" });
                    }
                } catch (error) {
                    logger.error("auth.admin_reset_email_failed", { errorName: error.name, errorCode: error.code });
                    await Customer.updateOne({ _id: admin._id, passwordResetTokenHash: digest },
                        { $unset: { passwordResetTokenHash: 1, passwordResetExpiresAt: 1 }, $inc: { version: 1 } });
                }
            }
        }
        return res.json({ success: true, message: "If the account is eligible, password reset instructions will be issued" });
    } catch (error) { return next(error); }
};

const resetAdminPassword = async (req, res, next) => {
    try {
        const { email, token, password } = req.body;
        const digest = adminResetDigest(token);
        const admin = await findActiveAdmin(normalizeEmail(email));
        if (!admin?.passwordHash || !safeEqual(admin.passwordResetTokenHash, digest)
            || !(admin.passwordResetExpiresAt > new Date())) {
            return res.status(400).json({ success: false, message: "Invalid or expired reset token" });
        }
        const result = await Customer.updateOne({
            _id: admin._id, role: "ADMIN", accountStatus: "ACTIVE", passwordHash: admin.passwordHash,
            passwordResetTokenHash: digest, passwordResetExpiresAt: { $gt: new Date() }
        }, {
            $set: { passwordHash: await bcrypt.hash(password, 12) },
            $unset: { passwordResetTokenHash: 1, passwordResetExpiresAt: 1 },
            $inc: { version: 1 }
        });
        if (!result.modifiedCount) return res.status(400).json({ success: false, message: "Invalid or expired reset token" });
        return res.json({ success: true, message: "Administrator password reset" });
    } catch (error) { return next(error); }
};


// POST /api/auth/logout (protected)
const logout = async (req, res, next) => {
    try {
        const token = req.token;
        const redisClient = await getRedisClient();
        const customerId = req.user?.role === "customer" ? String(req.user.id) : "";
        let sessionDataStr = token ? await redisClient.get(`session:${token}`) : null;
        let familyId = sessionDataStr ? JSON.parse(sessionDataStr).familyId : null;
        if (token) {
            await redisClient.del(`session:${token}`);
            if (redisClient.sRem && req.user?.id) await redisClient.sRem(`user_sessions:${req.user.id}`, token);
        }
        if (customerId && familyId) {
            await revokeCustomerFamily(redisClient, familyId, customerId);
        } else if (!req.user || req.user.role === "customer") {
            const cookieToken = readCookie(req, REFRESH_COOKIE_NAME);
            const [cookieFamilyId, secret, extra] = String(cookieToken || "").split(".");
            if (/^[a-f0-9]{32}$/.test(cookieFamilyId || "") && secret && !extra) {
                const familyJson = await redisClient.get(`refresh_family:${cookieFamilyId}`);
                if (familyJson) {
                    const family = JSON.parse(familyJson);
                    const csrf = req.get("X-CSRF-Token") || "";
                    if (family.role === "customer"
                        && (!customerId || String(family.customerId) === customerId)
                        && family.refreshDigest === hashRefreshToken(cookieToken)) {
                        if (!safeEqual(family.csrfToken, csrf)) {
                            return res.status(403).json({
                                success: false,
                                code: "LOGOUT_CSRF_INVALID",
                                message: "Logout request could not be verified",
                            });
                        }
                        familyId = cookieFamilyId;
                        await revokeCustomerFamily(redisClient, familyId, family.customerId);
                    }
                }
            }
        }
        res.setHeader("Set-Cookie", refreshCookie("", 0));

        res.json({ success: true, message: "Logged out successfully" });
    } catch (error) {
        return next(error);
    }
};

// POST /api/auth/logout-all (protected)
const logoutAll = async (req, res, next) => {
    try {
        const customerId = req.user.id;
        const redisClient = await getRedisClient();

        if (redisClient.sMembers) {
            const activeTokens = await redisClient.sMembers(`user_sessions:${customerId}`);
            if (activeTokens && activeTokens.length > 0) {
                for (const tok of activeTokens) {
                    await redisClient.del(`session:${tok}`);
                }
            }
            await redisClient.del(`user_sessions:${customerId}`);
        } else {
            const keys = await redisClient.keys("session:*");
            for (const key of keys) {
                const dataStr = await redisClient.get(key);
                if (dataStr) {
                    const data = JSON.parse(dataStr);
                    if (data.customerId === customerId) {
                        await redisClient.del(key);
                    }
                }
            }
        }
        if (req.user.role === "customer" && redisClient.sMembers) {
            const families = await redisClient.sMembers(`customer_refresh_families:${customerId}`);
            for (const familyId of families || []) await revokeCustomerFamily(redisClient, familyId, customerId);
            await redisClient.del(`customer_refresh_families:${customerId}`);
            res.setHeader("Set-Cookie", refreshCookie("", 0));
        }
        res.json({ success: true, message: "Logged out from all devices successfully" });
    } catch (error) {
        return next(error);
    }
};

// POST /api/auth/customer-login — email/password customer authentication.
const customerPasswordLogin = async (req, res, next) => {
    try {
        let email;
        try { email = normalizeEmail(req.body.email); } catch { return res.status(400).json({ success: false, message: "Enter a valid email address" }); }
        const password = String(req.body.password || "");
        if (!email || !password) return res.status(400).json({ success: false, message: "Email and password are required" });
        const customer = await Customer.findOne({ email }).select("+passwordHash");
        if (!isActiveCustomer(customer)) return res.status(401).json({ success: false, message: "Invalid customer credentials" });
        if (!customer.passwordHash || !(await bcrypt.compare(password, customer.passwordHash))) {
            return res.status(401).json({ success: false, message: "Invalid customer credentials" });
        }
        const redisClient = await getRedisClient();
        const session = await createCustomerSession(customer, req, res, redisClient);
        return res.json({ success: true, message: "Authentication successful", ...session, customer: customerPublic(customer) });
    } catch (error) { return next(error); }
};

// POST /api/auth/password-reset/request — hash is persisted, plaintext is never persisted.
const requestPasswordReset = async (req, res, next) => {
    try {
        let email;
        try { email = normalizeEmail(req.body.email); } catch { return res.status(400).json({ success: false, message: "Enter a valid email address" }); }
        if (!email) return res.status(400).json({ success: false, message: "A valid email is required" });
        if (process.env.NODE_ENV !== "development") {
            throw Object.assign(new Error("Password reset delivery is not configured"), { status: 503 });
        }
        const customer = await Customer.findOne({ email }).select("+passwordResetTokenHash +passwordResetExpiresAt");
        if (customer && isActiveCustomer(customer)) {
            const token = randomBytes(32).toString("base64url");
            customer.passwordResetTokenHash = createHmac("sha256", getRedisKeyHmacSecret()).update(token).digest("hex");
            customer.passwordResetExpiresAt = new Date(Date.now() + 15 * 60 * 1000);
            await customer.save();
            if (process.env.NODE_ENV === "development") console.info(`[development password reset] email=${email} token=${token}`);
        }
        return res.json({ success: true, message: "If the account exists, password reset instructions have been sent" });
    } catch (error) { return next(error); }
};

const resetPassword = async (req, res, next) => {
    try {
        let email;
        try { email = normalizeEmail(req.body.email); } catch { return res.status(400).json({ success: false, message: "Enter a valid email address" }); }
        const token = String(req.body.token || "");
        const password = String(req.body.password || "");
        if (!email || !token || password.length < 8) return res.status(400).json({ success: false, message: "Email, reset token, and an 8-character password are required" });
        const digest = createHmac("sha256", getRedisKeyHmacSecret()).update(token).digest("hex");
        const customer = await Customer.findOne({ email }).select("+passwordHash +passwordResetTokenHash +passwordResetExpiresAt");
        if (!customer || !isActiveCustomer(customer) || !customer.passwordResetExpiresAt || customer.passwordResetExpiresAt < new Date() || !safeEqual(customer.passwordResetTokenHash, digest)) {
            return res.status(400).json({ success: false, message: "Invalid or expired reset token" });
        }
        const redisClient = await getRedisClient();
        const updated = await Customer.findOneAndUpdate({ _id: customer._id,
            passwordResetTokenHash: digest, passwordResetExpiresAt: { $gt: new Date() } },
        { $set: { passwordHash: await bcrypt.hash(password, 12), passwordResetTokenHash: null, passwordResetExpiresAt: null },
            $inc: { version: 1 } }, { new: true, runValidators: true });
        if (!updated) return res.status(400).json({ success: false, message: "Invalid or expired reset token" });
        const families = await redisClient.sMembers(`customer_refresh_families:${customer._id}`);
        for (const familyId of families) await revokeCustomerFamily(redisClient, familyId, String(customer._id));
        const tokens = await redisClient.sMembers(`user_sessions:${customer._id}`);
        if (tokens.length) await redisClient.del(tokens.map(token => `session:${token}`));
        await redisClient.del([`user_sessions:${customer._id}`, `customer_refresh_families:${customer._id}`]);
        return res.json({ success: true, message: "Password reset successfully" });
    } catch (error) { return next(error); }
};

module.exports = { sendOtp, verifyOtp, refreshCustomerSession, adminLogin, getAdminSession, adminLogout, changeAdminPassword, requestAdminPasswordReset,
    resetAdminPassword, customerPasswordLogin, requestPasswordReset, resetPassword, logout, logoutAll, generatePhoneOtp, isPhoneOtpValid };
