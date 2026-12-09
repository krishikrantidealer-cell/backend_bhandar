const mongoose = require("mongoose");

const LEDGER_STATUSES = [
    "APPROVED",
    "BANK_TRANSFER_PENDING",
    "BANK_TRANSFER_COMPLETED",
    "BANK_TRANSFER_FAILED",
];

const SOURCE_TYPES = ["CANCELLATION", "RETURN", "LATE_PAYMENT", "ADMIN_ADJUSTMENT"];

const LedgerAuditEntrySchema = new mongoose.Schema({
    status: { type: String, enum: LEDGER_STATUSES, required: true },
    actorId: { type: String, required: true, maxlength: 64 },
    note: { type: String, default: "", trim: true, maxlength: 500 },
    bankTransferReference: { type: String, default: null, trim: true, maxlength: 120 },
    occurredAt: { type: Date, default: Date.now, required: true },
}, { _id: false, strict: "throw" });

const ManualRefundLedgerSchema = new mongoose.Schema({
    refundLedgerId: { type: String, required: true, unique: true, index: true, maxlength: 64 },
    idempotencyKey: { type: String, required: true, trim: true, maxlength: 64 },
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: "Order", required: true, index: true },
    orderNumber: { type: String, required: true, index: true, maxlength: 64 },
    customerId: { type: String, required: true, index: true, maxlength: 64 },
    caseId: { type: String, default: null, index: true, maxlength: 64 },
    itemOrderIds: {
        type: [{ type: String, trim: true, maxlength: 100 }],
        required: true,
        validate: value => Array.isArray(value) && value.length > 0,
    },
    reasonCode: { type: String, required: true, uppercase: true, trim: true, maxlength: 64 },
    sourceType: { type: String, enum: SOURCE_TYPES, required: true },
    grossEligiblePaise: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
    deduction: {
        enabled: { type: Boolean, default: false },
        eligiblePaidPaise: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
        gatewayFeePaise: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
        gstOnGatewayFeePaise: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
        totalDeductionPaise: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
        policySnapshot: { type: mongoose.Schema.Types.Mixed, default: null },
    },
    netRefundPaise: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
    status: { type: String, enum: LEDGER_STATUSES, default: "APPROVED", required: true, index: true },
    bankTransferReference: { type: String, default: null, trim: true, maxlength: 120 },
    transferAttemptedAt: { type: Date, default: null },
    transferCompletedAt: { type: Date, default: null },
    failureReason: { type: String, default: "", trim: true, maxlength: 500 },
    createdBy: { type: String, required: true, maxlength: 64 },
    updatedBy: { type: String, default: null, maxlength: 64 },
    auditTrail: { type: [LedgerAuditEntrySchema], default: [] },
}, { timestamps: true, versionKey: "version", strict: "throw", optimisticConcurrency: true });

ManualRefundLedgerSchema.index({ orderId: 1, idempotencyKey: 1 }, { unique: true });
ManualRefundLedgerSchema.index({ status: 1, createdAt: -1 });

require("./operationalRecord")(ManualRefundLedgerSchema, "manual_refund_ledger", "payments");
module.exports = mongoose.model("ManualRefundLedger", ManualRefundLedgerSchema);
module.exports.LEDGER_STATUSES = LEDGER_STATUSES;
module.exports.SOURCE_TYPES = SOURCE_TYPES;
