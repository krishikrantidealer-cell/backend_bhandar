const mongoose = require("mongoose");

const WishlistItemSchema = new mongoose.Schema({
    productId: { type: mongoose.Schema.Types.ObjectId, ref: "Product", required: true },
    variantId: { type: mongoose.Schema.Types.ObjectId, required: true }
}, { _id: true, strict: "throw" });

const WishlistSchema = new mongoose.Schema({
    customerId: { type: String, required: true, unique: true, index: true },
    items: { type: [WishlistItemSchema], default: [], validate: value => value.length <= 500 }
}, { timestamps: true, versionKey: "version", optimisticConcurrency: true, autoIndex: false, strict: "throw" });

WishlistSchema.path("items").validate(items => new Set(items.map(item => `${item.productId}:${item.variantId}`)).size === items.length,
    "Wishlist product and variant combinations must be unique");

module.exports = mongoose.model("Wishlist", WishlistSchema, "wishlists");
