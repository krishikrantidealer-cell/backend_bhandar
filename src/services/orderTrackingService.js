const CANONICAL_TRACKING_META = Object.freeze({
    ORDER_PLACED: { label: "Order Placed", message: "Order received" },
    CONFIRMED: { label: "Confirmed", message: "Order accepted" },
    PROCESSING: { label: "Processing", message: "Being prepared" },
    SHIPPED: { label: "Shipped", message: "Handed to carrier / in transit" },
    OUT_FOR_DELIVERY: { label: "Out for Delivery", message: "Out for delivery" },
    DELIVERED: { label: "Delivered", message: "Delivered" },
    DELIVERY_ISSUE: { label: "Delivery Issue", message: "Carrier could not deliver yet" },
    RETURN_TO_ORIGIN: { label: "Return to Origin", message: "Being returned to warehouse" },
    CANCELLED: { label: "Cancelled", message: "Cancelled" },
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
    PENDING: "PROCESSING",
    PROCESSING: "PROCESSING",
    AWB_ASSIGNED: "PROCESSING",
    LABEL_GENERATED: "PROCESSING",
    // Velocity allows cancellation after AWB assignment / pickup scheduling until the parcel is actually picked up.
    PICKUP_SCHEDULED: "PROCESSING",
    NOT_PICKED: "PROCESSING",
    READY_FOR_PICKUP: "PROCESSING",
    READY_TO_SHIP: "PROCESSING",
    MANIFESTED: "PROCESSING",
    PICKED_UP: "SHIPPED",
    IN_TRANSIT: "SHIPPED",
    SHIPPED: "SHIPPED",
    REACHED_HUB: "SHIPPED",
    OUT_FOR_DELIVERY: "OUT_FOR_DELIVERY",
    DELIVERED: "DELIVERED",
    DELIVERED_TO_RECEIVER: "DELIVERED",
    NDR: "DELIVERY_ISSUE",
    NDR_RAISED: "DELIVERY_ISSUE",
    NEED_ATTENTION: "DELIVERY_ISSUE",
    REATTEMPT_DELIVERY: "DELIVERY_ISSUE",
    LOST: "DELIVERY_ISSUE",
    EXTERNALLY_FULFILLED: "SHIPPED",
    UNDELIVERED: "DELIVERY_ISSUE",
    DELIVERY_FAILED: "DELIVERY_ISSUE",
    DELIVERY_ATTEMPT_FAILED: "DELIVERY_ISSUE",
    EXCEPTION: "DELIVERY_ISSUE",
    DELAYED: "DELIVERY_ISSUE",
    RTO: "RETURN_TO_ORIGIN",
    RTO_INITIATED: "RETURN_TO_ORIGIN",
    RTO_IN_TRANSIT: "RETURN_TO_ORIGIN",
    RTO_OUT_FOR_DELIVERY: "RETURN_TO_ORIGIN",
    RTO_DELIVERED: "RETURN_TO_ORIGIN",
    RTO_CANCELLED: "RETURN_TO_ORIGIN",
    RTO_NEED_ATTENTION: "RETURN_TO_ORIGIN",
    RTO_LOST: "RETURN_TO_ORIGIN",
    DAMAGED: "DELIVERY_ISSUE",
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
        // A carrier status can label its shipment cancelled; only the order-cancel path cancels the order itself.
        return true;
    }
    if (nextStatus === "RETURN_TO_ORIGIN") {
        return ["PROCESSING", "SHIPPED", "OUT_FOR_DELIVERY", "DELIVERY_ISSUE"].includes(currentStatus);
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

function customerStatus(canonicalStatus) {
    if (canonicalStatus === "ORDER_PLACED") return "PENDING";
    if (canonicalStatus === "CONFIRMED" || canonicalStatus === "PROCESSING") return "PROCESSING";
    if (canonicalStatus === "DELIVERY_ISSUE") return "SHIPPED";
    if (canonicalStatus === "RETURN_TO_ORIGIN") return "RTO";
    return canonicalStatus;
}

const CUSTOMER_STATUS_META = Object.freeze({
    PENDING: { label: "Pending", message: "Order received" },
    PROCESSING: { label: "Processing", message: "Being prepared" },
    SHIPPED: { label: "Shipped", message: "Handed to the carrier" },
    OUT_FOR_DELIVERY: { label: "Out for delivery", message: "Out for delivery" },
    DELIVERED: { label: "Delivered", message: "Delivered" },
    CANCELLED: { label: "Cancelled", message: "Order cancelled" },
    RTO: { label: "Returning to seller", message: "The shipment is returning to the seller" },
});

function buildCustomerTrackingView(order) {
    const orderStatus = deriveCanonicalStatusFromOrder(order);
    const visibleOrderStatus = customerStatus(orderStatus);
    const shipments = (order.fulfillments || []).flatMap(fulfillment => fulfillment.shipments || []);
    const cancelledShipment = shipments.find(shipment => shipment.bookingState === "CANCELLED");
    const showShipmentCancellation = cancelledShipment
        && !["DELIVERED", "CANCELLED"].includes(orderStatus)
        && !shipments.some(shipment => shipment.bookingState === "BOOKED");
    const status = showShipmentCancellation ? "PROCESSING" : visibleOrderStatus;
    const meta = showShipmentCancellation
        ? { label: "Shipment cancelled", message: "The courier shipment was cancelled. Your order is still active." }
        : CUSTOMER_STATUS_META[status] || CUSTOMER_STATUS_META.PENDING;
    const storedTimeline = Array.isArray(order?.trackingState?.timeline) && order.trackingState.timeline.length > 0
        ? order.trackingState.timeline
        : [{
            status: orderStatus,
            ...CANONICAL_TRACKING_META[orderStatus],
            occurredAt: order?.trackingState?.lastEventAt || order?.placedAt || order?.createdAt || new Date(),
        }];

    const reverse = order.velocityReverseTracking;
    const reverseKind = reverse?.kind === "exchange" ? "Exchange" : "Return";
    const reverseStatusNorm = String(reverse?.status || "").trim().toLowerCase();
    const reverseLabel = reverse && (/delivered$/i.test(reverseStatusNorm) ? `${reverseKind} received`
        : /qc_failed$/i.test(reverseStatusNorm) ? `${reverseKind} QC failed`
            : /cancelled$|rejected$/i.test(reverseStatusNorm) ? `${reverseKind} cancelled`
                : /lost$/i.test(reverseStatusNorm) ? `${reverseKind} lost`
                    : /in_transit$/i.test(reverseStatusNorm) ? `${reverseKind} in transit`
                        : /pickup_scheduled$/i.test(reverseStatusNorm) ? `${reverseKind} pickup scheduled`
                            : `${reverseKind} in progress`);

    return {
        orderId: String(order._id),
        orderNumber: order.orderNumber,
        status,
        label: meta.label,
        message: meta.message,
        shipmentCancelled: Boolean(showShipmentCancellation),
        ...(order.customerCancellationRequest?.status && order.customerCancellationRequest.status !== "NONE"
            ? {
                cancellationRequest: {
                    status: order.customerCancellationRequest.status,
                    reason: order.customerCancellationRequest.reason || null,
                    requestedAt: order.customerCancellationRequest.requestedAt || null,
                    resolvedAt: order.customerCancellationRequest.resolvedAt || null,
                    resolutionNote: order.customerCancellationRequest.resolutionNote || null,
                },
            }
            : {}),
        ...(order.customerReturnRequest?.status && order.customerReturnRequest.status !== "NONE"
            ? {
                returnRequest: {
                    status: order.customerReturnRequest.status,
                    reason: order.customerReturnRequest.reason || null,
                    requestedAt: order.customerReturnRequest.requestedAt || null,
                    resolvedAt: order.customerReturnRequest.resolvedAt || null,
                    resolutionNote: order.customerReturnRequest.resolutionNote || null,
                    reverseAwb: order.customerReturnRequest.reverseAwb || null,
                },
            }
            : {}),
        ...(reverseLabel ? { reverseLabel } : {}),
        placedAt: order.placedAt || order.createdAt || null,
        updatedAt: (showShipmentCancellation && cancelledShipment.lastTrackingUpdateAt)
            || order?.trackingState?.lastEventAt || order.updatedAt || order.placedAt || null,
        shipments: (order.fulfillments || []).flatMap(fulfillment =>
            (fulfillment.shipments || [])
                .filter(shipment => shipment.bookingState === "BOOKED" && shipment.awbCode)
                .map(shipment => ({ carrier: shipment.carrier, trackingNumber: shipment.awbCode }))
        ),
        timeline: [...storedTimeline, ...(showShipmentCancellation ? [{
            status: "PROCESSING",
            label: "Shipment cancelled",
            message: "Your order is still active.",
            occurredAt: cancelledShipment.lastTrackingUpdateAt || order.updatedAt,
        }] : [])].map(entry => {
            if (entry.label === "Shipment cancelled") return entry;
            const simpleStatus = customerStatus(entry.status);
            const simpleMeta = CUSTOMER_STATUS_META[simpleStatus] || CUSTOMER_STATUS_META.PENDING;
            return {
                status: simpleStatus,
                label: simpleMeta.label,
                message: simpleMeta.message,
                occurredAt: entry.occurredAt,
            };
        }),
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
