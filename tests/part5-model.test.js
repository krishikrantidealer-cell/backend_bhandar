const test = require("node:test");
const assert = require("node:assert/strict");
const Cart = require("../src/models/Cart");
const Wishlist = require("../src/models/Wishlist");
const mongoose = require("mongoose");

test.after(async () => { await mongoose.disconnect(); });

test("cart stores only canonical item identity and quantity", async () => {
    const cart = new Cart({ customerId: "customer-1", items: [{ productId: "6aa15009860da9561e509523", variantId: "6abb9cd51bae50a0668ec806", quantity: 2, price: 99, title: "legacy" }] });
    await cart.validate();
    const item = cart.toObject().items[0];
    assert.deepEqual(Object.keys(item).sort(), ["_id", "productId", "quantity", "variantId"].sort());
});

test("wishlist rejects legacy product and SKU fields", async () => {
    const wishlist = new Wishlist({ customerId: "customer-1", items: [{ productId: "6aa15009860da9561e509523", variantId: "6abb9cd51bae50a0668ec806", variantSku: "legacy" }] });
    await assert.rejects(() => wishlist.validate(), /variantSku/);
});

test("carts reject fractional quantities and duplicate product variants", async () => {
    const item = { productId: new mongoose.Types.ObjectId(), variantId: new mongoose.Types.ObjectId(), quantity: 1 };
    await assert.rejects(new Cart({ customerId: "customer-1", items: [{ ...item, quantity: 1.5 }] }).validate());
    await assert.rejects(new Cart({ customerId: "customer-1", items: [item, item] }).validate(), /unique/);
    await assert.rejects(new Wishlist({ customerId: "customer-1", items: [item, item].map(({ quantity, ...ids }) => ids) }).validate(), /unique/);
});
