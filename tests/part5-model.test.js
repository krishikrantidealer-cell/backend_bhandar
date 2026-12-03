const test = require("node:test");
const assert = require("node:assert/strict");
const Coupon = require("../src/models/Coupon");
const Cart = require("../src/models/Cart");
const Wishlist = require("../src/models/Wishlist");
const mongoose = require("mongoose");

test.after(async () => { await mongoose.disconnect(); });

test("coupon normalizes approved uppercase conventions", async () => {
    const coupon = new Coupon({ code: "first20", valueType: "PERCENTAGE", value: 20, startDate: new Date() });
    await coupon.validate();
    assert.equal(coupon.code, "FIRST20");
    assert.equal(coupon.status, "ACTIVE");
});

test("percentage coupons cannot exceed 100", async () => {
    await assert.rejects(() => new Coupon({ code: "TOOHIGH", valueType: "PERCENTAGE", value: 101, startDate: new Date() }).validate(), /between 0 and 100/);
});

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

test("coupon amounts must be finite and usage counts must be whole numbers", async () => {
    const coupon = { code: "CHECK", valueType: "FIXED_AMOUNT", value: 20, startDate: new Date() };
    for (const patch of [{ value: Infinity }, { minimumPurchase: Infinity }, { timesUsed: 1.5 }]) {
        await assert.rejects(new Coupon({ ...coupon, ...patch }).validate());
    }
});
