require("dotenv").config({ quiet: true });
const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const sharp = require("sharp");
const express = require("express");
const mongoose = require("mongoose");
const { connectTestDatabase, releaseTestDatabase } = require("./test-database");

test("Phase 2 routes stage, attach and clean up admin media and protect review media", async t => {
    await connectTestDatabase();
    t.after(releaseTestDatabase);
    assert.equal(mongoose.connection.name, "krishibhandar_test");
    const gcs = require("../src/config/gcs");
    const auth = require("../src/middleware/auth");
    const limiter = require("../src/middleware/rateLimiter");
    const redis = require("../src/config/redis");
    const actor = new mongoose.Types.ObjectId().toString();
    t.mock.method(auth, "authMiddleware", (req, res, next) => {
        const role = req.get("fixture-role");
        if (!role) return res.sendStatus(401);
        req.user = { role, id: req.get("fixture-user") || actor };
        return next();
    });
    t.mock.method(limiter, "adminWriteRateLimiter", (_req, _res, next) => next());
    t.mock.method(redis, "getRedisClient", async () => ({ get: async () => null, setEx: async () => {} }));
    const objects = new Map();
    let failMedium = false;
    let failDelete = false;
    for (const bucket of new Set([gcs.productBucket, gcs.bannerBucket, gcs.blogBucket, gcs.reviewBucket])) {
        t.mock.method(bucket, "file", key => {
            const id = `${bucket.name}/${key}`;
            return {
                id,
                async save(bytes, options) {
                    assert.equal(options.preconditionOpts.ifGenerationMatch, 0);
                    assert.equal(options.metadata.cacheControl,
                        bucket === gcs.bannerBucket ? "private, max-age=3600" : "private, no-store");
                    if (failMedium && key.endsWith("_med.webp")) throw Object.assign(new Error("fixture unavailable"), { status: 503 });
                    objects.set(id, { bytes, ...options.metadata, size: bytes.length });
                },
                async getSignedUrl() {
                    const pathname = key.split("/").map(encodeURIComponent).join("/");
                    return [`https://storage.googleapis.com/${bucket.name}/${pathname}?X-Goog-Signature=fixture`];
                },
                async getMetadata() {
                    if (!objects.has(id)) throw Object.assign(new Error("fixture not found"), { code: 404 });
                    return [{ ...objects.get(id), generation: "1" }];
                },
                async copy(destination, options) {
                    assert.equal(options.cacheControl, "private, no-store");
                    objects.set(destination.id, { ...objects.get(id), ...options });
                },
                async delete() {
                    if (failDelete) throw Object.assign(new Error("fixture unavailable"), { code: 503 });
                    objects.delete(id);
                },
            };
        });
    }
    const app = express();
    app.use(express.json());
    for (const route of ["upload", "banners", "categories", "collections", "blogs", "reviews"]) app.use(`/api/${route}`, require(`../src/routes/${route}`));
    app.use(require("../src/middleware/errorHandler"));
    const server = app.listen(0, "127.0.0.1");
    t.after(() => new Promise(resolve => server.close(resolve)));
    await once(server, "listening");
    const base = `http://127.0.0.1:${server.address().port}/api`;
    const call = async (route, { method = "GET", json, form, role = "admin", user } = {}) => {
        const headers = { ...(role ? { "fixture-role": role } : {}), ...(user ? { "fixture-user": user } : {}),
            ...(json ? { "Content-Type": "application/json" } : {}) };
        const response = await fetch(base + route, { method, headers, body: form || (json && JSON.stringify(json)) });
        return { status: response.status, data: await response.json().catch(() => null) };
    };
    const png = await sharp({ create: { width: 1800, height: 900, channels: 3, background: "#56a642" } }).png().toBuffer();
    const multipart = (field = "file", fields = {}, type = "application/octet-stream", bytes = png) => {
        const form = new FormData();
        for (const [key, value] of Object.entries(fields)) form.set(key, value);
        form.append(field, new Blob([bytes], { type }), "fixture");
        return form;
    };
    const upload = (route, form, role, user) => call(route, { method: "POST", form, role, user });
    const keyOf = url => {
        const { target, key } = gcs.catalogImageKey(url);
        return `${target.name}/${key}`;
    };
    const Cleanup = require("../src/models/AdminMediaCleanup");
    const ReviewAsset = require("../src/models/ReviewMediaAsset");
    await Cleanup.createIndexes();
    await ReviewAsset.createIndexes();
    const { cleanupAdminMediaBatch } = require("../src/services/adminMediaLifecycle");
    const { claimStagedMedia } = require("../src/services/reviewMediaLifecycle");
    const expireAbandoned = () => Cleanup.updateMany({ status: "STAGED" }, { $set: { expiresAt: new Date(0) } });

    const denied = await upload("/upload/banner", multipart(), "customer");
    assert.equal(denied.status, 403);
    const broken = await upload("/upload/banner", multipart("file", {}, "image/png", Buffer.from("not an image")));
    assert.equal(broken.status, 400);
    const staged = await upload("/upload/banner", multipart("file", { placement: "HOME" }));
    assert.equal(staged.status, 201);
    assert.match(staged.data.objectUrl, /home%20carousel_banner/);
    assert.equal((await sharp(objects.get(keyOf(staged.data.objectUrl)).bytes).metadata()).width, 1600);
    assert.equal((await sharp(objects.get(keyOf(staged.data.mediumObjectUrl)).bytes).metadata()).width, 800);
    const bannerData = { type: "HOME", title: "Fixture", imageUrl: staged.data.imageUrl, imageUrlMedium: staged.data.imageUrlMedium };
    const created = await call("/banners", { method: "POST", json: bannerData });
    assert.equal(created.status, 201);
    const duplicate = await call("/banners", { method: "POST", json: bannerData });
    assert.equal(duplicate.status, 201);
    const invalid = await call("/banners", { method: "POST", json: { ...bannerData, linkType: "URL", linkValue: "invalid" } });
    assert.equal(invalid.status, 400);
    const replacement = await upload("/banners/upload", multipart("image", { type: "CATEGORY", title: "Legacy upload" }));
    assert.equal(replacement.status, 201);
    assert.ok(replacement.data.banner.imageUrlMedium);
    assert.notEqual(gcs.canonicalCatalogImage(replacement.data.banner.imageUrl), staged.data.objectUrl);
    assert.equal((await call(`/banners/${created.data.banner._id}`, { method: "PUT",
        json: { imageUrl: replacement.data.banner.imageUrl, imageUrlMedium: replacement.data.banner.imageUrlMedium } })).status, 200);
    await cleanupAdminMediaBatch();
    assert.ok(objects.has(keyOf(staged.data.objectUrl)), "another banner still uses the old image");
    assert.equal((await call(`/banners/${duplicate.data.banner._id}`, { method: "DELETE" })).status, 200);
    failDelete = true;
    await cleanupAdminMediaBatch();
    failDelete = false;
    assert.ok(await Cleanup.exists({ mediaType: "BANNER", status: "PENDING", cleanupAttempts: 1 }));
    await Cleanup.updateMany({ status: "PENDING" }, { $set: { nextAttemptAt: new Date(0) } });
    await cleanupAdminMediaBatch();
    assert.ok(!objects.has(keyOf(staged.data.objectUrl)));
    assert.equal((await call("/banners", { method: "POST", json: bannerData })).status, 409);

    failMedium = true;
    const beforePartial = objects.size;
    assert.equal((await upload("/upload/banner", multipart())).status, 503);
    failMedium = false;
    assert.equal(objects.size, beforePartial + 1);
    await expireAbandoned();
    await cleanupAdminMediaBatch();
    assert.equal(objects.size, beforePartial);

    const categoryImage = (await upload("/upload/taxonomy/category-main", multipart())).data;
    const strip = (await upload("/upload/taxonomy/collection-strip", multipart())).data;
    const pdf = (await upload("/upload/taxonomy/category-catalogue",
        multipart("file", {}, "application/pdf", Buffer.from("%PDF-1.4\n%%EOF\n")))).data;
    assert.equal((await sharp(objects.get(keyOf(categoryImage.objectUrl)).bytes).metadata()).width, 800);
    assert.equal((await sharp(objects.get(keyOf(strip.objectUrl)).bytes).metadata()).width, 1600);
    assert.equal(objects.get(keyOf(pdf.objectUrl)).contentType, "application/pdf");
    assert.equal((await call("/categories", { method: "POST", json: { name: "Phase 2 category", mainImage: categoryImage.url, cataloguePdf: pdf.url } })).status, 201);
    const collection = await call("/collections", { method: "POST", json: { name: "Phase 2 collection", stripBanner: strip.url } });
    assert.equal(collection.status, 201);
    const blogAsset = (await upload("/upload", multipart("file", { folder: "blogs_main_image" }))).data;
    assert.equal((await call("/blogs", { method: "POST", json: {
        title: "Phase 2 blog", slug: "phase-2-blog", summary: "Media verification fixture",
        category: "Testing", featuredImage: { url: blogAsset.url },
    } })).status, 201);
    const abandoned = (await upload("/upload/taxonomy/subcollection-image", multipart())).data;
    const failedSave = (await upload("/upload/banner", multipart())).data;
    assert.equal((await call("/banners", { method: "POST", json: {
        imageUrl: failedSave.imageUrl, imageUrlMedium: failedSave.imageUrlMedium, type: "HOME", linkType: "URL", linkValue: "invalid",
    } })).status, 400);
    await expireAbandoned();
    await cleanupAdminMediaBatch();
    for (const committed of [categoryImage, strip, pdf, blogAsset]) assert.ok(objects.has(keyOf(committed.objectUrl)));
    assert.ok(!objects.has(keyOf(abandoned.objectUrl)), "cancelled upload was reclaimed");
    assert.ok(!objects.has(keyOf(failedSave.objectUrl)), "asset from a failed save was reclaimed");
    assert.equal((await call(`/collections/${collection.data.collection._id}`, { method: "DELETE" })).status, 200);
    await cleanupAdminMediaBatch();
    assert.ok(!objects.has(keyOf(strip.objectUrl)));

    const reviewForm = () => multipart("reviewImage", { folder: "reviews" }, "image/png");
    const a = await upload("/upload", reviewForm(), "customer");
    const b = await upload("/upload", reviewForm(), "customer");
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    const aKey = gcs.getReviewMediaDestination(a.data.images[0]);
    const bKey = gcs.getReviewMediaDestination(b.data.images[0]);
    assert.equal((await claimStagedMedia([aKey], actor)).length, 1);
    assert.equal(await claimStagedMedia([aKey, bKey], actor), null);
    assert.equal((await ReviewAsset.findOne({ objectName: aKey })).status, "ATTACHING");
    assert.equal((await ReviewAsset.findOne({ objectName: bKey })).status, "STAGED");
    const askDelete = (images, user, role = "customer") => call("/upload/reviews", { method: "DELETE", json: { images }, user, role });
    assert.equal((await askDelete([b.data.images[0]], undefined, "admin")).status, 403);
    assert.equal((await askDelete([b.data.images[0]], "not-owner")).status, 403);
    assert.equal((await askDelete([a.data.images[0], b.data.images[0]])).status, 409);
    assert.equal((await ReviewAsset.findOne({ objectName: bKey })).status, "STAGED");
    assert.equal((await askDelete([b.data.images[0]])).status, 200);
    assert.equal((await ReviewAsset.findOne({ objectName: bKey })).status, "CLEANED");

    const Customer = require("../src/models/Customer");
    const Category = require("../src/models/Category");
    const Product = require("../src/models/Product");
    const category = await Category.findOne({ slug: "phase-2-category" });
    await Customer.create({ _id: new mongoose.Types.ObjectId(actor), firstName: "Media", lastName: "Fixture", email: "media@example.invalid" });
    const product = await Product.create({ title: "Review fixture", slug: "review-fixture", categoryId: category._id,
        status: "ACTIVE", variants: [{ sku: "REVIEW-FIXTURE", label: "1 kg", isDefault: true, isActive: true,
            packSize: 1, packSizeUnit: "kg", packQuantity: 1, productWeight: 1000,
            displayRate: 100, printedMrp: 120, stock: 5, pricePerBaseUnit: 100, paymentMethod: "COD",
            isPrepaidAllowed: false, isPartialPaymentAllowed: false }] });
    const media = await upload("/upload", reviewForm(), "customer");
    assert.equal(media.status, 201);
    const review = await call("/reviews", { role: "customer", method: "POST", json: {
        productId: String(product._id), rating: 5, title: "Media fixture",
        comment: "Checks private review media moderation.", images: media.data.images,
    } });
    assert.equal(review.status, 201, JSON.stringify(review.data));
    assert.equal(review.data.review.status, "PENDING");
    const promoted = gcs.getReviewMediaDestination(review.data.review.images[0]);
    assert.equal((await ReviewAsset.findOne({ objectName: promoted })).status, "ATTACHED");
    assert.deepEqual(objects.get(`${gcs.reviewBucket.name}/${promoted}`).metadata, {});
    const publicReviews = () => call(`/reviews?productId=${product._id}`, { role: null });
    assert.equal((await publicReviews()).data.total, 0);
    assert.equal((await call(`/reviews/${review.data.review.id}/status`, { method: "PATCH", json: { status: "APPROVED" } })).status, 200);
    const shown = (await publicReviews()).data.reviews;
    assert.equal(shown.length, 1);
    assert.match(shown[0].images[0], /X-Goog-Signature/);
});
