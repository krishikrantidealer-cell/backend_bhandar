const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Review = require("../src/models/Review");
const Product = require("../src/models/Product");
const Customer = require("../src/models/Customer");
const { getReviews, createReview, getAdminReviews } = require("../src/controllers/reviewController");

test("the signed-in customer's approved review comes first across pages", async t => {
    const productId = new mongoose.Types.ObjectId().toString();
    const customerId = new mongoose.Types.ObjectId().toString();
    const rows = [0, 1, 2].map(i => ({
        _id: new mongoose.Types.ObjectId(), customerId: i === 2 ? customerId : new mongoose.Types.ObjectId(),
        productId, rating: 5, images: [], createdAt: new Date(2026, 0, 3 - i),
    }));
    t.mock.method(Product, "exists", async () => true);
    t.mock.method(Review, "findOne", filter => ({
        lean: async () => {
            assert.equal(filter.status, "APPROVED");
            return rows.find(row => String(row.customerId) === filter.customerId) || null;
        }
    }));
    t.mock.method(Review, "countDocuments", async () => rows.length);
    t.mock.method(Review, "aggregate", async () => [{ _id: 5, count: 3, sum: 15 }]);
    t.mock.method(Review, "find", filter => {
        let offset = 0, limit = 0;
        return {
            sort() { return this; },
            skip(value) { offset = value; return this; },
            limit(value) { limit = value; return this; },
            async lean() {
                return rows.filter(row => !filter._id || String(row._id) !== String(filter._id.$ne))
                    .slice(offset, offset + limit);
            },
        };
    });
    t.mock.method(Customer, "find", () => ({ select() { return this; }, async lean() { return []; } }));
    async function page(number, token) {
        let body;
        await getReviews({ query: { productId, page: String(number), limit: "2" },
            user: token ? { role: "customer", id: customerId } : null },
        { status() { return this; }, json(value) { body = value; } }, error => { throw error; });
        return body;
    }
    const first = await page(1, true);
    assert.equal(first.reviews[0].id, String(rows[2]._id));
    assert.equal(first.reviews[0].isOwnReview, true);
    const second = await page(2, true);
    assert.deepEqual([...first.reviews, ...second.reviews].map(row => row.id),
        [rows[2], rows[0], rows[1]].map(row => String(row._id)));
    const guest = await page(1, false);
    assert.equal(guest.reviews[0].id, String(rows[0]._id));
    assert.equal(guest.reviews[0].isOwnReview, undefined);
    assert.equal(guest.reviews[0].customerId, undefined);
});

test("a customer cannot submit a second review for the same product", async t => {
    const productId = new mongoose.Types.ObjectId().toString();
    const customerId = new mongoose.Types.ObjectId();
    t.mock.method(Product, "exists", async () => ({ _id: new mongoose.Types.ObjectId(productId) }));
    t.mock.method(Customer, "findByAnyId", () => ({
        select() { return this; },
        async lean() { return { _id: customerId, accountStatus: "ACTIVE" }; },
    }));
    t.mock.method(Review, "init", async () => {});
    t.mock.method(Review, "exists", async filter => {
        assert.equal(String(filter.customerId), String(customerId));
        assert.equal(String(filter.productId), productId);
        assert.equal(filter.isDeleted, false);
        return true;
    });
    let status, body;
    await createReview({
        user: { role: "customer", id: String(customerId) },
        body: { productId, title: "Review", comment: "A useful product", rating: 5 },
    }, {
        status(value) { status = value; return this; },
        json(value) { body = value; },
    }, error => { throw error; });
    assert.equal(status, 409);
    assert.equal(body.code, "REVIEW_ALREADY_EXISTS");
});

test("admin reviews endpoint supports search across review fields and product titles", async t => {
    const productId = new mongoose.Types.ObjectId();
    const customerId = new mongoose.Types.ObjectId();
    const reviewId = new mongoose.Types.ObjectId();
    let capturedFilter = null;

    t.mock.method(Product, "find", (query) => ({
        select() { return this; },
        async lean() {
            if (query?.title) return [{ _id: productId }];
            return [{ _id: productId, title: "Humic Booster", slug: "humic-booster" }];
        },
    }));
    t.mock.method(Review, "countDocuments", async (filter) => {
        capturedFilter = filter;
        return 1;
    });
    t.mock.method(Review, "find", () => ({
        sort() { return this; },
        skip() { return this; },
        limit() { return this; },
        async lean() {
            return [{
                _id: reviewId,
                productId,
                customerId,
                firstName: "Asha",
                lastName: "Patel",
                rating: 5,
                title: "Great yield",
                comment: "Worked well on paddy crop.",
                images: [],
                status: "APPROVED",
                createdAt: new Date("2026-12-01T10:00:00.000Z"),
            }];
        },
    }));
    t.mock.method(Customer, "find", () => ({ select() { return this; }, async lean() { return []; } }));

    let body;
    await getAdminReviews(
        { query: { search: "humic", page: "1", limit: "10" } },
        { set() {}, json(value) { body = value; } },
        error => { throw error; }
    );
    assert.equal(body.success, true);
    assert.equal(body.reviews.length, 1);
    assert.equal(body.reviews[0].product.title, "Humic Booster");
    assert.ok(Array.isArray(capturedFilter.$or));
    assert.equal(capturedFilter.$or.length, 5);
});
