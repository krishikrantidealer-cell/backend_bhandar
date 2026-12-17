const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const mongoose = require("mongoose");
const { APPROVED_MONGO_COLLECTION_SET } = require("../src/config/approvedMongoCollections");

const database = "krishibhandar_test";
const marker = "integration-test-database";
const lock = "integration-test-lock";
const approved = APPROVED_MONGO_COLLECTION_SET;
// Existing legacy test data is left untouched. No application model may use it.
const ignoredTestCollections = new Set(["coupons"]);
let owner;

async function clearFixtures(db) {
    const names = await db.listCollections({}, { nameOnly: true }).toArray();
    for (const { name } of names) assert.ok(approved.has(name) || ignoredTestCollections.has(name), `Unexpected collection in test database: ${name}`);
    for (const { name } of names) {
        if (ignoredTestCollections.has(name)) continue;
        const filter = name === "counters" ? { _id: { $nin: [marker, lock] } } : {};
        await db.collection(name).deleteMany(filter);
    }
}

async function connectTestDatabase() {
    const uri = process.env.KB_TEST_MONGODB_URI;
    assert.ok(uri, "Set KB_TEST_MONGODB_URI to the provisioned krishibhandar_test database.");
    assert.equal(mongoose.connection.readyState, 0);
    await mongoose.connect(uri, { dbName: database, autoCreate: false, autoIndex: false, serverSelectionTimeoutMS: 15000 });
    const db = mongoose.connection.db;
    try {
        assert.equal(db.databaseName, database);
        const names = await db.listCollections({}, { nameOnly: true }).toArray();
        assert.ok([...approved].every(name => names.some(row => row.name === name)),
            "Provision the approved test collections before running integration tests.");
        assert.ok(await db.collection("counters").findOne({ _id: marker, seq: 1 }),
            "The database has not been designated for disposable integration fixtures.");
        const token = randomUUID();
        try {
            await db.collection("counters").insertOne({ _id: lock, owner: token, createdAt: new Date() });
        } catch (error) {
            if (error.code === 11000) throw new Error("Another integration suite holds the test database lock.");
            throw error;
        }
        owner = token;
        await clearFixtures(db);
    } catch (error) {
        if (owner) await db.collection("counters").deleteOne({ _id: lock, owner });
        owner = undefined;
        await mongoose.disconnect();
        throw error;
    }
}

async function releaseTestDatabase() {
    try {
        if (!owner || mongoose.connection.name !== database) return;
        const db = mongoose.connection.db;
        assert.ok(await db.collection("counters").findOne({ _id: lock, owner }));
        await clearFixtures(db);
        await db.collection("counters").deleteOne({ _id: lock, owner });
    } finally {
        owner = undefined;
        await mongoose.disconnect();
    }
}

module.exports = { database, connectTestDatabase, releaseTestDatabase };
