const APPROVED_MONGO_COLLECTIONS = Object.freeze([
    "banners",
    "blogs",
    "carts",
    "categories",
    "collections",
    "counters",
    "coupons",
    "customers",
    "orders",
    "payments",
    "products",
    "reviews",
    "shipment_operations",
    "wishlists",
]);

const APPROVED_MONGO_COLLECTION_SET = new Set(APPROVED_MONGO_COLLECTIONS);

function assertApprovedModelCollections(mongoose) {
    const unexpected = mongoose.modelNames()
        .map(name => ({ model: name, collection: mongoose.model(name).collection.collectionName }))
        .filter(({ collection }) => !APPROVED_MONGO_COLLECTION_SET.has(collection));

    if (unexpected.length) {
        throw new Error(`MongoDB models target unapproved collections: ${unexpected
            .map(({ model, collection }) => `${model} -> ${collection}`).join(", ")}`);
    }
}

function assertApprovedDatabaseCollections(collectionNames) {
    const unexpected = collectionNames.filter(name => !APPROVED_MONGO_COLLECTION_SET.has(name));
    if (unexpected.length) {
        throw new Error(`MongoDB database contains unapproved collections: ${unexpected.sort().join(", ")}`);
    }
}

module.exports = {
    APPROVED_MONGO_COLLECTIONS,
    APPROVED_MONGO_COLLECTION_SET,
    assertApprovedModelCollections,
    assertApprovedDatabaseCollections,
};
