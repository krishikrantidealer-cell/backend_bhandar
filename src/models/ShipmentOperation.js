const mongoose = require("mongoose");

const AuditEntrySchema = new mongoose.Schema({
    action: { type: String, required: true, trim: true, maxlength: 64 },
    bookingState: { type: String, required: true, trim: true, maxlength: 32 },
    actorType: { type: String, enum: ["ADMIN", "SYSTEM", "WEBHOOK"], required: true },
    actorId: { type: String, default: null, trim: true, maxlength: 64 },
    note: { type: String, default: "", trim: true, maxlength: 1000 },
    occurredAt: { type: Date, default: Date.now, required: true },
}, { _id: false, strict: "throw" });

const ShipmentOperationSchema = new mongoose.Schema({
    operationId: { type: String, required: true, unique: true, index: true, maxlength: 64 },
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: "Order", required: true, index: true },
    orderNumber: { type: String, required: true, index: true, maxlength: 100 },
    fulfillmentId: { type: String, default: null, trim: true, maxlength: 100 },
    itemOrderIds: {
        type: [{ type: String, trim: true, maxlength: 100 }],
        required: true,
        validate: value => Array.isArray(value) && value.length > 0,
    },
    provider: { type: String, enum: ["SHIPROCKET", "VELOCITY"], required: true },
    idempotencyKey: { type: String, required: true, trim: true, maxlength: 100 },
    requestHash: { type: String, required: true, trim: true, maxlength: 128 },
    bookingState: {
        type: String,
        enum: ["PENDING", "BOOKING", "BOOKED", "UNCERTAIN", "FAILED", "CANCELLED"],
        default: "PENDING",
        required: true,
        index: true,
    },
    providerOrderId: { type: String, default: null, trim: true, maxlength: 120 },
    providerShipmentId: { type: String, default: null, trim: true, maxlength: 120 },
    awbCode: { type: String, default: null, trim: true, maxlength: 120 },
    cancellationRequestedAt: { type: Date, default: null },
    courierId: { type: String, default: null, trim: true, maxlength: 64 },
    carrier: { type: String, default: null, trim: true, maxlength: 120 },
    labelUrl: { type: String, default: null, trim: true, maxlength: 1000 },
    labelStatus: {
        type: String,
        enum: ["NOT_REQUESTED", "GENERATED", "FAILED", "UNSUPPORTED"],
        default: "NOT_REQUESTED",
    },
    pickupStatus: {
        type: String,
        enum: ["NOT_REQUESTED", "SCHEDULED", "PICKUP_EXCEPTION", "PICKED_UP", "FAILED", "UNSUPPORTED"],
        default: "NOT_REQUESTED",
    },
    pickupScheduledAt: { type: Date, default: null },
    pickupExceptionReason: { type: String, default: null, trim: true, maxlength: 500 },
    trackingStatusCanonical: { type: String, default: null, trim: true, maxlength: 64 },
    lastRawStatus: { type: String, default: null, trim: true, maxlength: 128 },
    lastErrorCode: { type: String, default: null, trim: true, maxlength: 64 },
    lastErrorMessage: { type: String, default: null, trim: true, maxlength: 500 },
    attempts: { type: Number, default: 1, min: 1, validate: Number.isInteger },
    auditTrail: { type: [AuditEntrySchema], default: [] },
}, { timestamps: true, versionKey: "version", strict: "throw", optimisticConcurrency: true });

ShipmentOperationSchema.index({ orderId: 1, idempotencyKey: 1 }, { unique: true });
for (const field of ["providerShipmentId", "awbCode"]) {
    ShipmentOperationSchema.index({ provider: 1, [field]: 1 }, {
        name: `unique_shipment_${field}`,
        unique: true,
        partialFilterExpression: { [field]: { $type: "string", $gt: "" } },
    });
}

module.exports = mongoose.model("ShipmentOperation", ShipmentOperationSchema, "shipment_operations");
