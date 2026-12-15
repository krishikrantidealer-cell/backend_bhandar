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
    createVelocityReverseOrder,
} = require("../src/services/shippingProviderService");
const { setVelocityTransport, resetVelocityTransport } = require("../src/services/velocityQuoteAdapter");
const { requestOrderCancellation, requestOrderReturn } = require("../src/controllers/orderController");
const { handleVelocityWebhook } = require("../src/controllers/shipmentController");
const Event = require("../src/models/ShipmentWebhookEvent");
const crypto = require("node:crypto");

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

test("Order schema allows CUSTOMER actor in statusHistory and cancelledBy", () => {
    const actorValues = Order.schema.path("statusHistory").schema.path("actor").enumValues;
    assert.ok(actorValues.includes("CUSTOMER"), "statusHistory.actor must allow CUSTOMER");
    const cancelledByValues = Order.schema.path("items").schema.path("cancellation").schema.path("cancelledBy").enumValues;
    assert.ok(cancelledByValues.includes("CUSTOMER"), "items.cancellation.cancelledBy must allow CUSTOMER");
});

test("AWB assignment on a CANCEL_REQUESTED order automatically triggers Velocity /cancel-order", async t => {
    withVelocityEnv(t);
    const prevSecret = process.env.VELOCITY_WEBHOOK_SECRET;
    process.env.VELOCITY_WEBHOOK_SECRET = "vel-test-secret";
    t.after(() => {
        if (prevSecret === undefined) delete process.env.VELOCITY_WEBHOOK_SECRET;
        else process.env.VELOCITY_WEBHOOK_SECRET = prevSecret;
    });

    const cancelCalls = [];
    setVelocityTransport(async (url, options) => {
        cancelCalls.push({ url, body: JSON.parse(options.body) });
        return new Response(JSON.stringify({ message: "Bulk Shipment cancellation is in progress." }), { status: 200 });
    });

    const session = {};
    const event = { _id: "ev-auto", attempts: 1, status: "processing", save: async () => {} };
    const order = {
        _id: new mongoose.Types.ObjectId(),
        orderNumber: "ORD-AUTO-1",
        overallStatus: "CONFIRMED",
        items: [{ itemOrderId: "item-1", itemStatus: "CONFIRMED" }],
        fulfillments: [],
        velocityDispatch: { state: "CANCEL_REQUESTED", providerOrderId: "VEL-ORD-1", providerShipmentId: "VEL-SHP-1" },
        customerCancellationRequest: { status: "REQUESTED", reason: "Cancel me" },
        setOverallStatus(status) { this.overallStatus = status; },
        save: async () => {},
    };
    t.mock.method(Event, "findOne", async () => null);
    t.mock.method(Event, "create", async () => event);
    t.mock.method(Event, "findById", () => ({ session: async () => event }));
    t.mock.method(mongoose.connection, "transaction", async run => run(session));
    t.mock.method(ShipmentOperation, "find", () => ({ limit: () => ({ session: async () => [] }) }));
    t.mock.method(ShipmentOperation, "exists", () => ({ session: async () => null }));
    t.mock.method(ShipmentOperation.prototype, "save", async () => {});
    t.mock.method(Order, "findOne", () => ({ session: async () => order }));

    const body = {
        data: {
            order_id: "VEL-ORD-1",
            shipment_id: "VEL-SHP-1",
            order_display_id: "ORD-AUTO-1",
            tracking_number: "AWB-AUTO-1",
            carrier_name: "Delhivery",
            shipment_type: "forward",
            status: "ready_to_ship",
        },
    };
    const rawBody = Buffer.from(JSON.stringify(body));
    const sig = crypto.createHmac("sha256", "vel-test-secret").update(rawBody).digest("hex");
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(v) { this.body = v; return this; } };
    await handleVelocityWebhook({ body, rawBody, get: k => (k === "x-velocity-signature" ? sig : null) }, res, err => { throw err; });

    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(res.statusCode, 200);
    assert.equal(order.velocityDispatch.state, "CANCEL_REQUESTED");
    assert.equal(order.customerCancellationRequest.status, "CARRIER_CANCEL_REQUESTED");
    assert.equal(cancelCalls.length, 1);
    assert.ok(cancelCalls[0].url.endsWith("/custom/api/v1/cancel-order"));
    assert.deepEqual(cancelCalls[0].body, { awbs: ["AWB-AUTO-1"] });
});

test("customer cancellation request fades to REJECTED when courier picks up shipment", async t => {
    const prevSecret = process.env.VELOCITY_WEBHOOK_SECRET;
    process.env.VELOCITY_WEBHOOK_SECRET = "vel-test-secret";
    t.after(() => {
        if (prevSecret === undefined) delete process.env.VELOCITY_WEBHOOK_SECRET;
        else process.env.VELOCITY_WEBHOOK_SECRET = prevSecret;
    });

    const session = {};
    const event = { _id: "ev-fade", attempts: 1, status: "processing", save: async () => {} };
    const order = {
        _id: new mongoose.Types.ObjectId(),
        orderNumber: "ORD-FADE-1",
        overallStatus: "CONFIRMED",
        items: [{ itemOrderId: "item-1", itemStatus: "CONFIRMED" }],
        fulfillments: [],
        velocityDispatch: { state: "CANCEL_REQUESTED", providerOrderId: "VEL-ORD-2" },
        customerCancellationRequest: { status: "CARRIER_CANCEL_REQUESTED", reason: "Too late" },
        setOverallStatus(status) { this.overallStatus = status; },
        save: async () => {},
    };
    const shipment = {
        orderId: order._id,
        orderNumber: "ORD-FADE-1",
        operationId: "op-fade",
        provider: "VELOCITY",
        awbCode: "AWB-FADE-1",
        bookingState: "BOOKED",
        itemOrderIds: ["item-1"],
        auditTrail: [],
        save: async () => {},
    };
    t.mock.method(Event, "findOne", async () => null);
    t.mock.method(Event, "create", async () => event);
    t.mock.method(Event, "findById", () => ({ session: async () => event }));
    t.mock.method(mongoose.connection, "transaction", async run => run(session));
    t.mock.method(ShipmentOperation, "find", () => ({ limit: () => ({ session: async () => [shipment] }) }));
    t.mock.method(Order, "findById", () => ({ session: async () => order }));

    const body = { data: { tracking_number: "AWB-FADE-1", order_display_id: "ORD-FADE-1", shipment_type: "forward", status: "picked_up" } };
    const rawBody = Buffer.from(JSON.stringify(body));
    const sig = crypto.createHmac("sha256", "vel-test-secret").update(rawBody).digest("hex");
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(v) { this.body = v; return this; } };
    await handleVelocityWebhook({ body, rawBody, get: k => (k === "x-velocity-signature" ? sig : null) }, res, err => { throw err; });

    assert.equal(res.statusCode, 200);
    assert.equal(order.overallStatus, "SHIPPED");
    assert.equal(order.customerCancellationRequest.status, "REJECTED");
    assert.equal(order.velocityDispatch.state, "SUBMITTED");
});

test("customer return-request rejects orders not yet DELIVERED and createVelocityReverseOrder posts v2 orchestration", async t => {
    withVelocityEnv(t);
    const customerId = new mongoose.Types.ObjectId();
    t.mock.method(Customer, "findByAnyId", async () => ({ _id: customerId }));
    t.mock.method(Customer, "idValues", id => [id]);
    t.mock.method(Order, "findOne", async () => ({
        _id: new mongoose.Types.ObjectId(),
        orderNumber: "KB-RET-1",
        customerId,
        overallStatus: "SHIPPED",
        trackingState: { canonicalStatus: "SHIPPED" },
    }));

    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(v) { this.body = v; return this; } };
    await requestOrderReturn({
        params: { id: "KB-RET-1" },
        user: { role: "customer", id: String(customerId) },
        body: { reason: "Damaged" },
    }, res, err => { throw err; });
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, "RETURN_NOT_ALLOWED_BEFORE_DELIVERY");

    process.env.VELOCITY_WAREHOUSE_ID = "WHBAER";
    process.env.VELOCITY_PICKUP_LOCATION = "Website Dispatch";
    const calls = [];
    setVelocityTransport(async (url, options) => {
        calls.push({ url, body: JSON.parse(options.body) });
        return new Response(JSON.stringify({
            data: { order_id: "VEL-RET-1", shipment_id: "VEL-RSHP-1", awb_code: "RET-AWB-1", courier_name: "Delhivery" },
        }), { status: 200 });
    });
    const rev = await createVelocityReverseOrder({
        orderNumber: "KB-RET-1",
        shippingAddress: { firstName: "Ramesh", addressLine1: "Line 1", city: "Bhopal", state: "MP", pincode: "462023", phoneNumber: "9999999999" },
        items: [{ itemOrderId: "item-1", variantSku: "SKU-1", quantity: 1, unitPrice: 330, lineTotal: 330, itemStatus: "DELIVERED", productSnapshot: { title: "Emaan-19" } }],
    }, { reason: "Damaged" });
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.endsWith("/custom/api/v2/reverse-order-orchestration"));
    assert.equal(rev.awbCode, "RET-AWB-1");
});

test("requestVelocityOrderCancellation falls back to knownAwbs when /shipments returns empty", async t => {
    withVelocityEnv(t);
    const calls = [];
    setVelocityTransport(async (url, options) => {
        calls.push({ url, body: JSON.parse(options.body) });
        if (url.endsWith("/custom/api/v1/shipments")) {
            return new Response(JSON.stringify({ data: [], meta: { total: 0 } }), { status: 200 });
        }
        if (url.endsWith("/custom/api/v1/cancel-order")) {
            return new Response(JSON.stringify({ message: "Bulk Shipment cancellation is in progress." }), { status: 200 });
        }
        throw new Error(`Unexpected URL: ${url}`);
    });
    const res = await requestVelocityOrderCancellation("KB-KNOWN-1", { knownAwbs: ["AWB-KNOWN-1"] });
    assert.equal(res.state, "REQUESTED");
    assert.deepEqual(res.awbs, ["AWB-KNOWN-1"]);
    assert.equal(calls.length, 2);
});
