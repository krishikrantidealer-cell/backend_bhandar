const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const mongoose = require("mongoose");
const Event = require("../src/models/ShipmentWebhookEvent");
const ShipmentOperation = require("../src/models/ShipmentOperation");
const Order = require("../src/models/Order");
const { handleVelocityWebhook } = require("../src/controllers/shipmentController");

const secret = "velocity-webhook-local-test";

async function deliver(t, body, { signed = true, raw = true } = {}) {
    const previous = process.env.VELOCITY_WEBHOOK_SECRET;
    process.env.VELOCITY_WEBHOOK_SECRET = secret;
    t.after(() => {
        if (previous === undefined) delete process.env.VELOCITY_WEBHOOK_SECRET;
        else process.env.VELOCITY_WEBHOOK_SECRET = previous;
    });
    const rawBody = Buffer.from(JSON.stringify(body, null, 2));
    const signature = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
    const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(value) { this.body = value; return this; },
    };
    await handleVelocityWebhook({
        body,
        rawBody: raw ? rawBody : undefined,
        get: key => key === "x-velocity-signature" && signed ? signature : null,
    }, res, error => { throw error; });
    return res;
}

test("Velocity webhook rejects a signature without the original request bytes", async t => {
    const lookup = t.mock.method(Event, "findOne", () => assert.fail("No database lookup expected"));
    const res = await deliver(t, { data: { tracking_number: "AWB-old", status: "cancelled" } }, { raw: false });
    assert.equal(res.statusCode, 401);
    assert.equal(lookup.mock.callCount(), 0);
});

test("Velocity webhook requires a shipment identifier before recording the event", async t => {
    t.mock.method(Event, "findOne", () => assert.fail("No database lookup expected"));
    const res = await deliver(t, { data: { status: "delivered" } });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, "INVALID_WEBHOOK_EVENT");
});

test("an unmatched Velocity AWB never updates a replacement shipment or its order", async t => {
    const session = {};
    const event = { _id: "event", attempts: 1, status: "processing" };
    event.save = async options => assert.equal(options.session, session);
    t.mock.method(Event, "findOne", async () => null);
    t.mock.method(Event, "create", async () => event);
    t.mock.method(Event, "findById", () => ({ session: async () => event }));
    t.mock.method(mongoose.connection, "transaction", async run => run(session));
    t.mock.method(ShipmentOperation, "find", filter => {
        assert.deepEqual(filter, {
            provider: "VELOCITY",
            awbCode: { $eq: "AWB-old", $type: "string", $gt: "" },
        });
        return { limit: () => ({ session: async () => [] }) };
    });
    t.mock.method(Order, "findOne", () => assert.fail("Order number must not match a replacement"));
    t.mock.method(Order, "findById", () => assert.fail("No matched shipment"));
    const res = await deliver(t, { data: { tracking_number: "AWB-old", order_display_id: "ORD-1", status: "cancelled" } });
    assert.equal(res.statusCode, 200);
    assert.equal(event.status, "processed");
    assert.equal(event.orderId, undefined);
});

test("a signed cancellation updates the matched shipment and customer tracking", async t => {
    const session = {};
    const verifyWrite = async options => assert.equal(options.session, session);
    const event = { _id: "event", attempts: 1, status: "processing", save: verifyWrite };
    const order = { _id: "order", overallStatus: "CONFIRMED", items: [{ itemOrderId: "item-1" }], fulfillments: [], save: verifyWrite };
    const shipment = {
        orderId: order._id,
        orderNumber: "ORD-1",
        operationId: "op-1",
        provider: "VELOCITY",
        awbCode: "AWB-1",
        bookingState: "BOOKED",
        itemOrderIds: ["item-1"],
        auditTrail: [],
        save: verifyWrite,
    };
    t.mock.method(Event, "findOne", async () => null);
    t.mock.method(Event, "create", async () => event);
    t.mock.method(Event, "findById", () => ({ session: async () => event }));
    t.mock.method(mongoose.connection, "transaction", async run => run(session));
    t.mock.method(ShipmentOperation, "find", () => ({
        limit: () => ({ session: async () => [shipment] }),
    }));
    t.mock.method(Order, "findById", () => ({ session: async () => order }));
    const res = await deliver(t, { data: { tracking_number: "AWB-1", order_external_id: "external-1", order_display_id: "ORD-1", shipment_type: "forward", status: "cancelled" } });
    assert.equal(res.statusCode, 200);
    assert.equal(event.status, "processed");
    assert.equal(event.shipmentOperationId, "op-1");
    assert.equal(shipment.bookingState, "CANCELLED");
    assert.equal(order.overallStatus, "CONFIRMED");
    const { buildCustomerTrackingView } = require("../src/services/orderTrackingService");
    assert.equal(buildCustomerTrackingView(order).label, "Shipment cancelled");
});

test("a signed Velocity assignment links an AWB to a handed-off order", async t => {
    const session = {};
    const event = { _id: "event", attempts: 1, status: "processing", save: async () => {} };
    const order = {
        _id: new mongoose.Types.ObjectId(), orderNumber: "ORDER-NEW", overallStatus: "CONFIRMED", inventoryReservationStatus: "confirmed",
        items: [{ itemOrderId: "item-1", itemStatus: "CONFIRMED" }], fulfillments: [],
        velocityDispatch: { state: "SUBMITTED", providerOrderId: "provider-order", providerShipmentId: "provider-shipment" },
        setOverallStatus(status) { this.overallStatus = status; },
        save: async () => {},
    };
    t.mock.method(Event, "findOne", async () => null);
    t.mock.method(Event, "create", async () => event);
    t.mock.method(Event, "findById", () => ({ session: async () => event }));
    t.mock.method(mongoose.connection, "transaction", async run => run(session));
    t.mock.method(ShipmentOperation, "find", () => ({ limit: () => ({ session: async () => [] }) }));
    t.mock.method(ShipmentOperation, "exists", () => ({ session: async () => null }));
    t.mock.method(ShipmentOperation.prototype, "save", async function (options) {
        assert.equal(options.session, session);
        assert.equal(this.bookingState, "BOOKED");
        assert.equal(this.awbCode, "AWB-NEW");
    });
    t.mock.method(Order, "findOne", filter => {
        assert.equal(filter.orderNumber, "ORDER-NEW");
        return { session: async () => order };
    });
    const res = await deliver(t, { data: {
        order_id: "provider-order", shipment_id: "provider-shipment", order_display_id: "ORDER-NEW",
        tracking_number: "AWB-NEW", carrier_name: "Courier", shipment_type: "forward", status: "ready_for_pickup",
    } });
    assert.equal(res.statusCode, 200);
    assert.equal(event.status, "processed");
    assert.equal(order.trackingState.canonicalStatus, "PROCESSING");
    const { buildCustomerTrackingView } = require("../src/services/orderTrackingService");
    assert.deepEqual(buildCustomerTrackingView(order).shipments, [{ carrier: "Courier", trackingNumber: "AWB-NEW" }]);
    const { adminOrderView } = require("../src/services/orderMonitoring");
    order.payment = { status: "captured", paymentType: "PARTIAL", codDue: 500 };
    order.toJSON = () => ({ orderNumber: order.orderNumber });
    const monitoring = adminOrderView(order);
    assert.equal(monitoring.adminOrderStatus, "SHIPPED");
    assert.equal(monitoring.adminPaymentStatus, "PARTIALLY_PAID");
    const { canCancelUnshippedOrder } = require("../src/services/velocityDispatch");
    assert.equal(canCancelUnshippedOrder(order, [], { allowSubmitted: true }), true);
});

test("a signed Velocity rejection before AWB assignment cancels the order", async t => {
    const Product = require("../src/models/Product");
    const { buildCustomerTrackingView } = require("../src/services/orderTrackingService");
    const session = {};
    const variant = { _id: "variant-1", stock: 4 };
    const event = { _id: "event", attempts: 1, status: "processing", save: async () => {} };
    const order = {
        _id: new mongoose.Types.ObjectId(), orderNumber: "ORDER-NEW", overallStatus: "CONFIRMED", inventoryReservationStatus: "confirmed",
        items: [{ itemOrderId: "item-1", productId: "product-1", variantId: variant._id,
            quantity: 1, itemStatus: "CONFIRMED", lineTotal: 330 }],
        fulfillments: [],
        payment: { paymentType: "COD", codDue: 330 },
        financialSummary: { originalOrderTotal: 330 },
        inventoryReservationStatus: "confirmed",
        velocityDispatch: { state: "SUBMITTED", providerOrderId: "provider-order" },
        setOverallStatus(status) { this.overallStatus = status; },
        save: async function (options) {
            assert.equal(options.session, session);
            const cancellationSchema = Order.schema.path("items").schema.path("cancellation").schema;
            assert.ok(cancellationSchema.path("carrierVoidStatus").enumValues.includes(this.items[0].cancellation.carrierVoidStatus));
        },
    };
    t.mock.method(Event, "findOne", async () => null);
    t.mock.method(Event, "create", async () => event);
    t.mock.method(Event, "findById", () => ({ session: async () => event }));
    t.mock.method(mongoose.connection, "transaction", async run => run(session));
    t.mock.method(ShipmentOperation, "find", () => ({ limit: () => ({ session: async () => [] }) }));
    t.mock.method(ShipmentOperation, "exists", () => ({ session: async () => null }));
    t.mock.method(Order, "findOne", filter => {
        if (filter["velocityDispatch.state"] === "CANCEL_REQUESTED") {
            return { session: async () => null };
        }
        assert.equal(filter.orderNumber, order.orderNumber);
        assert.equal(filter["velocityDispatch.providerOrderId"], "provider-order");
        return { session: async () => order };
    });
    t.mock.method(Product, "findById", () => ({ session: async () => ({
        variants: [variant],
        markModified() {},
        save: async options => assert.equal(options.session, session),
    }) }));
    const res = await deliver(t, { event: "status_change", data: {
        order_id: "provider-order", order_display_id: order.orderNumber,
        tracking_number: null, shipment_type: "forward", status: "rejected",
    } });
    assert.equal(res.statusCode, 200);
    assert.equal(event.status, "processed");
    assert.equal(event.orderId, order._id);
    assert.equal(order.overallStatus, "CANCELLED");
    assert.equal(buildCustomerTrackingView(order).status, "CANCELLED");
    assert.equal(order.payment.codDue, 0);
    assert.equal(order.financialSummary.originalOrderTotal, 330);
    assert.equal(variant.stock, 5);
});
