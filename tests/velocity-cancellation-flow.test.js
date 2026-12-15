const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Order = require("../src/models/Order");
const Customer = require("../src/models/Customer");
const ShipmentOperation = require("../src/models/ShipmentOperation");
const { mapProviderStatusToCanonical } = require("../src/services/orderTrackingService");
const { canCancelUnshippedOrder } = require("../src/services/velocityDispatch");
const {
    requestVelocityOrderCancellation,
    verifyVelocityOrderVoided,
} = require("../src/services/shippingProviderService");
const { setVelocityTransport, resetVelocityTransport } = require("../src/services/velocityQuoteAdapter");
const { requestOrderCancellation } = require("../src/controllers/orderController");

function withVelocityEnv(t) {
    const prev = {
        CHECKOUT_SHIPPING_PROVIDER: process.env.CHECKOUT_SHIPPING_PROVIDER,
        VELOCITY_API_TOKEN: process.env.VELOCITY_API_TOKEN,
        VELOCITY_PICKUP_PINCODE: process.env.VELOCITY_PICKUP_PINCODE,
    };
    process.env.CHECKOUT_SHIPPING_PROVIDER = "velocity";
    process.env.VELOCITY_API_TOKEN = "test-velocity-token";
    process.env.VELOCITY_PICKUP_PINCODE = "462039";
    t.after(() => {
        resetVelocityTransport();
        for (const [k, v] of Object.entries(prev)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    });
}

test("Velocity pre-pickup statuses map to PROCESSING while picked_up maps to SHIPPED", () => {
    for (const status of ["NEW", "PENDING", "AWB_ASSIGNED", "LABEL_GENERATED", "MANIFESTED", "READY_FOR_PICKUP", "PICKUP_SCHEDULED", "NOT_PICKED"]) {
        assert.equal(mapProviderStatusToCanonical("VELOCITY", status), "PROCESSING", `${status} must stay PROCESSING`);
    }
    for (const status of ["PICKED_UP", "IN_TRANSIT", "SHIPPED", "REACHED_HUB"]) {
        assert.equal(mapProviderStatusToCanonical("VELOCITY", status), "SHIPPED", `${status} must map to SHIPPED`);
    }
});

test("canCancelUnshippedOrder allows pre-pickup BOOKED shipment and blocks PICKED_UP shipment", () => {
    const baseOrder = {
        overallStatus: "CONFIRMED",
        inventoryReservationStatus: "confirmed",
        trackingState: { canonicalStatus: "PROCESSING" },
        velocityDispatch: { state: "SUBMITTED", providerOrderId: "VEL-1" },
        items: [{ itemOrderId: "item-1", itemStatus: "CONFIRMED" }],
        fulfillments: [{ shipments: [{ bookingState: "BOOKED", pickupStatus: "PENDING", status: "PENDING" }] }],
    };
    assert.equal(
        canCancelUnshippedOrder(baseOrder, [{ bookingState: "BOOKED", pickupStatus: "PENDING", trackingStatusCanonical: "PROCESSING" }], { allowSubmitted: true }),
        true,
    );
    assert.equal(
        canCancelUnshippedOrder(baseOrder, [{ bookingState: "BOOKED", pickupStatus: "PICKED_UP", trackingStatusCanonical: "SHIPPED" }], { allowSubmitted: true }),
        false,
    );
});

test("requestVelocityOrderCancellation cancels pre-pickup AWB via /cancel-order", async t => {
    withVelocityEnv(t);
    const calls = [];
    setVelocityTransport(async (url, options) => {
        calls.push({ url, body: JSON.parse(options.body) });
        if (url.endsWith("/custom/api/v1/shipments")) {
            return new Response(JSON.stringify({
                data: [{ order_display_id: "KB-1001", status: "ready_for_pickup", tracking_number: "AWB-1001", carrier: { id: 1, name: "Delhivery" } }],
                meta: { total: 1 },
            }), { status: 200 });
        }
        if (url.endsWith("/custom/api/v1/cancel-order")) {
            return new Response(JSON.stringify({ message: "Bulk Shipment cancellation is in progress." }), { status: 200 });
        }
        throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await requestVelocityOrderCancellation("KB-1001");
    assert.equal(result.state, "REQUESTED");
    assert.deepEqual(result.awbs, ["AWB-1001"]);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].body, { awbs: ["AWB-1001"] });
});

test("requestVelocityOrderCancellation flags New-queue order without AWB for Admin manual cancel", async t => {
    withVelocityEnv(t);
    setVelocityTransport(async url => {
        if (url.endsWith("/custom/api/v1/shipments")) {
            return new Response(JSON.stringify({
                data: [{ order_display_id: "KB-1002", status: "pending", tracking_number: null }],
                meta: { total: 1 },
            }), { status: 200 });
        }
        throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await requestVelocityOrderCancellation("KB-1002");
    assert.equal(result.state, "AWAITING_VELOCITY_NEW_CANCEL");
    assert.deepEqual(result.awbs, []);
});

test("requestVelocityOrderCancellation rejects post-pickup orders with 409 VELOCITY_ALREADY_SHIPPED", async t => {
    withVelocityEnv(t);
    setVelocityTransport(async () => new Response(JSON.stringify({
        data: [{ order_display_id: "KB-1003", status: "in_transit", tracking_number: "AWB-1003" }],
        meta: { total: 1 },
    }), { status: 200 }));

    await assert.rejects(
        () => requestVelocityOrderCancellation("KB-1003"),
        err => err.statusCode === 409 && err.code === "VELOCITY_ALREADY_SHIPPED",
    );
});

test("verifyVelocityOrderVoided returns true when Velocity marks order cancelled or removes it", async t => {
    withVelocityEnv(t);
    setVelocityTransport(async () => new Response(JSON.stringify({
        data: [{ order_display_id: "KB-1004", status: "cancelled", tracking_number: "AWB-1004", carrier: { id: 1, name: "Delhivery" } }],
        meta: { total: 1 },
    }), { status: 200 }));
    assert.equal(await verifyVelocityOrderVoided("KB-1004"), true);
});

test("customer cancel-request rejects orders already picked up", async t => {
    const customerId = new mongoose.Types.ObjectId();
    t.mock.method(Customer, "findByAnyId", async () => ({ _id: customerId }));
    t.mock.method(Customer, "idValues", id => [id]);
    t.mock.method(Order, "findOne", () => ({
        lean: async () => ({
            _id: new mongoose.Types.ObjectId(),
            orderNumber: "KB-2001",
            customerId,
            overallStatus: "SHIPPED",
            trackingState: { canonicalStatus: "SHIPPED" },
        }),
    }));
    t.mock.method(ShipmentOperation, "find", () => ({ lean: async () => [{ pickupStatus: "PICKED_UP" }] }));

    const res = {
        statusCode: 200,
        status(c) { this.statusCode = c; return this; },
        json(v) { this.body = v; return this; },
    };
    await requestOrderCancellation({
        params: { id: "KB-2001" },
        user: { role: "customer", id: String(customerId) },
        body: { reason: "Changed mind" },
    }, res, err => { throw err; });
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, "ORDER_ALREADY_SHIPPED");
});
