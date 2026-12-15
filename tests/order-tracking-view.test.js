const assert = require("node:assert/strict");
const test = require("node:test");
const { buildCustomerTrackingView } = require("../src/services/orderTrackingService");

test("customer tracking simplifies a confirmed order to Processing", () => {
    const result = buildCustomerTrackingView({
        _id: "order",
        overallStatus: "CONFIRMED",
        trackingState: { canonicalStatus: "ORDER_PLACED" },
    });
    assert.equal(result.status, "PROCESSING");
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

test("a cancelled carrier shipment shows a simple shipment notice without cancelling the order", () => {
    const order = {
        _id: "order",
        overallStatus: "CONFIRMED",
        trackingState: { canonicalStatus: "PROCESSING" },
        fulfillments: [{ shipments: [{ bookingState: "CANCELLED", awbCode: "123" }] }],
    };
    const result = buildCustomerTrackingView(order);
    assert.equal(result.status, "PROCESSING");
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

test("customer tracking maps carrier exceptions and RTO to the simple order statuses", () => {
    const issue = buildCustomerTrackingView({
        _id: "issue", overallStatus: "SHIPPED",
        trackingState: { canonicalStatus: "DELIVERY_ISSUE", timeline: [{ status: "DELIVERY_ISSUE" }] },
    });
    assert.equal(issue.status, "SHIPPED");
    assert.equal(issue.label, "Shipped");
    assert.equal(issue.timeline[0].status, "SHIPPED");

    const rto = buildCustomerTrackingView({
        _id: "rto", overallStatus: "SHIPPED",
        trackingState: { canonicalStatus: "RETURN_TO_ORIGIN", timeline: [{ status: "RETURN_TO_ORIGIN" }] },
    });
    assert.equal(rto.status, "RTO");
    assert.equal(rto.label, "Returning to seller");
    assert.equal(rto.timeline[0].status, "RTO");
});
