const mongoose = require("mongoose");

const PaymentAttemptSchema = new mongoose.Schema({
    attemptId: { type: String, required: true, unique: true, index: true, maxlength: 64 },
    customerId: { type: String, required: true, index: true, maxlength: 64 },
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: "Order", required: true, unique: true },
    orderNumber: { type: String, required: true, maxlength: 64 },
    idempotencyKey: { type: String, required: true, maxlength: 64 },
    provider: { type: String, enum: ["RAZORPAY"], default: "RAZORPAY" },
    providerOrderId: { type: String, default: null, maxlength: 64 },
    providerPaymentId: { type: String, default: null, maxlength: 64 },
    amountPaise: { type: Number, required: true, min: 100, validate: Number.isInteger },
    currency: { type: String, enum: ["INR"], default: "INR" },
    paymentType: { type: String, enum: ["PREPAID", "PARTIAL"], required: true },
    status: {
        type: String,
        enum: ["created", "provider_order_created", "authorized", "captured", "failed", "refunded", "expired"],
        default: "created",
    },
    expiresAt: { type: Date, required: true },
    lastErrorCode: { type: String, default: null, maxlength: 64 },
}, { timestamps: true, versionKey: "version", strict: "throw" });

PaymentAttemptSchema.index({ customerId: 1, idempotencyKey: 1 }, { unique: true });
PaymentAttemptSchema.index({ providerOrderId: 1 }, { unique: true, partialFilterExpression: { providerOrderId: { $type: "string" } } });

require("./operationalRecord")(PaymentAttemptSchema, "payment_attempt", "payments");
module.exports = mongoose.model("PaymentAttempt", PaymentAttemptSchema);
