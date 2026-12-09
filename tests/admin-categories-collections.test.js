const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const Category = require("../src/models/Category");
const Collection = require("../src/models/Collection");
const Product = require("../src/models/Product");
const Blog = require("../src/models/Blog");
const Banner = require("../src/models/Banner");
const Order = require("../src/models/Order");
const AdminMediaCleanup = require("../src/models/AdminMediaCleanup");
const { Counter } = require("../src/models/Counter");
const { getAdminCategories, updateCategory, deleteCategory } = require("../src/controllers/categoryController");
const { getCollections, getAdminCollections, updateCollection, deleteCollection } = require("../src/controllers/collectionController");

const withSession = val => {
    const p = Promise.resolve(val);
    p.session = () => p;
    p.select = () => p;
    p.lean = () => p;
    p.setOptions = () => p;
    return p;
};

const mockTaxonomyWrite = t => {
    t.mock.method(Counter, "updateOne", async () => ({ acknowledged: true }));
    t.mock.method(mongoose.connection, "transaction", async work => work(null));
};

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
    assert.equal(res.body.collections[0].showInCollections, true);
    assert.equal(res.body.collections[0].productsCount, 1);
    assert.equal(res.body.collections[0].subCollections[0].isActive, false);
    assert.equal(res.body.collections[0].subCollections[0].productsCount, 4);
    assert.equal(res.body.collections[0].stripBanner, row.stripBanner);
    assert.equal(res.body.collections[0].headingType, "strip_banner");
});

test("public collection list hides explicitly excluded collections and preserves legacy visibility", async t => {
    let filterSeen;
    t.mock.method(Collection, "find", filter => {
        filterSeen = filter;
        const query = {
            sort: () => query,
            lean: async () => [
                { _id: new mongoose.Types.ObjectId(), name: "Legacy", slug: "legacy", isActive: true },
                { _id: new mongoose.Types.ObjectId(), name: "Hidden", slug: "hidden", isActive: true, showInCollections: false }
            ].filter(row => filter.showInCollections?.$ne !== false || row.showInCollections !== false)
        };
        return query;
    });
    t.mock.method(Product.collection, "countDocuments", async () => 0);
    t.mock.method(Product.collection, "aggregate", () => ({ toArray: async () => [] }));
    const res = responseCapture();

    await getCollections({}, res, error => { throw error; });

    assert.deepEqual(filterSeen.showInCollections, { $ne: false });
    assert.equal(res.body.collections.length, 1);
    assert.equal(res.body.collections[0].showInCollections, true);
});

test("hidden collection remains available by its public slug for linked promotions", async t => {
    const hiddenCollection = {
        _id: new mongoose.Types.ObjectId(),
        name: "NPKs",
        slug: "npks",
        isActive: true,
        showInCollections: false,
        subCollections: []
    };
    t.mock.method(Collection, "findOne", () => ({ lean: async () => hiddenCollection }));
    t.mock.method(Product.collection, "countDocuments", async () => 0);
    const res = responseCapture();

    await require("../src/controllers/collectionController").getCollectionBySlug(
        { params: { slug: "npks" } },
        res,
        error => { throw error; }
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.collection.slug, "npks");
    assert.equal(res.body.collection.showInCollections, false);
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

test("updateCategory rejects stale version with 409 and accepts matching version", async t => {
    mockTaxonomyWrite(t);
    const categoryId = new mongoose.Types.ObjectId();
    const existing = {
        _id: categoryId,
        name: "Crop Care",
        slug: "crop-care",
        version: 3,
        subCategories: [],
        set(payload) { Object.assign(this, payload); },
        save: async function save() { return this; },
        toObject: function toObject() { return { _id: this._id, name: this.name, slug: this.slug, version: this.version, subCategories: this.subCategories }; }
    };
    t.mock.method(Category, "findOne", filter => withSession(filter && !filter._id?.$ne ? existing : null));
    t.mock.method(Product, "exists", () => withSession(null));
    t.mock.method(Product.collection, "aggregate", () => ({ toArray: async () => [] }));

    let staleError = null;
    await updateCategory(
        { params: { id: String(categoryId) }, body: { name: "Crop Care Updated", version: 2 } },
        responseCapture(),
        error => { staleError = error; }
    );
    assert.equal(staleError?.status, 409);

    const okRes = responseCapture();
    await updateCategory(
        { params: { id: String(categoryId) }, body: { name: "Crop Care Updated", version: 3 } },
        okRes,
        error => { throw error; }
    );
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.category.name, "Crop Care Updated");
});

test("updateCollection rejects stale version with 409 and preserves subCollection order", async t => {
    mockTaxonomyWrite(t);
    const collectionId = new mongoose.Types.ObjectId();
    const subA = new mongoose.Types.ObjectId();
    const subB = new mongoose.Types.ObjectId();
    const existing = {
        _id: collectionId,
        name: "Shop by Crop",
        slug: "shop-by-crop",
        showInCollections: true,
        version: 5,
        subCollections: [
            { _id: subA, name: "Rice", slug: "rice", isActive: true },
            { _id: subB, name: "Wheat", slug: "wheat", isActive: true }
        ],
        set(payload) { Object.assign(this, payload); },
        save: async function save() { return this; },
        toObject: function toObject() {
            return {
                _id: this._id,
                name: this.name,
                slug: this.slug,
                showInCollections: this.showInCollections,
                version: this.version,
                subCollections: this.subCollections
            };
        }
    };
    t.mock.method(Collection, "findOne", filter => withSession(filter && !filter._id?.$ne ? existing : null));
    t.mock.method(Product, "exists", () => withSession(null));
    t.mock.method(Product.collection, "aggregate", () => ({ toArray: async () => [] }));

    let staleError = null;
    await updateCollection(
        { params: { id: String(collectionId) }, body: { name: "Shop by Crop", version: 4 } },
        responseCapture(),
        error => { staleError = error; }
    );
    assert.equal(staleError?.status, 409);

    const okRes = responseCapture();
    await updateCollection(
        {
            params: { id: String(collectionId) },
            body: {
                name: "Shop by Crop",
                version: 5,
                showInCollections: false,
                subCollections: [
                    { _id: String(subB), name: "Wheat", slug: "wheat", isActive: true },
                    { _id: String(subA), name: "Rice", slug: "rice", isActive: false }
                ]
            }
        },
        okRes,
        error => { throw error; }
    );
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.collection.showInCollections, false);
    assert.deepEqual(
        okRes.body.collection.subCollections.map(s => s.slug),
        ["wheat", "rice"]
    );
    assert.equal(okRes.body.collection.subCollections[1].isActive, false);
});

test("deleteCategory and deleteCollection return 409 when products reference parent or child IDs", async t => {
    mockTaxonomyWrite(t);
    const categoryId = new mongoose.Types.ObjectId();
    const subCategoryId = new mongoose.Types.ObjectId();
    t.mock.method(Category, "findOne", () => withSession({
        _id: categoryId,
        subCategories: [{ _id: subCategoryId }]
    }));
    t.mock.method(Product, "exists", filter => {
        assert.equal(filter.categoryId.$in.length, 2);
        return withSession({ _id: new mongoose.Types.ObjectId() });
    });
    let catError = null;
    await deleteCategory({ params: { id: String(categoryId) } }, responseCapture(), error => { catError = error; });
    assert.equal(catError?.status, 409);
    assert.equal(catError?.code, "CATEGORY_IN_USE");

    const collectionId = new mongoose.Types.ObjectId();
    const subCollectionId = new mongoose.Types.ObjectId();
    t.mock.method(Collection, "findOne", () => withSession({
        _id: collectionId,
        subCollections: [{ _id: subCollectionId }]
    }));
    t.mock.method(Product, "exists", filter => {
        assert.equal(filter.assignedCollections.$in.length, 2);
        return withSession({ _id: new mongoose.Types.ObjectId() });
    });
    let colError = null;
    await deleteCollection({ params: { id: String(collectionId) } }, responseCapture(), error => { colError = error; });
    assert.equal(colError?.status, 409);
    assert.equal(colError?.code, "COLLECTION_IN_USE");
});

test("category and collection write validators reject invalid negative version", () => {
    const catRouter = require("../src/routes/categories");
    const colRouter = require("../src/routes/collections");
    const catPut = catRouter.stack.find(layer => layer.route?.path === "/:id" && layer.route.methods.put);
    const colPut = colRouter.stack.find(layer => layer.route?.path === "/:id" && layer.route.methods.put);
    const catValidator = catPut.route.stack[catPut.route.stack.length - 2];
    const colValidator = colPut.route.stack[colPut.route.stack.length - 2];
    assert.ok(catValidator);
    assert.ok(colValidator);

    let catErr = null;
    catValidator.handle({ body: { name: "Test", version: -1 }, query: {}, params: {} }, {}, err => { catErr = err; });
    assert.equal(catErr?.status, 400);

    let colErr = null;
    colValidator.handle({ body: { name: "Test", version: "abc" }, query: {}, params: {} }, {}, err => { colErr = err; });
    assert.equal(colErr?.status, 400);
});

test("updateCategory deletes replaced category GCS media objects after DB commit", async t => {
    const gcs = require("../src/config/gcs");
    mockTaxonomyWrite(t);
    const categoryId = new mongoose.Types.ObjectId();
    const oldMain = "https://storage.googleapis.com/krishi-bhandar-products-media-us/categories/categories_main/11111111-1111-1111-1111-111111111111.webp";
    const oldBanner = "https://storage.googleapis.com/krishi-bhandar-products-media-us/categories/categories_banners/22222222-2222-2222-2222-222222222222.webp";
    const oldPdf = "https://storage.googleapis.com/krishi-bhandar-products-media-us/categories/categories_cataloguePdf/33333333-3333-3333-3333-333333333333.pdf";
    const newMain = "https://storage.googleapis.com/krishi-bhandar-products-media-us/categories/categories_main/44444444-4444-4444-4444-444444444444.webp";

    const existing = {
        _id: categoryId,
        name: "Fungicides",
        slug: "fungicides",
        version: 2,
        mainImage: oldMain,
        bannerImage: oldBanner,
        cataloguePdf: oldPdf,
        subCategories: [],
        set(payload) { Object.assign(this, payload); },
        save: async function save() { return this; },
        toObject: function toObject() {
            return {
                _id: this._id,
                name: this.name,
                slug: this.slug,
                version: this.version,
                mainImage: this.mainImage,
                bannerImage: this.bannerImage,
                cataloguePdf: this.cataloguePdf,
                subCategories: this.subCategories
            };
        }
    };
    t.mock.method(Category, "findOne", filter => withSession(filter && !filter._id?.$ne ? existing : null));
    t.mock.method(Category, "exists", () => withSession(null));
    t.mock.method(Product.collection, "aggregate", () => ({ toArray: async () => [] }));
    const cleanupQueue = [];
    for (const model of [Collection, Banner, Product, Order]) t.mock.method(model, "exists", async () => null);
    t.mock.method(Blog, "find", () => withSession([]));
    t.mock.method(AdminMediaCleanup, "findOne", () => ({ session: () => ({ lean: async () => null }) }));
    t.mock.method(AdminMediaCleanup, "updateOne", async (filter, update) => {
        if (filter?.objectName && update?.$set?.status === "PENDING") cleanupQueue.push(filter.objectName);
        return { acknowledged: true };
    });
    const claimed = new Set();
    t.mock.method(AdminMediaCleanup, "findOneAndUpdate", async () => {
        const objectName = cleanupQueue.find(key => !claimed.has(key));
        if (!objectName) return null;
        claimed.add(objectName);
        return {
            _id: new mongoose.Types.ObjectId(),
            mediaType: "CATEGORY",
            objectName,
            cleanupAttempts: 0
        };
    });

    const deletedKeys = [];
    if (gcs.productBucket) {
        t.mock.method(gcs.productBucket, "file", key => ({
            async delete() { deletedKeys.push(key); },
            async getSignedUrl() { return [`https://storage.googleapis.com/krishi-bhandar-products-media-us/${key}`]; }
        }));
    }

    const res = responseCapture();
    await updateCategory(
        {
            params: { id: String(categoryId) },
            body: { name: "Fungicides", version: 2, mainImage: newMain, bannerImage: oldBanner, cataloguePdf: "" }
        },
        res,
        error => { throw error; }
    );
    assert.equal(res.statusCode, 200);
    assert.equal(cleanupQueue.length, 2);
    assert.deepEqual(deletedKeys.sort(), [
        "categories/categories_cataloguePdf/33333333-3333-3333-3333-333333333333.pdf",
        "categories/categories_main/11111111-1111-1111-1111-111111111111.webp"
    ]);
});
