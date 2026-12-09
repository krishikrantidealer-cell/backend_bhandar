const mongoose = require("mongoose");
const logger = require("./logger");
const { assertApprovedModelCollections, assertApprovedDatabaseCollections } = require("./approvedMongoCollections");

const connectDB = async () => {
    try {
        const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;
        if (!mongoUri) {
            throw new Error("MONGO_URI/MONGODB_URI environment variable is missing");
        }
        assertApprovedModelCollections(mongoose);
        // Provision collections and indexes explicitly, outside server startup.
        await mongoose.connect(mongoUri, { autoCreate: false, autoIndex: false });
        const collectionNames = (await mongoose.connection.db
            .listCollections({}, { nameOnly: true }).toArray()).map(({ name }) => name);
        assertApprovedDatabaseCollections(collectionNames);
        logger.info("dependency.mongodb.connected");
    } catch (error) {
        if (mongoose.connection.readyState !== 0) await mongoose.disconnect().catch(() => undefined);
        logger.error("dependency.mongodb.connection_failed", { errorName: error?.name });
        throw error;
    }
};

module.exports = connectDB;
