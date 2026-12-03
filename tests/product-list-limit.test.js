const test = require("node:test");
const assert = require("node:assert/strict");
const productsRouter = require("../src/routes/products");

const listRoute = productsRouter.stack.find(layer => layer.route?.path === "/" && layer.route.methods.get);
const validateListQuery = listRoute.route.stack[0].handle;

function validate(limit) {
    let nextError;
    validateListQuery({ query: { limit: String(limit) } }, {}, error => { nextError = error; });
    return nextError;
}

test("product list accepts the frontend's 500-item page size", () => {
    assert.equal(validate(500), undefined);
});

test("product list still rejects limits above 500", () => {
    const error = validate(501);
    assert.equal(error.status, 400);
    assert.equal(error.code, "REQUEST_VALIDATION");
});
