const CANONICAL_TRACKING_META = Object.freeze({
    ORDER_PLACED: { label: "Order Placed", message: "Order received" },
    CONFIRMED: { label: "Confirmed", message: "Order accepted" },
    PROCESSING: { label: "Processing", message: "Being prepared" },
    SHIPPED: { label: "Shipped", message: "Handed to carrier / in transit" },
    OUT_FOR_DELIVERY: { label: "Out for Delivery", message: "Out for delivery" },
    DELIVERED: { label: "Delivered", message: "Delivered" },
    DELIVERY_ISSUE: { label: "Delivery Issue", message: "Carrier could not deliver yet" },
    RETURN_TO_ORIGIN: { label: "Return to Origin", message: "Being returned to warehouse" },
    CANCELLED: { label: "Cancelled", message: "Cancelled by support" },
});

const CANONICAL_STATUSES = Object.keys(CANONICAL_TRACKING_META);

const FORWARD_RANK = Object.freeze({
    ORDER_PLACED: 1,
    CONFIRMED: 2,
    PROCESSING: 3,
    SHIPPED: 4,
    OUT_FOR_DELIVERY: 5,
    DELIVERED: 6,
});

const TERMINAL_STATUSES = new Set(["DELIVERED", "RETURN_TO_ORIGIN", "CANCELLED"]);

const SHIPROCKET_STATUS_MAP = Object.freeze({
    NEW: "PROCESSING",
    "AWB ASSIGNED": "PROCESSING",
    "LABEL GENERATED": "PROCESSING",
    "PICKUP SCHEDULED": "PROCESSING",
    "PICKUP QUEUED": "PROCESSING",
    "MANIFEST GENERATED": "PROCESSING",
    "PICKUP EXCEPTION": "PROCESSING",
    "PICKED UP": "SHIPPED",
    SHIPPED: "SHIPPED",
    "IN TRANSIT": "SHIPPED",
    "REACHED AT DESTINATION HUB": "SHIPPED",
    MISROUTED: "SHIPPED",
    "OUT FOR DELIVERY": "OUT_FOR_DELIVERY",
    DELIVERED: "DELIVERED",
    UNDELIVERED: "DELIVERY_ISSUE",
    NDR: "DELIVERY_ISSUE",
    "DELIVERY ATTEMPTED": "DELIVERY_ISSUE",
    DELAYED: "DELIVERY_ISSUE",
    LOST: "DELIVERY_ISSUE",
    DAMAGED: "DELIVERY_ISSUE",
    "RTO INITIATED": "RETURN_TO_ORIGIN",
    "RTO IN TRANSIT": "RETURN_TO_ORIGIN",
    "RTO DELIVERED": "RETURN_TO_ORIGIN",
    "RTO ACKNOWLEDGED": "RETURN_TO_ORIGIN",
    RTO_NDR: "RETURN_TO_ORIGIN",
});

const VELOCITY_STATUS_MAP = Object.freeze({
    NEW: "PROCESSING",
    CREATED: "PROCESSING",
    AWB_ASSIGNED: "PROCESSING",
    LABEL_GENERATED: "PROCESSING",
    PICKUP_SCHEDULED: "PROCESSING",
    READY_FOR_PICKUP: "PROCESSING",
    MANIFESTED: "PROCESSING",
    PICKED_UP: "SHIPPED",
    IN_TRANSIT: "SHIPPED",
    SHIPPED: "SHIPPED",
    REACHED_HUB: "SHIPPED",
    OUT_FOR_DELIVERY: "OUT_FOR_DELIVERY",
    DELIVERED: "DELIVERED",
    DELIVERED_TO_RECEIVER: "DELIVERED",
    NDR: "DELIVERY_ISSUE",
    UNDELIVERED: "DELIVERY_ISSUE",
    DELIVERY_FAILED: "DELIVERY_ISSUE",
    DELIVERY_ATTEMPT_FAILED: "DELIVERY_ISSUE",
    EXCEPTION: "DELIVERY_ISSUE",
    DELAYED: "DELIVERY_ISSUE",
    RTO: "RETURN_TO_ORIGIN",
    RTO_INITIATED: "RETURN_TO_ORIGIN",
    RTO_IN_TRANSIT: "RETURN_TO_ORIGIN",
    RTO_DELIVERED: "RETURN_TO_ORIGIN",
});

function normalizeRawStatus(raw) {
    return String(raw || "").trim().toUpperCase().replace(/\s+/g, " ");
}

function mapProviderStatusToCanonical(provider, rawStatus, rawSubStatus = "") {
    const p = String(provider || "").trim().toUpperCase();
    const norm = normalizeRawStatus(rawStatus);
    const subNorm = normalizeRawStatus(rawSubStatus).replace(/\s+/g, "_");
    if (p === "SHIPROCKET") {
        return SHIPROCKET_STATUS_MAP[norm] || null;
    }
    if (p === "VELOCITY") {
        const key = norm.replace(/\s+/g, "_");
        return VELOCITY_STATUS_MAP[key] || VELOCITY_STATUS_MAP[subNorm] || null;
    }
    return null;
}

function canTransitionCanonical(currentStatus, nextStatus) {
    if (!CANONICAL_TRACKING_META[nextStatus]) return false;
    if (!currentStatus) return true;
    if (currentStatus === nextStatus) return false;
    if (TERMINAL_STATUSES.has(currentStatus)) return false;

    if (nextStatus === "CANCELLED") {
        // Cancellation is controlled by Admin offline case workflow, never by carrier webhook alone.
        return true;
    }
    if (nextStatus === "RETURN_TO_ORIGIN") {
        return ["SHIPPED", "OUT_FOR_DELIVERY", "DELIVERY_ISSUE"].includes(currentStatus);
    }
    if (nextStatus === "DELIVERY_ISSUE") {
        return ["SHIPPED", "OUT_FOR_DELIVERY"].includes(currentStatus);
    }
    if (currentStatus === "DELIVERY_ISSUE") {
        return ["SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED", "RETURN_TO_ORIGIN"].includes(nextStatus);
    }
    const currRank = FORWARD_RANK[currentStatus] || 0;
    const nextRank = FORWARD_RANK[nextStatus] || 0;
    return nextRank > currRank;
}

function applyCanonicalTrackingUpdate(order, nextStatus, { occurredAt = new Date(), rawStatus = null, markReviewRequired = false } = {}) {
    const ts = occurredAt instanceof Date && !Number.isNaN(occurredAt.getTime()) ? occurredAt : new Date();
    const currentState = order.trackingState || {};
    const existingTimeline = Array.isArray(currentState.timeline) ? [...currentState.timeline] : [];
    const currentStatus = currentState.canonicalStatus || deriveCanonicalStatusFromOrder(order);

    let applied = false;
    let finalStatus = currentStatus;
    if (nextStatus && canTransitionCanonical(currentStatus, nextStatus)) {
        finalStatus = nextStatus;
        applied = true;
        const meta = CANONICAL_TRACKING_META[nextStatus];
        existingTimeline.push({
            status: nextStatus,
            label: meta.label,
            message: meta.message,
            occurredAt: ts,
        });
    } else if (existingTimeline.length === 0 && currentStatus && CANONICAL_TRACKING_META[currentStatus]) {
        const meta = CANONICAL_TRACKING_META[currentStatus];
        existingTimeline.push({
            status: currentStatus,
            label: meta.label,
            message: meta.message,
            occurredAt: order.placedAt || ts,
        });
    }

    const meta = CANONICAL_TRACKING_META[finalStatus] || CANONICAL_TRACKING_META.ORDER_PLACED;
    order.trackingState = {
        canonicalStatus: finalStatus,
        label: meta.label,
        message: meta.message,
        lastEventAt: applied ? ts : (currentState.lastEventAt || order.updatedAt || order.placedAt || ts),
        lastRawStatus: rawStatus !== null ? String(rawStatus).slice(0, 128) : (currentState.lastRawStatus || null),
        reviewRequired: markReviewRequired ? true : Boolean(currentState.reviewRequired && !applied),
        timeline: existingTimeline,
    };
    return { applied, canonicalStatus: finalStatus };
}

function deriveCanonicalStatusFromOrder(order) {
    const overall = String(order?.overallStatus || "").toUpperCase();
    if (overall === "CANCELLED") return "CANCELLED";
    if (overall === "DELIVERED") return "DELIVERED";
    const storedStatus = order?.trackingState?.canonicalStatus;
    if (CANONICAL_TRACKING_META[storedStatus] && storedStatus !== "ORDER_PLACED") return storedStatus;
    if (overall === "REFUNDED") {
        const hadDelivery = (order?.items || []).some(item => ["DELIVERED", "RETURNED", "RETURN_REQUESTED", "REFUNDED"].includes(item.itemStatus)
            && (order?.fulfillments || []).some(f => f.status === "DELIVERED" && (f.itemOrderIds || []).includes(item.itemOrderId)));
        return hadDelivery ? "DELIVERED" : "CANCELLED";
    }
    if (overall === "SHIPPED") {
        const shipments = (order?.fulfillments || []).flatMap(f => f.shipments || []);
        if (shipments.some(s => s.lastRawStatus && mapProviderStatusToCanonical(s.provider, s.lastRawStatus) === "RETURN_TO_ORIGIN")) {
            return "RETURN_TO_ORIGIN";
        }
        if (shipments.some(s => s.lastRawStatus && mapProviderStatusToCanonical(s.provider, s.lastRawStatus) === "OUT_FOR_DELIVERY")) {
            return "OUT_FOR_DELIVERY";
        }
        return "SHIPPED";
    }
    if (overall === "CONFIRMED") {
        const hasBooked = (order?.fulfillments || []).some(f => (f.shipments || []).some(s => s.bookingState === "BOOKED"));
        return hasBooked ? "PROCESSING" : "CONFIRMED";
    }
    return "ORDER_PLACED";
}

function buildCustomerTrackingView(order) {
    const orderStatus = deriveCanonicalStatusFromOrder(order);
    const shipments = (order.fulfillments || []).flatMap(fulfillment => fulfillment.shipments || []);
    const cancelledShipment = shipments.find(shipment => shipment.bookingState === "CANCELLED");
    const showShipmentCancellation = cancelledShipment
        && !["DELIVERED", "CANCELLED"].includes(orderStatus)
        && !shipments.some(shipment => shipment.bookingState === "BOOKED");
    const status = showShipmentCancellation ? "DELIVERY_ISSUE" : orderStatus;
    const meta = showShipmentCancellation
        ? { label: "Shipment cancelled", message: "The courier shipment was cancelled. Your order is still active." }
        : CANONICAL_TRACKING_META[status] || CANONICAL_TRACKING_META.ORDER_PLACED;
    const storedTimeline = Array.isArray(order?.trackingState?.timeline) && order.trackingState.timeline.length > 0
        ? order.trackingState.timeline
        : [{
            status: orderStatus,
            ...CANONICAL_TRACKING_META[orderStatus],
            occurredAt: order?.trackingState?.lastEventAt || order?.placedAt || order?.createdAt || new Date(),
        }];

    return {
        orderId: String(order._id),
        orderNumber: order.orderNumber,
        status,
        label: meta.label,
        message: meta.message,
        shipmentCancelled: Boolean(showShipmentCancellation),
        placedAt: order.placedAt || order.createdAt || null,
        updatedAt: (showShipmentCancellation && cancelledShipment.lastTrackingUpdateAt)
            || order?.trackingState?.lastEventAt || order.updatedAt || order.placedAt || null,
        shipments: (order.fulfillments || []).flatMap(fulfillment =>
            (fulfillment.shipments || [])
                .filter(shipment => shipment.bookingState === "BOOKED" && shipment.awbCode)
                .map(shipment => ({ carrier: shipment.carrier, trackingNumber: shipment.awbCode }))
        ),
        timeline: [...storedTimeline, ...(showShipmentCancellation ? [{
            status,
            ...meta,
            occurredAt: cancelledShipment.lastTrackingUpdateAt || order.updatedAt,
        }] : [])].map(entry => ({
            status: entry.status,
            label: entry.label || CANONICAL_TRACKING_META[entry.status]?.label || entry.status,
            message: entry.message || CANONICAL_TRACKING_META[entry.status]?.message || "",
            occurredAt: entry.occurredAt,
        })),
    };
}

module.exports = {
    CANONICAL_STATUSES,
    CANONICAL_TRACKING_META,
    mapProviderStatusToCanonical,
    canTransitionCanonical,
    applyCanonicalTrackingUpdate,
    deriveCanonicalStatusFromOrder,
    buildCustomerTrackingView,
};
