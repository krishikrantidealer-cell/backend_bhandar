const crypto = require("node:crypto");
const mongoose = require("mongoose");
const Order = require("../models/Order");
const ShipmentOperation = require("../models/ShipmentOperation");
const ShipmentWebhookEvent = require("../models/ShipmentWebhookEvent");
const logger = require("../config/logger");
const { getShippingOperationsConfig } = require("../config/runtimeConfig");
const {
    resolveProviderConfig,
    createShipmentBooking,
    reconcileShipmentBooking,
    generateShipmentLabel,
    scheduleShipmentPickup,
    syncShipmentTracking,
} = require("../services/shippingProviderService");
const {
    mapProviderStatusToCanonical,
    applyCanonicalTrackingUpdate,
    buildCustomerTrackingView,
} = require("../services/orderTrackingService");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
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

function hashBookingRequest({ provider, itemOrderIds, courierId, packageOverrides }) {
    return crypto.createHash("sha256").update(JSON.stringify({
        provider,
        itemOrderIds: [...itemOrderIds].sort((a, b) => String(a).localeCompare(String(b))),
        courierId: courierId ? String(courierId) : null,
        packageOverrides: packageOverrides || null,
    })).digest("hex");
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
        const order = await Order.findOne(orderLookup(req.params.id)).lean();
        if (!order) {
            return res.status(404).json({ success: false, message: "Order not found" });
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
            },
        });
    } catch (error) {
        return next(error);
    }
};

// POST /api/orders/:id/shipments/book (Admin only)
const bookShipment = async (req, res, next) => {
    try {
        const body = req.body || {};
        const idempotencyKey = String(req.get("Idempotency-Key") || body.idempotencyKey || "").trim().toLowerCase();
        if (!UUID_RE.test(idempotencyKey)) {
            throw shipError("A UUID Idempotency-Key is required", 400, "IDEMPOTENCY_KEY_REQUIRED");
        }

        const { provider } = resolveProviderConfig(body.provider, process.env);
        const order = await Order.findOne(orderLookup(req.params.id));
        if (!order) throw shipError("Order not found", 404, "ORDER_NOT_FOUND");
        if (["CANCELLED", "REFUNDED", "HOLD", "FAILED"].includes(order.overallStatus)) {
            throw shipError(`Cannot book shipment for order in ${order.overallStatus} state`, 409, "ORDER_NOT_ELIGIBLE");
        }
        if (order.payment?.paymentType !== "COD" && order.payment?.status !== "captured") {
            throw shipError("Online payment must be captured before booking shipment", 409, "PAYMENT_NOT_CAPTURED");
        }

        const requestedIds = Array.isArray(body.itemOrderIds) && body.itemOrderIds.length > 0
            ? [...new Set(body.itemOrderIds.map(String))]
            : order.items.filter(item => ["PENDING", "CONFIRMED"].includes(item.itemStatus)).map(item => item.itemOrderId);

        const items = order.items.filter(item => requestedIds.includes(item.itemOrderId));
        if (items.length === 0 || items.length !== requestedIds.length) {
            throw shipError("Invalid itemOrderIds for shipment booking", 400, "INVALID_ITEMS");
        }
        if (items.some(item => !["PENDING", "CONFIRMED"].includes(item.itemStatus))) {
            throw shipError("Only pending or confirmed items can be booked for shipment", 409, "ITEM_NOT_ELIGIBLE");
        }

        const requestHash = hashBookingRequest({
            provider,
            itemOrderIds: requestedIds,
            courierId: body.courierId,
            packageOverrides: body.package,
        });

        let op = await ShipmentOperation.findOne({ orderId: order._id, idempotencyKey });
        if (provider === "VELOCITY" && op?.bookingState !== "BOOKED") {
            const activeBooking = await ShipmentOperation.exists({
                orderId: order._id,
                provider: "VELOCITY",
                idempotencyKey: { $ne: idempotencyKey },
                bookingState: { $in: ["BOOKING", "BOOKED", "UNCERTAIN"] },
            });
            if (activeBooking) {
                throw shipError("A Velocity shipment already exists or needs reconciliation. Refresh shipment details before retrying.", 409, "SHIPMENT_RECONCILE_REQUIRED");
            }
        }
        if (op) {
            if (op.requestHash !== requestHash) {
                throw shipError("Idempotency-Key was already used for a different shipment booking", 409, "IDEMPOTENCY_KEY_REUSED");
            }
            if (op.bookingState === "BOOKED") {
                return res.status(200).json({ success: true, replayed: true, data: op, order });
            }
            if (op.bookingState === "UNCERTAIN" || op.bookingState === "BOOKING") {
                throw shipError("Previous booking attempt has an uncertain state; reconcile before retrying", 409, "SHIPMENT_RECONCILE_REQUIRED");
            }
            op.bookingState = "BOOKING";
            op.attempts += 1;
            op.lastErrorCode = null;
            op.lastErrorMessage = null;
            op.auditTrail.push({
                action: "BOOKING_RETRY",
                bookingState: "BOOKING",
                actorType: "ADMIN",
                actorId: String(req.user.id),
                note: "Retrying failed shipment booking",
                occurredAt: new Date(),
            });
            await op.save();
        } else {
            op = await ShipmentOperation.create({
                operationId: `SHIP-${crypto.randomUUID()}`,
                orderId: order._id,
                orderNumber: order.orderNumber,
                itemOrderIds: requestedIds,
                provider,
                idempotencyKey,
                requestHash,
                bookingState: "BOOKING",
                courierId: body.courierId ? String(body.courierId) : null,
                labelStatus: "NOT_REQUESTED",
                pickupStatus: "NOT_REQUESTED",
                auditTrail: [{
                    action: "BOOKING_STARTED",
                    bookingState: "BOOKING",
                    actorType: "ADMIN",
                    actorId: String(req.user.id),
                    note: `Initiated ${provider} shipment booking`,
                    occurredAt: new Date(),
                }],
            });
        }

        let booking;
        try {
            booking = await createShipmentBooking({
                provider,
                order,
                items,
                packageOverrides: body.package,
                courierId: body.courierId,
            }, process.env);
        } catch (err) {
            const isUncertain = err?.code === "SHIPPING_PROVIDER_UNCERTAIN" || err?.statusCode === 503;
            if (isUncertain && err.providerOrderId) op.providerOrderId = err.providerOrderId;
            if (isUncertain && err.providerShipmentId) op.providerShipmentId = err.providerShipmentId;
            op.bookingState = isUncertain ? "UNCERTAIN" : "FAILED";
            op.lastErrorCode = err?.code || "SHIPPING_PROVIDER_ERROR";
            op.lastErrorMessage = String(err?.message || "Shipment booking failed").slice(0, 500);
            op.auditTrail.push({
                action: isUncertain ? "BOOKING_UNCERTAIN" : "BOOKING_FAILED",
                bookingState: op.bookingState,
                actorType: "SYSTEM",
                actorId: String(req.user.id),
                note: op.lastErrorMessage,
                occurredAt: new Date(),
            });
            await op.save();
            return res.status(err?.statusCode || 502).json({
                success: false,
                code: op.lastErrorCode,
                message: op.lastErrorMessage,
                operation: op,
            });
        }

        op.bookingState = "BOOKED";
        op.providerOrderId = booking.providerOrderId;
        op.providerShipmentId = booking.providerShipmentId;
        op.awbCode = booking.awbCode;
        op.courierId = booking.courierId || op.courierId;
        op.carrier = booking.carrier;
        op.lastRawStatus = booking.rawStatus;
        if (booking.labelStatus) op.labelStatus = booking.labelStatus;
        if (booking.pickupStatus) op.pickupStatus = booking.pickupStatus;
        op.trackingStatusCanonical = "PROCESSING";
        op.lastErrorCode = null;
        op.lastErrorMessage = null;
        op.auditTrail.push({
            action: "BOOKING_SUCCEEDED",
            bookingState: "BOOKED",
            actorType: "ADMIN",
            actorId: String(req.user.id),
            note: `Booked via ${provider} (shipment=${booking.providerShipmentId || "pending"})`,
            occurredAt: new Date(),
        });

        upsertOrderShipmentSnapshot(order, op);
        applyCanonicalTrackingUpdate(order, "PROCESSING", { occurredAt: new Date(), rawStatus: booking.rawStatus });
        if (order.overallStatus === "PENDING") {
            order.setOverallStatus("CONFIRMED", { actor: "ADMIN", adminId: req.user.id, itemOrderIds: requestedIds, note: "Confirmed with shipment booking" });
        }
        await op.save();
        await order.save();

        return res.status(201).json({ success: true, data: op, order });
    } catch (error) {
        if (error?.code && (error?.statusCode || error?.status)) {
            return res.status(error.statusCode || error.status).json({ success: false, code: error.code, message: error.message });
        }
        return next(error);
    }
};

// POST /api/orders/:id/shipments/:operationId/reconcile (Admin only)
const reconcileShipment = async (req, res, next) => {
    try {
        const order = await Order.findOne(orderLookup(req.params.id));
        if (!order) throw shipError("Order not found", 404, "ORDER_NOT_FOUND");
        const op = await ShipmentOperation.findOne({ orderId: order._id, operationId: req.params.operationId });
        if (!op) throw shipError("Shipment operation not found", 404, "SHIPMENT_OPERATION_NOT_FOUND");

        const result = await reconcileShipmentBooking({ provider: op.provider, order, operation: op }, process.env);
        if (!result.found) {
            if (op.bookingState === "UNCERTAIN" || op.bookingState === "BOOKING") {
                op.bookingState = "FAILED";
                op.lastErrorCode = "BOOKING_NOT_FOUND_AT_PROVIDER";
                op.lastErrorMessage = "No booking found at provider during reconciliation; safe to retry";
                op.auditTrail.push({
                    action: "RECONCILE_NOT_FOUND",
                    bookingState: "FAILED",
                    actorType: "ADMIN",
                    actorId: String(req.user.id),
                    note: op.lastErrorMessage,
                    occurredAt: new Date(),
                });
                await op.save();
            }
            return res.json({ success: true, found: false, data: op, order });
        }

        if (op.bookingState !== "CANCELLED") op.bookingState = "BOOKED";
        op.providerOrderId = result.providerOrderId || op.providerOrderId;
        op.providerShipmentId = result.providerShipmentId || op.providerShipmentId;
        op.awbCode = result.awbCode || op.awbCode;
        op.carrier = result.carrier || op.carrier;
        if (op.bookingState !== "CANCELLED") op.lastRawStatus = result.rawStatus || op.lastRawStatus;
        op.lastErrorCode = null;
        op.lastErrorMessage = null;
        const mapped = mapProviderStatusToCanonical(op.provider, result.rawStatus);
        op.auditTrail.push({
            action: "RECONCILE_FOUND",
            bookingState: op.bookingState,
            actorType: "ADMIN",
            actorId: String(req.user.id),
            note: `Reconciled booking from ${op.provider} (${result.rawStatus})`,
            occurredAt: new Date(),
        });

        applyShipmentTrackingMilestone(order, op, mapped, result.rawStatus, new Date(), "ADMIN", req.user.id);
        await op.save();
        await order.save();
        return res.json({ success: true, found: true, data: op, order });
    } catch (error) {
        if (error?.code && (error?.statusCode || error?.status)) {
            return res.status(error.statusCode || error.status).json({ success: false, code: error.code, message: error.message });
        }
        return next(error);
    }
};

// POST /api/orders/:id/shipments/:operationId/label (Admin only)
const generateLabel = async (req, res, next) => {
    try {
        const order = await Order.findOne(orderLookup(req.params.id));
        if (!order) throw shipError("Order not found", 404, "ORDER_NOT_FOUND");
        const op = await ShipmentOperation.findOne({ orderId: order._id, operationId: req.params.operationId });
        if (!op) throw shipError("Shipment operation not found", 404, "SHIPMENT_OPERATION_NOT_FOUND");
        if (op.bookingState !== "BOOKED") {
            throw shipError("Shipment must be BOOKED before generating a label", 409, "SHIPMENT_NOT_BOOKED");
        }
        const { labelUrl } = await generateShipmentLabel({
            provider: op.provider,
            providerShipmentId: op.providerShipmentId,
        }, process.env);
        op.labelUrl = labelUrl;
        op.labelStatus = "GENERATED";
        op.auditTrail.push({
            action: "LABEL_GENERATED",
            bookingState: op.bookingState,
            actorType: "ADMIN",
            actorId: String(req.user.id),
            note: "Generated shipping label",
            occurredAt: new Date(),
        });
        upsertOrderShipmentSnapshot(order, op);
        await op.save();
        await order.save();
        return res.json({ success: true, data: op, order });
    } catch (error) {
        if (error?.code && (error?.statusCode || error?.status)) {
            return res.status(error.statusCode || error.status).json({ success: false, code: error.code, message: error.message });
        }
        return next(error);
    }
};

// POST /api/orders/:id/shipments/:operationId/pickup (Admin only)
const schedulePickup = async (req, res, next) => {
    try {
        const body = req.body || {};
        const order = await Order.findOne(orderLookup(req.params.id));
        if (!order) throw shipError("Order not found", 404, "ORDER_NOT_FOUND");
        const op = await ShipmentOperation.findOne({ orderId: order._id, operationId: req.params.operationId });
        if (!op) throw shipError("Shipment operation not found", 404, "SHIPMENT_OPERATION_NOT_FOUND");
        if (op.bookingState !== "BOOKED") {
            throw shipError("Shipment must be BOOKED before scheduling pickup", 409, "SHIPMENT_NOT_BOOKED");
        }

        if (body.exceptionReason) {
            const reason = String(body.exceptionReason).trim().slice(0, 500);
            op.pickupStatus = "PICKUP_EXCEPTION";
            op.pickupExceptionReason = reason;
            op.auditTrail.push({
                action: "PICKUP_EXCEPTION",
                bookingState: op.bookingState,
                actorType: "ADMIN",
                actorId: String(req.user.id),
                note: reason,
                occurredAt: new Date(),
            });
            upsertOrderShipmentSnapshot(order, op);
            await op.save();
            await order.save();
            return res.json({ success: true, data: op, order });
        }

        const pickup = await scheduleShipmentPickup({
            provider: op.provider,
            providerShipmentId: op.providerShipmentId,
        }, process.env);
        op.pickupStatus = pickup.pickupStatus;
        op.pickupScheduledAt = pickup.pickupScheduledAt;
        op.pickupExceptionReason = null;
        op.lastRawStatus = pickup.rawStatus || op.lastRawStatus;
        op.auditTrail.push({
            action: "PICKUP_SCHEDULED",
            bookingState: op.bookingState,
            actorType: "ADMIN",
            actorId: String(req.user.id),
            note: "Scheduled carrier pickup",
            occurredAt: new Date(),
        });
        upsertOrderShipmentSnapshot(order, op);
        await op.save();
        await order.save();
        return res.json({ success: true, data: op, order });
    } catch (error) {
        if (error?.code && (error?.statusCode || error?.status)) {
            return res.status(error.statusCode || error.status).json({ success: false, code: error.code, message: error.message });
        }
        return next(error);
    }
};

function applyShipmentTrackingMilestone(order, op, mappedStatus, rawStatus, occurredAt, actorType, actorId, note) {
    if (op.provider === "VELOCITY" && (op.bookingState === "CANCELLED" || /^cancell?ed$/i.test(String(rawStatus || "").trim()))) {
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
        op.pickupStatus = "PICKED_UP";
        order.items = order.items.map(item =>
            ids.has(item.itemOrderId) && item.itemStatus === "CONFIRMED"
                ? { ...plain(item), itemStatus: "DISPATCHED" }
                : item
        );
        if (order.overallStatus === "CONFIRMED") {
            order.setOverallStatus("SHIPPED", { actor: actorType === "WEBHOOK" ? "SYSTEM" : "ADMIN", adminId: actorId || undefined, itemOrderIds: op.itemOrderIds, note: note || `Tracking updated to ${canonicalStatus}` });
        }
    } else if (applied && canonicalStatus === "DELIVERED") {
        op.pickupStatus = "PICKED_UP";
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

// POST /api/orders/:id/shipments/:operationId/tracking-sync (Admin only)
const syncTracking = async (req, res, next) => {
    try {
        const order = await Order.findOne(orderLookup(req.params.id));
        if (!order) throw shipError("Order not found", 404, "ORDER_NOT_FOUND");
        const op = await ShipmentOperation.findOne({ orderId: order._id, operationId: req.params.operationId });
        if (!op) throw shipError("Shipment operation not found", 404, "SHIPMENT_OPERATION_NOT_FOUND");
        if (op.bookingState !== "BOOKED") {
            throw shipError("Shipment must be BOOKED before syncing tracking", 409, "SHIPMENT_NOT_BOOKED");
        }
        const synced = await syncShipmentTracking({
            provider: op.provider,
            providerShipmentId: op.providerShipmentId,
            awbCode: op.awbCode,
        }, process.env);
        const mapped = mapProviderStatusToCanonical(op.provider, synced.rawStatus);
        if (synced.labelStatus) op.labelStatus = synced.labelStatus;
        applyShipmentTrackingMilestone(order, op, mapped, synced.rawStatus, synced.occurredAt, "ADMIN", req.user.id);
        await op.save();
        await order.save();
        return res.json({ success: true, data: op, order });
    } catch (error) {
        if (error?.code && (error?.statusCode || error?.status)) {
            return res.status(error.statusCode || error.status).json({ success: false, code: error.code, message: error.message });
        }
        return next(error);
    }
};

// POST /api/orders/:id/shipments/:operationId/exception (Admin only)
const recordDeliveryException = async (req, res, next) => {
    try {
        const body = req.body || {};
        const nextStatus = String(body.canonicalStatus || "DELIVERY_ISSUE").trim().toUpperCase();
        if (!["DELIVERY_ISSUE", "SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED", "RETURN_TO_ORIGIN"].includes(nextStatus)) {
            throw shipError("Invalid canonicalStatus for exception/resume update", 400, "INVALID_TRACKING_STATUS");
        }
        const note = String(body.note || "").trim().slice(0, 500) || `Admin set status to ${nextStatus}`;
        const order = await Order.findOne(orderLookup(req.params.id));
        if (!order) throw shipError("Order not found", 404, "ORDER_NOT_FOUND");
        const op = await ShipmentOperation.findOne({ orderId: order._id, operationId: req.params.operationId });
        if (!op) throw shipError("Shipment operation not found", 404, "SHIPMENT_OPERATION_NOT_FOUND");

        const result = applyShipmentTrackingMilestone(order, op, nextStatus, body.rawStatus || nextStatus, new Date(), "ADMIN", req.user.id, note);
        if (!result.applied) {
            throw shipError(`Cannot transition tracking from ${result.canonicalStatus} to ${nextStatus}`, 409, "INVALID_TRACKING_TRANSITION");
        }
        await op.save();
        await order.save();
        return res.json({ success: true, data: op, order });
    } catch (error) {
        if (error?.code && (error?.statusCode || error?.status)) {
            return res.status(error.statusCode || error.status).json({ success: false, code: error.code, message: error.message });
        }
        return next(error);
    }
};

async function claimShipmentWebhookEvent(provider, eventId, rawStatus, mappedCanonicalStatus) {
    const existing = await ShipmentWebhookEvent.findOne({ provider, eventId });
    if (existing) {
        if (existing.status === "processed") {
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

async function processCarrierWebhook({ provider, eventId, rawStatus, rawSubStatus, awbCode, providerShipmentId, providerOrderId, orderNumber, occurredAt }) {
    const mapped = mapProviderStatusToCanonical(provider, rawStatus, rawSubStatus);
    const { duplicate, eventDoc } = await claimShipmentWebhookEvent(provider, eventId, rawStatus, mapped);
    if (duplicate) {
        return { status: "ok", duplicate: true };
    }

    try {
        await mongoose.connection.transaction(async session => {
            const event = await ShipmentWebhookEvent.findById(eventDoc._id).session(session);
            if (!event || event.status !== "processing" || event.attempts !== eventDoc.attempts) {
                throw shipError("Webhook lease changed; retry shortly", 503, "WEBHOOK_IN_PROGRESS");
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
            const order = op
                ? await Order.findById(op.orderId).session(session)
                : (orderNumber && provider !== "VELOCITY"
                    ? await Order.findOne({ orderNumber }).session(session)
                    : null);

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
        return { status: "ok", duplicate: false, mappedCanonicalStatus: mapped };
    } catch (err) {
        await ShipmentWebhookEvent.updateOne(
            { _id: eventDoc._id, attempts: eventDoc.attempts, status: "processing" },
            { $set: { status: "failed", lastError: "Tracking update failed" } },
        ).catch(() => {});
        throw err;
    }
}

// POST /api/webhooks/shiprocket
const handleShiprocketWebhook = async (req, res, next) => {
    try {
        const cfg = getShippingOperationsConfig(process.env).shiprocket;
        if (!cfg.webhookConfigured) {
            return res.status(503).json({ success: false, code: "SHIPROCKET_WEBHOOK_UNCONFIGURED", message: "Shiprocket webhook secret is not configured" });
        }
        const providedKey = String(req.get("x-api-key") || req.get("x-shiprocket-signature") || "").trim();
        const bearer = String(req.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
        if (!constantTimeEqual(providedKey, cfg.webhookSecret) && !constantTimeEqual(bearer, cfg.webhookSecret)) {
            logger.warn("shipping.shiprocket_webhook_unauthorized", { provider: "shiprocket" });
            return res.status(401).json({ success: false, code: "INVALID_WEBHOOK_SIGNATURE", message: "Invalid Shiprocket webhook authentication" });
        }

        const body = req.body && typeof req.body === "object" ? req.body : {};
        const rawStatus = String(body.current_status || body.shipment_status || body.status || "").trim();
        const awbCode = body.awb ? String(body.awb).trim() : null;
        const providerShipmentId = body.shipment_id ? String(body.shipment_id).trim() : null;
        const providerOrderId = body.order_id ? String(body.order_id).trim() : null;
        const orderNumber = body.channel_order_id ? String(body.channel_order_id).trim() : providerOrderId;
        const occurredAt = body.current_timestamp || body.delivered_date || body.etd
            ? new Date(body.current_timestamp || body.delivered_date || body.etd)
            : new Date();
        const eventId = String(body.event_id || req.get("x-shiprocket-event-id") || "").trim()
            || crypto.createHash("sha256").update(`SHIPROCKET|${awbCode || providerShipmentId || orderNumber || ""}|${rawStatus}|${body.current_timestamp || body.delivered_date || ""}`).digest("hex");

        const result = await processCarrierWebhook({
            provider: "SHIPROCKET",
            eventId,
            rawStatus,
            rawSubStatus: "",
            awbCode,
            providerShipmentId,
            providerOrderId,
            orderNumber,
            occurredAt,
        });
        return res.json({ success: true, ...result });
    } catch (error) {
        if (error?.code && (error?.statusCode || error?.status)) {
            return res.status(error.statusCode || error.status).json({ success: false, code: error.code, message: error.message });
        }
        return next(error);
    }
};

// POST /api/webhooks/velocity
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
        if (String(data.shipment_type || "").trim().toLowerCase() === "return") {
            return res.json({ success: true, status: "ignored", reason: "reverse_shipment" });
        }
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
    bookShipment,
    reconcileShipment,
    generateLabel,
    schedulePickup,
    syncTracking,
    recordDeliveryException,
    handleShiprocketWebhook,
    handleVelocityWebhook,
};
