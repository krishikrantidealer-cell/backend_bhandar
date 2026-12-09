const test = require("node:test");
const assert = require("node:assert/strict");
const Blog = require("../src/models/Blog");
const { listAdminBlogs } = require("../src/controllers/blogController");

function responseCapture() {
    return { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}

test("Admin blog listing applies status, search, featured, category, and bounded paging", async t => {
    let countFilter;
    let listFilter;
    const query = {
        select(value) {
            assert.equal(value, "_id __v title slug summary category tags isFeatured featuredImage author crop readTime publishedAt updatedAt statusHistory");
            return this;
        },
        sort(value) { assert.deepEqual(value, { updatedAt: -1, _id: -1 }); return this; },
        skip(value) { assert.equal(value, 10); return this; },
        limit(value) { assert.equal(value, 10); return this; },
        lean: async () => [{ _id: "blog-id", title: "Field Guide" }]
    };
    t.mock.method(Blog, "countDocuments", async filter => { countFilter = filter; return 11; });
    t.mock.method(Blog, "find", filter => { listFilter = filter; return query; });
    const res = responseCapture();

    await listAdminBlogs({ params: {}, query: { page: "2", size: "10", status: "SCHEDULED", search: "Field+Guide", category: "Crops", featured: "true" } }, res, error => { throw error; });

    assert.equal(countFilter.status, "PUBLISHED");
    assert.ok(countFilter.publishedAt.$gt instanceof Date);
    assert.equal(countFilter.category, "Crops");
    assert.equal(countFilter.isFeatured, true);
    assert.equal(countFilter.$or[0].title.$regex, "Field\\+Guide");
    assert.deepEqual(listFilter, countFilter);
    assert.equal(res.body.total, 11);
    assert.equal(res.body.pages, 2);
});

test("Admin blog listing returns an empty page without deep skip when beyond total", async t => {
    let findCalled = false;
    t.mock.method(Blog, "countDocuments", async () => 0);
    t.mock.method(Blog, "find", () => { findCalled = true; throw new Error("must not query an empty page"); });
    const res = responseCapture();
    await listAdminBlogs({ params: {}, query: { page: "10000", size: "50" } }, res, error => { throw error; });
    assert.equal(findCalled, false);
    assert.deepEqual(res.body.blogs, []);
    assert.equal(res.body.pages, 0);
});
