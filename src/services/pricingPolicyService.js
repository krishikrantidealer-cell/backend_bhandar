const PricingPolicy = require("../models/PricingPolicy");

const DEFAULT_PRICING_POLICY = Object.freeze({
    key: "default",
    policyVersion: 1,
    discountBadgeRoundingMode: "FLOOR",
    defaultPartialPaymentPercentage: 10,
    partialAdvanceRoundingMode: "NEAREST_RUPEE",
    taxMode: "INCLUSIVE",
    shippingChargeMode: "PROVIDER_RATE",
    defaultShippingCharge: 0,
    freeShippingThreshold: 0,
    mixedCartShippingStrategy: "FREE_ONLY_IF_ALL_QUALIFY",
    codChargeMode: "PROVIDER_RATE",
    defaultCodCharge: 0,
    mixedCartCodStrategy: "FREE_ONLY_IF_ALL_QUALIFY",
    cancellationGatewayFeePercentage: 3,
    cancellationGatewayFeeGstPercentage: null,
    cancellationFeeEligibleReasonCodes: Object.freeze([]),
});

function pickPolicySnapshot(policy = DEFAULT_PRICING_POLICY) {
    return {
        policyVersion: Number(policy.policyVersion || 1),
        discountBadgeRoundingMode: policy.discountBadgeRoundingMode || "FLOOR",
        defaultPartialPaymentPercentage: Number(policy.defaultPartialPaymentPercentage ?? 10),
        partialAdvanceRoundingMode: policy.partialAdvanceRoundingMode || "NEAREST_RUPEE",
        taxMode: policy.taxMode || "INCLUSIVE",
        shippingChargeMode: policy.shippingChargeMode || "PROVIDER_RATE",
        defaultShippingCharge: Number(policy.defaultShippingCharge ?? 0),
        freeShippingThreshold: Number(policy.freeShippingThreshold ?? 0),
        mixedCartShippingStrategy: policy.mixedCartShippingStrategy || "FREE_ONLY_IF_ALL_QUALIFY",
        codChargeMode: policy.codChargeMode || "PROVIDER_RATE",
        defaultCodCharge: Number(policy.defaultCodCharge ?? 0),
        mixedCartCodStrategy: policy.mixedCartCodStrategy || "FREE_ONLY_IF_ALL_QUALIFY",
        cancellationGatewayFeePercentage: Number(policy.cancellationGatewayFeePercentage ?? 3),
        cancellationGatewayFeeGstPercentage: policy.cancellationGatewayFeeGstPercentage == null
            ? null
            : Number(policy.cancellationGatewayFeeGstPercentage),
        cancellationFeeEligibleReasonCodes: Array.isArray(policy.cancellationFeeEligibleReasonCodes)
            ? [...policy.cancellationFeeEligibleReasonCodes]
            : [],
    };
}

async function getActivePricingPolicy(session = null) {
    const query = PricingPolicy.findOne({ key: "default" }).lean();
    const doc = session ? await query.session(session) : await query;
    return doc ? { ...DEFAULT_PRICING_POLICY, ...doc } : { ...DEFAULT_PRICING_POLICY };
}

function computeDiscountBadge(printedMrpPaise, displayRatePaise, roundingMode = "FLOOR") {
    if (!Number.isSafeInteger(printedMrpPaise) || printedMrpPaise <= 0 || !Number.isSafeInteger(displayRatePaise)) {
        return 0;
    }
    const savingsPaise = Math.max(0, printedMrpPaise - displayRatePaise);
    if (savingsPaise === 0) return 0;
    const rawPct = (savingsPaise * 100) / printedMrpPaise;
    let badge;
    if (roundingMode === "CEIL") badge = Math.ceil(rawPct);
    else if (roundingMode === "ROUND") badge = Math.round(rawPct);
    else badge = Math.floor(rawPct);
    return Math.max(0, Math.min(100, badge));
}

function roundPartialAdvancePaise(rawAdvancePaise, totalPaise, roundingMode = "NEAREST_RUPEE") {
    if (!Number.isSafeInteger(rawAdvancePaise) || rawAdvancePaise <= 0) return 0;
    let rounded;
    if (roundingMode === "PAISE") rounded = rawAdvancePaise;
    else if (roundingMode === "FLOOR_RUPEE") rounded = Math.floor(rawAdvancePaise / 100) * 100;
    else if (roundingMode === "CEIL_RUPEE") rounded = Math.ceil(rawAdvancePaise / 100) * 100;
    else rounded = Math.round(rawAdvancePaise / 100) * 100;
    return Math.max(0, Math.min(totalPaise, rounded));
}

function calculateCancellationDeduction(eligiblePaidPaise, reasonCode, policy = DEFAULT_PRICING_POLICY) {
    if (!Number.isSafeInteger(eligiblePaidPaise) || eligiblePaidPaise < 0) {
        throw new TypeError("eligiblePaidPaise must be a non-negative safe integer");
    }
    const snapshot = pickPolicySnapshot(policy);
    const normalizedReason = typeof reasonCode === "string" ? reasonCode.trim().toUpperCase() : "";
    const enabled = snapshot.cancellationGatewayFeeGstPercentage !== null
        && snapshot.cancellationFeeEligibleReasonCodes.includes(normalizedReason);
    if (!enabled || eligiblePaidPaise === 0) {
        return { enabled, eligiblePaidPaise, gatewayFeePaise: 0, gstOnGatewayFeePaise: 0, totalDeductionPaise: 0 };
    }
    const gatewayFeePaise = Math.min(eligiblePaidPaise,
        Math.round(eligiblePaidPaise * snapshot.cancellationGatewayFeePercentage / 100));
    const remainingPaise = eligiblePaidPaise - gatewayFeePaise;
    const gstOnGatewayFeePaise = Math.min(remainingPaise,
        Math.round(gatewayFeePaise * snapshot.cancellationGatewayFeeGstPercentage / 100));
    return {
        enabled: true,
        eligiblePaidPaise,
        gatewayFeePaise,
        gstOnGatewayFeePaise,
        totalDeductionPaise: gatewayFeePaise + gstOnGatewayFeePaise,
    };
}

module.exports = {
    DEFAULT_PRICING_POLICY,
    pickPolicySnapshot,
    getActivePricingPolicy,
    computeDiscountBadge,
    roundPartialAdvancePaise,
    calculateCancellationDeduction,
};
