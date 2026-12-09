const test = require("node:test");
const assert = require("node:assert/strict");
const { revokeAllCustomerSessionsBatch } = require("../src/services/customerSessionService");

function fakeRedis() {
    const sets = new Map([
        ["customer_refresh_families:customer-1", ["family-1"]],
        ["user_sessions:customer-1", ["access-1", "access-2"]],
        ["family_sessions:family-1", ["access-2", "access-3"]],
    ]);
    const deleted = new Set();
    return {
        sets,
        deleted,
        multi() {
            const commands = [];
            const pipeline = {
                sMembers(key) { commands.push(["sMembers", key]); return pipeline; },
                del(keys) { commands.push(["del", keys]); return pipeline; },
                async execAsPipeline() {
                    return commands.map(([name, arg]) => {
                        if (name === "sMembers") return sets.get(arg) || [];
                        for (const key of Array.isArray(arg) ? arg : [arg]) {
                            deleted.add(key);
                            sets.delete(key);
                        }
                        return 1;
                    });
                },
            };
            return pipeline;
        },
    };
}

test("batched customer session revocation removes access and refresh family keys", async () => {
    const redis = fakeRedis();
    await revokeAllCustomerSessionsBatch(["customer-1", "customer-2", "customer-1"], redis);
    for (const key of [
        "session:access-1",
        "session:access-2",
        "session:access-3",
        "refresh_family:family-1",
        "family_sessions:family-1",
        "user_sessions:customer-1",
        "customer_refresh_families:customer-1",
        "user_sessions:customer-2",
        "customer_refresh_families:customer-2",
    ]) assert.ok(redis.deleted.has(key), `expected ${key} to be deleted`);
});
