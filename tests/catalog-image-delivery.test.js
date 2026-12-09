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
