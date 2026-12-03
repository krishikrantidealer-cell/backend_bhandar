require("dotenv").config({ quiet: true });
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const readline = require("node:readline/promises");
const Customer = require("../src/models/Customer");

async function seedAdmin(email, bootstrapPassword) {
    email = Customer.normalizeEmail(email);
    if (!email || typeof bootstrapPassword !== "string" || bootstrapPassword.length < 8
        || Buffer.byteLength(bootstrapPassword, "utf8") > 72) {
        throw new Error("A valid email and bootstrap password are required");
    }
    const existing = await Customer.findOne({ role: "ADMIN" }).select("email").lean();
    if (existing) {
        if (existing.email !== email) throw new Error("An administrator with another email already exists");
        return { id: String(existing._id), created: false };
    }
    if (await Customer.exists({ email })) throw new Error("The requested admin email belongs to another account");
    await Customer.collection.createIndex({ role: 1 }, {
        name: "single_admin", unique: true, partialFilterExpression: { role: "ADMIN" }
    });
    const now = new Date();
    const admin = {
        _id: new mongoose.Types.ObjectId(), email, role: "ADMIN", accountStatus: "ACTIVE",
        passwordHash: await bcrypt.hash(bootstrapPassword, 12),
        createdAt: now, updatedAt: now, version: 0
    };
    await Customer.hydrate(admin).validate();
    await Customer.collection.insertOne(admin);
    return { id: String(admin._id), created: true };
}

async function main() {
    try {
        if (process.argv[3] !== "--password-stdin") {
            throw new Error("Pass the bootstrap password through stdin with the --password-stdin option");
        }
        const input = readline.createInterface({ input: process.stdin, terminal: false });
        let password;
        try { password = await input.question(""); }
        finally { input.close(); }
        if (!password) throw new Error("A bootstrap password is required on stdin");
        await mongoose.connect(process.env.MONGODB_URI || process.env.MONGO_URI, { serverSelectionTimeoutMS: 15000 });
        console.log(JSON.stringify(await seedAdmin(process.argv[2], password)));
    } finally {
        await mongoose.disconnect();
    }
}

if (require.main === module) main().catch(error => {
    console.error("Admin seed failed:", error.name, error.code || "", error.name === "Error" ? error.message : "");
    process.exitCode = 1;
});

module.exports = seedAdmin;
