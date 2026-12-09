const mongoose = require("mongoose");

const BADGE_ROUNDING_MODES = ["FLOOR", "ROUND", "CEIL"];
const PARTIAL_ROUNDING_MODES = ["NEAREST_RUPEE", "FLOOR_RUPEE", "CEIL_RUPEE", "PAISE"];
const TAX_MODES = ["INCLUSIVE"];
const SHIPPING_CHARGE_MODES = ["PROVIDER_RATE", "FLAT", "FREE", "FREE_ABOVE_THRESHOLD"];
const COD_CHARGE_MODES = ["PROVIDER_RATE", "FLAT", "FREE"];
const MIXED_CART_STRATEGIES = [
    "FREE_IF_ANY_QUALIFIES",
    "FREE_ONLY_IF_ALL_QUALIFY",
    "ALLOCATE_AND_WAIVE_QUALIFYING",
];

const PricingPolicySchema = new mongoose.Schema({
    key: { type: String, required: true, default: "default", enum: ["default"] },
    policyVersion: { type: Number, required: true, default: 1, min: 1, validate: Number.isSafeInteger },
    discountBadgeRoundingMode: { type: String, enum: BADGE_ROUNDING_MODES, default: "FLOOR", required: true },
    defaultPartialPaymentPercentage: { type: Number, min: 10, max: 99, default: 10, required: true },
    partialAdvanceRoundingMode: { type: String, enum: PARTIAL_ROUNDING_MODES, default: "NEAREST_RUPEE", required: true },
    taxMode: { type: String, enum: TAX_MODES, default: "INCLUSIVE", required: true },
    shippingChargeMode: { type: String, enum: SHIPPING_CHARGE_MODES, default: "PROVIDER_RATE", required: true },
    defaultShippingCharge: { type: Number, min: 0, max: 50000, default: 0, required: true },
    freeShippingThreshold: { type: Number, min: 0, max: 1000000, default: 0, required: true },
    mixedCartShippingStrategy: { type: String, enum: MIXED_CART_STRATEGIES, default: "FREE_ONLY_IF_ALL_QUALIFY", required: true },
    codChargeMode: { type: String, enum: COD_CHARGE_MODES, default: "PROVIDER_RATE", required: true },
    defaultCodCharge: { type: Number, min: 0, max: 10000, default: 0, required: true },
    mixedCartCodStrategy: { type: String, enum: MIXED_CART_STRATEGIES, default: "FREE_ONLY_IF_ALL_QUALIFY", required: true },
    cancellationGatewayFeePercentage: { type: Number, min: 0, max: 100, default: 3, required: true },
    cancellationGatewayFeeGstPercentage: { type: Number, min: 0, max: 100, default: null },
    cancellationFeeEligibleReasonCodes: {
        type: [{ type: String, trim: true, uppercase: true, match: /^[A-Z0-9_]{2,48}$/ }],
        default: [],
        validate: value => Array.isArray(value) && value.length <= 50 && new Set(value).size === value.length,
    },
    effectiveAt: { type: Date, default: Date.now },
    updatedBy: { type: String, default: null, maxlength: 64 },
}, { timestamps: true, versionKey: "version", strict: "throw", optimisticConcurrency: true });

PricingPolicySchema.index({ key: 1 }, { name: "pricing_policy_unique_key", unique: true, partialFilterExpression: { recordKind: "pricing_policy" } });

require("./operationalRecord")(PricingPolicySchema, "pricing_policy");
module.exports = mongoose.model("PricingPolicy", PricingPolicySchema);
module.exports.BADGE_ROUNDING_MODES = BADGE_ROUNDING_MODES;
module.exports.PARTIAL_ROUNDING_MODES = PARTIAL_ROUNDING_MODES;
module.exports.TAX_MODES = TAX_MODES;
module.exports.SHIPPING_CHARGE_MODES = SHIPPING_CHARGE_MODES;
module.exports.COD_CHARGE_MODES = COD_CHARGE_MODES;
module.exports.MIXED_CART_STRATEGIES = MIXED_CART_STRATEGIES;
