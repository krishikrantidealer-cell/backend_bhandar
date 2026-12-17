/* Part 5 data migration. Dry-run by default; use --apply after reviewing. */
require("dotenv").config();
const { MongoClient, ObjectId } = require("mongodb");

function objectId(value) { return ObjectId.isValid(String(value || "")) ? new ObjectId(String(value)) : null; }

(async () => {
    const apply = process.argv.includes("--apply");
    const client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 15000 });
    await client.connect();
    const db = client.db("krishibhandar_db");
    const carts = db.collection("carts");
    const wishlists = db.collection("wishlists");
    const report = { apply, carts: await carts.countDocuments(), wishlists: await wishlists.countDocuments(), droppedCartLines: 0, mergedCartLines: 0 };

    const cartDocs = await carts.find({}).toArray();
    const cartOps = [];
    for (const doc of cartDocs) {
        const merged = new Map();
        for (const item of doc.items || []) {
            const productId = objectId(item.productId);
            let variantId = objectId(item.variantId);
            if (!productId) { report.droppedCartLines += 1; continue; }
            if (!variantId) {
                const product = await db.collection("products").findOne({ _id: productId }, { projection: { variants: 1 } });
                const matches = (product?.variants || []).filter(v => String(v.sku || "") === String(item.variantSku || ""));
                const fallback = (product?.variants || []).filter(v => v.isActive && v.isDefault);
                if (matches.length === 1) variantId = objectId(matches[0]._id);
                else if (matches.length === 0 && fallback.length === 1) variantId = objectId(fallback[0]._id);
                else { report.droppedCartLines += 1; continue; }
            }
            if (!variantId) { report.droppedCartLines += 1; continue; }
            const key = `${productId}:${variantId}`;
            const quantity = Math.max(1, Number(item.quantity || 1));
            if (merged.has(key)) report.mergedCartLines += 1;
            merged.set(key, { _id: item._id && objectId(item._id) || new ObjectId(), productId, variantId, quantity: Math.min(1000, (merged.get(key)?.quantity || 0) + quantity) });
        }
        cartOps.push({ updateOne: { filter: { _id: doc._id }, update: { $set: { items: [...merged.values()], version: Number(doc.version ?? doc.__v ?? 0) }, $unset: { subtotal: "", discountAmount: "", total: "", __v: "" } } } });
    }

    const wishlistDocs = await wishlists.find({}).toArray();
    const wishlistOps = wishlistDocs.map(doc => {
        const items = (doc.items || []).map(item => ({ _id: item._id && objectId(item._id) || new ObjectId(), productId: objectId(item.productId), variantId: objectId(item.variantId) })).filter(item => item.productId && item.variantId);
        return { updateOne: { filter: { _id: doc._id }, update: { $set: { items, version: Number(doc.version ?? doc.__v ?? 0) }, $unset: { productIds: "", variantProductIds: "", user: "", __v: "" } } } };
    });
    console.log(JSON.stringify(report, null, 2));
    if (apply) {
        const applyBatches = async (collection, operations) => {
            for (let index = 0; index < operations.length; index += 500) {
                const batch = operations.slice(index, index + 500);
                await client.withSession(session => session.withTransaction(async () => {
                    const { matchedCount } = await collection.bulkWrite(batch, { ordered: true, session });
                    if (matchedCount !== batch.length) throw new Error(`${collection.collectionName} migration did not match the full batch`);
                }));
            }
        };
        await applyBatches(carts, cartOps);
        await applyBatches(wishlists, wishlistOps);
        for (const [collection, indexes] of [[carts, []], [wishlists, []]]) {
            for (const index of indexes) await collection.createIndex(index.key, index.options);
        }
        console.log("Applied without creating backup collections.");
    }
    await client.close();
})().catch(error => { console.error(error); process.exitCode = 1; });
