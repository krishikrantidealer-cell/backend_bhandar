const mongoose = require("mongoose");
const PricingPolicy = require("../models/PricingPolicy");
const {
    BADGE_ROUNDING_MODES,
    PARTIAL_ROUNDING_MODES,
    TAX_MODES,
    SHIPPING_CHARGE_MODES,
    COD_CHARGE_MODES,
    MIXED_CART_STRATEGIES,
} = require("../models/PricingPolicy");
const PricingPolicyAudit = require("../models/PricingPolicyAudit");
const { DEFAULT_PRICING_POLICY, pickPolicySnapshot } = require("../services/pricingPolicyService");
const { invalidatePublic } = require("../services/publicCache");
const { markDashboardChanged, markProductsChanged } = require("../services/dashboardUpdates");

const POLICY_FIELDS = [
    "discountBadgeRoundingMode",
    "defaultPartialPaymentPercentage",
    "partialAdvanceRoundingMode",
    "taxMode",
    "shippingChargeMode",
    "defaultShippingCharge",
    "freeShippingThreshold",
    "mixedCartShippingStrategy",
    "codChargeMode",
    "defaultCodCharge",
    "mixedCartCodStrategy",
    "cancellationGatewayFeePercentage",
    "cancellationGatewayFeeGstPercentage",
    "cancellationFeeEligibleReasonCodes",
];

function policyError(message, statusCode = 400, code = "INVALID_PRICING_POLICY") {
    return Object.assign(new Error(message), { statusCode, status: statusCode, code });
}

function validatePolicyUpdateBody(body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw policyError("Request body must be a JSON object");
    }
    const allowed = new Set([...POLICY_FIELDS, "reason", "version"]);
    const unknown = Object.keys(body).filter((k) => !allowed.has(k));
    if (unknown.length) {
        throw policyError(`Unsupported pricing policy field(s): ${unknown.join(", ")}`);
    }

    const updates = {};
    if (body.discountBadgeRoundingMode !== undefined) {
        if (!BADGE_ROUNDING_MODES.includes(body.discountBadgeRoundingMode)) {
            throw policyError(`discountBadgeRoundingMode must be one of: ${BADGE_ROUNDING_MODES.join(", ")}`);
        }
        updates.discountBadgeRoundingMode = body.discountBadgeRoundingMode;
    }
    if (body.defaultPartialPaymentPercentage !== undefined) {
        const pct = Number(body.defaultPartialPaymentPercentage);
        if (!Number.isFinite(pct) || pct < 10 || pct > 99) {
            throw policyError("defaultPartialPaymentPercentage must be between 10 and 99");
        }
        updates.defaultPartialPaymentPercentage = Math.round(pct * 100) / 100;
    }
    if (body.partialAdvanceRoundingMode !== undefined) {
        if (!PARTIAL_ROUNDING_MODES.includes(body.partialAdvanceRoundingMode)) {
            throw policyError(`partialAdvanceRoundingMode must be one of: ${PARTIAL_ROUNDING_MODES.join(", ")}`);
        }
        updates.partialAdvanceRoundingMode = body.partialAdvanceRoundingMode;
    }
    if (body.taxMode !== undefined) {
        if (!TAX_MODES.includes(body.taxMode)) {
            throw policyError(`taxMode must be one of: ${TAX_MODES.join(", ")}`);
        }
        updates.taxMode = body.taxMode;
    }
    if (body.shippingChargeMode !== undefined) {
        if (!SHIPPING_CHARGE_MODES.includes(body.shippingChargeMode)) {
            throw policyError(`shippingChargeMode must be one of: ${SHIPPING_CHARGE_MODES.join(", ")}`);
        }
        updates.shippingChargeMode = body.shippingChargeMode;
    }
    if (body.defaultShippingCharge !== undefined) {
        const amt = Number(body.defaultShippingCharge);
        if (!Number.isFinite(amt) || amt < 0 || amt > 50000) {
            throw policyError("defaultShippingCharge must be between 0 and 50000");
        }
        updates.defaultShippingCharge = Math.round(amt * 100) / 100;
    }
    if (body.freeShippingThreshold !== undefined) {
        const amt = Number(body.freeShippingThreshold);
        if (!Number.isFinite(amt) || amt < 0 || amt > 1000000) {
            throw policyError("freeShippingThreshold must be between 0 and 1000000");
        }
        updates.freeShippingThreshold = Math.round(amt * 100) / 100;
    }
    if (body.mixedCartShippingStrategy !== undefined) {
        if (!MIXED_CART_STRATEGIES.includes(body.mixedCartShippingStrategy)) {
            throw policyError(`mixedCartShippingStrategy must be one of: ${MIXED_CART_STRATEGIES.join(", ")}`);
        }
        updates.mixedCartShippingStrategy = body.mixedCartShippingStrategy;
    }
    if (body.codChargeMode !== undefined) {
        if (!COD_CHARGE_MODES.includes(body.codChargeMode)) {
            throw policyError(`codChargeMode must be one of: ${COD_CHARGE_MODES.join(", ")}`);
        }
        updates.codChargeMode = body.codChargeMode;
    }
    if (body.defaultCodCharge !== undefined) {
        const amt = Number(body.defaultCodCharge);
        if (!Number.isFinite(amt) || amt < 0 || amt > 10000) {
            throw policyError("defaultCodCharge must be between 0 and 10000");
        }
        updates.defaultCodCharge = Math.round(amt * 100) / 100;
    }
    if (body.mixedCartCodStrategy !== undefined) {
        if (!MIXED_CART_STRATEGIES.includes(body.mixedCartCodStrategy)) {
            throw policyError(`mixedCartCodStrategy must be one of: ${MIXED_CART_STRATEGIES.join(", ")}`);
        }
        updates.mixedCartCodStrategy = body.mixedCartCodStrategy;
    }
    if (body.cancellationGatewayFeePercentage !== undefined) {
        const pct = Number(body.cancellationGatewayFeePercentage);
        if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
            throw policyError("cancellationGatewayFeePercentage must be between 0 and 100");
        }
        updates.cancellationGatewayFeePercentage = Math.round(pct * 100) / 100;
    }
    if (body.cancellationGatewayFeeGstPercentage !== undefined) {
        if (body.cancellationGatewayFeeGstPercentage === null) {
            updates.cancellationGatewayFeeGstPercentage = null;
        } else {
            const pct = Number(body.cancellationGatewayFeeGstPercentage);
            if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
                throw policyError("cancellationGatewayFeeGstPercentage must be null or between 0 and 100");
            }
            updates.cancellationGatewayFeeGstPercentage = Math.round(pct * 100) / 100;
        }
    }
    if (body.cancellationFeeEligibleReasonCodes !== undefined) {
        const codes = body.cancellationFeeEligibleReasonCodes;
        if (!Array.isArray(codes) || codes.length > 50
            || codes.some(code => typeof code !== "string" || !/^[A-Z0-9_]{2,48}$/.test(code.trim().toUpperCase()))) {
            throw policyError("cancellationFeeEligibleReasonCodes must contain at most 50 reason codes (2-48 letters, numbers or underscores)");
        }
        const normalized = codes.map(code => code.trim().toUpperCase());
        if (new Set(normalized).size !== normalized.length) {
            throw policyError("cancellationFeeEligibleReasonCodes must not contain duplicates");
        }
        updates.cancellationFeeEligibleReasonCodes = normalized;
    }

    let reason = "";
    if (body.reason !== undefined) {
        if (typeof body.reason !== "string" || body.reason.length > 500) {
            throw policyError("reason must be a string of at most 500 characters");
        }
        reason = body.reason.trim();
    }

    let expectedVersion = null;
    if (body.version !== undefined) {
        if (!Number.isSafeInteger(body.version) || body.version < 0) {
            throw policyError("version must be a non-negative integer");
        }
        expectedVersion = body.version;
    }

    if (Object.keys(updates).length === 0) {
        throw policyError("Provide at least one pricing policy field to update");
    }

    return { updates, reason, expectedVersion };
}

const getPricingPolicy = async (_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    try {
        let doc = await PricingPolicy.findOne({ key: "default" }).lean();
        if (!doc) {
            doc = { ...DEFAULT_PRICING_POLICY, version: 0, effectiveAt: null, updatedBy: null };
        }
        const audits = await PricingPolicyAudit.find({ policyKey: "default" })
            .sort({ policyVersion: -1 })
            .limit(20)
            .lean();
        return res.json({
            success: true,
            data: doc,
            audits,
        });
    } catch (error) {
        return next(error);
    }
};

const updatePricingPolicy = async (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    try {
        const { updates, reason, expectedVersion } = validatePolicyUpdateBody(req.body);
        const actorId = String(req.user?.id || "ADMIN");
        const now = new Date();
        let savedDoc;
        let auditDoc;

        const session = await mongoose.startSession();
        try {
            await session.withTransaction(async () => {
                let current = await PricingPolicy.findOne({ key: "default" }).session(session);
                if (!current) {
                    if (expectedVersion !== null && expectedVersion !== 0) {
                        throw policyError("Pricing policy version conflict", 409, "POLICY_VERSION_CONFLICT");
                    }
                    current = new PricingPolicy({ ...DEFAULT_PRICING_POLICY });
                } else if (expectedVersion !== null && current.version !== expectedVersion) {
                    throw policyError("Pricing policy was modified concurrently; reload and retry", 409, "POLICY_VERSION_CONFLICT");
                }

                const previousValues = pickPolicySnapshot(current.toObject());
                Object.assign(current, updates);
                current.policyVersion = Number(previousValues.policyVersion || 1) + 1;
                current.effectiveAt = now;
                current.updatedBy = actorId;
                await current.save({ session });

                const newValues = pickPolicySnapshot(current.toObject());
                const [createdAudit] = await PricingPolicyAudit.create([{
                    policyKey: "default",
                    policyVersion: current.policyVersion,
                    actorId,
                    actorRole: "ADMIN",
                    reason,
                    previousValues,
                    newValues,
                    changedAt: now,
                }], { session });

                savedDoc = current.toObject();
                auditDoc = createdAudit.toObject();
            }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
        } finally {
            await session.endSession();
        }

        await invalidatePublic("products");
        void markProductsChanged();
        void markDashboardChanged();

        return res.json({
            success: true,
            data: savedDoc,
            audit: auditDoc,
        });
    } catch (error) {
        if (error?.name === "VersionError" || error?.code === 11000) {
            return res.status(409).json({
                success: false,
                code: "POLICY_VERSION_CONFLICT",
                message: "Pricing policy was modified concurrently; reload and retry",
            });
        }
        if (error?.code && (error?.statusCode || error?.status)) {
            return res.status(error.statusCode || error.status).json({
                success: false,
                code: error.code,
                message: error.message,
            });
        }
        return next(error);
    }
};

module.exports = {
    getPricingPolicy,
    updatePricingPolicy,
};
