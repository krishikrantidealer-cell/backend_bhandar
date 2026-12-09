const mongoose = require("mongoose");

const PricingPolicyAuditSchema = new mongoose.Schema({
    policyKey: { type: String, default: "default", required: true, maxlength: 32 },
    policyVersion: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    actorId: { type: String, required: true, maxlength: 64 },
    actorRole: { type: String, enum: ["ADMIN"], default: "ADMIN", required: true },
    reason: { type: String, default: "", trim: true, maxlength: 500 },
    previousValues: { type: mongoose.Schema.Types.Mixed, required: true },
    newValues: { type: mongoose.Schema.Types.Mixed, required: true },
    changedAt: { type: Date, default: Date.now, required: true },
}, { timestamps: false, versionKey: false, strict: "throw" });

PricingPolicyAuditSchema.index({ policyKey: 1, policyVersion: -1 });

require("./operationalRecord")(PricingPolicyAuditSchema, "pricing_policy_audit");
module.exports = mongoose.model("PricingPolicyAudit", PricingPolicyAuditSchema);
