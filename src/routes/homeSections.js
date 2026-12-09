const router = require("express").Router();
const { readLayout, publishLayout, visible } = require("../services/homepageSections");
const { invalidatePublic } = require("../services/publicCache");
const Category = require("../models/Category");
const Collection = require("../models/Collection");
const Product = require("../models/Product");
const { authMiddleware, adminMiddleware } = require("../middleware/auth");
const { adminWriteRateLimiter } = require("../middleware/rateLimiter");

const defaults = [
    ["best-sellers", "Best Sellers"],
    ["featured-products", "Featured Products"],
    ["buy-1-get-1", "Buy One Get One Free"],
].map(([key, title]) => ({ key, title, enabled: true, productIds: [] }));

const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const idPattern = /^[a-f0-9]{24}$/;
const fields = new Set(["key", "title", "enabled", "productIds"]);

const titleKey = value => String(value ?? "").normalize("NFKC").toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]/gu, "");

function parseSections(sections) {
    if (!Array.isArray(sections) || sections.length > 40) return null;
    const keys = new Set();
    const titles = new Set();
    for (const row of sections) {
        if (!row || typeof row !== "object" || Array.isArray(row) ||
            Object.keys(row).some(key => !fields.has(key)) ||
            typeof row.key !== "string" || row.key.length > 120 || !slugPattern.test(row.key) || keys.has(row.key) ||
            typeof row.title !== "string" || !row.title.trim() || row.title.trim().length > 120 ||
            typeof row.enabled !== "boolean" ||
            !Array.isArray(row.productIds) || row.productIds.length > 100 ||
            row.productIds.some(id => typeof id !== "string" || !idPattern.test(id)) ||
            new Set(row.productIds).size !== row.productIds.length) return null;
        const title = titleKey(row.title);
        if (!title || titles.has(title)) return null;
        keys.add(row.key);
        titles.add(title);
    }
    return sections.map(row => ({ ...row, title: row.title.trim() }));
}

async function getLayout(req, res, next, includeHidden = false) {
    try {
        const data = await readLayout(null, includeHidden);
        const sections = data.revision ? data.sections : defaults;
        res.set("Cache-Control", "no-store");
        res.json({ success: true, data: {
            revision: data.revision,
            sections: includeHidden ? sections : sections.filter(section => section.enabled),
        } });
    } catch (error) { next(error); }
}

router.get("/", getLayout);
router.get("/admin", authMiddleware, adminMiddleware, (req, res, next) => getLayout(req, res, next, true));
router.put("/admin", authMiddleware, adminMiddleware, adminWriteRateLimiter, async (req, res, next) => {
    try {
        const { revision, sections: input } = req.body || {};
        const sections = parseSections(input);
        if (!sections || !Number.isSafeInteger(revision) || revision < 0) {
            return res.status(400).json({ success: false, message: "Invalid homepage layout. Use a unique title for each section." });
        }
        const data = await publishLayout({ revision, sections }, async (session, current) => {
            const categories = await Category.find({}).select("name slug subCategories.name subCategories.slug").session(session).lean();
            const collections = await Collection.find({ homepageKey: { $exists: false } })
                .select("name slug subCollections.name subCollections.slug").session(session).lean();
            const catalogTitles = new Set([...categories, ...collections].flatMap(row =>
                [row, ...(row.subCategories ?? []), ...(row.subCollections ?? [])]
                    .flatMap(item => [titleKey(item.name), titleKey(item.slug)])));
            for (const section of sections) {
                const title = titleKey(section.title);
                const dedicated = defaults.some(template =>
                    template.key === section.key && titleKey(template.title) === title);
                if (!dedicated && catalogTitles.has(title)) {
                    throw Object.assign(new Error(`"${section.title}" is already a catalog name.`), { status: 400 });
                }
            }
            const previousIds = new Map(current.map(row => [row.key, new Set(row.productIds)]));
            const ids = [...new Set(sections.flatMap(row =>
                row.productIds.filter(id => !previousIds.get(row.key)?.has(id))))];
            if (ids.length && await Product.countDocuments({ _id: { $in: ids }, ...visible }).session(session) !== ids.length) {
                throw Object.assign(new Error("A newly selected product is no longer available on the storefront."), { status: 400 });
            }
        });
        await invalidatePublic("products", "taxonomy");
        return res.json({ success: true, data });
    } catch (error) {
        if (error.status) return res.status(error.status).json({ success: false, message: error.message });
        if (error.code === 11000) return res.status(409).json({ success: false, message: "Homepage changed. Reload before saving." });
        return next(error);
    }
});

module.exports = router;
