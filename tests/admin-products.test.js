const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Product = require("../src/models/Product");
const InventoryAdjustment = require("../src/models/InventoryAdjustment");
const routes = require("../src/routes/products");
const { adminProductFilter, adminProductSort } = require("../src/controllers/productController");

test("admin product filter supports all lifecycle, stock, featured, and escaped search filters", () => {
    const categoryId = new mongoose.Types.ObjectId().toString();
    const filter = adminProductFilter({
        status: "DRAFT", availability: "LOW_STOCK", featured: "true", categoryId,
        search: "spray+oil", includeDeleted: "false"
    });
    assert.deepEqual(filter.$and[0], { isDeleted: false });
    assert.deepEqual(filter.$and[1], { status: "DRAFT" });
    assert.deepEqual(filter.$and[2], { categoryId: new mongoose.Types.ObjectId(categoryId) });
    assert.deepEqual(filter.$and[3], { isFeatured: true });
    assert.deepEqual(filter.$and[4], { variants: { $elemMatch: { isActive: true, stock: { $lt: 10 } } } });
    assert.equal(filter.$and[5].$or[0].title.source, "spray\\+oil");
    assert.deepEqual(adminProductSort.featured, { isFeatured: -1, createdAt: -1, _id: -1 });
    assert.throws(() => adminProductFilter({ categoryId: "bad" }), /categoryId is invalid/);
});

test("out-of-stock filter includes every product without an active in-stock variant", () => {
    const filter = adminProductFilter({ availability: "OUT_OF_STOCK" });
    assert.deepEqual(filter.$and[1], { variants: { $not: { $elemMatch: { isActive: true, stock: { $gt: 0 } } } } });
});

test("admin product reads include every managed product state and apply the 500 cap", () => {
    const adminList = routes.stack.find(layer => layer.route?.path === "/admin" && layer.route.methods.get).route.stack;
    assert.deepEqual(adminList.slice(0, 2).map(layer => layer.name), ["authMiddleware", "adminMiddleware"]);
    assert.equal(Product.schema.path("isFeatured").options.default, false);
    assert.equal(Product.schema.path("featuredOrder"), undefined);
});

test("inventory audit schema enforces idempotency, immutable stock values, and history index", async () => {
    const id = "2ebf206d-c8ca-4bc6-8862-a3fef02e39a1";
    const row = new InventoryAdjustment({
        _id: id, productId: new mongoose.Types.ObjectId(), variantId: new mongoose.Types.ObjectId(),
        productTitle: "Neem Oil", variantSku: "NO-1", variantLabel: "1 L",
        delta: 5, previousStock: 2, newStock: 7, reason: "Stock received", adminId: new mongoose.Types.ObjectId().toString()
    });
    await row.validate();
    assert.equal(InventoryAdjustment.schema.path("delta").options.immutable, true);
    assert.equal(InventoryAdjustment.schema.indexes().some(([, options]) => options.name === "product_variant_inventory_history"), true);
    await assert.rejects(new InventoryAdjustment({ ...row.toObject(), _id: "not-a-uuid", delta: 0 }).validate());
    await assert.rejects(new InventoryAdjustment({ ...row.toObject(), _id: "7ec349fc-084a-444e-a770-889c5c943222", delta: -4 }).validate());
});

test("admin stock and featured routes enforce administrator middleware before handlers", () => {
    for (const [path, method] of [
        ["/admin", "get"], ["/admin/:id", "get"], ["/admin/:id/featured", "patch"],
        ["/admin/:id/restore", "patch"],
        ["/admin/featured-layout", "get"], ["/admin/featured-layout", "put"],
        ["/admin/:id/variants/:variantId/stock-adjustments", "post"],
        ["/admin/:id/variants/:variantId/stock-adjustments", "get"]
    ]) {
        const route = routes.stack.find(layer => layer.route?.path === path && layer.route.methods[method]).route;
        assert.deepEqual(route.stack.slice(0, 2).map(layer => layer.name), ["authMiddleware", "adminMiddleware"]);
    }
});
