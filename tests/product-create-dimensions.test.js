const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createProduct } = require("../src/controllers/productController");
const Product = require("../src/models/Product");

test("new products reject missing, incomplete, nonpositive or non-cm dimensions", async () => {
    for (const dimensions of [undefined, null, { length: 1, width: 2, unit: "cm" },
        { length: 0, width: 2, height: 3, unit: "cm" },
        { length: 1, width: 2, height: 3, unit: "mm" }]) {
        let error;
        await createProduct({ body: { title: "Test", slug: "test",
            variants: [{ dimensions }] } }, {}, value => { error = value; });
        assert.match(error.message, /length, width and height in cm/);
    }
});

test("new image metadata defaults to product image", () => {
    const product = new Product({ productImages: [{ originalObjectName: "image" }] });
    assert.equal(product.productImages[0].altText, "product image");
});

test("dimension and duplicate slug errors give actionable client messages", () => {
    const handler = require("../src/middleware/errorHandler");
    for (const [error, status, code, message] of [
        [Object.assign(new Error("internal"), { statusCode: 400, code: "PRODUCT_DIMENSIONS_REQUIRED" }),
            400, "PRODUCT_DIMENSIONS_REQUIRED", /length, width and height in cm/],
        [Object.assign(new Error("internal"), { code: 11000, keyPattern: { slug: 1 } }),
            409, "SLUG_ALREADY_EXISTS", /slug is already in use/]
    ]) {
        let actualStatus, body;
        handler(error, { headers: {}, method: "POST" }, {
            status(value) { actualStatus = value; return this; },
            json(value) { body = value; }
        }, () => {});
        assert.equal(actualStatus, status);
        assert.equal(body.code, code);
        assert.match(body.message, message);
    }
});
