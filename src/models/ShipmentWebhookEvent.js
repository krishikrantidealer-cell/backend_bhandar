const mongoose = require("mongoose");

const ShipmentWebhookEventSchema = new mongoose.Schema({
    provider: { type: String, enum: ["SHIPROCKET", "VELOCITY"], required: true },
    eventId: { type: String, required: true, maxlength: 128 },
    rawStatus: { type: String, default: "", maxlength: 128 },
    mappedCanonicalStatus: { type: String, default: null, maxlength: 64 },
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: "Order", default: null },
    shipmentOperationId: { type: String, default: null, maxlength: 64 },
    status: { type: String, enum: ["processing", "processed", "failed"], default: "processing" },
    processingStartedAt: { type: Date, default: Date.now, index: true },
    attempts: { type: Number, default: 1, min: 1, validate: Number.isInteger },
    processedAt: { type: Date, default: null },
    lastError: { type: String, default: null, maxlength: 128 },
}, { timestamps: true, versionKey: "version", strict: "throw", optimisticConcurrency: true });

ShipmentWebhookEventSchema.index({ provider: 1, eventId: 1 }, { unique: true });

require("./operationalRecord")(ShipmentWebhookEventSchema, "shipment_webhook_event", "counters");
module.exports = mongoose.model("ShipmentWebhookEvent", ShipmentWebhookEventSchema);
