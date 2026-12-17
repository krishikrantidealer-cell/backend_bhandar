const test = require("node:test");
const assert = require("node:assert/strict");
const router = require("../src/routes/auth");

function middleware(path, name) {
    const route = router.stack.find(layer => layer.route?.path === path)?.route;
    const handler = route?.stack.find(layer => layer.handle.name === name)?.handle;
    assert.ok(handler, `Missing ${name} on ${path}`);
    return handler;
}

function run(handler, password) {
    let status = 200, allowed = false;
    const res = { status(value) { status = value; return this; }, json() { return this; } };
    handler({ body: { password } }, res, () => { allowed = true; });
    return { status, allowed };
}

test("admin change and reset share flexible new-password rules", () => {
    for (const path of ["/admin/change-password", "/admin/reset-password"]) {
        const policy = middleware(path, "validateNewAdminPassword");
        const bytes = middleware(path, "validateAdminPasswordBytes");
        assert.equal(run(policy, "short").status, 400);
        assert.equal(run(policy, "password123").status, 400);
        assert.equal(run(policy, "mapletree").allowed, true);
        assert.equal(run(policy, "a long passphrase").allowed, true);
        assert.equal(run(bytes, "é".repeat(37)).status, 400);
        assert.equal(run(bytes, "é".repeat(36)).allowed, true);
    }
});
