require('dotenv').config({ quiet: true });
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const Product = require('../src/models/Product');
const Category = require('../src/models/Category');
const {
    getAdminProducts,
    getAllProducts,
    updateProduct,
    deleteProduct,
    restoreProduct,
} = require('../src/controllers/productController');

function runController(fn, req) {
    return new Promise((resolve, reject) => {
        const res = {
            statusCode: 200,
            headers: {},
            set(k, v) { this.headers[k] = v; },
            status(code) { this.statusCode = code; return this; },
            json(body) { resolve({ status: this.statusCode, body }); },
        };
        Promise.resolve(fn({ params: {}, query: {}, ...req }, res, err => (err ? reject(err) : resolve({ status: res.statusCode })))).catch(reject);
    });
}

test('admin product pagination > 500, restore, version conflict, zero-vs-null overrides, and public exclusion', { timeout: 90000 }, async t => {
    const { database, connectTestDatabase, releaseTestDatabase } = require("./test-database");
    await connectTestDatabase();
    t.after(async () => {
        await releaseTestDatabase();
    });

    const category = await Category.create({ name: 'Seeds', slug: 'seeds', isActive: true });
    const docs = Array.from({ length: 505 }, (_, i) => {
        const id = new mongoose.Types.ObjectId();
        return {
            _id: id,
            slug: `product-${i}`,
            title: i === 504 ? 'Target Bio Fungicide' : `Catalog Item ${i}`,
            hsnCode: i === 504 ? '38089290' : '',
            technicalName: i === 504 ? 'Trichoderma Viride' : '',
            status: i === 503 ? 'DRAFT' : 'ACTIVE',
            categoryId: category._id,
            isFeatured: i === 504,
            isDeleted: false,
            deletedAt: null,
            variants: [{
                _id: new mongoose.Types.ObjectId(),
                sku: `${id}-v0`,
                label: '1 L',
                displayOrder: 0,
                isDefault: true,
                isActive: true,
                packSize: 1,
                packSizeUnit: 'L',
                packQuantity: 1,
                productWeight: 1000,
                productWeightUnit: 'g',
                displayRate: 250,
                printedMrp: 300,
                gstPercentage: 18,
                pricePerBaseUnit: 250,
                stock: i === 502 ? 0 : 12,
                paymentMethod: 'BOTH',
                isPrepaidAllowed: true,
                isPartialPaymentAllowed: true,
                minimumPartialPaymentPercentage: 20,
                shippingChargeOverride: i === 504 ? 0 : null,
                codChargeOverride: i === 504 ? 0 : null,
            }],
        };
    });
    await Product.collection.insertMany(docs);

    // 1. Pagination beyond 500
    const page1 = await runController(getAdminProducts, { query: { page: '1', limit: '250' } });
    assert.equal(page1.body.total, 505);
    assert.equal(page1.body.pages, 3);
    assert.equal(page1.body.products.length, 250);
    assert.ok(page1.body.products.every(product => Number.isSafeInteger(product.version)));
    assert.equal(page1.body.products[0].version, 0);

    const page3 = await runController(getAdminProducts, { query: { page: '3', limit: '250' } });
    assert.equal(page3.body.products.length, 5);

    // 2. Server-side search + filter across full catalog
    const searchRes = await runController(getAdminProducts, {
        query: { search: 'Trichoderma', categoryId: String(category._id), featured: 'true' },
    });
    assert.equal(searchRes.body.total, 1);
    assert.equal(searchRes.body.products[0].hsnCode, '38089290');
    assert.equal(searchRes.body.products[0].variants[0].shippingChargeOverride, 0);
    assert.equal(searchRes.body.products[0].variants[0].gstPercentage, 18);

    // 3. Optimistic concurrency check on updateProduct
    const target = searchRes.body.products[0];
    const updated = await runController(updateProduct, {
        params: { id: String(target._id) },
        body: {
            version: target.version ?? 0,
            technicalName: 'Trichoderma Harzianum',
            variants: [{ ...target.variants[0], shippingChargeOverride: null }],
        },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.product.technicalName, 'Trichoderma Harzianum');
    assert.equal(updated.body.product.variants[0].shippingChargeOverride, null);

    await assert.rejects(
        runController(updateProduct, {
            params: { id: String(target._id) },
            body: { version: target.version ?? 0, title: 'Stale Write' },
        }),
        err => err.statusCode === 409
    );

    // 4. Soft delete + restore into safe non-featured INACTIVE state
    const deleted = await runController(deleteProduct, { params: { id: String(target._id) } });
    assert.equal(deleted.status, 200);

    const pubAfterDelete = await runController(getAllProducts, { query: { search: 'Target Bio Fungicide' } });
    assert.equal(pubAfterDelete.body.total, 0);

    const restored = await runController(restoreProduct, { params: { id: String(target._id) } });
    assert.equal(restored.status, 200);
    assert.equal(restored.body.product.isDeleted, false);
    assert.equal(restored.body.product.deletedAt, null);
    assert.equal(restored.body.product.isFeatured, false);
    assert.equal(restored.body.product.status, 'INACTIVE');

    // Public catalog still excludes restored INACTIVE product until explicitly activated
    const pubAfterRestore = await runController(getAllProducts, { query: { search: 'Target Bio Fungicide' } });
    assert.equal(pubAfterRestore.body.total, 0);

    // Legacy/migrated rows can have active variants but no active default.
    // Restore must repair the sellability invariant without publishing them.
    const legacyId = new mongoose.Types.ObjectId();
    const legacyWithoutDefault = {
        ...docs[10],
        _id: legacyId,
        slug: 'legacy-active-variant-without-default',
        title: 'Legacy product without a default variant',
        isDeleted: true,
        deletedAt: new Date(),
        isFeatured: true,
        variants: docs[10].variants.map(variant => ({
            ...variant,
            _id: new mongoose.Types.ObjectId(),
            sku: `${legacyId}-v0`,
            isActive: true,
            isDefault: false,
        })),
    };
    await Product.collection.insertOne(legacyWithoutDefault);
    const legacyRestored = await runController(restoreProduct, { params: { id: String(legacyId) } });
    assert.equal(legacyRestored.status, 200);
    assert.equal(legacyRestored.body.product.status, 'DRAFT');
    assert.equal(legacyRestored.body.product.isFeatured, false);
    assert.equal(legacyRestored.body.product.variants.some(variant => variant.isActive), false);
});
