const test = require("node:test");
const assert = require("node:assert/strict");
const Wishlist = require("../src/models/Wishlist");
const Product = require("../src/models/Product");
const { addWishlistItem } = require("../src/controllers/wishlistController");

test("wishlist resolves exact variants and rejects mismatched SKUs", async () => {
    const productId = "507f1f77bcf86cd799439011";
    const variantId = "507f1f77bcf86cd799439012";
    const otherId = "507f1f77bcf86cd799439013";
    const originals = { findOne: Product.findOne, find: Product.find, wishlist: Wishlist.findOne };
    let saves = 0;
    const wishlist = { items: [], save: async () => { saves++; } };
    Product.findOne = () => ({ select() { return this; }, lean: async () => ({ _id: productId, variants: [
        { _id: variantId, sku: "ONE", isActive: true }, { _id: otherId, sku: "TWO", isActive: true },
    ] }) });
    Product.find = () => ({ select() { return this; }, lean: async () => [] });
    Wishlist.findOne = async () => wishlist;
    async function add(body) {
        let status = 200, failure;
        const res = { status(value) { status = value; return this; }, json() { return this; } };
        await addWishlistItem({ user: { id: "customer" }, body }, res, error => { failure = error; });
        assert.ifError(failure);
        return status;
    }
    try {
        assert.equal(await add({ productId, variantId: variantId.toUpperCase(), variantSku: "ONE" }), 200);
        assert.equal(await add({ productId, variantId, variantSku: "ONE" }), 200);
        assert.equal(saves, 1);
        assert.equal(await add({ productId, variantId, variantSku: "TWO" }), 404);
        assert.equal(await add({ productId, variantId: otherId }), 200);
        assert.equal(wishlist.items.length, 2);
    } finally {
        Product.findOne = originals.findOne;
        Product.find = originals.find;
        Wishlist.findOne = originals.wishlist;
    }
});
