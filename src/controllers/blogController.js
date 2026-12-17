const Blog = require("../models/Blog");
const Product = require("../models/Product");
const mongoose = require("mongoose");
const { createHash, randomUUID } = require("node:crypto");
const { getRedisClient, isRedisReady } = require("../config/redis");
const { redisDeadline, invalidatePublic } = require("../services/publicCache");
const { canonicalCatalogImage, signCatalogImage } = require("../config/gcs");
const { attachAdminMedia, enqueueBlogMediaCleanup, cleanupAdminMediaBatch } = require("../services/adminMediaLifecycle");
const logger = require("../config/logger");

async function mapInBatches(values, mapper, size = 8) {
    const result = [];
    for (let index = 0; index < values.length; index += size) {
        result.push(...await Promise.all(values.slice(index, index + size).map(mapper)));
    }
    return result;
}

async function withBlogImages(blog) {
    const row = blog.toObject?.() ?? { ...blog };
    const sources = new Set();
    if (row.featuredImage?.url) sources.add(row.featuredImage.url);
    const collect = node => {
        if (!node || typeof node !== "object") return;
        if (node.type === "image" && node.attrs?.src) sources.add(node.attrs.src);
        if (Array.isArray(node.content)) node.content.forEach(collect);
    };
    collect(row.content?.body);
    const urls = [...sources];
    const signed = await mapInBatches(urls, value => signCatalogImage(value));
    const links = new Map(urls.map((value, index) => [value, signed[index]]));
    if (row.featuredImage?.url) {
        row.featuredImage = { ...row.featuredImage, url: links.get(row.featuredImage.url) };
    }
    if (row.content?.body) {
        const mapNode = node => {
            if (!node || typeof node !== "object") return node;
            if (node.type === "image" && links.has(node.attrs?.src)) return { ...node, attrs: { ...node.attrs, src: links.get(node.attrs.src) } };
            if (Array.isArray(node.content)) return { ...node, content: node.content.map(mapNode) };
            return node;
        };
        row.content = { ...row.content, body: mapNode(row.content.body) };
    }
    return row;
}

const MAX_PAGE_SIZE = 50;
const MAX_PAGE = 10000;
const publicProjection = "slug title shortTitle englishTitle summary category tags isFeatured featuredImage author crop readTime publishedAt keyPoints symptoms deficiencyTable causes treatmentTable precautions faqs recommendedProductIds relatedPostIds metaTitle metaDescription";
const BLOG_CACHE_TTL_SECONDS = 60;
const BLOG_CACHE_MAX_BYTES = 512 * 1024;
const BLOG_CACHE_GENERATION = "cache:blogs:v2:generation";
let cacheUnavailableUntil = 0;

async function getCachedOrLoad(cacheScope, parameters, loader) {
    if (Date.now() < cacheUnavailableUntil || !isRedisReady()) return loader();
    const digest = createHash("sha256").update(JSON.stringify(parameters)).digest("hex");
    let redis, key;
    try {
        redis = await getRedisClient();
        const generation = await redisDeadline(() => redis.get(BLOG_CACHE_GENERATION)) || "initial";
        key = `cache:blogs:v2:${generation}:${cacheScope}:${digest}`;
        const cached = await redisDeadline(() => redis.get(key));
        cacheUnavailableUntil = 0;
        if (cached) {
            try { return JSON.parse(cached); } catch { await redisDeadline(() => redis.del(key)); }
        }
    } catch (_) {
        cacheUnavailableUntil = Date.now() + 30_000;
        /* Public content remains available when the optional cache is unavailable. */
    }
    const loadedAt = new Date();
    const value = await loader();
    const serialized = JSON.stringify(value);
    if (redis && key && value !== null && Buffer.byteLength(serialized, "utf8") <= BLOG_CACHE_MAX_BYTES) {
        try {
            const upcoming = await Blog.findOne({ status: "PUBLISHED", publishedAt: { $gt: loadedAt } })
                .sort({ publishedAt: 1 }).select("publishedAt").lean();
            const ttl = upcoming
                ? Math.min(BLOG_CACHE_TTL_SECONDS, Math.floor((upcoming.publishedAt - Date.now()) / 1000))
                : BLOG_CACHE_TTL_SECONDS;
            if (ttl > 0) await redisDeadline(() => redis.setEx(key, ttl, serialized));
            cacheUnavailableUntil = 0;
        }
        catch (_) { cacheUnavailableUntil = Date.now() + 30_000; /* Cache write failure does not fail a public read. */ }
    }
    return value;
}

async function invalidateBlogCache() {
    try {
        const redis = await getRedisClient();
        await redisDeadline(() => redis.setEx(BLOG_CACHE_GENERATION, 86400, randomUUID()));
        cacheUnavailableUntil = 0;
    } catch {
        cacheUnavailableUntil = Date.now() + BLOG_CACHE_TTL_SECONDS * 1000;
    }
    await invalidatePublic("blogs");
}

function parsePagination(req) {
    const page = Number(req.query.page || 1);
    const size = Number(req.query.size || 10);
    if (!Number.isSafeInteger(page) || page < 1 || page > MAX_PAGE
        || !Number.isSafeInteger(size) || size < 1 || size > MAX_PAGE_SIZE) {
        const error = new Error(`page must be between 1 and ${MAX_PAGE}; size must be between 1 and ${MAX_PAGE_SIZE}`);
        error.status = 400;
        error.code = "INVALID_PAGINATION";
        throw error;
    }
    return { page, size };
}

function publishedFilter() {
    return { status: "PUBLISHED", publishedAt: { $lte: new Date() } };
}

const listPublishedBlogs = async (req, res, next) => {
    try {
        const { page, size } = parsePagination(req);
        const filters = {};
        if (req.query.category) filters.category = String(req.query.category).trim();
        if (req.query.tag) filters.tags = String(req.query.tag).trim();
        if (req.query.featured !== undefined) filters.isFeatured = req.query.featured === "true";

        const payload = await getCachedOrLoad("list", { category: req.query.category || "", tag: req.query.tag || "", featured: req.query.featured || "", page, size }, async () => {
            const filter = { ...publishedFilter(), ...filters };
            const total = await Blog.countDocuments(filter);
            const skip = (page - 1) * size;
            const blogs = total > skip
                ? await Blog.find(filter).select(publicProjection).sort({ publishedAt: -1, _id: -1 }).skip(skip).limit(size).lean()
                : [];
            return { success: true, blogs, data: blogs, page, size, total, pages: Math.ceil(total / size) };
        });
        const blogs = await mapInBatches(payload.blogs, withBlogImages, 4);
        return res.json({ ...payload, blogs, data: blogs });
    } catch (error) { return next(error); }
};

const listBlogCategories = async (req, res, next) => {
    try {
        const payload = await getCachedOrLoad("categories", {}, async () => {
            const categories = (await Blog.distinct("category", publishedFilter())).filter(Boolean).sort((a, b) => a.localeCompare(b));
            return { success: true, categories, data: categories };
        });
        return res.json(payload);
    } catch (error) { return next(error); }
};

const listBlogTags = async (req, res, next) => {
    try {
        const payload = await getCachedOrLoad("tags", {}, async () => {
            const tags = (await Blog.distinct("tags", publishedFilter())).filter(Boolean).sort((a, b) => a.localeCompare(b));
            return { success: true, tags, data: tags };
        });
        return res.json(payload);
    } catch (error) { return next(error); }
};

const getPublishedBlog = async (req, res, next) => {
    try {
        const lookup = String(req.params.slug || "").trim();
        if (!lookup || lookup.length > 240) return res.status(404).json({ success: false, message: "Published blog not found" });
        const normalized = lookup.toLowerCase();
        const payload = await getCachedOrLoad("detail", normalized, async () => {
            const blog = await Blog.findOne({ ...publishedFilter(), $or: [
                { slug: normalized },
                { title: { $regex: `^${lookup.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" } },
            ] }).select(publicProjection + " content").lean();
            if (!blog) return null;
            if (blog.content) {
                try { blog.content = Blog.sanitizeContent(blog.content); }
                catch { delete blog.content; }
            }
            const relatedSlugs = (blog.relatedPostIds || []).filter(value => typeof value === "string").slice(0, 10);
            const relatedBlogs = relatedSlugs.length
                ? await Blog.find({ ...publishedFilter(), slug: { $in: relatedSlugs } }).select("slug title summary category featuredImage readTime publishedAt").lean()
                : [];
            return { success: true, blog, data: blog, relatedBlogs };
        });
        if (!payload) return res.status(404).json({ success: false, message: "Published blog not found" });
        const [blog, relatedBlogs] = await Promise.all([
            withBlogImages(payload.blog), mapInBatches(payload.relatedBlogs, withBlogImages, 4)
        ]);
        return res.json({ ...payload, blog, data: blog, relatedBlogs });
    } catch (error) { return next(error); }
};

const editableFields = new Set(("version slug title shortTitle englishTitle summary content category tags featuredImage isFeatured author crop readTime keyPoints symptoms deficiencyTable causes treatmentTable precautions faqs recommendedProductIds relatedPostIds metaTitle metaDescription").split(" "));
const badRequest = () => Object.assign(new Error("Invalid blog fields"), { status: 400 });

function validateStringList(value, maximumItems, maximumLength) {
    if (!Array.isArray(value) || value.length > maximumItems
        || value.some(item => typeof item !== "string" || !item.trim() || item.length > maximumLength)) throw badRequest();
}

function validateBlogTable(value) {
    if (value === null) return;
    if (!value || typeof value !== "object" || Array.isArray(value)
        || Object.keys(value).some(key => !["title", "headers", "rows"].includes(key))
        || typeof value.title !== "string" || !value.title.trim() || value.title.length > 240
        || !Array.isArray(value.headers) || value.headers.length < 2 || value.headers.length > 8
        || value.headers.some(header => typeof header !== "string" || !header.trim() || header.length > 120)
        || !Array.isArray(value.rows) || value.rows.length > 100
        || value.rows.some(row => !Array.isArray(row) || row.length !== value.headers.length
            || row.some(cell => typeof cell !== "string" || cell.length > 2000))) throw badRequest();
}

async function applyBlogEdits(blog, body, actor, session = null) {
    if (!body || typeof body !== "object" || Array.isArray(body)
        || Object.keys(body).some(field => !editableFields.has(field))) throw badRequest();
    if (body.version !== undefined) {
        if (!Number.isSafeInteger(body.version) || body.version < 0) throw badRequest();
        if (body.version !== (blog.__v ?? 0)) throw Object.assign(new Error("Blog changed since it was loaded. Reload before saving."), { status: 409, code: "BLOG_VERSION_CONFLICT" });
        body = { ...body };
        delete body.version;
    }
    if (Object.hasOwn(body, "recommendedProductIds")) {
        const ids = body.recommendedProductIds;
        if (!Array.isArray(ids) || ids.length > 30 || ids.some(id => typeof id !== "string" || !mongoose.isObjectIdOrHexString(id))) throw badRequest();
        const unique = [...new Set(ids.map(id => id.toLowerCase()))];
        const productCountQuery = Product.countDocuments({ _id: { $in: unique }, isDeleted: false });
        if (session) productCountQuery.session(session);
        if (await productCountQuery !== unique.length) throw badRequest();
        body = { ...body, recommendedProductIds: unique };
    }
    for (const field of ["tags", "keyPoints", "symptoms", "precautions"]) {
        if (Object.hasOwn(body, field)) validateStringList(body[field], field === "tags" ? 30 : 50, field === "tags" ? 80 : 1000);
    }
    if (Object.hasOwn(body, "tags")) body = { ...body, tags: [...new Map(body.tags.map(tag => [tag.trim().toLowerCase(), tag.trim()])).values()] };
    if (Object.hasOwn(body, "causes") && (!Array.isArray(body.causes) || body.causes.length > 50
        || body.causes.some(item => !item || typeof item !== "object" || Array.isArray(item)
            || Object.keys(item).some(key => !["title", "desc"].includes(key))
            || typeof item.title !== "string" || !item.title.trim() || item.title.length > 240
            || typeof item.desc !== "string" || item.desc.length > 3000))) throw badRequest();
    if (Object.hasOwn(body, "faqs") && (!Array.isArray(body.faqs) || body.faqs.length > 50
        || body.faqs.some(item => !item || typeof item !== "object" || Array.isArray(item)
            || Object.keys(item).some(key => !["q", "a"].includes(key))
            || typeof item.q !== "string" || !item.q.trim() || item.q.length > 500
            || typeof item.a !== "string" || !item.a.trim() || item.a.length > 3000))) throw badRequest();
    for (const field of ["deficiencyTable", "treatmentTable"]) if (Object.hasOwn(body, field)) validateBlogTable(body[field]);
    if (Object.hasOwn(body, "featuredImage") && (!body.featuredImage || typeof body.featuredImage !== "object"
        || Array.isArray(body.featuredImage) || Object.keys(body.featuredImage).some(key => !["url", "altText"].includes(key))
        || (body.featuredImage.url !== undefined && typeof body.featuredImage.url !== "string")
        || (body.featuredImage.altText !== undefined && typeof body.featuredImage.altText !== "string"))) throw badRequest();
    if (Object.hasOwn(body, "relatedPostIds")) validateStringList(body.relatedPostIds, 10, 180);
    if (Object.hasOwn(body, "content")) body = { ...body, content: Blog.sanitizeContent(body.content) };
    blog.set(body);
    blog.updatedBy = actor;
}

const withAdminBlog = operation => async (req, res, next) => {
    try {
        if (req.params.id && !mongoose.isObjectIdOrHexString(req.params.id)) throw badRequest();
        const blog = req.params.id ? await Blog.findById(req.params.id) : null;
        if (req.params.id && !blog) return res.status(404).json({ success: false, message: "Blog not found" });
        return await operation(req, res, blog);
    } catch (error) {
        if (error?.name === "VersionError") return next(Object.assign(new Error("Blog changed while you were editing it. Reload and retry."), { status: 409, code: "BLOG_VERSION_CONFLICT" }));
        return next(error);
    }
};

const listAdminBlogs = withAdminBlog(async (req, res) => {
    const { page, size } = parsePagination(req);
    const filter = {};
    if (req.query.status === "DRAFT" || req.query.status === "ARCHIVED") filter.status = req.query.status;
    else if (req.query.status === "PUBLISHED") Object.assign(filter, { status: "PUBLISHED", publishedAt: { $lte: new Date() } });
    else if (req.query.status === "SCHEDULED") Object.assign(filter, { status: "PUBLISHED", publishedAt: { $gt: new Date() } });
    if (typeof req.query.category === "string" && req.query.category.trim()) filter.category = req.query.category.trim();
    if (typeof req.query.tag === "string" && req.query.tag.trim()) filter.tags = req.query.tag.trim();
    if (req.query.featured !== undefined) filter.isFeatured = req.query.featured === "true";
    if (typeof req.query.search === "string" && req.query.search.trim()) {
        const escaped = req.query.search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        filter.$or = ["title", "slug", "summary", "category"].map(field => ({ [field]: { $regex: escaped, $options: "i" } }));
    }
    const total = await Blog.countDocuments(filter);
    const skip = (page - 1) * size;
    const blogs = total > skip
        ? await Blog.find(filter)
            .select("_id __v title slug summary category tags isFeatured featuredImage author crop readTime publishedAt updatedAt statusHistory")
            .sort({ updatedAt: -1, _id: -1 }).skip(skip).limit(size).lean()
        : [];
    return res.json({ success: true, blogs: await mapInBatches(blogs, withBlogImages, 4), total, page, size, pages: Math.ceil(total / size) });
});
const getAdminBlog = withAdminBlog(async (_req, res, blog) => res.json({ success: true, blog: await withBlogImages(blog) }));
const createBlog = withAdminBlog(async (req, res) => {
    const actor = req.user.id;
    const blog = await mongoose.connection.transaction(async session => {
        const draft = new Blog({ createdBy: actor, statusHistory: [{ status: "DRAFT", actor, occurredAt: new Date() }] });
        await applyBlogEdits(draft, req.body, actor, session);
        await attachAdminMedia("BLOG", null, draft.toObject(), session);
        return draft.save({ session });
    });
    await invalidateBlogCache();
    return res.status(201).json({ success: true, blog: await withBlogImages(blog) });
});
const updateBlog = withAdminBlog(async (req, res, preloadedBlog) => {
    let cleanupQueued = false;
    const blog = await mongoose.connection.transaction(async session => {
        const current = await Blog.findById(preloadedBlog._id).session(session);
        if (!current) return null;
        const previous = current.toObject();
        await applyBlogEdits(current, req.body, req.user.id, session);
        await attachAdminMedia("BLOG", previous, current.toObject(), session);
        cleanupQueued = (await enqueueBlogMediaCleanup(previous, current.toObject(), session)) > 0;
        return current.save({ session });
    });
    if (!blog) return res.status(404).json({ success: false, message: "Blog not found" });
    if (cleanupQueued) await cleanupAdminMediaBatch().catch(error => logger.error("admin_media.blog_cleanup_immediate_attempt_failed", { errorName: error?.name }));
    await invalidateBlogCache();
    return res.json({ success: true, blog: await withBlogImages(blog) });
});
const publishBlog = withAdminBlog(async (req, res, blog) => {
    const body = req.body ?? {};
    if (typeof body !== "object" || Array.isArray(body)
        || Object.keys(body).some(field => !["status", "publishedAt", "version"].includes(field))) throw badRequest();
    if (body.version !== undefined && (!Number.isSafeInteger(body.version) || body.version < 0 || body.version !== (blog.__v ?? 0))) {
        throw Object.assign(new Error("Blog changed since it was loaded. Reload before updating publication."), { status: 409, code: "BLOG_VERSION_CONFLICT" });
    }
    const { status = "PUBLISHED", publishedAt } = body;
    if (!["DRAFT", "PUBLISHED", "ARCHIVED"].includes(status) || (publishedAt !== undefined && (
        status !== "PUBLISHED" || typeof publishedAt !== "string"
        || !/^\d{4}-\d{2}-\d{2}T/.test(publishedAt) || !Number.isFinite(Date.parse(publishedAt))
    ))) throw badRequest();
    const actor = req.user.id;
    const now = new Date();
    blog.status = status;
    blog.updatedBy = actor;
    if (status === "PUBLISHED") {
        blog.publishedAt = publishedAt ? new Date(publishedAt) : now;
        blog.publishedBy = actor;
    }
    blog.statusHistory.push({ status, actor, occurredAt: now });
    await blog.save();
    await invalidateBlogCache();
    return res.json({ success: true, blog: await withBlogImages(blog) });
});
const deleteBlog = withAdminBlog(async (_req, res, preloadedBlog) => {
    let cleanupQueued = false;
    await mongoose.connection.transaction(async session => {
        const blog = await Blog.findById(preloadedBlog._id).session(session);
        if (!blog) return;
        if (_req.body?.version !== undefined && _req.body.version !== blog.__v) {
            throw Object.assign(new Error("Blog changed since it was loaded. Reload before deleting."), { status: 409, code: "BLOG_VERSION_CONFLICT" });
        }
        const previous = blog.toObject();
        cleanupQueued = (await enqueueBlogMediaCleanup(previous, null, session)) > 0;
        const result = await Blog.deleteOne({ _id: blog._id, __v: blog.__v }, { session });
        if (result.deletedCount !== 1) throw Object.assign(new Error("Blog changed during deletion"), { status: 409, code: "BLOG_VERSION_CONFLICT" });
    });
    if (cleanupQueued) await cleanupAdminMediaBatch().catch(error => logger.error("admin_media.blog_cleanup_immediate_attempt_failed", { errorName: error?.name }));
    await invalidateBlogCache();
    return res.json({ success: true });
});

module.exports = { listPublishedBlogs, listBlogCategories, listBlogTags, getPublishedBlog,
    listAdminBlogs, getAdminBlog, createBlog, updateBlog, publishBlog, deleteBlog };
