const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Order = require("../src/models/Order");
const OfflineCase = require("../src/models/OfflineCase");
const ShipmentOperation = require("../src/models/ShipmentOperation");
const { transitionOfflineCase } = require("../src/controllers/offlineCaseController");

async function approve(t, caseType, nextStatus, shipmentExists) {
    const order = {
        _id: new mongoose.Types.ObjectId(),
        items: [{ itemOrderId: "item-1", itemStatus: "CONFIRMED" }],
    };
    const supportCase = { caseType, status: "SUPPORT_CONTACTED", itemOrderIds: ["item-1"] };
    const session = { withTransaction: fn => fn(), endSession: async () => {} };
    t.mock.method(mongoose, "startSession", async () => session);
    t.mock.method(Order, "findOne", () => ({ session: async () => order }));
    t.mock.method(OfflineCase, "findOne", () => ({ session: async () => supportCase }));
    const shipmentQuery = t.mock.method(ShipmentOperation, "exists", filter => {
        assert.equal(filter.orderId, order._id);
        assert.deepEqual(filter.itemOrderIds.$in, ["item-1"]);
        assert.ok(filter.bookingState.$in.includes("BOOKED"));
        return { session: async value => {
            assert.equal(value, session);
            return shipmentExists;
        } };
    });
    const res = {
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
    };
    await transitionOfflineCase(
        { body: { nextStatus }, params: { id: String(order._id), caseId: "test-case" } },
        res,
        error => { throw error; },
    );
    assert.equal(res.statusCode, 409);
    assert.equal(order.items[0].itemStatus, "CONFIRMED");
    return { code: res.body.code, shipmentCalls: shipmentQuery.mock.callCount() };
}

test("a return case cannot approve a cancellation", async t => {
    assert.deepEqual(await approve(t, "RETURN", "CANCEL_APPROVED", false), {
        code: "INVALID_CASE_TRANSITION", shipmentCalls: 0,
    });
});

test("an active carrier booking blocks cancellation approval", async t => {
    assert.deepEqual(await approve(t, "CANCELLATION", "CANCEL_APPROVED", true), {
        code: "ACTIVE_SHIPMENT", shipmentCalls: 1,
    });
});
