function trackingStatus(order) {
    const tracking = order.trackingState?.canonicalStatus;
    if (order.overallStatus === "CANCELLED") return "CANCELLED";
    if (tracking === "RETURN_TO_ORIGIN") return "RTO";
    if (order.overallStatus === "DELIVERED" || tracking === "DELIVERED") return "DELIVERED";
    if (tracking === "OUT_FOR_DELIVERY") return "OUT_FOR_DELIVERY";
    if (["SHIPPED", "DELIVERY_ISSUE"].includes(tracking)) return "SHIPPED";
    if (order.overallStatus === "SHIPPED" || order.fulfillments?.some(group =>
        group.shipments?.some(shipment => shipment.bookingState === "BOOKED"))) return "SHIPPED";
    return order.overallStatus === "CONFIRMED" ? "PROCESSING" : "PENDING";
}

function paymentStatus(order) {
    if (order.payment.status === "failed") return "FAILED";
    if (order.payment.status !== "captured" || order.payment.paymentType === "COD") return "PENDING";
    return order.payment.paymentType === "PARTIAL"
        && Number(order.payment.codDue || order.financialSummary?.codDue || 0) > 0
        ? "PARTIALLY_PAID" : "PREPAID";
}

function monitoringOrderStatusExpression() {
    return { $switch: { branches: [
        { case: { $eq: ["$overallStatus", "CANCELLED"] }, then: "CANCELLED" },
        { case: { $eq: ["$trackingState.canonicalStatus", "RETURN_TO_ORIGIN"] }, then: "RTO" },
        { case: { $or: [{ $eq: ["$overallStatus", "DELIVERED"] }, { $eq: ["$trackingState.canonicalStatus", "DELIVERED"] }] }, then: "DELIVERED" },
        { case: { $eq: ["$trackingState.canonicalStatus", "OUT_FOR_DELIVERY"] }, then: "OUT_FOR_DELIVERY" },
        { case: { $in: ["$trackingState.canonicalStatus", ["SHIPPED", "DELIVERY_ISSUE"]] }, then: "SHIPPED" },
        { case: { $or: [{ $eq: ["$overallStatus", "SHIPPED"] }, { $anyElementTrue: [{ $map: {
            input: { $ifNull: ["$fulfillments", []] }, as: "group",
            in: { $in: ["BOOKED", { $ifNull: ["$$group.shipments.bookingState", []] }] },
        } }] }] }, then: "SHIPPED" },
        { case: { $eq: ["$overallStatus", "CONFIRMED"] }, then: "PROCESSING" },
    ], default: "PENDING" } };
}

function monitoringPaymentStatusExpression() {
    return { $switch: { branches: [
        { case: { $eq: ["$payment.status", "failed"] }, then: "FAILED" },
        { case: { $or: [{ $ne: ["$payment.status", "captured"] }, { $eq: ["$payment.paymentType", "COD"] }] }, then: "PENDING" },
        { case: { $and: [{ $eq: ["$payment.paymentType", "PARTIAL"] }, { $gt: [{ $ifNull: ["$payment.codDue", "$financialSummary.codDue"] }, 0] }] }, then: "PARTIALLY_PAID" },
    ], default: "PREPAID" } };
}

function adminOrderView(order) {
    return { ...order.toJSON(), adminOrderStatus: trackingStatus(order), adminPaymentStatus: paymentStatus(order) };
}

module.exports = { trackingStatus, paymentStatus, monitoringOrderStatusExpression, monitoringPaymentStatusExpression, adminOrderView };
