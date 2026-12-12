/**
 * Scope operational records stored in approved collections.
 * Preserve existing document IDs and index guarantees across logical record types.
 */
function operationalRecord(schema, kind, collection = "counters") {
    schema.set("collection", collection);
    schema.add({ recordKind: {
        type: String, required: true, enum: [kind], immutable: true,
        // Hydrated records already carry their kind. Defaulting it on a loaded
        // document runs Mongoose's immutable setter in strict mode.
        default() { return this.$isNew ? kind : undefined; },
    } });

    // Convert path-level indexes into explicit scoped indexes as well.
    const indexes = schema.indexes();
    schema.clearIndexes();
    schema.eachPath((_, path) => { if (path._index) path.index(false); });
    for (const [fields, options] of indexes) {
        const indexName = options.name || kind + "_" + Object.keys(fields).join("_");
        schema.index(fields, {
            ...options,
            name: indexName,
            partialFilterExpression: { ...options.partialFilterExpression, recordKind: kind },
        });
    }

    async function requireProvisioned(connection) {
        const exists = await connection.db.listCollections({ name: collection }, { nameOnly: true }).hasNext();
        if (!exists) {
            throw Object.assign(new Error(`Approved collection "${collection}" must be provisioned before writing.`),
                { status: 503 });
        }
    }

    schema.pre("save", function () { return requireProvisioned(this.constructor.db); });
    schema.pre("insertMany", function () { return requireProvisioned(this.db); });
    schema.pre("bulkWrite", function () {
        throw new Error("Use scoped operational-record writes or the controlled migration script.");
    });

    const operations = [
        "find", "findOne", "countDocuments", "distinct", "updateOne", "updateMany",
        "findOneAndUpdate", "findOneAndDelete", "deleteOne", "deleteMany",
    ];
    schema.pre(operations, { query: true, document: false }, async function () {
        this.setQuery({ $and: [{ recordKind: kind }, this.getFilter()] });
        if (this.getOptions().upsert) {
            await requireProvisioned(this.model.db);
            const update = this.getUpdate();
            if (!update || Array.isArray(update)) throw new Error("A scoped upsert requires an update document.");
            this.setUpdate({ ...update, $setOnInsert: { ...update.$setOnInsert, recordKind: kind } });
        }
    });
    schema.pre("aggregate", function () {
        if (this.pipeline().some(stage => stage.$out || stage.$merge)) {
            throw new Error("Operational-record aggregates cannot write to a shared collection.");
        }
        this.pipeline().unshift({ $match: { recordKind: kind } });
    });
    // These APIs cannot be safely inferred from a filter or document schema.
    schema.pre(["replaceOne", "findOneAndReplace", "estimatedDocumentCount"], function () {
        throw new Error("Use a scoped operational-record query.");
    });
}

module.exports = operationalRecord;
