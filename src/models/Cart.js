const mongoose = require("mongoose");
const MAX_CART_LINES = 100;

const CartItemSchema = new mongoose.Schema({
    productId: { type: mongoose.Schema.Types.ObjectId, ref: "Product", required: true },
    variantId: { type: mongoose.Schema.Types.ObjectId, required: true },
    quantity: { type: Number, required: true, min: 1, max: 1000, validate: Number.isSafeInteger }
}, { _id: true, strict: "throw" });

const ProcessedReceiptSchema = new mongoose.Schema({
    key: { type: String, required: true },
    fingerprint: { type: String, required: true },
    createdAt: { type: Date, required: true, default: Date.now }
}, { _id: false, strict: "throw" });

const CartSchema = new mongoose.Schema({
    customerId: { type: String, required: true, unique: true, index: true },
    items: { type: [CartItemSchema], default: [] },
    couponCode: { type: String, default: "", uppercase: true, trim: true, maxlength: 64 },
    processedMigrations: { type: [ProcessedReceiptSchema], default: [], select: false },
    processedBulkAdds: { type: [ProcessedReceiptSchema], default: [], select: false },
    processedSingleAdds: { type: [ProcessedReceiptSchema], default: [], select: false }
}, { timestamps: true, versionKey: "version", optimisticConcurrency: true, autoIndex: false, strict: "throw" });

CartSchema.path("items").validate(items => items.length <= MAX_CART_LINES,
    `Cart can contain at most ${MAX_CART_LINES} product lines`);
CartSchema.path("items").validate(items => new Set(items.map(item => `${item.productId}:${item.variantId}`)).size === items.length,
    "Cart product and variant combinations must be unique");

// Compatibility-only virtuals: older controller code may read these while the
// actual cart document stores no price, SKU, title, option, or totals.
for (const field of ["variantSku", "price", "title", "option"]) {
    CartItemSchema.virtual(field).get(() => undefined).set(() => undefined);
}
for (const field of ["subtotal", "discountAmount", "total"]) {
    CartSchema.virtual(field).get(() => undefined).set(() => undefined);
}

module.exports = mongoose.model("Cart", CartSchema, "carts");
module.exports.MAX_CART_LINES = MAX_CART_LINES;
