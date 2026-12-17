const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Product = require("../src/models/Product");
const Category = require("../src/models/Category");
const { calculateOrderTotals, buildFinancialSummary } = require("../src/services/checkoutCalculator");
const { DEFAULT_PRICING_POLICY } = require("../src/services/pricingPolicyService");

test("checkout preserves catalog savings and inclusive GST without a local coupon", async t => {
    const productId = new mongoose.Types.ObjectId().toString();
    const variantId = new mongoose.Types.ObjectId().toString();
    const categoryId = new mongoose.Types.ObjectId().toString();
    t.mock.method(Product, "findById", async () => ({
        _id: productId, categoryId, status: "ACTIVE", isDeleted: false, productImages: [],
        variants: [{ _id: variantId, isActive: true, stock: 5, displayRate: 100, printedMrp: 120,
            gstPercentage: 5, paymentMethod: "COD", minimumPartialPaymentPercentage: 10 }]
    }));
    t.mock.method(Category, "findOne", async () => ({ _id: categoryId, name: "Category", subCategories: [] }));
    const calculated = await calculateOrderTotals([{ productId, variantId, quantity: 2 }], null, "COD", 0,
        { policy: DEFAULT_PRICING_POLICY });
    assert.equal(calculated.total, 200);
    assert.equal(calculated.productSavingsTotal, 40);
    assert.equal(calculated.taxTotal, 9.52);
    assert.equal(calculated.verifiedItems[0].lineTotal, 200);
    assert.equal(buildFinancialSummary(calculated, "COD").discountTotal, 40);
    assert.equal(mongoose.modelNames().includes("Coupon"), false);
});
