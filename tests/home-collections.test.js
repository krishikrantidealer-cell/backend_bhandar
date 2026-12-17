const test = require("node:test");
const assert = require("node:assert/strict");
const Collection = require("../src/models/Collection");
const { getHomeCollections } = require("../src/controllers/collectionController");

test("homepage collections include active collections hidden from the collections listing", async t => {
    const rows = [{ _id: "1", name: "Best Sellers", slug: "best-sellers", showInCollections: false }];
    const query = {
        select() { return this; },
        sort(order) { assert.equal(order.homeOrder, 1); return this; },
        limit(count) { assert.equal(count, 40); return this; },
        async lean() { return rows; }
    };
    t.mock.method(Collection, "find", filter => {
        assert.deepEqual(filter, { isActive: true, showOnHome: true });
        return query;
    });
    let response;
    await getHomeCollections({}, { json(body) { response = body; } }, error => { throw error; });
    assert.deepEqual(response.collections, rows);
});
