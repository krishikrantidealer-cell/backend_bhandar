const mongoose = require("mongoose");
const Collection = require("../models/Collection");
const Product = require("../models/Product");
const { Counter } = require("../models/Counter");
const withTaxonomyWrite = require("./taxonomyWrite");

const revisionId = "homepage-sections-revision";
const managed = { homepageKey: { $type: "string" } };
const conflict = message => Object.assign(new Error(message), { status: 409 });
const visible = { status: "ACTIVE", isDeleted: false, variants: { $elemMatch: { isActive: true } } };

async function readLayout(session, includeHidden = false) {
    const revision = await Counter.findById(revisionId).session(session).lean();
    const rows = await Collection.find({ ...managed, homepageOrder: { $gte: 0 } })
        .sort({ homepageOrder: 1, _id: 1 }).session(session).lean();
    const members = await Product.find({
        ...(includeHidden ? {} : visible),
        assignedCollections: { $in: rows.map(row => row._id) },
    }).select("_id assignedCollections").sort({ _id: 1 }).session(session).lean();
    return {
        revision: revision?.seq ?? 0,
        sections: rows.map(row => {
            const ids = new Set(members.filter(product =>
                product.assignedCollections.some(id => String(id) === String(row._id))).map(product => String(product._id)));
            const ordered = (row.homepageProductOrder || []).map(String).filter(id => ids.delete(id));
            return { key: row.homepageKey, title: row.name, enabled: row.isActive, productIds: [...ordered, ...ids] };
        }),
    };
}

async function publishLayout({ revision, sections }, validate) {
    return withTaxonomyWrite(async session => {
        const current = await readLayout(session, true);
        if (current.revision !== revision) throw conflict("Homepage changed. Reload before saving.");
        if (validate) await validate(session, current.sections);
        const managedRows = await Collection.find(managed).session(session);
        const byKey = new Map(managedRows.map(row => [row.homepageKey, row]));
        const nextKeys = new Set(sections.map(section => section.key));
        for (const row of managedRows) {
            if (row.homepageOrder < 0 || nextKeys.has(row.homepageKey)) continue;
            await Product.updateMany({ assignedCollections: row._id },
                { $pull: { assignedCollections: row._id }, $inc: { version: 1 } }, { session });
            row.isActive = false;
            row.homepageOrder = -1;
            row.homepageProductOrder = [];
            await row.save({ session });
        }
        for (const [index, section] of sections.entries()) {
            let row = byKey.get(section.key);
            if (!row) {
                // Dedicated slugs cannot accidentally become pricing or navigation rules.
                const slug = "homepage-" + new mongoose.Types.ObjectId();
                row = new Collection({ slug, homepageKey: section.key });
            }
            row.name = section.title;
            row.isActive = section.enabled;
            row.homepageOrder = index;
            row.homepageProductOrder = section.productIds;
            await row.save({ session });
            await Product.updateMany({ assignedCollections: row._id, _id: { $nin: section.productIds } },
                { $pull: { assignedCollections: row._id }, $inc: { version: 1 } }, { session });
            if (section.productIds.length) {
                await Product.updateMany({ _id: { $in: section.productIds }, assignedCollections: { $ne: row._id } },
                    { $addToSet: { assignedCollections: row._id }, $inc: { version: 1 } }, { session });
            }
        }
        await Counter.updateOne({ _id: revisionId }, { $set: { seq: revision + 1 } }, { upsert: true, session });
        return { revision: revision + 1, sections };
    });
}

module.exports = { readLayout, publishLayout, visible };
