/* Additive customer-directory indexes. Dry-run by default; pass --apply to create them. */
require("dotenv").config({ quiet: true });
const { MongoClient } = require("mongodb");

const TARGETS = [
    { key: { role: 1, createdAt: -1, _id: -1 }, name: "customer_directory_role_created" },
    { key: { role: 1, accountStatus: 1, createdAt: -1, _id: -1 }, name: "customer_directory_status_created" },
    { key: { role: 1, isPhoneVerified: 1, createdAt: -1, _id: -1 }, name: "customer_directory_phone_verified_created" },
];

const sameKeyPattern = (left, right) => JSON.stringify(Object.entries(left)) === JSON.stringify(Object.entries(right));

function summarizePlan(explain) {
    const stats = explain.executionStats || {};
    const stages = [];
    const visit = (node) => {
        if (!node || typeof node !== "object") return;
        if (node.stage) stages.push(node.stage);
        for (const value of Object.values(node)) {
            if (Array.isArray(value)) value.forEach(visit);
            else if (value && typeof value === "object") visit(value);
        }
    };
    visit(explain.queryPlanner?.winningPlan);
    return {
        stages: [...new Set(stages)],
        totalKeysExamined: stats.totalKeysExamined ?? null,
        totalDocsExamined: stats.totalDocsExamined ?? null,
        returned: stats.nReturned ?? null,
    };
}

(async () => {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
    if (!uri) throw new Error("MONGODB_URI or MONGO_URI is required");
    const apply = process.argv.includes("--apply");
    const uriDatabase = new URL(uri).pathname.replace(/^\//, "").split("/")[0];
    const databaseName = process.env.MONGODB_DB || uriDatabase || "krishibhandar_db";
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 });

    try {
        await client.connect();
        const customers = client.db(databaseName).collection("customers");
        const [customerCount, indexes] = await Promise.all([
            customers.countDocuments({}),
            customers.listIndexes().toArray(),
        ]);
        const indexPlan = TARGETS.map((target) => {
            const existing = indexes.find((index) => sameKeyPattern(index.key, target.key));
            return { name: target.name, key: target.key, present: Boolean(existing), existingName: existing?.name || null };
        });
        const directoryQueries = [
            { name: "customer-directory", filter: { role: "CUSTOMER" } },
            { name: "customer-directory-account-status", filter: { role: "CUSTOMER", accountStatus: "ACTIVE" } },
            { name: "customer-directory-phone-verification", filter: { role: "CUSTOMER", isPhoneVerified: true } },
        ];
        const plans = async () => Promise.all(directoryQueries.map(async (query) => ({
            name: query.name,
            ...summarizePlan(await customers.find(query.filter).sort({ createdAt: -1, _id: -1 }).limit(25).explain("executionStats")),
        })));

        console.log(JSON.stringify({ mode: apply ? "apply" : "dry-run", database: databaseName, customerCount, indexes: indexPlan, plansBeforeApply: await plans() }, null, 2));
        if (apply) {
            const missing = TARGETS.filter((target) => !indexPlan.some((existing) => existing.present && sameKeyPattern(existing.key, target.key)));
            if (missing.length) await customers.createIndexes(missing);
            const createdIndexes = await customers.listIndexes().toArray();
            const absent = TARGETS.filter((target) => !createdIndexes.some((index) => sameKeyPattern(index.key, target.key)));
            if (absent.length) throw new Error(`Index verification failed for: ${absent.map((index) => index.name).join(", ")}`);
            console.log(JSON.stringify({ result: "indexes-created-or-already-present", plansAfterApply: await plans() }, null, 2));
        } else {
            console.log("Dry run only. Review the target database and output, then run npm run migrate:customers:indexes to create missing indexes.");
        }
    } finally {
        await client.close();
    }
})().catch((error) => {
    console.error(`Customer directory index migration failed: ${error.message}`);
    process.exitCode = 1;
});
