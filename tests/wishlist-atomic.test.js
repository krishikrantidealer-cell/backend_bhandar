const test = require("node:test");
const assert = require("node:assert/strict");
const Wishlist = require("../src/models/Wishlist");
const { removeWishlistItem, removeWishlistProduct, clearWishlist } = require("../src/controllers/wishlistController");

const productId = "507f1f77bcf86cd799439011";
const variantId = "507f1f77bcf86cd799439012";

async function invoke(handler, body = {}, params = {}) {
    let result, failure;
    const res = { status() { return this; }, json(value) { result = value; return this; } };
    await handler({ user: { id: "customer" }, body, params }, res, error => { failure = error; });
    assert.ifError(failure);
    return result;
}

test("wishlist removals and clear use atomic updates that invalidate stale saves", async () => {
    const originalUpdate = Wishlist.findOneAndUpdate;
    const originalClear = Wishlist.updateOne;
    const calls = [];
    Wishlist.findOneAndUpdate = async (...args) => { calls.push(args); return { items: [] }; };
    Wishlist.updateOne = async (...args) => { calls.push(args); };
    try {
        assert.deepEqual((await invoke(removeWishlistItem, { productId: productId.toUpperCase(), variantId })).items, []);
        assert.equal(String(calls[0][1].$pull.items.productId), productId);
        assert.equal(String(calls[0][1].$pull.items.variantId), variantId);
        assert.equal(calls[0][1].$inc.version, 1);
        await invoke(removeWishlistProduct, {}, { productId });
        assert.equal(String(calls[1][1].$pull.items.productId), productId);
        assert.equal(calls[1][1].$inc.version, 1);
        await invoke(clearWishlist);
        assert.deepEqual(calls[2][1].$set.items, []);
        assert.equal(calls[2][1].$inc.version, 1);
        assert.ok(calls.every(call => call[0].customerId === "customer"));
    } finally {
        Wishlist.findOneAndUpdate = originalUpdate;
        Wishlist.updateOne = originalClear;
    }
});
