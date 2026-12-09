const test = require("node:test");
const assert = require("node:assert/strict");

const Category = require("../src/models/Category");
const Collection = require("../src/models/Collection");

const expectedPaths = extra => new Set([
    ...extra,
    "_id",
    "createdAt",
    "updatedAt",
    "version"
]);

test("Category model exposes only the finalized top-level fields", () => {
    const actual = new Set(Object.keys(Category.schema.paths));
    const expected = expectedPaths([
        "name", "slug", "description", "displayOrder", "isActive",
        "bannerTitle", "bannerImage", "mainImage", "cataloguePdf", "subCategories"
    ]);
    assert.deepEqual(actual, expected);
    assert.equal(Category.schema.options.versionKey, "version");
    assert.equal(Category.schema.options.strict, "throw");
});

test("Category normalizes slugs and validates embedded subcategory uniqueness", async () => {
    const category = new Category({
        name: "Crop Protection",
        slug: " Crop Protection ",
        subCategories: [
            { name: "Bio Fungicide", slug: " Bio Fungicide ", displayOrder: 1 },
            { name: "Chemical Fungicide", slug: "chemical-fungicide", displayOrder: 2 }
        ]
    });
    await category.validate();
    assert.equal(category.slug, "crop-protection");
    assert.equal(category.subCategories[0].slug, "bio-fungicide");

    category.subCategories[1].slug = "bio-fungicide";
    await assert.rejects(category.validate(), /Subcategory IDs and slugs must be unique/);
});

test("Category rejects legacy fields", () => {
    assert.throws(() => new Category({ name: "Fertilizers", slug: "fertilizers", handle: "fertilizers" }), /handle/);
});

test("Collection model exposes only the finalized top-level fields", () => {
    const actual = new Set(Object.keys(Collection.schema.paths));
    const expected = expectedPaths([
        "name", "slug", "description", "priority", "isActive", "showInCollections",
        "bannerTitle", "bannerImage", "stripBanner", "headingType", "subCollections",
        "homepageKey", "homepageOrder", "homepageProductOrder"
    ]);
    assert.deepEqual(actual, expected);
    assert.equal(Collection.schema.options.versionKey, "version");
    assert.equal(Collection.schema.options.strict, "throw");
});

test("Collection normalizes slugs and validates embedded subcollection uniqueness", async () => {
    const collection = new Collection({
        name: "Shop by Crop",
        slug: " Shop By Crop ",
        subCollections: [
            { name: "Rice", slug: " Rice " },
            { name: "Wheat", slug: "wheat" }
        ]
    });
    await collection.validate();
    assert.equal(collection.slug, "shop-by-crop");
    assert.equal(collection.subCollections[0].slug, "rice");
    assert.equal(collection.headingType, "both");
    assert.equal(collection.showInCollections, true);

    collection.subCollections[1].slug = "rice";
    await assert.rejects(collection.validate(), /Subcollection IDs and slugs must be unique/);
});

test("Collection rejects legacy fields", () => {
    assert.throws(() => new Collection({ name: "Offers", slug: "offers", strip_banner: "legacy" }), /strip_banner/);
});
