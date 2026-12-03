const mongoose = require("mongoose");
const { Counter } = require("../models/Counter");

const guard = { _id: "catalog-taxonomy-write" };

async function withTaxonomyWrite(work) {
    // Creating the guard independently makes its first concurrent use safe.
    try {
        await Counter.updateOne(guard, { $setOnInsert: { seq: 0 } }, { upsert: true });
    } catch (error) {
        if (error.code !== 11000) throw error;
    }
    return mongoose.connection.transaction(async session => {
        // Change the same MongoDB record before checking slugs or references.
        // A concurrent catalog transaction retries with a fresh snapshot.
        await Counter.updateOne(guard, { $inc: { seq: 1 } }, { session });
        return work(session);
    });
}

module.exports = withTaxonomyWrite;
