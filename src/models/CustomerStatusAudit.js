const mongoose = require("mongoose");

const CustomerStatusAuditSchema = new mongoose.Schema({
    customerId: { type: String, required: true, maxlength: 64 },
    previousStatus: { type: String, enum: ["ACTIVE", "BLOCKED", "SUSPENDED", "DELETED"], required: true },
    newStatus: { type: String, enum: ["ACTIVE", "BLOCKED", "SUSPENDED", "DELETED"], required: true },
    actorId: { type: String, required: true, maxlength: 64 },
    actorRole: { type: String, enum: ["ADMIN", "SYSTEM"], default: "ADMIN", required: true },
    reason: { type: String, maxlength: 500 },
    migrationId: { type: String, maxlength: 100 },
    changedAt: { type: Date, default: Date.now, required: true },
}, { timestamps: false, versionKey: false, strict: "throw" });

CustomerStatusAuditSchema.index({ customerId: 1, changedAt: -1 });

require("./operationalRecord")(CustomerStatusAuditSchema, "customer_status_audit", "counters");
module.exports = mongoose.model("CustomerStatusAudit", CustomerStatusAuditSchema);
