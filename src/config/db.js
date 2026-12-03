const mongoose = require("mongoose");
const logger = require("./logger");

const connectDB = async () => {
    try {
        const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;
        if (!mongoUri) {
            throw new Error("MONGO_URI/MONGODB_URI environment variable is missing");
        }
        await mongoose.connect(mongoUri);
        logger.info("dependency.mongodb.connected");
    } catch (error) {
        logger.error("dependency.mongodb.connection_failed", { errorName: error?.name });
        throw error;
    }
};

module.exports = connectDB;
