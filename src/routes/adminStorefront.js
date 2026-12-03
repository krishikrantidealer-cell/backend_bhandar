const express = require("express");
const StorefrontRevision = require("../models/StorefrontRevision");
const { authMiddleware, adminMiddleware } = require("../middleware/auth");
const { adminWriteRateLimiter } = require("../middleware/rateLimiter");
const validateRequest = require("../middleware/validateRequest");
const { canonicalCatalogImage, signCatalogImage } = require("../config/gcs");
const { invalidatePublic } = require("../services/publicCache");
const { storefrontData } = require("./storefront");
const { VERIFIED_SUPPORT_AND_POLICIES } = require("../services/supportPolicyDefaults");

const router = express.Router();
const contentFields = ["branding", "navigation", "footerLinks", "sections", "pages", "supportAndPolicies"];
const validId = { type: "string", required: true, pattern: /^[a-fA-F0-9]{24}$/ };
const id = validateRequest({ params: { id: validId } });
const version = { type: "integer", required: true, min: 0 };

router.use((_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); });
router.use(authMiddleware, adminMiddleware);

function fail(res, status, code, message) {
    return res.status(status).json({ success: false, code, message });
}

function parseVersion(req) {
    const supplied = req.body?.version;
    return Number.isSafeInteger(supplied) && supplied >= 0 ? supplied : null;
}

function editContent(body, allowed = contentFields) {
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some(field => !allowed.includes(field))) {
        throw Object.assign(new Error("Unsupported storefront input"), { status: 400 });
    }
    const content = Object.fromEntries(contentFields.filter(field => Object.hasOwn(body, field)).map(field => [field, body[field]]));
    for (const field of ["navigation", "footerLinks", "sections", "pages"]) {
        if (Object.hasOwn(content, field) && !Array.isArray(content[field])) throw Object.assign(new Error("Expected a list"), { status: 400 });
    }
    if (Object.hasOwn(content, "branding") && (!content.branding || typeof content.branding !== "object" || Array.isArray(content.branding))) {
        throw Object.assign(new Error("Expected a branding object"), { status: 400 });
    }
    for (const media of [content.branding?.logo, content.branding?.favicon,
        ...(content.sections || []).flatMap(section => [section?.desktopImage, section?.mobileImage]),
        ...(content.pages || []).map(page => page?.image)]) {
        if (media?.url) media.url = canonicalCatalogImage(media.url);
    }
    return content;
}

router.get("/", validateRequest({ query: { page: { type: "integer", min: 1, max: 1000 } } }), async (req, res) => {
    const page = Number(req.query.page || 1);
    const rows = await StorefrontRevision.find().select("status publishedAt endsAt version createdAt updatedAt branding.name")
        .sort({ createdAt: -1, _id: -1 }).skip((page - 1) * 25).limit(26).lean();
    return res.json({ success: true, page, hasMore: rows.length > 25, data: rows.slice(0, 25) });
});

router.get("/:id", id, async (req, res) => {
    const row = await StorefrontRevision.findById(req.params.id).lean();
    return row ? res.json({ success: true, data: row }) : fail(res, 404, "REVISION_NOT_FOUND", "Storefront revision not found");
});

router.get("/:id/preview", id, async (req, res) => {
    const row = await StorefrontRevision.findById(req.params.id).lean();
    if (!row) return fail(res, 404, "REVISION_NOT_FOUND", "Storefront revision not found");
    const [data, pages] = await Promise.all([storefrontData(row), Promise.all((row.pages || []).map(async page => ({
        ...page, image: page.image?.url ? { ...page.image, url: await signCatalogImage(page.image.url) } : undefined,
    })))]);
    return res.json({ success: true, revision: String(row._id), data, pages });
});

router.post("/", adminWriteRateLimiter, async (req, res, next) => {
    try {
        const draft = await StorefrontRevision.create(editContent(req.body));
        return res.status(201).json({ success: true, data: draft });
    } catch (error) {
        if (error?.name === "ValidationError" || error?.status === 400) {
            return fail(res, 400, "INVALID_STOREFRONT_CONTENT", error.message);
        }
        return next(error);
    }
});

router.post("/seed-defaults", adminWriteRateLimiter, async (_req, res) => {
    const existingDraft = await StorefrontRevision.findOne({ status: "DRAFT" }).sort({ updatedAt: -1, _id: -1 });
    if (existingDraft) {
        if (!existingDraft.supportAndPolicies) {
            existingDraft.supportAndPolicies = VERIFIED_SUPPORT_AND_POLICIES;
            await existingDraft.save();
        }
        return res.json({ success: true, created: false, data: existingDraft });
    }
    const published = await StorefrontRevision.findCurrent().select(contentFields.join(" ")).lean();
    const base = published
        ? Object.fromEntries(contentFields.filter(f => published[f] !== undefined).map(f => [f, published[f]]))
        : {};
    base.supportAndPolicies = published?.supportAndPolicies || VERIFIED_SUPPORT_AND_POLICIES;
    const draft = await StorefrontRevision.create(base);
    return res.status(201).json({ success: true, created: true, data: draft });
});

router.post("/:id/clone", id, adminWriteRateLimiter, async (req, res) => {
    const source = await StorefrontRevision.findById(req.params.id).select(contentFields.join(" ")).lean();
    if (!source) return fail(res, 404, "REVISION_NOT_FOUND", "Storefront revision not found");
    const draft = await StorefrontRevision.create(Object.fromEntries(contentFields.map(field => [field, source[field]])));
    return res.status(201).json({ success: true, data: draft });
});

router.patch("/:id", id, adminWriteRateLimiter, async (req, res, next) => {
    try {
        const expected = parseVersion(req);
        const content = editContent(req.body, [...contentFields, "version"]);
        if (expected === null || !Object.keys(content).length) return fail(res, 400, "INVALID_DRAFT_UPDATE", "Provide a revision version and at least one content field");
        const row = await StorefrontRevision.findById(req.params.id);
        if (!row) return fail(res, 404, "REVISION_NOT_FOUND", "Storefront revision not found");
        if (row.status !== "DRAFT" || row.version !== expected) return fail(res, 409, "STALE_DRAFT", "Reload the draft before editing");
        Object.assign(row, content);
        await row.save();
        return res.json({ success: true, data: row });
    } catch (error) {
        if (error?.name === "ValidationError" || error?.status === 400) {
            return fail(res, 400, "INVALID_STOREFRONT_CONTENT", error.message);
        }
        return next(error);
    }
});

function parseSchedule(value) {
    if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
    const day = new Date(value.slice(0, 10));
    const date = new Date(value);
    return Number.isFinite(date.getTime()) && Number.isFinite(day.getTime()) &&
        day.toISOString().slice(0, 10) === value.slice(0, 10) ? date : null;
}

router.post("/:id/publish", id, adminWriteRateLimiter, async (req, res) => {
    const now = new Date();
    const expected = parseVersion(req);
    const { publishedAt, endsAt } = req.body || {};
    const start = publishedAt === undefined ? now : parseSchedule(publishedAt);
    const end = endsAt == null ? null : parseSchedule(endsAt);
    if (expected === null || Object.keys(req.body || {}).some(field => !["version", "publishedAt", "endsAt"].includes(field)) ||
        !start || start < now || (endsAt != null && !end) || (end && end <= start)) {
        return fail(res, 400, "INVALID_SCHEDULE", "Supply a valid version and optional future dates with a timezone");
    }
    const row = await StorefrontRevision.findById(req.params.id);
    if (!row) return fail(res, 404, "REVISION_NOT_FOUND", "Storefront revision not found");
    if (row.status !== "DRAFT" || row.version !== expected) return fail(res, 409, "STALE_DRAFT", "Reload the draft before publishing");
    row.status = "PUBLISHED";
    row.publishedAt = start;
    row.endsAt = end;
    await row.save();
    await invalidatePublic("storefront");
    return res.json({ success: true, data: row });
});

router.post("/:id/archive", id, adminWriteRateLimiter, validateRequest({ body: { version } }), async (req, res) => {
    const expected = parseVersion(req);
    if (expected === null) return fail(res, 400, "INVALID_VERSION", "Supply the revision version");
    const row = await StorefrontRevision.findById(req.params.id);
    if (!row) return fail(res, 404, "REVISION_NOT_FOUND", "Storefront revision not found");
    if (row.version !== expected || row.status === "ARCHIVED") return fail(res, 409, "STALE_REVISION", "Reload the revision before archiving");
    row.status = "ARCHIVED";
    await row.save();
    await invalidatePublic("storefront");
    return res.json({ success: true, data: row });
});

router.post("/:id/unpublish", id, adminWriteRateLimiter, validateRequest({ body: { version } }), async (req, res) => {
    const expected = parseVersion(req);
    if (expected === null) return fail(res, 400, "INVALID_VERSION", "Supply the revision version");
    const row = await StorefrontRevision.findById(req.params.id);
    if (!row) return fail(res, 404, "REVISION_NOT_FOUND", "Storefront revision not found");
    if (row.version !== expected || row.status !== "PUBLISHED") return fail(res, 409, "STALE_REVISION", "Only a matching published revision can be unpublished");
    row.status = "DRAFT";
    row.publishedAt = undefined;
    row.endsAt = null;
    await row.save();
    await invalidatePublic("storefront");
    return res.json({ success: true, data: row });
});

module.exports = router;
