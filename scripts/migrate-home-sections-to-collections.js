// Dry-run by default. --apply converts legacy rows in place, preserving IDs and product references.
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
require("dotenv").config({ quiet: true });
const mongoose = require("mongoose");

async function main() {
    await mongoose.connect(process.env.MONGODB_URI || process.env.MONGO_URI, {
        dbName: "krishibhandar_db", autoCreate: false, autoIndex: false, serverSelectionTimeoutMS: 15000
    });
    const db = mongoose.connection.db;
    if (db.databaseName !== "krishibhandar_db") throw new Error("Unexpected database");
    const collections = db.collection("collections");
    const finalize = process.argv.includes("--finalize");
    if (finalize && !process.argv.includes("--apply")) throw new Error("--finalize requires --apply");
    const rows = await collections.find({ homepageKey: { $type: "string" },
        showOnHome: finalize ? { $exists: true } : { $exists: false } }).toArray();
    for (const row of rows) {
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(row.homepageKey)) throw new Error("Invalid legacy key");
        const conflict = await collections.findOne({ _id: { $ne: row._id },
            $or: [{ slug: row.homepageKey }, { "subCollections.slug": row.homepageKey }] });
        if (conflict) throw new Error(`Collection slug already exists: ${row.homepageKey}`);
    }
    console.log(JSON.stringify(rows.map(r => ({ name: r.name, slug: r.homepageKey,
        showOnHome: r.homepageOrder >= 0, homeOrder: Math.max(0, r.homepageOrder || 0) }))));
    if (!process.argv.includes("--apply") || !rows.length) return;
    const backup = path.join(os.tmpdir(), `home-collections-${randomUUID()}.json`);
    await fs.writeFile(backup, JSON.stringify(rows, null, 2), { flag: "wx" });
    console.log(`Backup: ${backup}`);
    const session = await mongoose.startSession();
    try {
        await session.withTransaction(async () => {
            for (const row of rows) {
                const update = finalize ? {
                    $unset: { homepageKey: "", homepageOrder: "", homepageProductOrder: "" }
                } : {
                    $set: { slug: row.homepageKey, showOnHome: row.homepageOrder >= 0,
                        homeOrder: Math.max(0, row.homepageOrder || 0), showInCollections: false,
                        homeProductOrder: row.homepageProductOrder || [] }
                };
                update.$inc = { version: 1 };
                update.$currentDate = { updatedAt: true };
                const result = await collections.updateOne({ _id: row._id, homepageKey: row.homepageKey,
                    updatedAt: row.updatedAt }, update, { session });
                if (result.matchedCount !== 1) throw new Error("Collection changed during migration");
            }
        });
    } finally { await session.endSession(); }
    console.log(`Converted ${rows.length} collections`);
}
main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => mongoose.disconnect());
