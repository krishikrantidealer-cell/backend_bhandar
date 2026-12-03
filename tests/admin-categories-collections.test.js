const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const Category = require("../src/models/Category");
const Collection = require("../src/models/Collection");
const Product = require("../src/models/Product");
const { getAdminCategories } = require("../src/controllers/categoryController");
const { getAdminCollections } = require("../src/controllers/collectionController");

const responseCapture = () => ({
    statusCode: 200,
    set() { return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
});

test("admin category list includes inactive parents and children with database counts", async t => {
    const categoryId = new mongoose.Types.ObjectId();
    const subCategoryId = new mongoose.Types.ObjectId();
    const row = {
        _id: categoryId, name: "Dormant", slug: "dormant", isActive: false,
        subCategories: [{ _id: subCategoryId, name: "Old Crop", slug: "old-crop", isActive: false }]
    };
    t.mock.method(Category, "find", filter => {
        assert.equal(filter.isActive, false);
        assert.match(filter.$or[0].name.source, /dormant/i);
        const query = {
            sort: () => query,
            skip: value => { assert.equal(value, 0); return query; },
            limit: value => { assert.equal(value, 500); return query; },
            lean: async () => [row]
        };
        return query;
    });
    t.mock.method(Category, "countDocuments", async () => 1);
    t.mock.method(Product.collection, "aggregate", () => ({
        toArray: async () => [
            { _id: categoryId, productsCount: 2 },
            { _id: subCategoryId, productsCount: 3 }
        ]
    }));
    const res = responseCapture();

    await getAdminCategories({ query: { status: "INACTIVE", search: "dormant", limit: "500" } }, res, error => { throw error; });

    assert.equal(res.body.total, 1);
    assert.equal(res.body.categories[0].isActive, false);
    assert.equal(res.body.categories[0].productsCount, 5);
    assert.equal(res.body.categories[0].subCategories[0].isActive, false);
    assert.equal(res.body.categories[0].subCategories[0].productsCount, 3);
});

test("admin collection list includes inactive children and stored media settings", async t => {
    const collectionId = new mongoose.Types.ObjectId();
    const subCollectionId = new mongoose.Types.ObjectId();
    const row = {
        _id: collectionId, name: "Dormant Crop", slug: "dormant-crop", isActive: false,
        stripBanner: "https://storage.example/strip.webp", headingType: "strip_banner",
        subCollections: [{ _id: subCollectionId, name: "Old Rice", slug: "old-rice", image: null, isActive: false }]
    };
    t.mock.method(Collection, "find", filter => {
        assert.equal(filter.isActive, false);
        const query = {
            sort: () => query,
            skip: value => { assert.equal(value, 0); return query; },
            limit: value => { assert.equal(value, 100); return query; },
            lean: async () => [row]
        };
        return query;
    });
    t.mock.method(Collection, "countDocuments", async () => 1);
    t.mock.method(Product.collection, "aggregate", () => ({
        toArray: async () => [
            { _id: collectionId, productsCount: 1 },
            { _id: subCollectionId, productsCount: 4 }
        ]
    }));
    const res = responseCapture();

    await getAdminCollections({ query: { status: "INACTIVE", limit: "100" } }, res, error => { throw error; });

    assert.equal(res.body.collections[0].isActive, false);
    assert.equal(res.body.collections[0].productsCount, 1);
    assert.equal(res.body.collections[0].subCollections[0].isActive, false);
    assert.equal(res.body.collections[0].subCollections[0].productsCount, 4);
    assert.equal(res.body.collections[0].stripBanner, row.stripBanner);
    assert.equal(res.body.collections[0].headingType, "strip_banner");
});

test("admin category and collection read routes require the single admin role", () => {
    for (const router of [require("../src/routes/categories"), require("../src/routes/collections")]) {
        const adminList = router.stack.find(layer => layer.route?.path === "/admin" && layer.route.methods.get);
        assert.ok(adminList);
        const names = adminList.route.stack.map(layer => layer.handle.name);
        assert.ok(names.indexOf("authMiddleware") >= 0);
        assert.ok(names.indexOf("adminMiddleware") > names.indexOf("authMiddleware"));
    }
});
