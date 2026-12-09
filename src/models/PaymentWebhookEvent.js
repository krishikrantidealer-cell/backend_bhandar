const mongoose = require("mongoose");

const PaymentWebhookEventSchema = new mongoose.Schema({
    provider: { type: String, enum: ["RAZORPAY"], default: "RAZORPAY" },
    eventId: { type: String, required: true, maxlength: 128 },
    event: { type: String, required: true, maxlength: 128 },
    status: { type: String, enum: ["processing", "processed", "failed"], default: "processing" },
    processingStartedAt: { type: Date, default: Date.now, index: true },
    attempts: { type: Number, default: 1, min: 1, validate: Number.isInteger },
    processedAt: { type: Date, default: null },
    lastError: { type: String, default: null, maxlength: 128 },
}, { timestamps: true, versionKey: "version", strict: "throw" });

PaymentWebhookEventSchema.index({ provider: 1, eventId: 1 }, { unique: true });

require("./operationalRecord")(PaymentWebhookEventSchema, "payment_webhook_event", "payments");
module.exports = mongoose.model("PaymentWebhookEvent", PaymentWebhookEventSchema);
