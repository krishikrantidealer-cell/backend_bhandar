const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Category = require("../src/models/Category");
const Blog = require("../src/models/Blog");
const Collection = require("../src/models/Collection");
const Banner = require("../src/models/Banner");
const Product = require("../src/models/Product");
const Order = require("../src/models/Order");
const AdminMediaCleanup = require("../src/models/AdminMediaCleanup");
const gcs = require("../src/config/gcs");
const { collectBlogImageUrls, collectReplacedMediaKeys, enqueueCategoryMediaCleanup, enqueueBlogMediaCleanup, registerStagedBlogMedia, cleanupAdminMediaBatch } = require("../src/services/adminMediaLifecycle");

function mockBlogReferences(t, rows = []) {
    t.mock.method(Blog, "exists", async () => null);
    t.mock.method(Blog, "find", () => ({
        select() { return this; },
        maxTimeMS() { return this; },
        lean() { return this; },
        cursor() { return rows; }
    }));
}

const oldUrl = "https://storage.googleapis.com/krishi-bhandar-products-media-us/categories/categories_main/11111111-1111-1111-1111-111111111111.webp";
const newUrl = "https://storage.googleapis.com/krishi-bhandar-products-media-us/categories/categories_main/22222222-2222-2222-2222-222222222222.webp";
const oldBlogUrl = "https://storage.googleapis.com/krishi-bhandar-blogs-media-us/blogs_main_image/11111111-1111-1111-1111-111111111111.webp";
const newBlogUrl = "https://storage.googleapis.com/krishi-bhandar-blogs-media-us/blogs_main_image/22222222-2222-2222-2222-222222222222.webp";

function mockUnreferencedMedia(t, except) {
    for (const model of [Category, Collection, Banner, Product, Order]) {
        if (model !== except) t.mock.method(model, "exists", async () => null);
    }
    if (Blog !== except) mockBlogReferences(t);
}

test("category cleanup queues only replaced, valid category assets", () => {
    assert.deepEqual(collectReplacedMediaKeys("CATEGORY", { mainImage: oldUrl, bannerImage: oldUrl }, { mainImage: newUrl }), [
        "categories/categories_main/11111111-1111-1111-1111-111111111111.webp"
    ]);
});

test("category cleanup is queued in the category transaction and can be re-queued after completion", async t => {
    const calls = [];
    t.mock.method(AdminMediaCleanup, "updateOne", async (...args) => { calls.push(args); return { acknowledged: true }; });
    const session = { id: "txn" };
    assert.equal(await enqueueCategoryMediaCleanup({ mainImage: oldUrl }, { mainImage: newUrl }, session), 1);
    assert.equal(calls.length, 2);
    assert.equal(calls[0][1].$set.recheck, true);
    assert.equal(calls[1][2].session, session);
    assert.equal(calls[1][1].$set.status, "PENDING");
});

test("cleanup worker deletes an unreferenced old image and marks job done", async t => {
    mockUnreferencedMedia(t, Category);
    const gcsDelete = [];
    t.mock.method(AdminMediaCleanup, "findOneAndUpdate", async () => ({
        _id: new mongoose.Types.ObjectId(), mediaType: "CATEGORY", objectName: "categories/categories_main/11111111-1111-1111-1111-111111111111.webp", cleanupAttempts: 0
    }));
    t.mock.method(AdminMediaCleanup, "updateOne", async (...args) => { gcsDelete.push({ update: args }); return { acknowledged: true }; });
    t.mock.method(Category, "exists", async () => null);
    if (!gcs.productBucket) return;
    t.mock.method(gcs.productBucket, "file", key => ({
        async delete(options) { gcsDelete.push({ key, options }); }
    }));

    assert.equal(await cleanupAdminMediaBatch(1), 1);
    assert.ok(gcsDelete.some(item => item.key === "categories/categories_main/11111111-1111-1111-1111-111111111111.webp"));
    assert.ok(gcsDelete.some(item => item.update?.[1]?.$set?.status === "DONE"));
});

test("cleanup worker retains an image while another category still references it", async t => {
    mockUnreferencedMedia(t, Category);
    let deleted = false;
    t.mock.method(AdminMediaCleanup, "findOneAndUpdate", async () => ({
        _id: new mongoose.Types.ObjectId(), mediaType: "CATEGORY", objectName: "categories/categories_main/11111111-1111-1111-1111-111111111111.webp", cleanupAttempts: 0
    }));
    t.mock.method(AdminMediaCleanup, "updateOne", async () => ({ acknowledged: true }));
    t.mock.method(Category, "exists", async () => ({ _id: new mongoose.Types.ObjectId() }));
    if (gcs.productBucket) t.mock.method(gcs.productBucket, "file", () => ({ async delete() { deleted = true; } }));
    assert.equal(await cleanupAdminMediaBatch(1), 1);
    assert.equal(deleted, false);
});

test("cleanup worker persists exponential retry state when GCS deletion fails", async t => {
    mockUnreferencedMedia(t, Category);
    const updates = [];
    t.mock.method(AdminMediaCleanup, "findOneAndUpdate", async () => ({
        _id: new mongoose.Types.ObjectId(), mediaType: "CATEGORY", objectName: "categories/categories_main/11111111-1111-1111-1111-111111111111.webp", cleanupAttempts: 2
    }));
    t.mock.method(AdminMediaCleanup, "updateOne", async (...args) => { updates.push(args); return { acknowledged: true }; });
    t.mock.method(Category, "exists", async () => null);
    if (!gcs.productBucket) return;
    t.mock.method(gcs.productBucket, "file", () => ({ async delete() { throw Object.assign(new Error("temporary"), { code: 503 }); } }));

    assert.equal(await cleanupAdminMediaBatch(1), 1);
    const retry = updates.find(call => call[1]?.$set?.status === "PENDING");
    assert.ok(retry);
    assert.equal(retry[1].$set.cleanupAttempts, 3);
    assert.equal(retry[1].$set.lastCleanupError, "503");
    assert.ok(retry[1].$set.nextAttemptAt instanceof Date);
});

test("blog cleanup recognizes featured and inline images, retains shared images, and queues removed assets", async t => {
    const blog = { featuredImage: { url: oldBlogUrl }, content: { body: { type: "doc", content: [{ type: "image", attrs: { src: oldBlogUrl } }] } } };
    assert.deepEqual(collectBlogImageUrls(blog), [oldBlogUrl]);
    assert.deepEqual(collectReplacedMediaKeys("BLOG", blog, { featuredImage: { url: newBlogUrl }, content: { body: { type: "doc", content: [] } } }), [
        "blogs_main_image/11111111-1111-1111-1111-111111111111.webp"
    ]);
    const calls = [];
    t.mock.method(AdminMediaCleanup, "updateOne", async (...args) => { calls.push(args); return { acknowledged: true }; });
    const session = { id: "blog-txn" };
    assert.equal(await enqueueBlogMediaCleanup(blog, { featuredImage: { url: newBlogUrl }, content: { body: { type: "doc", content: [] } } }, session), 1);
    assert.equal(calls[1][1].$set.mediaType, "BLOG");
    assert.equal(calls[1][2].session, session);
});

test("blog image uploads are staged under the existing blog bucket folder for orphan cleanup", async t => {
    let call;
    t.mock.method(AdminMediaCleanup, "updateOne", async (...args) => { call = args; return { acknowledged: true }; });
    await registerStagedBlogMedia("blogs_main_image/33333333-3333-3333-3333-333333333333.webp");
    assert.equal(call[0].objectName, "blogs_main_image/33333333-3333-3333-3333-333333333333.webp");
    assert.equal(call[1].$set.mediaType, "BLOG");
    assert.equal(call[1].$set.status, "STAGED");
    assert.ok(call[1].$set.expiresAt.getTime() > Date.now());
});

test("blog cleanup worker deletes only after checking featured and inline references", async t => {
    mockUnreferencedMedia(t, Blog);
    let deleted = false;
    t.mock.method(AdminMediaCleanup, "findOneAndUpdate", async () => ({
        _id: new mongoose.Types.ObjectId(), mediaType: "BLOG", objectName: "blogs_main_image/11111111-1111-1111-1111-111111111111.webp", cleanupAttempts: 0
    }));
    t.mock.method(AdminMediaCleanup, "updateOne", async () => ({ acknowledged: true }));
    mockBlogReferences(t, [{ featuredImage: { url: newBlogUrl }, content: { body: { type: "doc", content: [] } } }]);
    if (!gcs.blogBucket) return;
    t.mock.method(gcs.blogBucket, "file", () => ({ async delete() { deleted = true; } }));
    assert.equal(await cleanupAdminMediaBatch(1), 1);
    assert.equal(deleted, true);
});

test("blog cleanup retains an object while any blog still references it inline", async t => {
    mockUnreferencedMedia(t, Blog);
    let deleted = false;
    t.mock.method(AdminMediaCleanup, "findOneAndUpdate", async () => ({
        _id: new mongoose.Types.ObjectId(), mediaType: "BLOG", objectName: "blogs_main_image/11111111-1111-1111-1111-111111111111.webp", cleanupAttempts: 0
    }));
    t.mock.method(AdminMediaCleanup, "updateOne", async () => ({ acknowledged: true }));
    mockBlogReferences(t, [{ content: { body: { type: "doc", content: [{ type: "image", attrs: { src: oldBlogUrl } }] } } }]);
    if (!gcs.blogBucket) return;
    t.mock.method(gcs.blogBucket, "file", () => ({ async delete() { deleted = true; } }));
    assert.equal(await cleanupAdminMediaBatch(1), 1);
    assert.equal(deleted, false);
});
