const test = require("node:test");
const assert = require("node:assert/strict");
const ReviewMediaAsset = require("../src/models/ReviewMediaAsset");

test("review media TTL index matches deployed CLEANED-only index options", () => {
    const index = ReviewMediaAsset.schema.indexes().find(([keys]) => keys.deleteAfter === 1);
    assert.ok(index, "deleteAfter TTL index is defined");
    assert.deepEqual(index[1], {
        expireAfterSeconds: 0,
        partialFilterExpression: { status: "CLEANED", recordKind: "review_media_asset" },
        name: "review_media_asset_deleteAfter",
        background: true,
    });
});
