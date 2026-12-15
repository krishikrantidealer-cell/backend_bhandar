const crypto = require("node:crypto");
const mongoose = require("mongoose");
const Order = require("../models/Order");
const ShipmentOperation = require("../models/ShipmentOperation");
const ShipmentWebhookEvent = require("../models/ShipmentWebhookEvent");
const logger = require("../config/logger");
const { canCancelUnshippedOrder } = require("../services/velocityDispatch");
const { finalizeVelocityPendingCancellation } = require("./orderController");
const { markOrdersChanged, markDashboardChanged, markProductsChanged } = require("../services/dashboardUpdates");
const { getShippingOperationsConfig } = require("../config/runtimeConfig");
const {
    MAX_VELOCITY_CHARGE_AWBS,
    getVelocityShipmentCharges,
    verifyVelocityOrderVoided,
    cancelVelocityAwbsDirect,
} = require("../services/shippingProviderService");
const {
    mapProviderStatusToCanonical,
    applyCanonicalTrackingUpdate,
    buildCustomerTrackingView,
} = require("../services/orderTrackingService");

const WEBHOOK_LEASE_MS = 5 * 60 * 1000;

function shipError(message, status = 400, code = "SHIPMENT_ERROR") {
    return Object.assign(new Error(message), { status, statusCode: status, code });
}

function orderLookup(id) {
    return mongoose.Types.ObjectId.isValid(id) ? { _id: id } : { orderNumber: id };
}

function plain(doc) {
    return doc?.toObject ? doc.toObject() : { ...doc };
}

function constantTimeEqual(a, b) {
    if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function upsertOrderShipmentSnapshot(order, op) {
    const now = new Date();
    const ids = op.itemOrderIds;
    let fulfillment = (order.fulfillments || []).find(f =>
        f.itemOrderIds.length === ids.length && ids.every(id => f.itemOrderIds.includes(id))
    );
    const shipmentEntry = {
        shipmentId: op.operationId,
        shipmentOperationId: op.operationId,
        provider: op.provider,
        providerOrderId: op.providerOrderId,
        providerShipmentId: op.providerShipmentId,
        awbCode: op.awbCode,
        bookingReference: op.providerShipmentId || op.providerOrderId || op.operationId,
        itemOrderIds: ids,
        status: op.bookingState === "CANCELLED" ? "CANCELLED" : op.trackingStatusCanonical === "DELIVERED"
            ? "DELIVERED"
            : ["SHIPPED", "OUT_FOR_DELIVERY", "DELIVERY_ISSUE", "RETURN_TO_ORIGIN"].includes(op.trackingStatusCanonical)
                ? "DISPATCHED"
                : "PENDING",
        carrier: op.carrier || op.provider,
        trackingNumber: op.awbCode || op.providerShipmentId || null,
        labelReference: op.labelUrl || null,
        labelCreatedAt: op.labelStatus === "GENERATED" ? now : null,
        bookingState: op.bookingState,
        labelStatus: op.labelStatus,
        pickupStatus: op.pickupStatus,
        lastRawStatus: op.lastRawStatus,
        lastError: op.lastErrorMessage,
        lastTrackingUpdateAt: now,
    };

    if (!fulfillment) {
        fulfillment = {
            fulfillmentId: op.fulfillmentId || crypto.randomUUID(),
            itemOrderIds: ids,
            status: "CONFIRMED",
            acceptedAt: now,
            dispatchedAt: null,
            deliveredAt: null,
            shipments: [shipmentEntry],
        };
        order.fulfillments = [...(order.fulfillments || []), fulfillment];
        op.fulfillmentId = fulfillment.fulfillmentId;
    } else {
        const currentFulfillment = plain(fulfillment);
        const existingShipments = currentFulfillment.shipments || [];
        const hasEntry = existingShipments.some(s => s.shipmentOperationId === op.operationId || s.shipmentId === op.operationId);
        const nextShipments = hasEntry
            ? existingShipments.map(s => (s.shipmentOperationId === op.operationId || s.shipmentId === op.operationId) ? { ...plain(s), ...shipmentEntry } : s)
            : [...existingShipments, shipmentEntry];
        order.fulfillments = order.fulfillments.map(f =>
            f.fulfillmentId === currentFulfillment.fulfillmentId ? { ...currentFulfillment, shipments: nextShipments } : f
        );
        op.fulfillmentId = currentFulfillment.fulfillmentId;
    }

    order.items = order.items.map(item => {
        if (!ids.includes(item.itemOrderId)) return item;
        if (item.itemStatus === "PENDING") {
            return { ...plain(item), itemStatus: "CONFIRMED" };
        }
        return item;
    });
}

// GET /api/orders/:id/tracking (Customer owner or Admin)
const getOrderTracking = async (req, res, next) => {
    try {
        res.set("Cache-Control", "private, no-store");
        const order = await Order.findOne(orderLookup(req.params.id)).lean();
        if (!order) {
            return res.status(404).json({ success: false, message: "Order not found" });
        }
        const isAdmin = req.user?.role === "admin";
        if (!isAdmin) {
            const Customer = require("../models/Customer");
            const customer = req.user?.role === "customer" ? await Customer.findByAnyId(req.user.id) : null;
            const idSet = new Set(Customer.idValues(customer?._id).map(String));
            if (!customer || !idSet.has(String(order.customerId))) {
                return res.status(403).json({ success: false, message: "Forbidden: Access to this order is denied" });
            }
        }
        return res.json({ success: true, data: buildCustomerTrackingView(order) });
    } catch (error) {
        return next(error);
    }
};

// GET /api/orders/:id/shipments (Admin only)
const getOrderShipments = async (req, res, next) => {
    try {
        let order = await Order.findOne(orderLookup(req.params.id)).lean();
        if (!order) {
            return res.status(404).json({ success: false, message: "Order not found" });
        }
        if (order.velocityDispatch?.state === "CANCEL_REQUESTED") {
            try {
                if (await verifyVelocityOrderVoided(order.orderNumber)) {
                    await mongoose.connection.transaction(async session => {
                        const current = await Order.findById(order._id).session(session);
                        if (current?.velocityDispatch?.state === "CANCEL_REQUESTED") {
                            await finalizeVelocityPendingCancellation(current, session);
                        }
                    });
                    order = await Order.findById(order._id).lean();
                    void markOrdersChanged();
                    void markProductsChanged();
                    void markDashboardChanged();
                } else {
                    const pendingOps = await ShipmentOperation.find({
                        orderId: order._id,
                        provider: "VELOCITY",
                        bookingState: { $ne: "CANCELLED" },
                        pickupStatus: { $ne: "PICKED_UP" },
                        awbCode: { $type: "string", $gt: "" },
                    }).select("awbCode").lean();
                    const retryAwbs = [...new Set([
                        ...(order.velocityDispatch.cancelRequestedAwbs || []),
                        ...pendingOps.map(op => op.awbCode),
                    ].filter(Boolean))];
                    if (retryAwbs.length) {
                        await cancelVelocityAwbsDirect(retryAwbs).catch(() => {});
                    }
                }
            } catch (error) {
                logger.warn("orders.velocity_cancellation_reconcile_deferred", { orderNumber: order.orderNumber, errorName: error?.name });
            }
        }
        const operations = await ShipmentOperation.find({ orderId: order._id }).sort({ createdAt: -1 }).lean();
        return res.json({
            success: true,
            data: {
                orderId: String(order._id),
                orderNumber: order.orderNumber,
                overallStatus: order.overallStatus,
                trackingState: order.trackingState || null,
                customerTracking: buildCustomerTrackingView(order),
                fulfillments: order.fulfillments || [],
                operations,
                canCancelOrder: canCancelUnshippedOrder(order, operations, { allowSubmitted: true }),
                velocityDispatchStatus: order.velocityDispatch?.state ?? null,
                reverseTracking: order.velocityReverseTracking ?? null,
            },
        });
    } catch (error) {
        return next(error);
    }
};

const getOrderShipmentCharges = async (req, res, next) => {
    try {
        const order = await Order.findOne(orderLookup(req.params.id)).select("_id").lean();
        if (!order) throw shipError("Order not found", 404, "ORDER_NOT_FOUND");
        const operations = await ShipmentOperation.find({
            orderId: order._id,
            provider: "VELOCITY",
            awbCode: { $type: "string", $gt: "" },
        }).select("awbCode -_id").limit(MAX_VELOCITY_CHARGE_AWBS + 1).lean();
        if (operations.length > MAX_VELOCITY_CHARGE_AWBS) {
            throw shipError("This order has too many shipments for one charge lookup", 422, "SHIPMENT_CHARGE_LIMIT");
        }
        const shipments = await getVelocityShipmentCharges(operations.map(op => op.awbCode));
        return res.json({ success: true, data: { shipments } });
    } catch (error) {
        return next(error);
    }
};

function applyShipmentTrackingMilestone(order, op, mappedStatus, rawStatus, occurredAt, actorType, actorId, note) {
    if (op.provider === "VELOCITY" && (op.bookingState === "CANCELLED" || /^cancell?ed$/i.test(String(rawStatus || "").trim()))) {
        if (op.bookingState !== "CANCELLED" && op.pickupStatus === "PICKED_UP") {
            return { applied: false, canonicalStatus: op.trackingStatusCanonical, unknown: false };
        }
        op.cancellationRequestedAt = null;
        if (op.bookingState !== "CANCELLED") {
            op.bookingState = "CANCELLED";
            op.trackingStatusCanonical = "CANCELLED";
            op.lastRawStatus = rawStatus;
            op.auditTrail.push({
                action: "TRACKING_UPDATED",
                bookingState: "CANCELLED",
                actorType,
                actorId: actorId ? String(actorId) : null,
                note: "Velocity shipment cancelled",
                occurredAt,
            });
        }
        upsertOrderShipmentSnapshot(order, op);
        return { applied: true, canonicalStatus: "CANCELLED", unknown: false };
    }

    const unknown = !mappedStatus;
    const { applied, canonicalStatus } = applyCanonicalTrackingUpdate(order, mappedStatus, {
        occurredAt,
        rawStatus,
        markReviewRequired: unknown,
    });

    op.lastRawStatus = rawStatus || op.lastRawStatus;
    if (mappedStatus && applied) {
        op.trackingStatusCanonical = canonicalStatus;
    }

    const ids = new Set(op.itemOrderIds);
    if (applied && ["SHIPPED", "OUT_FOR_DELIVERY"].includes(canonicalStatus)) {
        op.cancellationRequestedAt = null;
        op.pickupStatus = "PICKED_UP";
        if (order.customerCancellationRequest && ["REQUESTED", "CARRIER_CANCEL_REQUESTED"].includes(order.customerCancellationRequest.status)) {
            order.customerCancellationRequest.status = "REJECTED";
            order.customerCancellationRequest.resolvedAt = occurredAt;
            order.customerCancellationRequest.resolvedBy = "SYSTEM";
            order.customerCancellationRequest.resolutionNote = "Order was picked up by courier before cancellation could complete";
        }
        if (order.velocityDispatch?.state === "CANCEL_REQUESTED") {
            order.velocityDispatch.state = "SUBMITTED";
        }
        order.items = order.items.map(item =>
            ids.has(item.itemOrderId) && item.itemStatus === "CONFIRMED"
                ? { ...plain(item), itemStatus: "DISPATCHED" }
                : item
        );
        if (order.overallStatus === "CONFIRMED") {
            order.setOverallStatus("SHIPPED", { actor: actorType === "WEBHOOK" ? "SYSTEM" : "ADMIN", adminId: actorId || undefined, itemOrderIds: op.itemOrderIds, note: note || `Tracking updated to ${canonicalStatus}` });
        }
    } else if (applied && canonicalStatus === "DELIVERED") {
        op.cancellationRequestedAt = null;
        op.pickupStatus = "PICKED_UP";
        if (order.customerCancellationRequest && ["REQUESTED", "CARRIER_CANCEL_REQUESTED"].includes(order.customerCancellationRequest.status)) {
            order.customerCancellationRequest.status = "REJECTED";
            order.customerCancellationRequest.resolvedAt = occurredAt;
            order.customerCancellationRequest.resolvedBy = "SYSTEM";
            order.customerCancellationRequest.resolutionNote = "Order was delivered before cancellation could complete";
        }
        if (order.velocityDispatch?.state === "CANCEL_REQUESTED") {
            order.velocityDispatch.state = "SUBMITTED";
        }
        order.items = order.items.map(item =>
            ids.has(item.itemOrderId) && ["CONFIRMED", "DISPATCHED"].includes(item.itemStatus)
                ? { ...plain(item), itemStatus: "DELIVERED" }
                : item
        );
        order.fulfillments = order.fulfillments.map(f => {
            if (f.fulfillmentId !== op.fulfillmentId) return f;
            return { ...plain(f), status: "DELIVERED", deliveredAt: occurredAt };
        });
        const allDelivered = order.items.every(item => ["DELIVERED", "CANCELLED", "RETURNED", "REFUNDED"].includes(item.itemStatus))
            && order.items.some(item => item.itemStatus === "DELIVERED");
        if (allDelivered) {
            order.setOverallStatus("DELIVERED", { actor: actorType === "WEBHOOK" ? "SYSTEM" : "ADMIN", adminId: actorId || undefined, itemOrderIds: op.itemOrderIds, note: note || "Delivered" });
        }
    }

    upsertOrderShipmentSnapshot(order, op);
    op.auditTrail.push({
        action: unknown ? "TRACKING_UNKNOWN_STATUS" : "TRACKING_UPDATED",
        bookingState: op.bookingState,
        actorType,
        actorId: actorId ? String(actorId) : null,
        note: note || `${rawStatus || ""} -> ${mappedStatus || "REVIEW_REQUIRED"}`,
        occurredAt,
    });
    return { applied, canonicalStatus, unknown };
}

async function claimShipmentWebhookEvent(provider, eventId, rawStatus, mappedCanonicalStatus) {
    const existing = await ShipmentWebhookEvent.findOne({ provider, eventId });
    if (existing) {
        if (existing.status === "processed") {
            const isUnmatchedVelocityCancellation = provider === "VELOCITY"
                && !existing.orderId
                && /^(cancell?ed|rejected)$/i.test(rawStatus);
            if (isUnmatchedVelocityCancellation) {
                existing.status = "processing";
                existing.processingStartedAt = new Date();
                existing.attempts += 1;
                await existing.save();
                return { duplicate: false, eventDoc: existing };
            }
            return { duplicate: true, eventDoc: existing };
        }
        const stale = existing.status === "processing"
            && existing.processingStartedAt
            && (Date.now() - existing.processingStartedAt.getTime() > WEBHOOK_LEASE_MS);
        if (existing.status === "processing" && !stale) {
            throw shipError("Webhook event is currently being processed; retry shortly", 503, "WEBHOOK_IN_PROGRESS");
        }
        existing.status = "processing";
        existing.processingStartedAt = new Date();
        existing.attempts += 1;
        await existing.save();
        return { duplicate: false, eventDoc: existing };
    }

    try {
        const doc = await ShipmentWebhookEvent.create({
            provider,
            eventId,
            rawStatus: String(rawStatus || "").slice(0, 128),
            mappedCanonicalStatus,
            status: "processing",
            processingStartedAt: new Date(),
        });
        return { duplicate: false, eventDoc: doc };
    } catch (err) {
        if (err?.code === 11000) {
            throw shipError("Webhook event was claimed concurrently; retry shortly", 503, "WEBHOOK_IN_PROGRESS");
        }
        throw err;
    }
}

async function registerDispatchedShipment({ orderNumber, providerOrderId, providerShipmentId, awbCode, carrierName, session }) {
    if (!awbCode || !providerOrderId || !providerShipmentId) return null;
    const order = await Order.findOne({
        ...(orderNumber ? { orderNumber } : { "velocityDispatch.providerOrderId": providerOrderId }),
        overallStatus: { $in: ["CONFIRMED", "SHIPPED"] },
        "velocityDispatch.state": { $in: ["SENDING", "SUBMITTED", "NEEDS_REVIEW", "CANCEL_REQUESTED"] },
    }).session(session);
    if (!order) return null;
    if (!orderNumber) {
        if (order.velocityDispatch?.providerOrderId && String(order.velocityDispatch.providerOrderId) !== String(providerOrderId)) return null;
        if (order.velocityDispatch?.providerShipmentId && String(order.velocityDispatch.providerShipmentId) !== String(providerShipmentId)) return null;
    }
    const existing = await ShipmentOperation.exists({
        orderId: order._id, provider: "VELOCITY", bookingState: { $in: ["BOOKING", "BOOKED", "UNCERTAIN", "CANCELLED"] },
    }).session(session);
    if (existing) return null;
    const operation = new ShipmentOperation({
        operationId: `SHIP-${crypto.randomUUID()}`,
        orderId: order._id,
        orderNumber: order.orderNumber,
        itemOrderIds: order.items.map(item => item.itemOrderId),
        provider: "VELOCITY",
        providerOrderId,
        providerShipmentId,
        awbCode,
        carrier: carrierName,
        bookingState: "BOOKED",
        trackingStatusCanonical: "PROCESSING",
        idempotencyKey: crypto.randomUUID(),
        requestHash: crypto.createHash("sha256").update(`VELOCITY|${providerShipmentId}|${awbCode}`).digest("hex"),
    });
    const wasCancelRequested = order.velocityDispatch?.state === "CANCEL_REQUESTED";
    if (wasCancelRequested) {
        order.velocityDispatch = {
            ...plain(order.velocityDispatch),
            state: "CANCEL_REQUESTED",
            providerOrderId,
            providerShipmentId,
            cancelRequestedAwbs: [awbCode],
            cancelConfirmedAwbs: [],
        };
        if (order.customerCancellationRequest?.status === "REQUESTED") {
            order.customerCancellationRequest.status = "CARRIER_CANCEL_REQUESTED";
        }
    } else {
        order.velocityDispatch = { state: "SUBMITTED", providerOrderId, providerShipmentId, startedAt: order.velocityDispatch.startedAt };
    }
    return { order, operation, autoCancelAwb: wasCancelRequested ? awbCode : null };
}

async function processCarrierWebhook({ provider, eventId, rawStatus, rawSubStatus, awbCode, providerShipmentId, providerOrderId, orderNumber, occurredAt, carrierName, shipmentType }) {
    const mapped = mapProviderStatusToCanonical(provider, rawStatus, rawSubStatus);
    const { duplicate, eventDoc } = await claimShipmentWebhookEvent(provider, eventId, rawStatus, mapped);
    if (duplicate) {
        return { status: "ok", duplicate: true };
    }

    let cancellationFinalized = false;
    let autoCancelAwb = null;
    try {
        await mongoose.connection.transaction(async session => {
            const event = await ShipmentWebhookEvent.findById(eventDoc._id).session(session);
            if (!event || event.status !== "processing" || event.attempts !== eventDoc.attempts) {
                throw shipError("Webhook lease changed; retry shortly", 503, "WEBHOOK_IN_PROGRESS");
            }

            if (provider === "VELOCITY" && ["return", "exchange"].includes(shipmentType)) {
                const reverseOrder = orderNumber && await Order.findOne({ orderNumber, $or: [
                    { "velocityDispatch.providerOrderId": { $type: "string", $gt: "" } },
                    { "fulfillments.shipments.provider": "VELOCITY" },
                ] }).session(session);
                if (reverseOrder && (!reverseOrder.velocityReverseTracking?.occurredAt || occurredAt >= reverseOrder.velocityReverseTracking.occurredAt)) {
                    reverseOrder.velocityReverseTracking = { kind: shipmentType, status: rawStatus, occurredAt };
                    await reverseOrder.save({ session });
                    event.orderId = reverseOrder._id;
                }
                event.status = "processed";
                event.processedAt = new Date();
                await event.save({ session });
                return;
            }

            if (provider === "VELOCITY" && /^(cancell?ed|rejected)$/i.test(rawStatus)) {
                const cancellationOrder = providerOrderId ? await Order.findOne({
                    "velocityDispatch.state": "CANCEL_REQUESTED",
                    "velocityDispatch.providerOrderId": providerOrderId,
                }).session(session) : null;
                const requestedAwbs = cancellationOrder?.velocityDispatch?.cancelRequestedAwbs || [];
                const confirmedAwb = awbCode || (requestedAwbs.length === 1 ? requestedAwbs[0] : null);
                const matchingAwb = confirmedAwb && requestedAwbs.includes(confirmedAwb);
                if (cancellationOrder && matchingAwb) {
                    const confirmedAwbs = new Set(cancellationOrder.velocityDispatch.cancelConfirmedAwbs || []);
                    confirmedAwbs.add(confirmedAwb);
                    cancellationOrder.velocityDispatch.cancelConfirmedAwbs = [...confirmedAwbs];
                    const cancelledOperation = await ShipmentOperation.findOne({
                        orderId: cancellationOrder._id,
                        provider: "VELOCITY",
                        awbCode: confirmedAwb,
                    }).session(session);
                    if (cancelledOperation) {
                        cancelledOperation.bookingState = "CANCELLED";
                        cancelledOperation.trackingStatusCanonical = "CANCELLED";
                        cancelledOperation.lastRawStatus = rawStatus;
                        cancelledOperation.lastTrackingUpdateAt = occurredAt;
                        await cancelledOperation.save({ session });
                    }
                    const allConfirmed = requestedAwbs.length > 0 && requestedAwbs.every(value => confirmedAwbs.has(value));
                    if (allConfirmed) {
                        await finalizeVelocityPendingCancellation(cancellationOrder, session, occurredAt);
                        cancellationFinalized = true;
                    } else {
                        await cancellationOrder.save({ session });
                    }
                    event.orderId = cancellationOrder._id;
                    if (cancelledOperation) event.shipmentOperationId = cancelledOperation.operationId;
                    event.status = "processed";
                    event.processedAt = new Date();
                    event.lastError = null;
                    await event.save({ session });
                    return;
                }
            }

            const shipmentIdentifiers = [];
            // Include the partial-index predicates so MongoDB can use the identifier indexes.
            if (awbCode) shipmentIdentifiers.push({ provider, awbCode: { $eq: awbCode, $type: "string", $gt: "" } });
            if (providerShipmentId) shipmentIdentifiers.push({ provider, providerShipmentId: { $eq: providerShipmentId, $type: "string", $gt: "" } });
            if (providerOrderId) shipmentIdentifiers.push({ provider, providerOrderId });
            if (orderNumber) shipmentIdentifiers.push({ provider, orderNumber });

            let op = null;
            if (provider === "VELOCITY") {
                // An old AWB must never update a replacement shipment on the same order.
                const identifier = shipmentIdentifiers[0];
                if (identifier) {
                    const candidates = await ShipmentOperation.find(identifier).limit(2).session(session);
                    const candidate = candidates.length === 1 ? candidates[0] : null;
                    if (candidate &&
                        (!awbCode || candidate.awbCode === awbCode) &&
                        (!orderNumber || candidate.orderNumber === orderNumber)) {
                        op = candidate;
                    }
                }
            } else if (shipmentIdentifiers.length) {
                op = await ShipmentOperation.findOne({ $or: shipmentIdentifiers }).session(session);
            }
            let order = op
                ? await Order.findById(op.orderId).session(session)
                : (orderNumber && provider !== "VELOCITY"
                    ? await Order.findOne({ orderNumber }).session(session)
                    : null);
            if (provider === "VELOCITY" && !op && shipmentType === "rto" && providerOrderId && mapped === "RETURN_TO_ORIGIN") {
                const forward = await ShipmentOperation.find({
                    provider: "VELOCITY", providerOrderId, bookingState: "BOOKED", ...(orderNumber ? { orderNumber } : {}),
                }).limit(2).session(session);
                if (forward.length === 1) {
                    op = forward[0];
                    order = await Order.findById(op.orderId).session(session);
                }
            }
            if (provider === "VELOCITY" && !op) {
                const dispatched = await registerDispatchedShipment({ orderNumber, providerOrderId, providerShipmentId, awbCode, carrierName, session });
                if (dispatched) {
                    order = dispatched.order;
                    op = dispatched.operation;
                    if (dispatched.autoCancelAwb && mapped === "PROCESSING") {
                        autoCancelAwb = dispatched.autoCancelAwb;
                    }
                }
            }

            if (provider === "VELOCITY" && !op && !awbCode && (providerOrderId || orderNumber)
                && /^(cancell?ed|rejected)$/i.test(rawStatus)) {
                // The dashboard can cancel an unassigned New order even though
                // the public cancel API requires an AWB. Finalize only an exact
                // provider ID and/or external order-number match with no active
                // or manifested shipment operation.
                const orderIdentity = providerOrderId && orderNumber
                    ? { "velocityDispatch.providerOrderId": providerOrderId, orderNumber }
                    : providerOrderId
                        ? { "velocityDispatch.providerOrderId": providerOrderId }
                        : { orderNumber };
                const pendingOrder = await Order.findOne({
                    ...orderIdentity,
                    "velocityDispatch.state": { $in: ["SUBMITTED", "NEEDS_REVIEW", "CANCEL_REQUESTED"] },
                }).session(session);
                const hasActiveShipment = pendingOrder && await ShipmentOperation.exists({
                    orderId: pendingOrder._id,
                    $or: [
                        { bookingState: { $ne: "FAILED" } },
                        { awbCode: { $type: "string", $gt: "" } },
                        { providerShipmentId: { $type: "string", $gt: "" } },
                    ],
                }).session(session);
                if (pendingOrder && !hasActiveShipment) {
                    await finalizeVelocityPendingCancellation(pendingOrder, session, occurredAt);
                    cancellationFinalized = true;
                    event.orderId = pendingOrder._id;
                    event.status = "processed";
                    event.processedAt = new Date();
                    event.lastError = null;
                    await event.save({ session });
                    return;
                }
            }

            if (order && op) {
                applyShipmentTrackingMilestone(order, op, mapped, rawStatus, occurredAt, "WEBHOOK", eventId);
                await op.save({ session });
                await order.save({ session });
                event.orderId = order._id;
                event.shipmentOperationId = op.operationId;
            } else if (order) {
                applyCanonicalTrackingUpdate(order, mapped, {
                    occurredAt,
                    rawStatus,
                    markReviewRequired: !mapped,
                });
                await order.save({ session });
                event.orderId = order._id;
            }

            event.status = "processed";
            event.processedAt = new Date();
            event.lastError = null;
            await event.save({ session });
        });
        void markOrdersChanged();
        void markDashboardChanged();
        if (cancellationFinalized) void markProductsChanged();
        if (autoCancelAwb) {
            try {
                await cancelVelocityAwbsDirect([autoCancelAwb]);
            } catch (error) {
                logger.warn("orders.velocity_auto_cancel_retry", { errorCode: error?.code || error?.name });
                await new Promise(resolve => setTimeout(resolve, 1200));
                try {
                    await cancelVelocityAwbsDirect([autoCancelAwb]);
                } catch (retryError) {
                    logger.warn("orders.velocity_auto_cancel_failed", { errorCode: retryError?.code || retryError?.name });
                }
            }
        }
        return { status: "ok", duplicate: false, mappedCanonicalStatus: mapped };
    } catch (err) {
        await ShipmentWebhookEvent.updateOne(
            { _id: eventDoc._id, attempts: eventDoc.attempts, status: "processing" },
            { $set: { status: "failed", lastError: "Tracking update failed" } },
        ).catch(() => {});
        throw err;
    }
}

const handleVelocityWebhook = async (req, res, next) => {
    try {
        const cfg = getShippingOperationsConfig(process.env).velocity;
        if (!cfg.webhookConfigured) {
            return res.status(503).json({ success: false, code: "VELOCITY_WEBHOOK_UNCONFIGURED", message: "Velocity webhook secret is not configured" });
        }

        const sigHeader = String(req.get("x-velocity-signature") || "").trim();
        const apiKeyHeader = String(req.get("x-api-key") || "").trim();
        const bearer = String(req.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
        const expectedHmac = Buffer.isBuffer(req.rawBody)
            ? crypto.createHmac("sha256", cfg.webhookSecret).update(req.rawBody).digest("hex")
            : null;
        const hmacValid = expectedHmac && constantTimeEqual(sigHeader.toLowerCase(), expectedHmac);
        const keyValid = constantTimeEqual(apiKeyHeader, cfg.webhookSecret) || constantTimeEqual(bearer, cfg.webhookSecret);
        if (!hmacValid && !keyValid) {
            logger.warn("shipping.velocity_webhook_unauthorized", { provider: "velocity" });
            return res.status(401).json({ success: false, code: "INVALID_WEBHOOK_SIGNATURE", message: "Invalid Velocity webhook authentication" });
        }

        const body = req.body && typeof req.body === "object" ? req.body : {};
        const data = body.data && typeof body.data === "object" ? body.data : body;
        const rawStatus = String(data.status || "").trim();
        const rawSubStatus = String(data.sub_status || "").trim();
        const awbCode = data.tracking_number ? String(data.tracking_number).trim() : null;
        const providerShipmentId = data.shipment_id ? String(data.shipment_id).trim() : null;
        const providerOrderId = data.order_id ? String(data.order_id).trim() : null;
        const orderNumber = String(data.order_display_id || data.order_external_id || "").trim() || null;
        const shipmentType = String(data.shipment_type || "").trim().toLowerCase();
        if (!rawStatus || ![awbCode, providerShipmentId, providerOrderId, orderNumber].some(Boolean)) {
            throw shipError("Velocity webhook requires a status and shipment identifier", 400, "INVALID_WEBHOOK_EVENT");
        }
        const occurredAt = body.event_timestamp || data.delivered_at
            ? new Date(body.event_timestamp || data.delivered_at)
            : new Date();
        const eventId = String(body.event_id || req.get("x-velocity-event-id") || "").trim()
            || crypto.createHash("sha256").update(`VELOCITY|${awbCode || providerShipmentId || orderNumber || ""}|${rawStatus}|${body.event_timestamp || ""}`).digest("hex");

        const result = await processCarrierWebhook({
            provider: "VELOCITY",
            eventId,
            rawStatus,
            rawSubStatus,
            awbCode,
            providerShipmentId,
            providerOrderId,
            orderNumber,
            occurredAt,
            carrierName: typeof data.carrier_name === "string" ? data.carrier_name.trim().slice(0, 120) : null,
            shipmentType,
        });
        return res.json({ success: true, ...result });
    } catch (error) {
        if (error?.code && (error?.statusCode || error?.status)) {
            return res.status(error.statusCode || error.status).json({ success: false, code: error.code, message: error.message });
        }
        return next(error);
    }
};

module.exports = {
    upsertOrderShipmentSnapshot,
    getOrderTracking,
    getOrderShipments,
    getOrderShipmentCharges,
    handleVelocityWebhook,
};
