const test = require("node:test");
const assert = require("node:assert/strict");
const gcs = require("../src/config/gcs");

test("gallery delivery falls back when width metadata stalls and preserves a later result", async t => {
    const waits = new Map();
    t.mock.method(gcs, "signCatalogImage", async value => `${value}?signed`);
    t.mock.method(gcs, "readProductImageWidth", value => new Promise(resolve => waits.set(value, resolve)));
    const createDelivery = require("../src/services/catalogImageDelivery");
    const product = { productImages: [{
        _id: "gallery-item", originalObjectName: "original", midObjectName: "mid", lowObjectName: "low",
    }] };
    const { productImages: [timedOut] } = await createDelivery().withGallery(product);
    assert.equal(timedOut._id, "gallery-item");
    assert.equal(timedOut.lowObjectName, "low?signed");
    assert.equal(timedOut.imageWidths.low, undefined);

    const refreshed = createDelivery().withGallery(product);
    waits.get("low")(390);
    waits.get("mid")(1000);
    const { productImages: [measured] } = await refreshed;
    assert.deepEqual(measured.imageWidths, { mid: 1000, low: 390 });
});

test("signCatalogImage caches signed URLs for categories, collections, and blogs", async t => {
    const counts = new Map();
    for (const bucket of new Set([gcs.productBucket, gcs.blogBucket, gcs.bannerBucket].filter(Boolean))) {
        t.mock.method(bucket, "file", key => ({
            getSignedUrl: async () => {
                counts.set(key, (counts.get(key) || 0) + 1);
                return [`https://signed.example/${key}?sig=${counts.get(key)}`];
            },
        }));
    }

    const id = "12345678-1234-4234-8234-1234567890ab";
    const urls = [
        `https://storage.googleapis.com/krishi-bhandar-products-media-us/categories/categories_main/${id}.webp`,
        `https://storage.googleapis.com/krishi-bhandar-products-media-us/collections/collections_banners/${id}.webp`,
        `https://storage.googleapis.com/krishi-bhandar-blogs-media-us/blogs/${id}.webp`,
    ];

    for (const raw of urls) {
        const first = await gcs.signCatalogImage(raw);
        const second = await gcs.signCatalogImage(raw);
        assert.equal(first, second);
    }
    assert.equal(counts.get(`categories/categories_main/${id}.webp`), 1);
    assert.equal(counts.get(`collections/collections_banners/${id}.webp`), 1);
    assert.equal(counts.get(`blogs/${id}.webp`), 1);
});
