const test = require("node:test");
const assert = require("node:assert/strict");
const Counter = require("../src/models/Counter").Counter;
const PricingPolicy = require("../src/models/PricingPolicy");
const PricingPolicyAudit = require("../src/models/PricingPolicyAudit");
const StorefrontRevision = require("../src/models/StorefrontRevision");

test("configuration models share counters but remain scoped by record type", async () => {
    for (const [model, kind] of [
        [PricingPolicy, "pricing_policy"],
        [PricingPolicyAudit, "pricing_policy_audit"],
        [StorefrontRevision, "storefront_revision"],
    ]) {
        assert.equal(model.collection.name, Counter.collection.name);
        assert.equal(new model().recordKind, kind);
        const query = model.findOne({ recordKind: "another_type" });
        await new Promise((resolve, reject) => {
            model.schema.s.hooks.execPre("findOne", query, [], error => error ? reject(error) : resolve());
        });
        assert.deepEqual(query.getFilter(), { $and: [{ recordKind: kind }, { recordKind: "another_type" }] });
    }
    const unique = PricingPolicy.schema.indexes().find(([, options]) => options.unique);
    assert.deepEqual(unique[1].partialFilterExpression, { recordKind: "pricing_policy" });
});
