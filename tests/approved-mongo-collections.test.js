const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const {
    APPROVED_MONGO_COLLECTIONS,
    assertApprovedModelCollections,
    assertApprovedDatabaseCollections,
} = require("../src/config/approvedMongoCollections");

test("approved collection inventory contains the 14 owner-approved names", () => {
    assert.equal(APPROVED_MONGO_COLLECTIONS.length, 14);
    assertApprovedDatabaseCollections([...APPROVED_MONGO_COLLECTIONS]);
});

test("startup guard rejects a model mapped to an unapproved collection", () => {
    const mongoose = {
        modelNames: () => ["AccidentalModel"],
        model: () => ({ collection: { collectionName: "accidental_models" } }),
    };
    assert.throws(() => assertApprovedModelCollections(mongoose), /AccidentalModel -> accidental_models/);
});

test("every registered application model maps to an approved collection", () => {
    for (const name of [
        "AdminMediaCleanup", "Banner", "Blog", "Cart", "Category", "CheckoutQuote", "Collection",
        "Counter", "Coupon", "Customer", "CustomerStatusAudit", "InventoryAdjustment", "ManualRefundLedger",
        "OfflineCase", "Order", "PaymentAttempt", "PaymentWebhookEvent", "PricingPolicy", "PricingPolicyAudit",
        "Product", "Review", "ReviewMediaAsset", "ShipmentOperation", "ShipmentWebhookEvent", "StorefrontRevision", "Wishlist",
    ]) require(`../src/models/${name}`);
    assert.doesNotThrow(() => assertApprovedModelCollections(mongoose));
});

test("startup guard rejects unexpected collections already present in MongoDB", () => {
    assert.throws(() => assertApprovedDatabaseCollections(["banners", "legacy_records"]), /legacy_records/);
});
