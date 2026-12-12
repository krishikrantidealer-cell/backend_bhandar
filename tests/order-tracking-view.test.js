const assert = require("node:assert/strict");
const test = require("node:test");
const { buildCustomerTrackingView } = require("../src/services/orderTrackingService");

test("a confirmed order is visible while its initial tracking state is still order placed", () => {
    const result = buildCustomerTrackingView({
        _id: "order",
        overallStatus: "CONFIRMED",
        trackingState: { canonicalStatus: "ORDER_PLACED" },
    });
    assert.equal(result.status, "CONFIRMED");
});

test("customer tracking exposes only the carrier and AWB of a booked shipment", () => {
    const result = buildCustomerTrackingView({
        _id: "order",
        overallStatus: "CONFIRMED",
        trackingState: { canonicalStatus: "ORDER_PLACED" },
        fulfillments: [{
            shipments: [
                { bookingState: "BOOKED", carrier: "Courier", awbCode: "123", providerShipmentId: "internal" },
                { bookingState: "UNCERTAIN", carrier: "Courier", awbCode: "456" },
            ],
        }],
    });
    assert.equal(result.status, "PROCESSING");
    assert.deepEqual(result.shipments, [{ carrier: "Courier", trackingNumber: "123" }]);
});

test("a cancelled carrier shipment shows a delivery issue without cancelling the order", () => {
    const order = {
        _id: "order",
        overallStatus: "CONFIRMED",
        trackingState: { canonicalStatus: "PROCESSING" },
        fulfillments: [{ shipments: [{ bookingState: "CANCELLED", awbCode: "123" }] }],
    };
    const result = buildCustomerTrackingView(order);
    assert.equal(result.status, "DELIVERY_ISSUE");
    assert.equal(result.label, "Shipment cancelled");
    assert.equal(result.shipmentCancelled, true);
    assert.deepEqual(result.shipments, []);
    assert.equal(result.timeline.at(-1).label, "Shipment cancelled");
    assert.equal(order.overallStatus, "CONFIRMED");
    order.fulfillments[0].shipments.push({ bookingState: "BOOKED", awbCode: "456" });
    assert.equal(buildCustomerTrackingView(order).shipmentCancelled, false);
    order.overallStatus = "CANCELLED";
    assert.equal(buildCustomerTrackingView(order).status, "CANCELLED");
});
