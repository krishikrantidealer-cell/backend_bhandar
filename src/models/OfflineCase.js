const mongoose = require("mongoose");

const CASE_TYPES = ["CANCELLATION", "RETURN", "EXCHANGE"];
const CASE_STATUSES = [
    "SUPPORT_CONTACTED",
    "CANCEL_APPROVED",
    "CANCEL_REJECTED",
    "RETURN_APPROVED",
    "RETURN_REJECTED",
    "MANIFEST_ISSUED",
    "PARCEL_RECEIVED",
    "INSPECTION_APPROVED",
    "INSPECTION_REJECTED",
    "EXCHANGE_UNDER_REVIEW",
    "EXCHANGE_APPROVED",
    "EXCHANGE_REJECTED",
    "REFUND_APPROVED",
    "CLOSED",
];
const SUPPORT_CHANNELS = ["EMAIL", "PHONE", "WHATSAPP", "SUPPORT_TICKET"];
const DEADLINE_RULES = [
    "NONE",
    "WITHIN_24H_RECEIPT",
    "WITHIN_48H_RECEIPT",
    "WITHIN_7D_ORDER",
    "PRE_DISPATCH",
    "ADMIN_EXCEPTION",
];

const CaseAuditEntrySchema = new mongoose.Schema({
    action: { type: String, required: true, trim: true, maxlength: 64 },
    fromStatus: { type: String, default: null, maxlength: 64 },
    toStatus: { type: String, required: true, maxlength: 64 },
    actorId: { type: String, required: true, maxlength: 64 },
    actorRole: { type: String, enum: ["ADMIN"], default: "ADMIN", required: true },
    note: { type: String, default: "", trim: true, maxlength: 1000 },
    occurredAt: { type: Date, default: Date.now, required: true },
}, { _id: false, strict: "throw" });

const OfflineCaseSchema = new mongoose.Schema({
    caseId: { type: String, required: true, unique: true, index: true, maxlength: 64 },
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: "Order", required: true, index: true },
    orderNumber: { type: String, required: true, index: true, maxlength: 64 },
    customerId: { type: String, required: true, index: true, maxlength: 64 },
    itemOrderIds: {
        type: [{ type: String, trim: true, maxlength: 100 }],
        required: true,
        validate: value => Array.isArray(value) && value.length > 0,
    },
    caseType: { type: String, enum: CASE_TYPES, required: true },
    status: { type: String, enum: CASE_STATUSES, default: "SUPPORT_CONTACTED", required: true, index: true },
    supportChannel: { type: String, enum: SUPPORT_CHANNELS, default: "EMAIL", required: true },
    supportContactedAt: { type: Date, required: true },
    supportReference: { type: String, default: "", trim: true, maxlength: 120 },
    reasonCode: { type: String, required: true, uppercase: true, trim: true, maxlength: 64 },
    reasonNotes: { type: String, default: "", trim: true, maxlength: 1000 },
    evidence: {
        customerReportedReceiptAt: { type: Date, default: null },
        orderPlacedAt: { type: Date, required: true },
        deadlineRuleApplied: { type: String, enum: DEADLINE_RULES, default: "NONE", required: true },
        deadlinePassed: { type: Boolean, default: false },
        adminExceptionGranted: { type: Boolean, default: false },
        adminExceptionReason: { type: String, default: "", trim: true, maxlength: 500 },
    },
    returnCondition: {
        unused: { type: Boolean, default: false },
        undamaged: { type: Boolean, default: false },
        originalPackaging: { type: Boolean, default: false },
        invoiceIncluded: { type: Boolean, default: false },
    },
    logistics: {
        manifestReference: { type: String, default: null, trim: true, maxlength: 120 },
        manifestIssuedAt: { type: Date, default: null },
        hubLocation: { type: String, default: null, trim: true, maxlength: 200 },
        receivedAtHubAt: { type: Date, default: null },
        inspectedAt: { type: Date, default: null },
        inspectedBy: { type: String, default: null, maxlength: 64 },
        inspectionPassed: { type: Boolean, default: null },
        inspectionNotes: { type: String, default: "", trim: true, maxlength: 1000 },
        stockRestored: { type: Boolean, default: false },
    },
    kycChecklist: {
        verifiedExternally: { type: Boolean, default: false },
        verifiedBy: { type: String, default: null, maxlength: 64 },
        verifiedAt: { type: Date, default: null },
        externalReference: { type: String, default: "", trim: true, maxlength: 120 },
        notes: { type: String, default: "", trim: true, maxlength: 500 },
    },
    exchangeReview: {
        requested: { type: Boolean, default: false },
        decision: { type: String, enum: ["PENDING", "APPROVED", "REJECTED", null], default: null },
        reviewedBy: { type: String, default: null, maxlength: 64 },
        reviewedAt: { type: Date, default: null },
        notes: { type: String, default: "", trim: true, maxlength: 500 },
    },
    auditTrail: { type: [CaseAuditEntrySchema], default: [] },
}, { timestamps: true, versionKey: "version", strict: "throw", optimisticConcurrency: true });

OfflineCaseSchema.index({ orderId: 1, createdAt: -1 });
OfflineCaseSchema.index({ status: 1, createdAt: -1 });
OfflineCaseSchema.index({ customerId: 1, createdAt: -1 });

require("./operationalRecord")(OfflineCaseSchema, "offline_case", "counters");
module.exports = mongoose.model("OfflineCase", OfflineCaseSchema);
module.exports.CASE_TYPES = CASE_TYPES;
module.exports.CASE_STATUSES = CASE_STATUSES;
module.exports.SUPPORT_CHANNELS = SUPPORT_CHANNELS;
module.exports.DEADLINE_RULES = DEADLINE_RULES;
