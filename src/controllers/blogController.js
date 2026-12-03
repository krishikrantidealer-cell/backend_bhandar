const Blog = require("../models/Blog");
const Product = require("../models/Product");
const mongoose = require("mongoose");
const { createHash, randomUUID } = require("node:crypto");
const { getRedisClient } = require("../config/redis");
const { canonicalCatalogImage, signCatalogImage } = require("../config/gcs");

async function withBlogImages(blog) {
    const row = blog.toObject?.() ?? { ...blog };
    if (row.featuredImage?.url) {
        row.featuredImage = { ...row.featuredImage, url: await signCatalogImage(row.featuredImage.url) };
    }
    if (row.content?.body) {
        const mapNode = async node => {
            if (node.type === "image") return { ...node, attrs: { ...node.attrs, src: await signCatalogImage(node.attrs?.src) } };
            if (Array.isArray(node.content)) return { ...node, content: await Promise.all(node.content.map(mapNode)) };
            return node;
        };
        row.content = { ...row.content, body: await mapNode(row.content.body) };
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
    if (Date.now() < cacheUnavailableUntil) return loader();
    const digest = createHash("sha256").update(JSON.stringify(parameters)).digest("hex");
    let redis, key;
    try {
        redis = await getRedisClient();
        const generation = await redis.get(BLOG_CACHE_GENERATION) || "initial";
        key = `cache:blogs:v2:${generation}:${cacheScope}:${digest}`;
        const cached = await redis.get(key);
        cacheUnavailableUntil = 0;
        if (cached) {
            try { return JSON.parse(cached); } catch { await redis.del(key); }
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
            if (ttl > 0) await redis.setEx(key, ttl, serialized);
            cacheUnavailableUntil = 0;
        }
        catch (_) { cacheUnavailableUntil = Date.now() + 30_000; /* Cache write failure does not fail a public read. */ }
    }
    return value;
}

async function invalidateBlogCache() {
    try {
        const redis = await getRedisClient();
        await redis.setEx(BLOG_CACHE_GENERATION, 86400, randomUUID());
        cacheUnavailableUntil = 0;
    } catch {
        cacheUnavailableUntil = Date.now() + BLOG_CACHE_TTL_SECONDS * 1000;
    }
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
        const blogs = await Promise.all(payload.blogs.map(withBlogImages));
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
            withBlogImages(payload.blog), Promise.all(payload.relatedBlogs.map(withBlogImages))
        ]);
        return res.json({ ...payload, blog, data: blog, relatedBlogs });
    } catch (error) { return next(error); }
};

const editableFields = new Set(("slug title shortTitle englishTitle summary content category tags featuredImage isFeatured author crop readTime keyPoints symptoms deficiencyTable causes treatmentTable precautions faqs recommendedProductIds relatedPostIds metaTitle metaDescription").split(" "));
const badRequest = () => Object.assign(new Error("Invalid blog fields"), { status: 400 });

async function applyBlogEdits(blog, body, actor) {
    if (!body || typeof body !== "object" || Array.isArray(body)
        || Object.keys(body).some(field => !editableFields.has(field))) throw badRequest();
    if (Object.hasOwn(body, "recommendedProductIds")) {
        const ids = body.recommendedProductIds;
        if (!Array.isArray(ids) || ids.length > 30 || ids.some(id => typeof id !== "string" || !mongoose.isObjectIdOrHexString(id))) throw badRequest();
        const unique = [...new Set(ids.map(id => id.toLowerCase()))];
        if (await Product.countDocuments({ _id: { $in: unique }, isDeleted: false }) !== unique.length) throw badRequest();
        body = { ...body, recommendedProductIds: unique };
    }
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
    } catch (error) { return next(error); }
};

const listAdminBlogs = withAdminBlog(async (req, res) => {
    const { page, size } = parsePagination(req);
    const total = await Blog.countDocuments();
    const blogs = await Blog.find().sort({ updatedAt: -1, _id: -1 }).skip((page - 1) * size).limit(size).lean();
    return res.json({ success: true, blogs: await Promise.all(blogs.map(withBlogImages)), total, page, size });
});
const getAdminBlog = withAdminBlog(async (_req, res, blog) => res.json({ success: true, blog: await withBlogImages(blog) }));
const createBlog = withAdminBlog(async (req, res) => {
    const actor = req.user.id;
    const blog = new Blog({ createdBy: actor, statusHistory: [{ status: "DRAFT", actor, occurredAt: new Date() }] });
    await applyBlogEdits(blog, req.body, actor);
    await blog.save();
    await invalidateBlogCache();
    return res.status(201).json({ success: true, blog: await withBlogImages(blog) });
});
const updateBlog = withAdminBlog(async (req, res, blog) => {
    await applyBlogEdits(blog, req.body, req.user.id);
    await blog.save();
    await invalidateBlogCache();
    return res.json({ success: true, blog: await withBlogImages(blog) });
});
const publishBlog = withAdminBlog(async (req, res, blog) => {
    const body = req.body ?? {};
    if (typeof body !== "object" || Array.isArray(body)
        || Object.keys(body).some(field => !["status", "publishedAt"].includes(field))) throw badRequest();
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
const deleteBlog = withAdminBlog(async (_req, res, blog) => {
    if ((await Blog.deleteOne({ _id: blog._id, __v: blog.__v ?? { $exists: false } })).deletedCount !== 1) {
        throw Object.assign(new Error("Blog changed during deletion"), { status: 409 });
    }
    await invalidateBlogCache();
    return res.json({ success: true });
});

module.exports = { listPublishedBlogs, listBlogCategories, listBlogTags, getPublishedBlog,
    listAdminBlogs, getAdminBlog, createBlog, updateBlog, publishBlog, deleteBlog };
