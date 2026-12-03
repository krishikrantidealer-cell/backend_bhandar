const mongoose = require("mongoose");

const CounterSchema = new mongoose.Schema({
    _id: { type: String, required: true },
    seq: { type: Number, required: true, min: 0, validate: Number.isSafeInteger }
}, { strict: "throw", versionKey: false });

const Counter = mongoose.model("Counter", CounterSchema, "counters");

const orderDateFormatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
});

function orderDateKey(date) {
    const fields = Object.fromEntries(orderDateFormatter.formatToParts(date).map(({ type, value }) => [type, value]));
    return fields.year + fields.month + fields.day;
}

async function getNextSequence(counterId, minimumStartingValue = 1, session = null) {
    if (typeof counterId !== "string" || !counterId.trim() || !Number.isSafeInteger(minimumStartingValue) || minimumStartingValue < 0) {
        throw new TypeError("A counter name and non-negative safe starting integer are required");
    }
    // Advance the floor when an existing record already uses a higher sequence.
    try {
        await Counter.updateOne({ _id: counterId }, { $max: { seq: minimumStartingValue - 1 } }, { upsert: true, ...(session ? { session } : {}) });
    } catch (error) { if (error.code !== 11000 || session) throw error; }
    const counter = await Counter.findOneAndUpdate(
        { _id: counterId, seq: { $lt: Number.MAX_SAFE_INTEGER } },
        { $inc: { seq: 1 } }, { new: true, ...(session ? { session } : {}) }
    );
    if (!counter) throw new Error("Counter exhausted its safe integer range");
    return counter.seq;
}

module.exports = { Counter, getNextSequence, orderDateKey };
