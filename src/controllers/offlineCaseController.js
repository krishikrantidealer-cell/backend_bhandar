const crypto = require("node:crypto");
const mongoose = require("mongoose");
const Order = require("../models/Order");
const OfflineCase = require("../models/OfflineCase");
const ShipmentOperation = require("../models/ShipmentOperation");
const ManualRefundLedger = require("../models/ManualRefundLedger");
const { moneyPaise } = require("../services/checkoutCalculator");
const {
    getActivePricingPolicy,
    pickPolicySnapshot,
    calculateCancellationDeduction,
} = require("../services/pricingPolicyService");
const { markDashboardChanged, markOrdersChanged, markProductsChanged } = require("../services/dashboardUpdates");
const { applyCanonicalTrackingUpdate } = require("../services/orderTrackingService");

const NON_REFUNDABLE_RE = /\b(seeds?|live\s*plants?|plants?)\b/i;
const FORBIDDEN_KYC_KEYS = new Set([
    "aadhaar", "aadhar", "pan", "cheque", "cancelledcheque", "passbook",
    "documentimage", "imageurl", "documenturl", "file", "base64", "accountnumber", "ifsc",
]);

const ALLOWED_CASE_TRANSITIONS = {
    SUPPORT_CONTACTED: {
        CANCELLATION: new Set(["CANCEL_APPROVED", "CANCEL_REJECTED"]),
        RETURN: new Set(["RETURN_APPROVED", "RETURN_REJECTED"]),
    },
    RETURN_APPROVED: new Set(["MANIFEST_ISSUED", "RETURN_REJECTED"]),
    MANIFEST_ISSUED: new Set(["PARCEL_RECEIVED"]),
    PARCEL_RECEIVED: new Set(["INSPECTION_APPROVED", "INSPECTION_REJECTED"]),
    EXCHANGE_UNDER_REVIEW: new Set(["EXCHANGE_APPROVED", "EXCHANGE_REJECTED"]),
    CANCEL_APPROVED: new Set(["REFUND_APPROVED", "CLOSED"]),
    INSPECTION_APPROVED: new Set(["REFUND_APPROVED", "CLOSED"]),
    CANCEL_REJECTED: new Set(["CLOSED"]),
    RETURN_REJECTED: new Set(["CLOSED"]),
    INSPECTION_REJECTED: new Set(["CLOSED"]),
    EXCHANGE_APPROVED: new Set(["CLOSED"]),
    EXCHANGE_REJECTED: new Set(["CLOSED"]),
    REFUND_APPROVED: new Set(["CLOSED"]),
    CLOSED: new Set([]),
};

function caseError(message, statusCode = 400, code = "OFFLINE_CASE_ERROR") {
    return Object.assign(new Error(message), { statusCode, status: statusCode, code });
}

function orderLookup(id) {
    return mongoose.Types.ObjectId.isValid(id)
        ? { _id: new mongoose.Types.ObjectId(id) }
        : { orderNumber: id };
}

function plain(value) {
    return value && typeof value.toObject === "function" ? value.toObject() : (value || {});
}

function refreshAfterCancellation(order) {
    const paise = value => moneyPaise(value || 0);
    const cancelledPaise = (order.items || []).filter(item => item.itemStatus === "CANCELLED")
        .reduce((total, item) => total + paise(item.lineTotal), 0);
    const financial = plain(order.financialSummary);
    const payment = plain(order.payment);
    const currentPaise = Math.max(0, paise(financial.originalOrderTotal) - cancelledPaise);
    const paidPaise = paise(payment.amountPaid);
    financial.cancelledAmount = cancelledPaise / 100;
    financial.currentOrderTotal = currentPaise / 100;
    financial.codDue = payment.paymentType === "COD" ? currentPaise / 100 : Math.max(0, currentPaise - paidPaise) / 100;
    payment.codDue = financial.codDue;
    payment.remainingAmount = Math.max(0, currentPaise - paidPaise) / 100;
    payment.paidPercentage = currentPaise ? Math.min(100, Math.round(paidPaise / currentPaise * 10000) / 100) : 100;
    payment.remainingPercentage = Math.max(0, 100 - payment.paidPercentage);
    order.financialSummary = financial;
    order.payment = payment;
}

function deriveOrderStatus(order) {
    const items = order.items || [];
    const statuses = items.map(item => item.itemStatus);
    if (items.length && items.every(item => item.itemStatus === "CANCELLED")) return "CANCELLED";
    if (statuses.includes("RETURN_REQUESTED")) return "HOLD";
    if (statuses.length && statuses.every(status => ["DELIVERED", "RETURNED", "REFUNDED", "CANCELLED"].includes(status))) return "DELIVERED";
    if (statuses.includes("DISPATCHED")) return "SHIPPED";
    if (statuses.some(status => ["CONFIRMED", "DELIVERED", "RETURN_REQUESTED", "RETURNED", "REFUNDED"].includes(status))) return "CONFIRMED";
    return "PENDING";
}

function rejectForbiddenKycFields(obj) {
    if (!obj || typeof obj !== "object") return;
    for (const key of Object.keys(obj)) {
        const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
        if (FORBIDDEN_KYC_KEYS.has(normalized)) {
            throw caseError("Storing Aadhaar/PAN, cheque, passbook, or bank document images is forbidden", 400, "KYC_DOCUMENT_STORAGE_FORBIDDEN");
        }
    }
}

function isNonRefundableItem(item) {
    const categoryName = String(item?.productSnapshot?.categoryName || "");
    const title = String(item?.productSnapshot?.title || "");
    return NON_REFUNDABLE_RE.test(categoryName) || NON_REFUNDABLE_RE.test(title);
}

function evaluatePolicyWindow({ caseType, reasonCode, supportContactedAt, customerReportedReceiptAt, orderPlacedAt, adminExceptionGranted, adminExceptionReason }) {
    const code = String(reasonCode || "").trim().toUpperCase();
    if (caseType === "CANCELLATION") {
        return { deadlineRuleApplied: "PRE_DISPATCH", deadlinePassed: false };
    }
    if (code === "NOT_AS_SHOWN") {
        if (!customerReportedReceiptAt) {
            throw caseError("customerReportedReceiptAt is required for NOT_AS_SHOWN claims", 400, "RECEIPT_DATE_REQUIRED");
        }
        const elapsedMs = supportContactedAt.getTime() - customerReportedReceiptAt.getTime();
        if (elapsedMs < 0) throw caseError("supportContactedAt cannot precede customerReportedReceiptAt", 400, "INVALID_EVIDENCE_TIMESTAMP");
        const passed = elapsedMs > 24 * 60 * 60 * 1000;
        if (passed && !adminExceptionGranted) {
            throw caseError("Not-as-shown claims must be reported within 24 hours of receipt", 409, "POLICY_WINDOW_EXPIRED");
        }
        if (passed && !adminExceptionReason) {
            throw caseError("adminExceptionReason is required when overriding an expired deadline", 400, "EXCEPTION_REASON_REQUIRED");
        }
        return { deadlineRuleApplied: passed ? "ADMIN_EXCEPTION" : "WITHIN_24H_RECEIPT", deadlinePassed: passed };
    }
    if (code === "DAMAGED_DEFECTIVE") {
        if (!customerReportedReceiptAt) {
            throw caseError("customerReportedReceiptAt is required for DAMAGED_DEFECTIVE claims", 400, "RECEIPT_DATE_REQUIRED");
        }
        const elapsedMs = supportContactedAt.getTime() - customerReportedReceiptAt.getTime();
        if (elapsedMs < 0) throw caseError("supportContactedAt cannot precede customerReportedReceiptAt", 400, "INVALID_EVIDENCE_TIMESTAMP");
        const passed = elapsedMs > 48 * 60 * 60 * 1000;
        if (passed && !adminExceptionGranted) {
            throw caseError("Damaged or defective claims must be reported within 48 hours of receipt", 409, "POLICY_WINDOW_EXPIRED");
        }
        if (passed && !adminExceptionReason) {
            throw caseError("adminExceptionReason is required when overriding an expired deadline", 400, "EXCEPTION_REASON_REQUIRED");
        }
        return { deadlineRuleApplied: passed ? "ADMIN_EXCEPTION" : "WITHIN_48H_RECEIPT", deadlinePassed: passed };
    }
    const elapsedMs = supportContactedAt.getTime() - orderPlacedAt.getTime();
    if (elapsedMs < 0) throw caseError("supportContactedAt cannot precede orderPlacedAt", 400, "INVALID_EVIDENCE_TIMESTAMP");
    const passed = elapsedMs > 7 * 24 * 60 * 60 * 1000;
    if (passed && !adminExceptionGranted) {
        throw caseError("General claims must be reported within 7 days of order placement", 409, "POLICY_WINDOW_EXPIRED");
    }
    if (passed && !adminExceptionReason) {
        throw caseError("adminExceptionReason is required when overriding an expired deadline", 400, "EXCEPTION_REASON_REQUIRED");
    }
    return { deadlineRuleApplied: passed ? "ADMIN_EXCEPTION" : "WITHIN_7D_ORDER", deadlinePassed: passed };
}

function selectOrderItems(order, itemOrderIds) {
    if (!Array.isArray(itemOrderIds) || !itemOrderIds.length || itemOrderIds.length > order.items.length) {
        throw caseError("itemOrderIds must select at least one order item");
    }
    const ids = new Set(itemOrderIds.map(v => String(v || "").trim()).filter(Boolean));
    if (ids.size !== itemOrderIds.length) throw caseError("itemOrderIds must contain unique non-empty strings");
    const items = order.items.filter(item => ids.has(item.itemOrderId));
    if (items.length !== ids.size) throw caseError("One or more selected order items do not exist", 404, "ITEM_NOT_FOUND");
    return { items, ids: [...ids] };
}

async function restoreOrderItemInventory(items, session) {
    const Product = require("../models/Product");
    const { getVariantStock } = require("../services/checkoutCalculator");
    const byProduct = new Map();
    for (const item of items) {
        const list = byProduct.get(String(item.productId)) || [];
        list.push(item);
        byProduct.set(String(item.productId), list);
    }
    for (const [productId, entries] of byProduct) {
        const product = await Product.findById(productId).session(session);
        if (!product) throw caseError("Product not found for inventory restoration", 404);
        for (const entry of entries) {
            const variant = product.variants.find(v => String(v._id) === String(entry.variantId));
            if (!variant) throw caseError("Variant not found for inventory restoration", 409);
            const stock = getVariantStock(variant);
            if (stock === null) throw caseError("Variant stock is invalid", 409);
            variant.stock = stock + Number(entry.quantity);
        }
        product.markModified("variants");
        await product.save({ session });
    }
}

async function computeReconciliation(order, session = null) {
    const capturedPaise = (order.payment?.transactions || [])
        .filter(tx => tx.type === "ADVANCE_CAPTURE" && tx.status === "captured")
        .reduce((sum, tx) => sum + moneyPaise(tx.amount), 0);
    const providerRefundObservedPaise = Number(order.payment?.providerRefundObservedPaise || 0);
    if (!Number.isSafeInteger(providerRefundObservedPaise) || providerRefundObservedPaise < 0) {
        throw caseError("Stored provider refund reconciliation amount is invalid", 409, "REFUND_RECONCILIATION_INVALID");
    }
    const onlineCapturedPaise = Math.max(0, capturedPaise - providerRefundObservedPaise);
    const codCollectedPaise = moneyPaise(order.payment?.codCollected || 0);
    const totalCollectedPaise = onlineCapturedPaise + codCollectedPaise;

    const ledgerQuery = ManualRefundLedger.find({ orderId: order._id }).lean();
    const ledgers = session ? await ledgerQuery.session(session) : await ledgerQuery;
    const activeLedgers = ledgers.filter(l => l.status !== "BANK_TRANSFER_FAILED");
    const totalDeductionsPaise = activeLedgers.reduce((sum, l) => sum + Number(l.deduction?.totalDeductionPaise || 0), 0);
    const totalRefundApprovedPaise = activeLedgers.reduce((sum, l) => sum + Number(l.netRefundPaise || 0), 0);
    const totalRefundCompletedPaise = activeLedgers
        .filter(l => l.status === "BANK_TRANSFER_COMPLETED")
        .reduce((sum, l) => sum + Number(l.netRefundPaise || 0), 0);
    const remainingRefundablePaise = Math.max(0, totalCollectedPaise - totalRefundApprovedPaise - totalDeductionsPaise);

    return {
        onlineCapturedPaise,
        providerRefundObservedPaise,
        codCollectedPaise,
        totalCollectedPaise,
        totalDeductionsPaise,
        totalRefundApprovedPaise,
        totalRefundCompletedPaise,
        remainingRefundablePaise,
    };
}

// GET /api/orders/:id/cases (admin only)
const getOrderCasesAndLedger = async (req, res, next) => {
    try {
        const order = await Order.findOne(orderLookup(req.params.id)).lean();
        if (!order) throw caseError("Order not found", 404, "ORDER_NOT_FOUND");
        const [cases, manualRefunds, reconciliation] = await Promise.all([
            OfflineCase.find({ orderId: order._id }).sort({ createdAt: -1 }).lean(),
            ManualRefundLedger.find({ orderId: order._id }).sort({ createdAt: -1 }).lean(),
            computeReconciliation(order),
        ]);
        return res.json({
            success: true,
            data: {
                cases,
                offlineCollections: order.payment?.offlineCollections || [],
                manualRefunds,
                reconciliation,
            },
        });
    } catch (error) {
        return next(error);
    }
};

// POST /api/orders/:id/cases (admin only)
const createOfflineCase = async (req, res, next) => {
    try {
        const body = req.body || {};
        rejectForbiddenKycFields(body);
        rejectForbiddenKycFields(body.kycChecklist);

        const caseType = String(body.caseType || "").toUpperCase();
        if (!["CANCELLATION", "RETURN", "EXCHANGE"].includes(caseType)) {
            throw caseError("caseType must be CANCELLATION, RETURN, or EXCHANGE");
        }
        const supportChannel = String(body.supportChannel || "EMAIL").toUpperCase();
        if (!["EMAIL", "PHONE", "WHATSAPP", "SUPPORT_TICKET"].includes(supportChannel)) {
            throw caseError("Invalid supportChannel");
        }
        const reasonCode = String(body.reasonCode || "").trim().toUpperCase();
        if (!reasonCode || reasonCode.length > 64) throw caseError("reasonCode is required");
        const supportContactedAt = body.supportContactedAt ? new Date(body.supportContactedAt) : new Date();
        if (Number.isNaN(supportContactedAt.getTime())) throw caseError("Invalid supportContactedAt date");
        const customerReportedReceiptAt = body.customerReportedReceiptAt ? new Date(body.customerReportedReceiptAt) : null;
        if (body.customerReportedReceiptAt && Number.isNaN(customerReportedReceiptAt.getTime())) {
            throw caseError("Invalid customerReportedReceiptAt date");
        }

        const adminExceptionGranted = Boolean(body.adminExceptionGranted);
        const adminExceptionReason = String(body.adminExceptionReason || "").trim();

        const session = await mongoose.startSession();
        let createdCase;
        try {
            await session.withTransaction(async () => {
                const order = await Order.findOne(orderLookup(req.params.id)).session(session);
                if (!order) throw caseError("Order not found", 404, "ORDER_NOT_FOUND");

                const { items, ids } = selectOrderItems(order, body.itemOrderIds);
                if (caseType !== "CANCELLATION" && items.some(isNonRefundableItem)) {
                    throw caseError("Seeds and live plants are non-refundable", 409, "NON_REFUNDABLE_PRODUCT");
                }
                if (caseType === "CANCELLATION" && items.some(item => !["PENDING", "CONFIRMED"].includes(item.itemStatus))) {
                    throw caseError("Only unshipped items can be opened for cancellation", 409, "INVALID_ITEM_STATE");
                }
                if (caseType !== "CANCELLATION" && items.some(item => item.itemStatus !== "DELIVERED")) {
                    throw caseError("Returns and exchanges require delivered items", 409, "INVALID_ITEM_STATE");
                }
                if (customerReportedReceiptAt && customerReportedReceiptAt < order.placedAt) {
                    throw caseError("customerReportedReceiptAt cannot precede order placement", 400, "INVALID_EVIDENCE_TIMESTAMP");
                }

                const windowCheck = evaluatePolicyWindow({
                    caseType,
                    reasonCode,
                    supportContactedAt,
                    customerReportedReceiptAt,
                    orderPlacedAt: order.placedAt,
                    adminExceptionGranted,
                    adminExceptionReason,
                });

                const rc = body.returnCondition || {};
                const caseId = `CASE-${crypto.randomUUID()}`;
                const now = new Date();
                const initialStatus = caseType === "EXCHANGE" ? "EXCHANGE_UNDER_REVIEW" : "SUPPORT_CONTACTED";

                const [doc] = await OfflineCase.create([{
                    caseId,
                    orderId: order._id,
                    orderNumber: order.orderNumber,
                    customerId: String(order.customerId),
                    itemOrderIds: ids,
                    caseType,
                    status: initialStatus,
                    supportChannel,
                    supportContactedAt,
                    supportReference: String(body.supportReference || "").trim().slice(0, 120),
                    reasonCode,
                    reasonNotes: String(body.reasonNotes || "").trim().slice(0, 1000),
                    evidence: {
                        customerReportedReceiptAt,
                        orderPlacedAt: order.placedAt,
                        deadlineRuleApplied: windowCheck.deadlineRuleApplied,
                        deadlinePassed: windowCheck.deadlinePassed,
                        adminExceptionGranted,
                        adminExceptionReason,
                    },
                    returnCondition: {
                        unused: Boolean(rc.unused),
                        undamaged: Boolean(rc.undamaged),
                        originalPackaging: Boolean(rc.originalPackaging),
                        invoiceIncluded: Boolean(rc.invoiceIncluded),
                    },
                    exchangeReview: {
                        requested: caseType === "EXCHANGE",
                        decision: caseType === "EXCHANGE" ? "PENDING" : null,
                    },
                    auditTrail: [{
                        action: "OPEN_CASE",
                        fromStatus: null,
                        toStatus: initialStatus,
                        actorId: String(req.user.id),
                        actorRole: "ADMIN",
                        note: String(body.reasonNotes || `Opened ${caseType} case`).slice(0, 1000),
                        occurredAt: now,
                    }],
                }], { session });
                createdCase = doc;
            }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
        } finally {
            await session.endSession();
        }
        return res.status(201).json({ success: true, data: createdCase });
    } catch (error) {
        if (error?.code && (error?.statusCode || error?.status)) {
            return res.status(error.statusCode || error.status).json({ success: false, code: error.code, message: error.message });
        }
        return next(error);
    }
};

// POST /api/orders/:id/cases/:caseId/transition (admin only)
const transitionOfflineCase = async (req, res, next) => {
    try {
        const body = req.body || {};
        rejectForbiddenKycFields(body);
        const nextStatus = String(body.nextStatus || "").toUpperCase();
        if (!nextStatus) throw caseError("nextStatus is required");

        const session = await mongoose.startSession();
        let updatedCase;
        try {
            await session.withTransaction(async () => {
                const order = await Order.findOne(orderLookup(req.params.id)).session(session);
                if (!order) throw caseError("Order not found", 404, "ORDER_NOT_FOUND");
                const currentCase = await OfflineCase.findOne({ orderId: order._id, caseId: req.params.caseId }).session(session);
                if (!currentCase) throw caseError("Offline case not found", 404, "CASE_NOT_FOUND");
                if (body.version !== undefined && currentCase.version !== body.version) {
                    throw caseError("Case was modified concurrently; reload and retry", 409, "CASE_VERSION_CONFLICT");
                }

                const allowedNext = currentCase.status === "SUPPORT_CONTACTED"
                    ? ALLOWED_CASE_TRANSITIONS.SUPPORT_CONTACTED[currentCase.caseType]
                    : ALLOWED_CASE_TRANSITIONS[currentCase.status];
                if (!allowedNext || !allowedNext.has(nextStatus)) {
                    throw caseError(`Transition from ${currentCase.status} to ${nextStatus} is not permitted`, 409, "INVALID_CASE_TRANSITION");
                }

                const now = new Date();
                const ids = new Set(currentCase.itemOrderIds);
                const selected = order.items.filter(item => ids.has(item.itemOrderId));

                if (nextStatus === "RETURN_APPROVED") {
                    if (selected.some(isNonRefundableItem)) {
                        throw caseError("Seeds and live plants are non-refundable", 409, "NON_REFUNDABLE_PRODUCT");
                    }
                    if (body.returnCondition) {
                        currentCase.returnCondition = {
                            unused: Boolean(body.returnCondition.unused),
                            undamaged: Boolean(body.returnCondition.undamaged),
                            originalPackaging: Boolean(body.returnCondition.originalPackaging),
                            invoiceIncluded: Boolean(body.returnCondition.invoiceIncluded),
                        };
                    }
                    const rc = currentCase.returnCondition;
                    if (!(rc.unused && rc.undamaged && rc.originalPackaging && rc.invoiceIncluded)) {
                        throw caseError("Return must be unused, undamaged, in original packaging, and include the invoice/receipt", 409, "RETURN_CONDITION_NOT_MET");
                    }
                    order.items = order.items.map(item => !ids.has(item.itemOrderId) ? item : {
                        ...plain(item),
                        itemStatus: "RETURN_REQUESTED",
                        return: { ...plain(item.return), status: "REQUESTED", reason: currentCase.reasonNotes || currentCase.reasonCode, requestedAt: now },
                    });
                    order.setOverallStatus("HOLD", { actor: "ADMIN", adminId: req.user.id, itemOrderIds: currentCase.itemOrderIds, note: "Offline return approved" });
                    await order.save({ session });
                } else if (nextStatus === "MANIFEST_ISSUED") {
                    const manifestReference = String(body.manifestReference || "").trim();
                    const hubLocation = String(body.hubLocation || "").trim();
                    if (!manifestReference || !hubLocation) {
                        throw caseError("manifestReference and hubLocation are required to issue a return manifest", 400, "MANIFEST_DETAILS_REQUIRED");
                    }
                    if (/manufacturer/i.test(hubLocation)) {
                        throw caseError("Returns must be directed to a company hub, never to the manufacturer", 400, "RETURN_TO_MANUFACTURER_FORBIDDEN");
                    }
                    currentCase.logistics.manifestReference = manifestReference.slice(0, 120);
                    currentCase.logistics.hubLocation = hubLocation.slice(0, 200);
                    currentCase.logistics.manifestIssuedAt = now;
                } else if (nextStatus === "PARCEL_RECEIVED") {
                    if (!currentCase.logistics?.manifestReference || !currentCase.logistics?.hubLocation) {
                        throw caseError("Return manifest and hub location must be recorded before parcel receipt", 409, "MANIFEST_REQUIRED");
                    }
                    currentCase.logistics.receivedAtHubAt = now;
                } else if (nextStatus === "INSPECTION_APPROVED") {
                    if (!currentCase.logistics?.receivedAtHubAt) {
                        throw caseError("Parcel must be received at hub before inspection approval", 409, "HUB_RECEIPT_REQUIRED");
                    }
                    currentCase.logistics.inspectedAt = now;
                    currentCase.logistics.inspectedBy = String(req.user.id);
                    currentCase.logistics.inspectionPassed = true;
                    currentCase.logistics.inspectionNotes = String(body.inspectionNotes || "").trim().slice(0, 1000);
                    if (!currentCase.logistics.stockRestored) {
                        const unrestored = selected.filter(item => !item.return?.stockRestored && item.itemStatus !== "RETURNED");
                        if (unrestored.length) {
                            await restoreOrderItemInventory(unrestored, session);
                        }
                        currentCase.logistics.stockRestored = true;
                    }
                    order.items = order.items.map(item => !ids.has(item.itemOrderId) ? item : {
                        ...plain(item),
                        itemStatus: "RETURNED",
                        return: { ...plain(item.return), status: "RECEIVED", receivedAt: now, stockRestored: true },
                    });
                    order.setOverallStatus("HOLD", { actor: "ADMIN", adminId: req.user.id, itemOrderIds: currentCase.itemOrderIds, note: "Hub inspection passed; ready for manual refund approval" });
                    await order.save({ session });
                } else if (nextStatus === "INSPECTION_REJECTED") {
                    currentCase.logistics.inspectedAt = now;
                    currentCase.logistics.inspectedBy = String(req.user.id);
                    currentCase.logistics.inspectionPassed = false;
                    currentCase.logistics.inspectionNotes = String(body.inspectionNotes || body.note || "Inspection rejected").trim().slice(0, 1000);
                    order.items = order.items.map(item => !ids.has(item.itemOrderId) ? item : {
                        ...plain(item),
                        itemStatus: "DELIVERED",
                        return: { ...plain(item.return), status: "REJECTED", rejectedAt: now },
                    });
                    await order.save({ session });
                } else if (nextStatus === "CANCEL_APPROVED") {
                    if (selected.some(item => !["PENDING", "CONFIRMED"].includes(item.itemStatus))) {
                        throw caseError("Only unshipped items can be cancelled", 409, "INVALID_ITEM_STATE");
                    }
                    const outstandingShipment = await ShipmentOperation.exists({
                        orderId: order._id,
                        itemOrderIds: { $in: currentCase.itemOrderIds },
                        bookingState: { $in: ["PENDING", "BOOKING", "BOOKED", "UNCERTAIN"] },
                    }).session(session);
                    if (outstandingShipment) {
                        throw caseError("Cancel or reconcile the active carrier shipment before approving the order cancellation", 409, "ACTIVE_SHIPMENT");
                    }
                    if (!currentCase.logistics.stockRestored) {
                        await restoreOrderItemInventory(selected, session);
                        currentCase.logistics.stockRestored = true;
                    }
                    for (const item of selected) {
                        item.itemStatus = "CANCELLED";
                        item.set("cancellation", {
                            status: "CANCELLED",
                            cancelledBy: "ADMIN",
                            reason: currentCase.reasonNotes || currentCase.reasonCode,
                            requestedAt: currentCase.supportContactedAt,
                            cancelledAt: now,
                            carrierVoidStatus: "NOT_REQUIRED",
                        });
                    }
                    refreshAfterCancellation(order);
                    if (order.items.length && order.items.every(item => item.itemStatus === "CANCELLED")) {
                        order.cancelledAt = now;
                        order.stockReserved = false;
                        order.inventoryReservationStatus = "released";
                        order.inventoryReservationReleasedAt = now;
                        if (!["captured", "refunded"].includes(order.payment.status)) order.setPaymentStatus("failed");
                    }
                    order.setOverallStatus(deriveOrderStatus(order), { actor: "ADMIN", adminId: req.user.id, itemOrderIds: currentCase.itemOrderIds, note: "Offline cancellation approved" });
                    if (order.overallStatus === "CANCELLED") {
                        applyCanonicalTrackingUpdate(order, "CANCELLED", { occurredAt: now });
                    }
                    await order.save({ session });
                } else if (nextStatus === "RETURN_REJECTED") {
                    order.items = order.items.map(item => !ids.has(item.itemOrderId) ? item : {
                        ...plain(item),
                        itemStatus: item.itemStatus === "RETURN_REQUESTED" ? "DELIVERED" : item.itemStatus,
                        return: { ...plain(item.return), status: "REJECTED", rejectedAt: now },
                    });
                    const allDeliveredOrCancelled = order.items.every(item => ["DELIVERED", "CANCELLED"].includes(item.itemStatus));
                    order.setOverallStatus(allDeliveredOrCancelled ? "DELIVERED" : "HOLD", {
                        actor: "ADMIN", adminId: req.user.id, itemOrderIds: currentCase.itemOrderIds,
                        note: "Offline return request rejected",
                    });
                    await order.save({ session });
                } else if (nextStatus === "EXCHANGE_APPROVED" || nextStatus === "EXCHANGE_REJECTED") {
                    currentCase.exchangeReview = {
                        requested: true,
                        decision: nextStatus === "EXCHANGE_APPROVED" ? "APPROVED" : "REJECTED",
                        reviewedBy: String(req.user.id),
                        reviewedAt: now,
                        notes: String(body.note || "").trim().slice(0, 500),
                    };
                }

                const prevStatus = currentCase.status;
                currentCase.status = nextStatus;
                currentCase.auditTrail.push({
                    action: `TRANSITION_${nextStatus}`,
                    fromStatus: prevStatus,
                    toStatus: nextStatus,
                    actorId: String(req.user.id),
                    actorRole: "ADMIN",
                    note: String(body.note || "").trim().slice(0, 1000),
                    occurredAt: now,
                });
                await currentCase.save({ session });
                updatedCase = currentCase;
            }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
        } finally {
            await session.endSession();
        }
        void markOrdersChanged();
        void markProductsChanged();
        void markDashboardChanged();
        return res.json({ success: true, data: updatedCase });
    } catch (error) {
        if (error?.name === "VersionError") {
            return res.status(409).json({ success: false, code: "CASE_VERSION_CONFLICT", message: "Case was modified concurrently; reload and retry" });
        }
        if (error?.code && (error?.statusCode || error?.status)) {
            return res.status(error.statusCode || error.status).json({ success: false, code: error.code, message: error.message });
        }
        return next(error);
    }
};

// PATCH /api/orders/:id/cases/:caseId/kyc (admin only)
const updateCaseKycChecklist = async (req, res, next) => {
    try {
        const body = req.body || {};
        rejectForbiddenKycFields(body);
        const allowed = new Set(["verifiedExternally", "externalReference", "notes"]);
        if (Object.keys(body).some(k => !allowed.has(k))) {
            throw caseError("KYC checklist accepts only verifiedExternally, externalReference, and notes", 400, "KYC_DOCUMENT_STORAGE_FORBIDDEN");
        }
        if (typeof body.verifiedExternally !== "boolean") {
            throw caseError("verifiedExternally must be a boolean");
        }

        const order = await Order.findOne(orderLookup(req.params.id)).lean();
        if (!order) throw caseError("Order not found", 404, "ORDER_NOT_FOUND");
        const currentCase = await OfflineCase.findOne({ orderId: order._id, caseId: req.params.caseId });
        if (!currentCase) throw caseError("Offline case not found", 404, "CASE_NOT_FOUND");

        const now = new Date();
        currentCase.kycChecklist = {
            verifiedExternally: body.verifiedExternally,
            verifiedBy: body.verifiedExternally ? String(req.user.id) : null,
            verifiedAt: body.verifiedExternally ? now : null,
            externalReference: String(body.externalReference || "").trim().slice(0, 120),
            notes: String(body.notes || "").trim().slice(0, 500),
        };
        currentCase.auditTrail.push({
            action: "KYC_CHECKLIST_UPDATED",
            fromStatus: currentCase.status,
            toStatus: currentCase.status,
            actorId: String(req.user.id),
            actorRole: "ADMIN",
            note: `KYC external verification: ${body.verifiedExternally}`,
            occurredAt: now,
        });
        await currentCase.save();
        return res.json({ success: true, data: currentCase });
    } catch (error) {
        if (error?.code && (error?.statusCode || error?.status)) {
            return res.status(error.statusCode || error.status).json({ success: false, code: error.code, message: error.message });
        }
        return next(error);
    }
};

// POST /api/orders/:id/offline-collections (admin only)
const recordOfflineCollection = async (req, res, next) => {
    try {
        const body = req.body || {};
        const idempotencyKey = String(req.get("Idempotency-Key") || body.idempotencyKey || "").trim().toLowerCase();
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
            throw caseError("A UUID Idempotency-Key is required", 400, "IDEMPOTENCY_KEY_REQUIRED");
        }
        const collectionType = String(body.collectionType || "").toUpperCase();
        if (!["COD", "PARTIAL_BALANCE"].includes(collectionType)) {
            throw caseError("collectionType must be COD or PARTIAL_BALANCE");
        }
        const amountPaise = moneyPaise(body.amount);
        if (amountPaise <= 0) throw caseError("amount must be greater than zero");

        let result;
        let replayed = false;
        const session = await mongoose.startSession();
        try {
            await session.withTransaction(async () => {
                const order = await Order.findOne(orderLookup(req.params.id)).session(session);
                if (!order) throw caseError("Order not found", 404, "ORDER_NOT_FOUND");
                if (collectionType === "COD" && order.payment.paymentType !== "COD") {
                    throw caseError("COD collection applies only to COD orders", 409, "COLLECTION_TYPE_MISMATCH");
                }
                if (collectionType === "PARTIAL_BALANCE" && order.payment.paymentType !== "PARTIAL") {
                    throw caseError("PARTIAL_BALANCE collection applies only to PARTIAL orders", 409, "COLLECTION_TYPE_MISMATCH");
                }

                const existing = (order.payment.offlineCollections || []).find(c => c.idempotencyKey === idempotencyKey);
                if (existing) {
                    if (existing.amountPaise !== amountPaise || existing.collectionType !== collectionType) {
                        throw caseError("Idempotency key already used for a different offline collection", 409, "IDEMPOTENCY_KEY_REUSED");
                    }
                    result = order;
                    replayed = true;
                    return;
                }

                const codDuePaise = moneyPaise(order.payment.codDue || 0);
                const codCollectedPaise = moneyPaise(order.payment.codCollected || 0);
                if (amountPaise > codDuePaise - codCollectedPaise) {
                    throw caseError("Offline collection exceeds remaining COD/partial balance due", 409, "COLLECTION_EXCEEDS_DUE");
                }

                const now = new Date();
                const nextCodCollectedPaise = codCollectedPaise + amountPaise;
                const onlinePaidPaise = moneyPaise(order.payment.advanceAmountPaid || 0);
                const totalPaidPaise = onlinePaidPaise + nextCodCollectedPaise;
                const currentTotalPaise = moneyPaise(order.financialSummary.currentOrderTotal || 0);
                const remainingPaise = Math.max(0, currentTotalPaise - totalPaidPaise);
                const paidPercentage = currentTotalPaise ? Math.min(100, Math.round((totalPaidPaise / currentTotalPaise) * 10000) / 100) : 100;

                const collectionEntry = {
                    collectionId: `COL-${crypto.randomUUID()}`,
                    idempotencyKey,
                    collectionType,
                    amount: amountPaise / 100,
                    amountPaise,
                    reference: String(body.reference || "").trim().slice(0, 120),
                    notes: String(body.notes || "").trim().slice(0, 500),
                    recordedBy: String(req.user.id),
                    collectedAt: now,
                };

                order.payment = {
                    ...plain(order.payment),
                    codCollected: nextCodCollectedPaise / 100,
                    amountPaid: totalPaidPaise / 100,
                    remainingAmount: remainingPaise / 100,
                    paidPercentage,
                    remainingPercentage: Math.max(0, Math.round((100 - paidPercentage) * 100) / 100),
                    offlineCollections: [...(order.payment.offlineCollections || []), collectionEntry],
                };
                if (remainingPaise === 0 && order.payment.status !== "refunded") {
                    order.payment.status = "captured";
                }
                order.setOverallStatus(order.overallStatus, {
                    actor: "ADMIN",
                    adminId: req.user.id,
                    note: `Offline ${collectionType} collected: INR ${(amountPaise / 100).toFixed(2)}`,
                });
                await order.save({ session });
                result = order;
            }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
        } finally {
            await session.endSession();
        }
        void markOrdersChanged();
        void markDashboardChanged();
        return res.status(replayed ? 200 : 201).json({ success: true, data: result, replayed });
    } catch (error) {
        if (error?.code && (error?.statusCode || error?.status)) {
            return res.status(error.statusCode || error.status).json({ success: false, code: error.code, message: error.message });
        }
        return next(error);
    }
};

// POST /api/orders/:id/manual-refunds (admin only)
const approveManualRefund = async (req, res, next) => {
    try {
        const body = req.body || {};
        rejectForbiddenKycFields(body);
        const idempotencyKey = String(req.get("Idempotency-Key") || body.idempotencyKey || "").trim().toLowerCase();
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
            throw caseError("A UUID Idempotency-Key is required", 400, "IDEMPOTENCY_KEY_REQUIRED");
        }
        const reasonCode = String(body.reasonCode || "").trim().toUpperCase();
        if (!reasonCode || reasonCode.length > 64) throw caseError("reasonCode is required");

        let ledger;
        let replayed = false;
        const session = await mongoose.startSession();
        try {
            await session.withTransaction(async () => {
                const order = await Order.findOne(orderLookup(req.params.id)).session(session);
                if (!order) throw caseError("Order not found", 404, "ORDER_NOT_FOUND");

                const existing = await ManualRefundLedger.findOne({ orderId: order._id, idempotencyKey }).session(session);
                if (existing) {
                    ledger = existing;
                    replayed = true;
                    return;
                }

                if (typeof body.caseId !== "string" || !body.caseId.trim()) {
                    throw caseError("An approved offline case is required before approving a manual refund", 400, "CASE_REQUIRED");
                }
                const linkedCase = await OfflineCase.findOne({ orderId: order._id, caseId: body.caseId.trim() }).session(session);
                if (!linkedCase) throw caseError("Offline case not found", 404, "CASE_NOT_FOUND");
                if (linkedCase.caseType === "RETURN" && linkedCase.status !== "INSPECTION_APPROVED") {
                    throw caseError("Hub inspection approval is required before approving a return refund", 409, "HUB_INSPECTION_REQUIRED");
                }
                if (linkedCase.caseType === "CANCELLATION" && linkedCase.status !== "CANCEL_APPROVED") {
                    throw caseError("Cancellation approval is required before approving a cancellation refund", 409, "CANCELLATION_APPROVAL_REQUIRED");
                }
                if (!["RETURN", "CANCELLATION"].includes(linkedCase.caseType)) {
                    throw caseError("This offline case cannot be refunded", 409, "INVALID_REFUND_CASE_TYPE");
                }

                const { items, ids } = selectOrderItems(order, body.itemOrderIds || linkedCase?.itemOrderIds);
                const caseItemIds = new Set(linkedCase.itemOrderIds.map(String));
                if (ids.some(id => !caseItemIds.has(id)) || ids.length !== caseItemIds.size) {
                    throw caseError("Refund items must match the approved offline case", 409, "REFUND_CASE_ITEMS_MISMATCH");
                }
                if (items.some(isNonRefundableItem)) {
                    throw caseError("Seeds and live plants are non-refundable", 409, "NON_REFUNDABLE_PRODUCT");
                }
                if (items.some(item => !["CANCELLED", "RETURNED"].includes(item.itemStatus))) {
                    throw caseError("Only cancelled or hub-inspected returned items can be refunded", 409, "INVALID_ITEM_STATE");
                }

                const existingItemRefund = await ManualRefundLedger.findOne({
                    orderId: order._id,
                    status: { $ne: "BANK_TRANSFER_FAILED" },
                    itemOrderIds: { $in: ids },
                }).session(session);
                if (existingItemRefund) {
                    throw caseError("At least one selected item already has an active manual refund", 409, "DUPLICATE_ITEM_REFUND");
                }

                const rec = await computeReconciliation(order, session);
                if (rec.totalCollectedPaise <= 0) {
                    throw caseError("Order has no collected online or offline funds to refund", 409, "NO_COLLECTED_FUNDS");
                }

                const onlineItemSum = items.reduce((s, item) => s + moneyPaise(item.advanceAllocatedAtCheckout || 0), 0);
                const codItemSum = rec.codCollectedPaise > 0
                    ? Math.min(rec.codCollectedPaise, items.reduce((s, item) => s + moneyPaise(item.codDueAtCheckout || 0), 0))
                    : 0;
                const defaultGrossPaise = Math.min(rec.remainingRefundablePaise, onlineItemSum + codItemSum);
                if (body.grossAmount !== undefined && body.amountPaise !== undefined) {
                    throw caseError("Provide either grossAmount or amountPaise, not both");
                }
                let grossEligiblePaise = defaultGrossPaise;
                if (body.amountPaise !== undefined) {
                    if (!Number.isSafeInteger(body.amountPaise) || body.amountPaise <= 0) {
                        throw caseError("amountPaise must be a positive integer", 400, "INVALID_REFUND_AMOUNT");
                    }
                    grossEligiblePaise = body.amountPaise;
                } else if (body.grossAmount !== undefined) {
                    grossEligiblePaise = moneyPaise(body.grossAmount);
                }
                if (grossEligiblePaise <= 0 || grossEligiblePaise > rec.remainingRefundablePaise) {
                    throw caseError("Requested refund exceeds remaining collected refundable funds", 409, "REFUND_EXCEEDS_COLLECTED");
                }

                const policy = await getActivePricingPolicy(session);
                const deduction = calculateCancellationDeduction(grossEligiblePaise, reasonCode, policy);
                const netRefundPaise = Math.max(0, grossEligiblePaise - deduction.totalDeductionPaise);
                const refundLedgerId = `MREF-${crypto.randomUUID()}`;
                const now = new Date();

                const [created] = await ManualRefundLedger.create([{
                    refundLedgerId,
                    idempotencyKey,
                    orderId: order._id,
                    orderNumber: order.orderNumber,
                    customerId: String(order.customerId),
                    caseId: linkedCase?.caseId || null,
                    itemOrderIds: ids,
                    reasonCode,
                    sourceType: linkedCase?.caseType === "RETURN" || items.some(i => i.itemStatus === "RETURNED") ? "RETURN" : "CANCELLATION",
                    grossEligiblePaise,
                    deduction: {
                        ...deduction,
                        policySnapshot: pickPolicySnapshot(policy),
                    },
                    netRefundPaise,
                    status: "APPROVED",
                    createdBy: String(req.user.id),
                    auditTrail: [{
                        status: "APPROVED",
                        actorId: String(req.user.id),
                        note: String(body.notes || "Manual bank refund approved").trim().slice(0, 500),
                        bankTransferReference: null,
                        occurredAt: now,
                    }],
                }], { session });
                ledger = created;

                if (linkedCase) {
                    const prev = linkedCase.status;
                    linkedCase.status = "REFUND_APPROVED";
                    linkedCase.auditTrail.push({
                        action: "TRANSITION_REFUND_APPROVED",
                        fromStatus: prev,
                        toStatus: "REFUND_APPROVED",
                        actorId: String(req.user.id),
                        actorRole: "ADMIN",
                        note: `Manual refund approved: ${refundLedgerId}`,
                        occurredAt: now,
                    });
                    await linkedCase.save({ session });
                }

                const refundId = crypto.createHash("sha256").update(`manual_refund:${order._id}:${refundLedgerId}`).digest("hex").slice(0, 36);
                order.payment = {
                    ...plain(order.payment),
                    refunds: [
                        ...(order.payment.refunds || []),
                        {
                            refundId,
                            refundLedgerId,
                            method: "MANUAL_BANK_TRANSFER",
                            providerRefundId: null,
                            providerPaymentId: null,
                            itemOrderIds: ids,
                            amount: netRefundPaise / 100,
                            deductionAmount: deduction.totalDeductionPaise / 100,
                            reason: reasonCode,
                            status: "created",
                            occurredAt: now,
                        },
                    ],
                };
                order.setOverallStatus(order.overallStatus, {
                    actor: "ADMIN",
                    adminId: req.user.id,
                    itemOrderIds: ids,
                    note: `Manual bank refund approved (${refundLedgerId})`,
                });
                await order.save({ session });
            }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
        } finally {
            await session.endSession();
        }
        void markOrdersChanged();
        void markDashboardChanged();
        return res.status(replayed ? 200 : 201).json({ success: true, data: ledger, replayed });
    } catch (error) {
        if (error?.code && (error?.statusCode || error?.status)) {
            return res.status(error.statusCode || error.status).json({ success: false, code: error.code, message: error.message });
        }
        return next(error);
    }
};

// PATCH /api/orders/:id/manual-refunds/:refundLedgerId (admin only)
const updateManualRefundTransfer = async (req, res, next) => {
    try {
        const body = req.body || {};
        rejectForbiddenKycFields(body);
        const nextStatus = String(body.status || "").toUpperCase();
        if (!["BANK_TRANSFER_PENDING", "BANK_TRANSFER_COMPLETED", "BANK_TRANSFER_FAILED"].includes(nextStatus)) {
            throw caseError("status must be BANK_TRANSFER_PENDING, BANK_TRANSFER_COMPLETED, or BANK_TRANSFER_FAILED");
        }
        const bankTransferReference = body.bankTransferReference ? String(body.bankTransferReference).trim().slice(0, 120) : null;
        if (nextStatus === "BANK_TRANSFER_COMPLETED" && !bankTransferReference) {
            throw caseError("bankTransferReference (UTR/NEFT/IMPS) is required when completing a bank transfer", 400, "TRANSFER_REFERENCE_REQUIRED");
        }

        let updatedLedger;
        const session = await mongoose.startSession();
        try {
            await session.withTransaction(async () => {
                const order = await Order.findOne(orderLookup(req.params.id)).session(session);
                if (!order) throw caseError("Order not found", 404, "ORDER_NOT_FOUND");
                const ledger = await ManualRefundLedger.findOne({
                    orderId: order._id,
                    refundLedgerId: req.params.refundLedgerId,
                }).session(session);
                if (!ledger) throw caseError("Manual refund ledger record not found", 404, "REFUND_LEDGER_NOT_FOUND");
                if (ledger.status === "BANK_TRANSFER_COMPLETED") {
                    throw caseError("Completed bank transfer cannot be modified", 409, "INVALID_REFUND_TRANSITION");
                }

                const now = new Date();
                ledger.status = nextStatus;
                ledger.updatedBy = String(req.user.id);
                if (bankTransferReference) ledger.bankTransferReference = bankTransferReference;
                if (nextStatus === "BANK_TRANSFER_PENDING") ledger.transferAttemptedAt = now;
                if (nextStatus === "BANK_TRANSFER_COMPLETED") ledger.transferCompletedAt = now;
                if (nextStatus === "BANK_TRANSFER_FAILED") {
                    ledger.failureReason = String(body.failureReason || "Bank transfer failed").trim().slice(0, 500);
                }
                ledger.auditTrail.push({
                    status: nextStatus,
                    actorId: String(req.user.id),
                    note: String(body.note || "").trim().slice(0, 500),
                    bankTransferReference,
                    occurredAt: now,
                });
                await ledger.save({ session });
                updatedLedger = ledger;

                const mappedRefundStatus = nextStatus === "BANK_TRANSFER_COMPLETED" ? "refunded" : nextStatus === "BANK_TRANSFER_FAILED" ? "failed" : "created";
                order.payment.refunds = (order.payment.refunds || []).map(r => (
                    r.refundLedgerId === ledger.refundLedgerId
                        ? { ...plain(r), status: mappedRefundStatus, bankTransferReference: bankTransferReference || r.bankTransferReference, occurredAt: now }
                        : r
                ));

                if (nextStatus === "BANK_TRANSFER_COMPLETED") {
                    const completedLedgers = await ManualRefundLedger.find({
                        orderId: order._id,
                        status: "BANK_TRANSFER_COMPLETED",
                    }).session(session).lean();
                    const manualRefundPaise = completedLedgers.reduce((s, l) => s + Number(l.netRefundPaise || 0), 0);
                    const onlineCapturedPaise = (order.payment.transactions || [])
                        .filter(tx => tx.type === "ADVANCE_CAPTURE" && tx.status === "captured")
                        .reduce((s, tx) => s + moneyPaise(tx.amount), 0);
                    const totalPaidPaise = onlineCapturedPaise + moneyPaise(order.payment.codCollected || 0);
                    order.financialSummary = {
                        ...plain(order.financialSummary),
                        manualRefundTotal: manualRefundPaise / 100,
                        refundedTotal: manualRefundPaise / 100,
                        netOnlineAmountRetained: Math.max(0, onlineCapturedPaise - manualRefundPaise) / 100,
                    };
                    const refundedIds = new Set(ledger.itemOrderIds);
                    order.items = order.items.map(item => refundedIds.has(item.itemOrderId)
                        ? { ...plain(item), itemStatus: "REFUNDED" }
                        : item);
                    if (totalPaidPaise > 0 && manualRefundPaise >= totalPaidPaise) {
                        order.setPaymentStatus("refunded");
                        order.setOverallStatus("REFUNDED", { actor: "ADMIN", adminId: req.user.id, note: `Manual bank transfer completed (${bankTransferReference})` });
                    }
                }
                await order.save({ session });
            }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
        } finally {
            await session.endSession();
        }
        void markOrdersChanged();
        void markDashboardChanged();
        return res.json({ success: true, data: updatedLedger });
    } catch (error) {
        if (error?.code && (error?.statusCode || error?.status)) {
            return res.status(error.statusCode || error.status).json({ success: false, code: error.code, message: error.message });
        }
        return next(error);
    }
};

module.exports = {
    getOrderCasesAndLedger,
    createOfflineCase,
    transitionOfflineCase,
    updateCaseKycChecklist,
    recordOfflineCollection,
    approveManualRefund,
    updateManualRefundTransfer,
    isNonRefundableItem,
};
