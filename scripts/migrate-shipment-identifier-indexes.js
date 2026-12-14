require("dotenv").config({ quiet: true });
const { isDeepStrictEqual } = require("node:util");
const { MongoClient } = require("mongodb");
const ShipmentOperation = require("../src/models/ShipmentOperation");

const targets = ShipmentOperation.schema.indexes()
    .filter(([, options]) => options.unique && options.partialFilterExpression)
    .map(([key, { name, unique, partialFilterExpression }]) => ({ key, name, unique, partialFilterExpression }));

function inspectIndexes(indexes) {
    return targets.map((target) => {
        const sameKey = indexes.filter((index) => isDeepStrictEqual(Object.entries(index.key), Object.entries(target.key)));
        const replacement = sameKey.find((index) => index.name === target.name && index.unique && !index.sparse && !index.hidden
            && isDeepStrictEqual(index.partialFilterExpression, target.partialFilterExpression));
        const legacy = sameKey.filter((index) => index.unique && index.sparse && !index.partialFilterExpression);
        const unexpected = sameKey.filter((index) => index !== replacement && !legacy.includes(index));
        const nameConflict = indexes.some((index) => index.name === target.name && index !== replacement);
        if (unexpected.length || nameConflict) {
            throw new Error(`Unexpected index definition for ${target.name}; review the existing indexes before migrating.`);
        }
        return { target, replacementExists: Boolean(replacement), legacyNames: legacy.map((index) => index.name) };
    });
}

async function explainLookups(collection, useReplacement = false) {
    // Match the equality filters used by the carrier webhook without reading real tracking numbers.
    return Promise.all(targets.map(async ({ key, name, partialFilterExpression }) => {
        const field = Object.keys(key)[1];
        const probe = "shipment-index-migration-probe";
        const filter = { provider: "VELOCITY", [field]: { $eq: probe, ...partialFilterExpression[field] } };
        const query = collection.find(filter).limit(2);
        if (useReplacement) query.hint(name);
        const explain = await query.explain("queryPlanner");
        const stages = new Set();
        const indexes = new Set();
        function visit(node) {
            if (!node || typeof node !== "object") return;
            if (node.stage) stages.add(node.stage);
            if (node.indexName) indexes.add(node.indexName);
            for (const child of Object.values(node)) visit(child);
        }
        visit(explain.queryPlanner?.winningPlan);
        if (useReplacement && !indexes.has(name)) throw new Error(`Lookup could not use ${name}.`);
        return { field, stages: [...stages], indexes: [...indexes] };
    }));
}

async function migrate() {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
    if (!uri) throw new Error("MONGODB_URI or MONGO_URI is required");
    const apply = process.argv.includes("--apply");
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
    try {
        const database = client.db();
        const name = ShipmentOperation.collection.name;
        const collections = await database.listCollections({ name, type: "collection" }, { nameOnly: true }).toArray();
        if (collections.length !== 1) throw new Error(`${name} must already exist in ${database.databaseName}.`);
        const collection = database.collection(name);

        const plan = inspectIndexes(await collection.indexes());
        console.log(JSON.stringify({ database: database.databaseName, mode: apply ? "apply" : "dry-run", plan,
            lookupPlans: await explainLookups(collection) }, null, 2));
        if (!apply) return;

        const missing = plan.filter(({ replacementExists }) => !replacementExists).map(({ target }) => target);
        if (missing.length) await collection.createIndexes(missing);
        const verified = inspectIndexes(await collection.indexes());
        if (verified.some(({ replacementExists }) => !replacementExists)) {
            throw new Error("Replacement indexes could not be verified; legacy indexes were preserved.");
        }
        console.log(JSON.stringify({ replacementLookupPlans: await explainLookups(collection, true) }, null, 2));

        for (const { legacyNames } of verified) {
            for (const name of legacyNames) {
                try {
                    await collection.dropIndex(name);
                } catch (error) {
                    if (error.codeName !== "IndexNotFound") throw error;
                }
            }
        }
        const final = inspectIndexes(await collection.indexes());
        if (final.some(({ replacementExists, legacyNames }) => !replacementExists || legacyNames.length)) {
            throw new Error("Final index verification failed.");
        }
        console.log(JSON.stringify({ result: "verified", lookupPlans: await explainLookups(collection) }, null, 2));
    } finally {
        await client.close();
    }
}

migrate().catch((error) => {
    // Driver errors can contain connection details or identifiers from conflicting documents.
    const detail = error.constructor === Error ? error.message : (error.codeName || error.code || error.name);
    console.error(`Shipment identifier index migration failed: ${detail}`);
    process.exitCode = 1;
});
