const Order = require("../models/Order");
const logger = require("../config/logger");
const { submitVelocityDispatchOrder } = require("./shippingProviderService");
const { markOrdersChanged } = require("./dashboardUpdates");

function canCancelUnshippedOrder(order, operations = [], { allowSubmitted = false } = {}) {
    const dispatchState = order.velocityDispatch?.state;
    const carrierStatus = order.trackingState?.canonicalStatus;
    const items = order.items || [];
    const postPickupStatuses = ["SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED", "DELIVERY_ISSUE", "RETURN_TO_ORIGIN"];
    const hasPickedUpOperation = operations.some(op =>
        op.pickupStatus === "PICKED_UP"
        || postPickupStatuses.includes(op.trackingStatusCanonical));
    const hasPickedUpFulfillment = (order.fulfillments || []).some(fulfillment =>
        (fulfillment.shipments || []).some(shipment =>
            shipment.pickupStatus === "PICKED_UP" || ["DISPATCHED", "DELIVERED"].includes(shipment.status)));

    return ["PENDING", "CONFIRMED"].includes(order.overallStatus)
        && !postPickupStatuses.includes(carrierStatus)
        && ["reserved", "confirmed"].includes(order.inventoryReservationStatus)
        && (!dispatchState || ["PENDING", "VOIDED", "NEEDS_REVIEW"].includes(dispatchState)
            || (allowSubmitted && ["SUBMITTED", "CANCEL_REQUESTED"].includes(dispatchState) && Boolean(order.velocityDispatch?.providerOrderId)))
        && items.some(item => ["PENDING", "CONFIRMED"].includes(item.itemStatus))
        && items.every(item => ["PENDING", "CONFIRMED", "CANCELLED"].includes(item.itemStatus))
        && !hasPickedUpOperation
        && !hasPickedUpFulfillment;
}

async function dispatchOrder(orderId) {
    // Dispatch only the order that was just confirmed. A broad pending-order
    // sweep can unexpectedly submit unrelated orders from previous outages.
    if (!orderId) return;
    const startedAt = new Date();
    const order = await Order.findOneAndUpdate({
        ...(orderId ? { _id: orderId } : {}),
        overallStatus: "CONFIRMED",
        inventoryReservationStatus: "confirmed",
        $or: [
            { "payment.paymentType": "COD" },
            { "payment.status": "captured", "payment.providerRefundObservedPaise": { $in: [0, null] } },
        ],
        "velocityDispatch.state": "PENDING",
    }, {
        $set: { "velocityDispatch.state": "SENDING", "velocityDispatch.startedAt": startedAt },
        $inc: { version: 1 },
    }, { new: true, sort: { createdAt: 1 } }).lean();
    if (!order) return;

    let result;
    try {
        const { autoAssigned, ...ids } = await submitVelocityDispatchOrder(order);
        result = autoAssigned
            ? { ...ids, state: "NEEDS_REVIEW", errorCode: "VELOCITY_AUTO_ASSIGNED" }
            : { ...ids, state: "SUBMITTED" };
    } catch (error) {
        // Do not repeat a create with an ambiguous outcome. A matching webhook can resolve it.
        result = { state: "NEEDS_REVIEW", errorCode: error.code || "VELOCITY_ORDER_UNCONFIRMED" };
    }
    await Order.updateOne({ _id: order._id, "velocityDispatch.state": "SENDING", "velocityDispatch.startedAt": startedAt }, {
        $set: { velocityDispatch: { ...result, startedAt } },
        $inc: { version: 1 },
    });
    if (result.errorCode) logger.warn("orders.velocity_dispatch_needs_review", { orderNumber: order.orderNumber, code: result.errorCode });
    void markOrdersChanged();
}

function queueVelocityDispatch(orderId) {
    if (!orderId) return Promise.resolve();
    return dispatchOrder(orderId).catch(error => {
        logger.error("orders.velocity_dispatch_failed", { errorName: error.name });
    });
}

module.exports = { queueVelocityDispatch, canCancelUnshippedOrder };
