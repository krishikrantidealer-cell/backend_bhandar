const mongoose = require("mongoose");

const QuoteItemSchema = new mongoose.Schema({
    productId: { type: String, required: true, trim: true, maxlength: 64 },
    variantId: { type: String, required: true, trim: true, maxlength: 64 },
    quantity: { type: Number, required: true, min: 1, max: 1000, validate: Number.isInteger },
    unitPrice: { type: Number, required: true, min: 0 },
    lineTotal: { type: Number, required: true, min: 0 },
}, { _id: false, strict: "throw" });

const QuoteAddressSchema = new mongoose.Schema({
    firstName: { type: String, required: true, trim: true, maxlength: 255 },
    lastName: { type: String, default: "", trim: true, maxlength: 255 },
    phoneNumber: { type: String, required: true, trim: true, maxlength: 32 },
    addressLine1: { type: String, required: true, trim: true, maxlength: 300 },
    addressLine2: { type: String, default: "", trim: true, maxlength: 300 },
    villageArea: { type: String, default: "", trim: true, maxlength: 150 },
    city: { type: String, required: true, trim: true, maxlength: 100 },
    state: { type: String, required: true, trim: true, maxlength: 100 },
    country: { type: String, required: true, trim: true, uppercase: true, maxlength: 2 },
    pincode: { type: String, required: true, trim: true, maxlength: 20 },
}, { _id: false, strict: "throw" });

const CheckoutQuoteSchema = new mongoose.Schema({
    quoteId: { type: String, required: true, unique: true, index: true, maxlength: 64 },
    customerId: { type: String, required: true, index: true, maxlength: 64 },
    checkoutMode: { type: String, enum: ["CART", "BUY_NOW"], default: "CART", maxlength: 16 },
    items: { type: [QuoteItemSchema], required: true, validate: value => Array.isArray(value) && value.length > 0 },
    itemsHash: { type: String, required: true, maxlength: 64 },
    shippingAddress: { type: QuoteAddressSchema, required: true },
    addressHash: { type: String, required: true, maxlength: 64 },
    couponCode: { type: String, default: "", uppercase: true, trim: true, maxlength: 64 },
    paymentType: { type: String, enum: ["COD", "PREPAID", "PARTIAL"], required: true },
    advancePercentage: { type: Number, default: 0, min: 0, max: 100 },
    allowedPaymentTypes: { type: [{ type: String, enum: ["COD", "PREPAID", "PARTIAL"] }], default: [] },
    pricing: {
        currency: { type: String, enum: ["INR"], default: "INR" },
        subtotal: { type: Number, required: true, min: 0 },
        discountAmount: { type: Number, required: true, min: 0 },
        deliveryCharges: { type: Number, required: true, min: 0 },
        codCharges: { type: Number, required: true, min: 0 },
        taxTotal: { type: Number, required: true, min: 0 },
        total: { type: Number, required: true, min: 0 },
        amountDue: { type: Number, required: true, min: 0 },
        codDue: { type: Number, required: true, min: 0 },
    },
    providerCosts: {
        deliveryCharges: { type: Number, default: 0, min: 0 },
        codCharges: { type: Number, default: 0, min: 0 },
    },
    policySnapshot: { type: mongoose.Schema.Types.Mixed, default: null },
    shipping: {
        provider: { type: String, required: true, trim: true, maxlength: 64 },
        carrier: { type: String, default: null, trim: true, maxlength: 120 },
        serviceable: { type: Boolean, required: true },
        deliveryCharges: { type: Number, required: true, min: 0 },
        codCharges: { type: Number, required: true, min: 0 },
        estimatedDays: { type: Number, default: null, min: 0 },
    },
    packageSummary: {
        totalWeightGrams: { type: Number, required: true, min: 0 },
        hasCompleteMeasurements: { type: Boolean, required: true },
        totalUnits: { type: Number, required: true, min: 1 },
        packageHash: { type: String, default: "", maxlength: 64 },
    },
    expiresAt: { type: Date, required: true, index: { expires: 0 } },
    usedAt: { type: Date, default: null },
}, { timestamps: true, versionKey: "version", strict: "throw" });

require("./operationalRecord")(CheckoutQuoteSchema, "checkout_quote", "payments");
module.exports = mongoose.model("CheckoutQuote", CheckoutQuoteSchema);
