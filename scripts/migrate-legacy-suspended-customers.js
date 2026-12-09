/*
 * Reclassifies legacy SUSPENDED customer rows to BLOCKED by explicit owner
 * policy. This is reversible. Dry-run is the default; apply requires two flags.
 * Each batch updates customer status and writes audit events transactionally.
 */
require("dotenv").config({ quiet: true });
const { MongoClient } = require("mongodb");
const { revokeAllCustomerSessionsBatch } = require("../src/services/customerSessionService");

const MIGRATION_ID = "legacy-suspended-customers-to-blocked-2026-12-04";
const AUDIT_KIND = "customer_status_audit";
const REASON = "Legacy customer records were reclassified as BLOCKED by owner policy; no customer accounts were deleted.";
const EXPECTED_LEGACY_COUNT = 28623;
const BATCH_SIZE = 100;
const APPLY = process.argv.includes("--apply");
const CONFIRMED = process.argv.includes("--confirm-legacy-suspended-to-blocked");

async function main() {
    if (APPLY && !CONFIRMED) {
        throw new Error("Applying requires --confirm-legacy-suspended-to-blocked");
    }
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
    if (!uri) throw new Error("MONGODB_URI or MONGO_URI is required");
    const databaseName = process.env.MONGODB_DB || new URL(uri).pathname.replace(/^\//, "").split("/")[0] || "krishibhandar_db";
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 });
    try {
        await client.connect();
        const db = client.db(databaseName);
        const customers = db.collection("customers");
        // Operational audit records share the already-approved counters collection.
        // Never provision an extra collection from a data migration.
        const audits = db.collection("counters");
        const filter = { role: "CUSTOMER", accountStatus: "SUSPENDED" };
        const beforeCount = await customers.countDocuments(filter);
        const migratedBefore = await audits.countDocuments({ recordKind: AUDIT_KIND, migrationId: MIGRATION_ID });
        console.log(JSON.stringify({ mode: APPLY ? "apply" : "dry-run", database: databaseName, migrationId: MIGRATION_ID, expectedLegacyCount: EXPECTED_LEGACY_COUNT, matchingCustomers: beforeCount, alreadyMigrated: migratedBefore, deletes: 0 }, null, 2));
        if (beforeCount + migratedBefore !== EXPECTED_LEGACY_COUNT) {
            throw new Error(`Expected ${EXPECTED_LEGACY_COUNT} original legacy suspended customers across remaining records and migration audits; found ${beforeCount + migratedBefore}. Review the target database before applying.`);
        }
        if (!APPLY) {
            console.log("Dry run only. Apply only after reviewing the count and intended database.");
            return;
        }

        if (!await db.listCollections({ name: "counters" }, { nameOnly: true }).hasNext()) {
            throw new Error("The approved counters collection must be provisioned before applying this migration.");
        }
        await audits.createIndex({ customerId: 1, changedAt: -1 }, {
            name: "customer_status_audit_customerId_changedAt",
            partialFilterExpression: { recordKind: AUDIT_KIND },
        });

        const cursor = customers.find(filter, { projection: { _id: 1 } }).sort({ _id: 1 });
        let batch = [];
        let changed = 0;
        const processBatch = async (ids) => {
            if (!ids.length) return;
            // Session revocation precedes status mutation. If Redis is unavailable,
            // this batch remains unchanged and can safely be retried.
            await revokeAllCustomerSessionsBatch(ids.map(String));
            const session = client.startSession();
            try {
                await session.withTransaction(async () => {
                    const stillSuspended = await customers.find(
                        { _id: { $in: ids }, ...filter },
                        { session, projection: { _id: 1 } },
                    ).toArray();
                    if (!stillSuspended.length) return;
                    const result = await customers.updateMany(
                        { _id: { $in: stillSuspended.map((row) => row._id) }, ...filter },
                        { $set: { accountStatus: "BLOCKED" } },
                        { session },
                    );
                    if (result.modifiedCount !== stillSuspended.length) {
                        throw new Error("Customer status changed during migration batch; transaction rolled back");
                    }
                    const now = new Date();
                    await audits.insertMany(stillSuspended.map((row) => ({
                        recordKind: AUDIT_KIND,
                        customerId: String(row._id),
                        previousStatus: "SUSPENDED",
                        newStatus: "BLOCKED",
                        actorId: MIGRATION_ID,
                        actorRole: "SYSTEM",
                        reason: REASON,
                        migrationId: MIGRATION_ID,
                        changedAt: now,
                    })), { session, ordered: true });
                    changed += result.modifiedCount;
                }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
            } finally {
                await session.endSession();
            }
        };

        for await (const row of cursor) {
            batch.push(row._id);
            if (batch.length === BATCH_SIZE) {
                await processBatch(batch);
                batch = [];
                if (changed && changed % 1000 < BATCH_SIZE) console.log(JSON.stringify({ migrated: changed, total: beforeCount }));
            }
        }
        await processBatch(batch);
        const remaining = await customers.countDocuments(filter);
        console.log(JSON.stringify({ result: "migration-finished", migrated: changed, remainingSuspended: remaining, blockedAfter: await customers.countDocuments({ role: "CUSTOMER", accountStatus: "BLOCKED" }), deleted: 0 }, null, 2));
        if (remaining !== 0) throw new Error("Some legacy suspended customers remain; rerun the migration after resolving the cause");
    } finally {
        await client.close();
    }
}

main().catch((error) => {
    console.error(`Legacy customer status migration failed: ${error.message}`);
    process.exitCode = 1;
});
