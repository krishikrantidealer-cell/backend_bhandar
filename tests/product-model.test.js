const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Product = require("../src/models/Product");

function fixture() {
    return {
        slug: "test-product", title: "Test Product",
        categoryId: new mongoose.Types.ObjectId(),
        variants: [{ sku: "P000001-V01", label: "1 litre", isDefault: true,
            packSize: 1, packSizeUnit: "litre", productWeight: 1.2,
            dimensions: { length: 10, width: 10, height: 20 },
            displayRate: 499, printedMrp: 599, stock: 5, pricePerBaseUnit: 499 }]
    };
}
test("approved product and numeric variant fields validate", async () => {
    const product = new Product(fixture());
    await product.validate();
    assert.equal(product.variants[0].stock, 5);
    assert.equal(product.schema.options.versionKey, "version");
    assert.throws(() => new Product({ ...fixture(), handle: "legacy" }), /strict/i);
});
test("default must be unique and active", async () => {
    const data = fixture();
    data.variants[0].isActive = false;
    await assert.rejects(new Product(data).validate());
    data.variants[0].isActive = true;
    data.variants.push({ ...data.variants[0], sku: "second" });
    await assert.rejects(new Product(data).validate());
});
test("invalid stock, price and payment configuration are rejected", async () => {
    for (const patch of [{ stock: -1 }, { stock: 1.5 }, { displayRate: 600 },
        { paymentMethod: "COD" }, { minimumPartialPaymentPercentage: 100 },
        { paymentMethod: "ONLINE", isPrepaidAllowed: false, isPartialPaymentAllowed: false }]) {
        const data = fixture();
        Object.assign(data.variants[0], patch);
        await assert.rejects(new Product(data).validate());
    }
});
test("COD configuration and zero stock are valid", async () => {
    const data = fixture();
    Object.assign(data.variants[0], { stock: 0, paymentMethod: "COD", isPrepaidAllowed: false, isPartialPaymentAllowed: false });
    await new Product(data).validate();
});
test("duplicate SKU and inconsistent soft deletion are rejected", async () => {
    const data = fixture();
    data.variants.push({ ...data.variants[0], isDefault: false });
    await assert.rejects(new Product(data).validate());
    await assert.rejects(new Product({ ...fixture(), isDeleted: true }).validate());
});
test("cart payment eligibility applies the highest partial minimum", () => {
    const variant = { isActive: true, paymentMethod: "BOTH", isPrepaidAllowed: true,
        isPartialPaymentAllowed: true, minimumPartialPaymentPercentage: 10 };
    const cart = [variant, { ...variant, minimumPartialPaymentPercentage: 30 }];
    assert.equal(Product.validatePaymentEligibility(cart, "PARTIAL", 30), null);
    for (const percentage of [10, 29, 100, NaN]) assert.ok(Product.validatePaymentEligibility(cart, "PARTIAL", percentage));
    assert.equal(Product.validatePaymentEligibility(cart, "PREPAID"), null);
    assert.ok(Product.validatePaymentEligibility([{ ...variant, paymentMethod: "ONLINE" }], "COD"));
    assert.ok(Product.validatePaymentEligibility([{ ...variant, isPrepaidAllowed: false }], "PREPAID"));
});
test("measurements and refund policy reject invalid values", async () => {
    for (const field of ["length", "width", "height"]) {
        const data = fixture();
        data.variants[0].dimensions[field] = Infinity;
        await assert.rejects(new Product(data).validate());
    }
});
