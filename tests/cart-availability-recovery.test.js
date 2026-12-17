const test = require("node:test");
const assert = require("node:assert/strict");
const Cart = require("../src/models/Cart");
const Product = require("../src/models/Product");
const { updateCartItem } = require("../src/controllers/cartController");

test("customers can reduce an unavailable line even with another unavailable line", async () => {
    const originalFindCart = Cart.findOne;
    const originalFindProduct = Product.find;
    const items = [
        { productId: "p1", variantId: "v1", quantity: 5 },
        { productId: "p2", variantId: "v2", quantity: 3 },
    ];
    let saved = false;
    const cart = { items, save: async () => { saved = true; }, toObject: () => ({ items, customerId: "customer" }) };
    Cart.findOne = () => ({ select: async () => cart });
    Product.find = () => ({ select() { return this; }, lean: async () => [
        { _id: "p1", status: "ACTIVE", variants: [{ _id: "v1", isActive: true, stock: 0, displayRate: 10 }] },
        { _id: "p2", status: "ACTIVE", variants: [{ _id: "v2", isActive: false, stock: 0, displayRate: 10 }] },
    ] });
    try {
        let body, error;
        const res = { status() { return this; }, json(value) { body = value; return this; } };
        await updateCartItem({ user: { id: "customer" }, params: { variantIdOrSku: "v1" }, body: { quantity: 2 } }, res, e => { error = e; });
        assert.ifError(error);
        assert.equal(saved, true);
        assert.equal(items[0].quantity, 2);
        assert.equal(body.data.checkoutAllowed, false);
        assert.equal(body.data.items[0].available, false);
    } finally {
        Cart.findOne = originalFindCart;
        Product.find = originalFindProduct;
    }
});
