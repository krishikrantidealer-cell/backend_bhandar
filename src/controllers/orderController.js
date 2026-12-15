const Order = require("../models/Order");
const catalogImageDelivery = require("../services/catalogImageDelivery");
const Product = require("../models/Product");
const Category = require("../models/Category");
const Coupon = require("../models/Coupon");
const Cart = require("../models/Cart");
const Customer = require("../models/Customer");
const CheckoutQuote = require("../models/CheckoutQuote");
const PaymentAttempt = require("../models/PaymentAttempt");
const PaymentWebhookEvent = require("../models/PaymentWebhookEvent");
const ManualRefundLedger = require("../models/ManualRefundLedger");
const razorpayClient = require("../services/razorpayClient");
const { getRazorpayConfig } = require("../config/runtimeConfig");
const { getActivePricingPolicy, pickPolicySnapshot, calculateCancellationDeduction } = require("../services/pricingPolicyService");
const { applyCanonicalTrackingUpdate, buildCustomerTrackingView } = require("../services/orderTrackingService");
const { getRedisClient } = require("../config/redis");
const { getNextSequence, orderDateKey } = require("../models/Counter");
const mongoose = require("mongoose");
const crypto = require("crypto");
const logger = require("../config/logger");
const { markDashboardChanged, markProductsChanged, markOrdersChanged } = require("../services/dashboardUpdates");
const { queueVelocityDispatch, canCancelUnshippedOrder } = require("../services/velocityDispatch");
const ShipmentOperation = require("../models/ShipmentOperation");
const { verifyVelocityOrderVoided, requestVelocityOrderCancellation, createVelocityReverseOrder } = require("../services/shippingProviderService");
const { monitoringOrderStatusExpression, monitoringPaymentStatusExpression, adminOrderView, paymentStatus } = require("../services/orderMonitoring");
const { invalidatePublic } = require("../services/publicCache");
const {
    orderError,
    getVariantStock,
    moneyPaise,
    allocatePaise,
    normalizedCheckoutLines,
    hashNormalizedLines,
    hashAddress,
    checkoutAddress,
    calculateOrderTotals,
    buildFinancialSummary,
    buildPaymentSnapshot,
} = require("../services/checkoutCalculator");

async function allocateOrderNumber(now, session) {
    const date = orderDateKey(now);
    const prefix = `ORD-${date}-`;
    // Seed or catch up from existing canonical orders without renumbering them.
    const latest = await Order.findOne({ orderNumber: { $regex: new RegExp(`^${prefix}[0-9]{6}$`) } })
        .sort({ orderNumber: -1 }).select("orderNumber").session(session).lean();
    const minimum = latest ? Number(latest.orderNumber.slice(prefix.length)) + 1 : 1;
    const sequence = await getNextSequence(`orderNumber:${date}`, minimum, session);
    if (sequence > 999999) throw orderError("Today's order sequence has reached its limit", 503);
    return `${prefix}${String(sequence).padStart(6, "0")}`;
}

function normalizeCustomerPhone(value) {
    const digits = String(value || "").replace(/\D/g, "");
    return digits.length >= 10 ? digits.slice(-10) : digits;
}

function customerSnapshotFrom(customer = {}, address = {}) {
    return {
        firstName: String(customer.firstName || address.firstName || "").trim(),
        lastName: String(customer.lastName || address.lastName || "").trim(),
        phoneNumber: String(customer.phoneNumber || address.phoneNumber || "").trim(),
        email: String(customer.email || "").trim().toLowerCase() || null
    };
}

async function checkoutCustomer(req) {
    if (req.user?.role !== "customer") throw orderError("Customer authentication is required", 401);
    const customer = await Customer.findByAnyId(req.user.id);
    if (!customer || customer.accountStatus !== "ACTIVE" || customer.role !== "CUSTOMER") {
        throw orderError("Active customer account required", 403);
    }
    if (!customer.calculateProfileComplete()) throw orderError("Complete your profile and delivery address before checkout", 409);
    return customer;
}

// Address validation helper imported from ../services/checkoutCalculator

function validRazorpaySignature(signature, payload, secret) {
    return razorpayClient.validRazorpaySignature(signature, payload, secret);
}

function escapeRegex(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function orderBelongsToCustomer(order, customer) {
    if (!order || !customer) return false;
    const ids = new Set(Customer.idValues(customer._id).map(String));
    return ids.has(String(order.customerId));
}

// Pricing and allocation helpers imported from ../services/checkoutCalculator


async function adjustInventoryForLineItems(lineItems, direction, session) {
    const grouped = new Map();
    for (const item of lineItems) {
        // Mongoose subdocuments do not expose schema fields through object spread.
        const normalizedItem = typeof item?.toObject === "function" ? item.toObject() : item;
        const key = `${normalizedItem.productId}:${normalizedItem.variantId}`;
        const entry = grouped.get(key) || { ...normalizedItem, quantity: 0 };
        entry.quantity += Number(normalizedItem.quantity);
        grouped.set(key, entry);
    }
    const byProduct = new Map();
    for (const entry of grouped.values()) {
        const list = byProduct.get(String(entry.productId)) || [];
        list.push(entry);
        byProduct.set(String(entry.productId), list);
    }

    for (const [productId, entries] of byProduct) {
        const product = await Product.findById(productId).session(session);
        if (!product) throw orderError("A product in this order is no longer available", 404);
        for (const entry of entries) {
            const variant = product.variants.find(v => String(v._id) === String(entry.variantId));
            if (!variant || (direction < 0 && (!variant.isActive || product.status !== "ACTIVE" || product.isDeleted))) throw orderError("A selected product variant is no longer available", 409);
            const stock = getVariantStock(variant);
            if (stock === null) throw orderError("Stock is not configured for a product variant in this order", 409);
            if (direction < 0 && stock < entry.quantity) {
                throw orderError(`Insufficient stock for ${product.title} (${variant.option || variant.sku || "selected pack"}). ${stock} unit(s) remain.`, 409);
            }
            const nextStock = stock + direction * entry.quantity;
            variant.stock = nextStock;
        }
        product.markModified("variants");
        await product.save({ session });
    }
}

// Financial summary and payment snapshot helpers imported from ../services/checkoutCalculator

function providerId(value, prefix) {
    if (typeof value !== "string" || !new RegExp("^" + prefix + "_[a-zA-Z0-9]+$").test(value)) throw orderError("Invalid payment provider identifier");
    return value;
}

async function verifiedPayment(order, paymentId) {
    providerId(paymentId, "pay");
    const payment = await razorpayClient.fetchPayment(paymentId);
    if (payment.order_id !== order.payment.providerOrderId
        || payment.amount !== moneyPaise(order.payment.advanceAmountDue)
        || payment.currency !== "INR") {
        throw orderError("Payment identity, amount, currency or state does not match this checkout", 409);
    }
    return payment;
}

async function paymentTransaction(work) {
    const session = await mongoose.startSession();
    try { return await session.withTransaction(() => work(session), { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } }); }
    finally { await session.endSession(); }
}

function captureRecord(payment, eventId) {
    return { transactionId: "capture_" + payment.id, type: "ADVANCE_CAPTURE", amount: payment.amount / 100,
        status: "captured", provider: "RAZORPAY", providerPaymentId: payment.id,
        ...(eventId ? { providerEventId: eventId } : {}), occurredAt: new Date() };
}

function plain(value) {
    return value && typeof value.toObject === "function" ? value.toObject() : (value || {});
}

async function settleRazorpayPayment(orderId, payment, eventId) {
    // Razorpay is used only to collect checkout payments. If the merchant performs
    // an exceptional refund in the Razorpay dashboard, flag the order for Admin
    // reconciliation; never query or initiate provider refunds from this flow.
    const providerRefundObserved = Number(payment.amount_refunded || 0) > 0 || payment.status === "refunded";
    const providerRefundedPaise = Number(payment.amount_refunded || 0);
    // Do not honour an expired quote even when the sweep has not executed yet.
    await releaseRazorpayReservation(orderId);
    const result = await paymentTransaction(async session => {
        const order = await Order.findById(orderId).session(session);
        if (!order || order.payment.providerOrderId !== payment.order_id) throw orderError("Payment reservation was not found", 409);
        const transactions = [...(order.payment.transactions || [])];
        const captured = transactions.find(tx => tx.type === "ADVANCE_CAPTURE" && tx.providerPaymentId === payment.id);
        if (!["captured", "refunded"].includes(payment.status)) {
            if (["captured", "refunded"].includes(order.payment.status) || order.inventoryReservationStatus !== "reserved") return { order, late: false };
            const type = payment.status === "authorized" ? "AUTHORIZATION" : payment.status === "failed" ? "PAYMENT_FAILED" : null;
            if (!type || transactions.some(tx => tx.type === type && tx.providerPaymentId === payment.id)) return { order, late: false };
            transactions.push({ transactionId: type.toLowerCase() + "_" + payment.id, type, amount: payment.amount / 100,
                status: payment.status, provider: "RAZORPAY", providerPaymentId: payment.id,
                ...(eventId ? { providerEventId: eventId } : {}), occurredAt: new Date() });
            // A stale failed attempt cannot downgrade a later authorization.
            order.setPaymentStatus(order.payment.status === "authorized" && payment.status === "failed" ? "authorized" : payment.status, { transactions });
            await order.save({ session });
            return { order, late: false };
        }
        if (captured) {
            if (providerRefundObserved) {
                const processedWebhookRefundsPaise = (order.payment.providerRefundObservations || [])
                    .filter(refund => refund.status === "processed")
                    .reduce((sum, refund) => sum + refund.amountPaise, 0);
                order.payment.providerRefundObservedPaise = Math.max(Number(order.payment.providerRefundObservedPaise || 0),
                    providerRefundedPaise, processedWebhookRefundsPaise);
                order.financialSummary = { ...plain(order.financialSummary),
                    netOnlineAmountRetained: Math.max(0, moneyPaise(order.financialSummary.onlineAmountCaptured || captured.amount)
                        - order.payment.providerRefundObservedPaise) / 100 };
                if (order.overallStatus !== "HOLD") order.setOverallStatus("HOLD", { note: "Razorpay dashboard refund detected; Admin reconciliation required" });
                await order.save({ session });
            }
            return { order, late: order.inventoryReservationStatus === "released" };
        }
        if (transactions.some(tx => tx.type === "ADVANCE_CAPTURE")) throw orderError("Checkout already has a different captured payment; administrator reconciliation required", 409);
        if (order.inventoryReservationStatus === "reserved") {
            assertReservationDeadline(order);
            if (order.items.some(item => item.itemStatus === "CANCELLED")) {
                throw Object.assign(orderError("Partially cancelled reservation cannot be captured", 409), { code: "RESERVATION_PARTIALLY_CANCELLED" });
            }
        }
        if (!["reserved", "released"].includes(order.inventoryReservationStatus)) throw orderError("Checkout cannot accept this capture", 409);
        transactions.push(captureRecord(payment, eventId));
        const processedWebhookRefundsPaise = (order.payment.providerRefundObservations || [])
            .filter(refund => refund.status === "processed")
            .reduce((sum, refund) => sum + refund.amountPaise, 0);
        const totalProviderRefundObservedPaise = Math.max(providerRefundedPaise, processedWebhookRefundsPaise);
        if (totalProviderRefundObservedPaise > payment.amount) throw orderError("Provider refund amount exceeds the payment", 409);
        const netCapturedPaise = payment.amount - totalProviderRefundObservedPaise;
        order.setPaymentStatus("captured", { transactions, amountPaid: netCapturedPaise / 100,
            advanceAmountPaid: netCapturedPaise / 100, providerRefundObservedPaise: totalProviderRefundObservedPaise });
        order.financialSummary = { ...plain(order.financialSummary), onlineAmountCaptured: payment.amount / 100,
            netOnlineAmountRetained: netCapturedPaise / 100 };
        const late = order.inventoryReservationStatus === "released";
        if (late) {
            const refundId = crypto.createHash("sha256").update("late_refund:" + payment.id).digest("hex").slice(0, 36);
            const remaining = payment.amount - totalProviderRefundObservedPaise;
            if (!Number.isSafeInteger(remaining) || remaining < 0) throw orderError("Provider refund amount exceeds the payment", 409);
            if (remaining) {
                const refundLedgerId = `MREF-${crypto.randomUUID()}`;
                order.payment.refunds = [...(order.payment.refunds || []), {
                    refundId,
                    refundLedgerId,
                    method: "MANUAL_BANK_TRANSFER",
                    providerRefundId: null,
                    providerPaymentId: payment.id,
                    itemOrderIds: order.items.map(item => item.itemOrderId),
                    amount: remaining / 100,
                    deductionAmount: 0,
                    reason: "LATE_PAYMENT",
                    status: "created",
                    occurredAt: new Date(),
                }];
                await ManualRefundLedger.create([{
                    refundLedgerId,
                    idempotencyKey: `late_payment:${payment.id}`,
                    orderId: order._id,
                    orderNumber: order.orderNumber,
                    customerId: String(order.customerId),
                    caseId: null,
                    itemOrderIds: order.items.map(item => item.itemOrderId),
                    reasonCode: "LATE_PAYMENT",
                    sourceType: "LATE_PAYMENT",
                    grossEligiblePaise: remaining,
                    deduction: { enabled: false, eligiblePaidPaise: remaining, gatewayFeePaise: 0, gstOnGatewayFeePaise: 0, totalDeductionPaise: 0, policySnapshot: null },
                    netRefundPaise: remaining,
                    status: "APPROVED",
                    createdBy: "SYSTEM",
                    auditTrail: [{ status: "APPROVED", actorId: "SYSTEM", note: "Late capture after reservation release; manual bank refund required", occurredAt: new Date() }],
                }], { session });
            }
            order.setOverallStatus("HOLD", { note: "Late capture recorded; manual bank refund pending" });
        } else if (providerRefundObserved) {
            order.setOverallStatus("HOLD", { note: "Razorpay dashboard refund detected; Admin reconciliation required" });
        } else {
            order.inventoryReservationStatus = "confirmed";
            const total = moneyPaise(order.financialSummary.currentOrderTotal);
            const paidPercentage = total ? Math.round(payment.amount / total * 10000) / 100 : 100;
            order.setPaymentStatus("captured", { remainingAmount: order.payment.codDue, paidPercentage, remainingPercentage: Math.max(0, 100 - paidPercentage) });
            order.items = order.items.map(item => ({ ...item, itemStatus: "CONFIRMED" }));
            order.setOverallStatus("CONFIRMED", { note: "Verified payment captured" });
            order.velocityDispatch = { state: "PENDING" };
            const cart = order.checkoutMode === "BUY_NOW" ? null : await Cart.findOne({ customerId: order.customerId }).session(session);
            if (cart) {
                const quantities = new Map(order.items.map(item => [String(item.productId) + ":" + String(item.variantId), item.quantity]));
                for (const item of cart.items) item.quantity = Math.max(0, item.quantity - (quantities.get(String(item.productId) + ":" + String(item.variantId)) || 0));
                cart.items = cart.items.filter(item => item.quantity > 0);
                if (!cart.items.length) cart.couponCode = "";
                await cart.save({ session });
            }
            const customer = await Customer.updateOne({ _id: { $in: Customer.idValues(order.customerId) }, role: "CUSTOMER", accountStatus: "ACTIVE" },
                { $inc: { totalOrders: 1, version: 1 } }, { session });
            if (customer.matchedCount !== 1) throw orderError("Paid checkout customer was not found", 409);
            if (order.coupon?.code) {
                const coupon = await Coupon.updateOne({ code: order.coupon.code }, { $inc: { timesUsed: 1, version: 1 } }, { session });
                if (coupon.matchedCount !== 1) throw orderError("Paid checkout coupon was not found", 409);
            }
        }
        await order.save({ session });
        return { order, late };
    }).catch(async error => {
        if (!["RESERVATION_EXPIRED", "RESERVATION_PARTIALLY_CANCELLED"].includes(error.code)) throw error;
        if (error.code === "RESERVATION_PARTIALLY_CANCELLED") {
            await releaseRazorpayReservation(orderId, { expiredOnly: false, reason: "PARTIALLY_CANCELLED_RESERVATION" });
        } else {
            await releaseRazorpayReservation(orderId);
        }
        return settleRazorpayPayment(orderId, payment, eventId);
    });
    const finalStatus = result.order?.payment?.status;
    if (finalStatus) {
        await syncPaymentAttempt(orderId, {
            providerPaymentId: payment.id,
            status: ["created", "authorized", "captured", "failed", "refunded"].includes(finalStatus) ? finalStatus : "captured",
        });
    }
    if (result.order?.velocityDispatch?.state === "PENDING") await queueVelocityDispatch(orderId);
    return result;
}

async function reconcilePendingRazorpayRefunds() {
    // Provider refund APIs are disabled; pending manual refunds are managed by Admin via ManualRefundLedger.
    return 0;
}

async function releaseRazorpayReservation(orderId, { expiredOnly = true, reason = "PAYMENT_RESERVATION_EXPIRED" } = {}) {
    const session = await mongoose.startSession();
    let released = false;
    try {
        released = Boolean(await session.withTransaction(async () => {
            const query = { _id: orderId, inventoryReservationStatus: "reserved",
                "payment.status": { $nin: ["captured", "refunded"] } };
            if (expiredOnly) query.inventoryReservationExpiresAt = { $lte: new Date() };
            const order = await Order.findOne(query).session(session);
            if (!order) return false;
            await adjustInventoryForLineItems(order.items.filter(item => item.itemStatus !== "CANCELLED"), 1, session);
            const now = new Date();
            order.inventoryReservationStatus = "released";
            order.inventoryReservationReleasedAt = now;
            order.stockReserved = false;
            order.cancelledAt = now;
            order.items = order.items.map(item => item.itemStatus === "CANCELLED" ? item : ({ ...plain(item), itemStatus: "CANCELLED",
                cancellation: { ...plain(item.cancellation), status: "CANCELLED", cancelledBy: "SYSTEM",
                    reason, cancelledAt: now } }));
            order.setOverallStatus("CANCELLED", { note: reason });
            order.setPaymentStatus("failed", { codDue: 0, remainingAmount: 0, remainingPercentage: 0 });
            order.financialSummary = { ...plain(order.financialSummary),
                cancelledAmount: order.financialSummary?.originalOrderTotal || 0, currentOrderTotal: 0, codDue: 0 };
            await order.save({ session });
            return true;
        }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } }));
    } finally { await session.endSession(); }
    if (released) {
        await syncPaymentAttempt(orderId, {
            status: reason === "PAYMENT_RESERVATION_EXPIRED" ? "expired" : "failed",
            lastErrorCode: reason,
        });
    }
    return released;
}

async function releaseExpiredRazorpayReservations() {
    const expired = await Order.find({ inventoryReservationStatus: "reserved",
        inventoryReservationExpiresAt: { $lte: new Date() }, "payment.status": { $nin: ["captured", "refunded"] } })
        .select("_id").limit(100).lean();
    let releasedCount = 0, failure;
    for (const { _id } of expired) {
        try { if (await releaseRazorpayReservation(_id)) releasedCount += 1; }
        catch (error) {
            failure = error;
            logger.error("orders.reservation_release_failed", { errorName: error?.name });
        }
    }
    if (releasedCount) {
        void markDashboardChanged();
        void markProductsChanged();
        void markOrdersChanged();
    }
    if (failure) throw failure;
    return releasedCount;
}


// Populate the display image from the immutable product snapshot when available.
async function hydrateOrderImages(orders) {
    if (!orders) return orders;
    const isSingle = !Array.isArray(orders);
    const orderList = isSingle ? [orders] : orders;

    const missingProductIds = [];
    for (const ord of orderList) {
        if (ord && Array.isArray(ord.items)) {
            for (const item of ord.items) {
                if ((!item.productSnapshot?.imageObjectName || !String(item.productSnapshot.imageObjectName).trim()) && item.productId && mongoose.Types.ObjectId.isValid(String(item.productId))) {
                    missingProductIds.push(item.productId.toString());
                }
            }
        }
    }

    try {
        const uniqueIds = Array.from(new Set(missingProductIds));
        const products = uniqueIds.length ? await Product.find({ _id: { $in: uniqueIds } }).select("productImages").lean() : [];
        const productMap = new Map();

        for (const prod of products) {
            const firstImage = prod.productImages?.slice().sort((a, b) => a.displayOrder - b.displayOrder)[0];
            const defaultImg = firstImage?.lowObjectName || firstImage?.midObjectName || firstImage?.originalObjectName || "";
            productMap.set(prod._id.toString(), { defaultImg });
        }

        for (const ord of orderList) {
            if (ord && Array.isArray(ord.items)) {
                for (const item of ord.items) {
                    if ((!item.productSnapshot?.imageObjectName || !String(item.productSnapshot.imageObjectName).trim()) && item.productId && productMap.has(item.productId.toString())) {
                        const prodInfo = productMap.get(item.productId.toString());
                        const foundImg = prodInfo.defaultImg;
                        if (foundImg) {
                            item.productSnapshot = { ...(item.productSnapshot || {}), imageObjectName: foundImg };
                        }
                    }
                }
            }
        }
    } catch (e) {
        console.error("Order image hydration notice:", e.message);
    }

    const { sign } = catalogImageDelivery({ optional: true });
    await Promise.all(orderList.flatMap(order => Array.from(order?.items || [], async item => {
        if (item.productSnapshot?.imageObjectName) {
            item.productSnapshot.imageObjectName = await sign(item.productSnapshot.imageObjectName);
        }
    })));
    return orders;
}

// GET /api/orders (Protected: Admin Only)
// Query params: ?page=1&limit=20&search=<text>&paymentStatus=<status>&fulfillmentStatus=<status>
const getAllOrders = async (req, res, next) => {
    try {
        const { page = 1, limit = 20, search, orderStatus, paymentDisplayStatus, paymentMethod, from, to } = req.query;

        const filter = {};
        if (paymentMethod) filter["payment.paymentType"] = String(paymentMethod).toUpperCase();
        const displayFilters = [];
        if (orderStatus) displayFilters.push({ $eq: [monitoringOrderStatusExpression(), orderStatus.toUpperCase()] });
        if (paymentDisplayStatus) displayFilters.push({ $eq: [monitoringPaymentStatusExpression(), paymentDisplayStatus.toUpperCase()] });
        if (displayFilters.length) filter.$expr = { $and: displayFilters };
        if (from || to) {
            const parseDate = value => {
                if (!value) return null;
                const date = new Date(`${value}T00:00:00.000+05:30`);
                if (!Number.isFinite(date.getTime()) || orderDateKey(date) !== value.replaceAll("-", "")) {
                    const error = new Error("Request validation failed");
                    error.code = "REQUEST_VALIDATION";
                    error.validationIssues = ["Use valid India time zone calendar dates for from and to"];
                    throw error;
                }
                return date;
            };
            const start = parseDate(from);
            const end = parseDate(to);
            if (start && end && start > end) {
                const error = new Error("Request validation failed");
                error.code = "REQUEST_VALIDATION";
                error.validationIssues = ["from must be on or before to"];
                throw error;
            }
            filter.createdAt = {};
            if (start) filter.createdAt.$gte = start;
            if (end) {
                end.setUTCDate(end.getUTCDate() + 1);
                filter.createdAt.$lt = end;
            }
        }
        if (search?.trim()) {
            const escaped = escapeRegex(search.trim());
            const searchRegex = new RegExp(escaped, "i");
            filter.$or = [
                { orderNumber: searchRegex },
                { "customerSnapshot.firstName": searchRegex },
                { "customerSnapshot.lastName": searchRegex },
                { "customerSnapshot.phoneNumber": searchRegex },
                { "customerSnapshot.email": searchRegex },
                { "shippingAddress.firstName": searchRegex },
                { "shippingAddress.lastName": searchRegex },
                { "shippingAddress.phoneNumber": searchRegex }
            ];
            for (const source of ["customerSnapshot", "shippingAddress"]) {
                filter.$or.push({ $expr: { $regexMatch: {
                    input: { $concat: [{ $ifNull: [`$${source}.firstName`, ""] }, " ", { $ifNull: [`$${source}.lastName`, ""] }] },
                    regex: escaped, options: "i",
                } } });
            }
        }

        const skip = (Number(page) - 1) * Number(limit);

        const [total, summaryRows] = await Promise.all([
            Order.countDocuments(filter),
            Order.aggregate([
                { $match: filter },
                {
                    $group: {
                        _id: null,
                        totalValue: { $sum: { $ifNull: ["$financialSummary.currentOrderTotal", 0] } },
                        pendingCount: { $sum: { $cond: [{ $eq: ["$overallStatus", "PENDING"] }, 1, 0] } },
                        confirmedCount: { $sum: { $cond: [{ $eq: ["$overallStatus", "CONFIRMED"] }, 1, 0] } },
                        shippedCount: { $sum: { $cond: [{ $eq: ["$overallStatus", "SHIPPED"] }, 1, 0] } },
                        deliveredCount: { $sum: { $cond: [{ $eq: ["$overallStatus", "DELIVERED"] }, 1, 0] } },
                    }
                }
            ])
        ]);
        const summary = summaryRows[0]
            ? {
                totalValue: Math.round((summaryRows[0].totalValue || 0) * 100) / 100,
                pendingCount: summaryRows[0].pendingCount || 0,
                confirmedCount: summaryRows[0].confirmedCount || 0,
                shippedCount: summaryRows[0].shippedCount || 0,
                deliveredCount: summaryRows[0].deliveredCount || 0,
            }
            : { totalValue: 0, pendingCount: 0, confirmedCount: 0, shippedCount: 0, deliveredCount: 0 };
        const orders = skip >= total ? [] : await Order.find(filter)
            .sort({ createdAt: -1, _id: -1 }).skip(skip).limit(Number(limit));

        await hydrateOrderImages(orders);

        res.json({
            success: true,
            total,
            page: Number(page),
            limit: Number(limit),
            pages: Math.ceil(total / Number(limit)),
            summary,
            data: orders.map(adminOrderView)
        });
    } catch (error) {
        return next(error);
    }
};

// GET /api/orders/:id
// Protected: Accessible to Order Owner or Admin
const getOrderById = async (req, res, next) => {
    try {
        const order = await Order.findOne(orderLookup(req.params.id));

        if (!order) {
            return res.status(404).json({ success: false, message: "Order not found" });
        }

        const isAdmin = Boolean(req.user?.role === "admin");
        const customer = !isAdmin && req.user?.role === "customer"
            ? await Customer.findByAnyId(req.user.id)
            : null;
        const isOwner = orderBelongsToCustomer(order, customer);

        if (!isAdmin && !isOwner) {
            return res.status(req.user ? 403 : 401).json({
                success: false,
                message: req.user ? "Forbidden: Access to this order is denied" : "Authentication required to view order details"
            });
        }

        await hydrateOrderImages(order);

        res.json({ success: true, data: isAdmin ? adminOrderView(order) : customerOrderView(order) });
    } catch (error) {
        return next(error);
    }
};

async function fetchCustomerOrderHistory(customer, query = {}) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(query.limit) || 10));
    const filter = {
        customerId: { $in: Customer.idValues(customer._id).map(String) }
    };

    const total = await Order.countDocuments(filter);
    const pages = Math.ceil(total / limit);
    // Avoid issuing a deep-skip query for an out-of-range (or hostile) page number.
    if (page > Math.max(1, pages)) {
        return { success: true, total, count: total, page, limit, pages, data: [], orders: [] };
    }
    const orders = await Order.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit);

    await hydrateOrderImages(orders);

    const visibleOrders = orders.map(order => {
        const view = customerOrderView(order);
        const status = view.tracking?.status || "ORDER_PLACED";
        const customerStatus = status === "CONFIRMED" ? "PROCESSING"
            : status === "ORDER_PLACED" ? "PENDING"
                : status;
        return { ...view, customerDisplayStatus: customerStatus };
    });
    return { success: true, total, count: total, page, limit, pages, data: visibleOrders, orders: visibleOrders };
}

// GET /api/orders/me
const getMyOrders = async (req, res, next) => {
    try {
        const customer = await Customer.findByAnyId(req.user.id);
        if (!customer || customer.role !== "CUSTOMER" || customer.accountStatus !== "ACTIVE") {
            return res.status(403).json({ success: false, message: "Active customer account required" });
        }
        return res.json(await fetchCustomerOrderHistory(customer, req.query));
    } catch (error) {
        return next(error);
    }
};

// GET /api/orders/customer/:emailOrPhone
// Accessible to Self (compatibility route)
const getOrdersByCustomer = async (req, res, next) => {
    try {
        const customer = await Customer.findByAnyId(req.user.id);
        if (!customer || customer.role !== "CUSTOMER" || customer.accountStatus !== "ACTIVE") {
            return res.status(403).json({ success: false, message: "Active customer account required" });
        }
        const requested = String(req.params.emailOrPhone || "").trim();
        const requestedEmail = requested.toLowerCase();
        const requestedPhone = normalizeCustomerPhone(requested);
        const matchesEmail = Boolean(customer.email && requestedEmail === String(customer.email).trim().toLowerCase());
        const matchesPhone = Boolean(customer.phoneNumber && requestedPhone && requestedPhone === normalizeCustomerPhone(customer.phoneNumber));
        if (!matchesEmail && !matchesPhone) {
            return res.status(403).json({ success: false, message: "Order history can only be viewed for the signed-in customer" });
        }

        return res.json(await fetchCustomerOrderHistory(customer, req.query));
    } catch (error) {
        return next(error);
    }
};

const RESERVATION_TTL_MS = 15 * 60 * 1000;
const PAYMENT_INIT_LOCK_SECONDS = 60;
const WEBHOOK_PROCESSING_LEASE_MS = 5 * 60 * 1000;

async function syncPaymentAttempt(orderId, update) {
    try {
        await PaymentAttempt.updateOne({ orderId }, { $set: update, $inc: { version: 1 } });
    } catch (error) {
        logger.warn("payments.attempt_sync_failed", { errorName: error?.name });
    }
}

async function initializeProviderOrder(reservation, res, replayed) {
    const config = getRazorpayConfig(process.env);
    const redis = await getRedisClient();
    const key = "payment-init:" + reservation._id;
    const owner = crypto.randomUUID();
    if (await redis.set(key, owner, { NX: true, EX: PAYMENT_INIT_LOCK_SECONDS }) !== "OK") {
        res.set("Retry-After", "1");
        return res.status(202).json({ success: true, code: "PAYMENT_INITIALIZATION_PENDING",
            orderNumber: reservation.orderNumber, retryAfterSeconds: 1, operation: { replayed: true } });
    }
    try {
        let current = await Order.findById(reservation._id);
        const confirmedResponse = order => res.json({ success: true, keyId: config.keyId,
            orderNumber: order.orderNumber, razorpayOrderId: order.payment.providerOrderId,
            amount: moneyPaise(order.payment.advanceAmountDue), currency: "INR", paymentAlreadyConfirmed: true,
            operation: { replayed: true } });
        if (current.inventoryReservationStatus === "confirmed" && current.payment.status === "captured") return confirmedResponse(current);
        if (current.inventoryReservationStatus !== "reserved" || current.inventoryReservationExpiresAt <= new Date()) {
            await releaseRazorpayReservation(current._id);
            throw orderError("This checkout is no longer awaiting payment; start a fresh checkout", 409, "RESERVATION_EXPIRED");
        }
        const amount = moneyPaise(current.payment.advanceAmountDue);
        const receipt = "kb_" + current._id;
        let provider;
        if (current.payment.providerOrderId) {
            provider = { id: current.payment.providerOrderId, entity: "order", amount, currency: "INR", receipt };
        } else {
            provider = await razorpayClient.findOrderByReceipt({ receipt, amountPaise: amount });
            if (!provider) {
                try {
                    provider = await razorpayClient.createOrder({ amountPaise: amount, currency: "INR", receipt });
                } catch (error) {
                    if (error.code === "RAZORPAY_REJECTED") {
                        await releaseRazorpayReservation(current._id, { expiredOnly: false, reason: "PAYMENT_PROVIDER_REJECTED" });
                        throw error;
                    }
                    provider = await razorpayClient.findOrderByReceipt({ receipt, amountPaise: amount }).catch(() => null);
                    if (!provider) {
                        await syncPaymentAttempt(current._id, { lastErrorCode: error.code || "RAZORPAY_UNAVAILABLE" });
                        throw error;
                    }
                }
            }
            // Persist the provider ID even if expiry won the race, so a late
            // payment event can still be reconciled to its original reservation.
            try {
                const linked = await Order.findOneAndUpdate({ _id: current._id, "payment.providerOrderId": null },
                    { $set: { "payment.providerOrderId": provider.id, "payment.provider": "RAZORPAY" }, $inc: { version: 1 } }, { new: true });
                current = linked || await Order.findById(current._id);
                await syncPaymentAttempt(current._id, {
                    providerOrderId: provider.id,
                    status: "provider_order_created",
                    lastErrorCode: null,
                });
            } catch (error) {
                if (error.code === 11000) throw orderError("Conflicting payment provider order identity", 502);
                throw error;
            }
            if (current.payment.providerOrderId !== provider.id) throw orderError("Payment order changed during initialization", 409);
        }
        // Always re-read state: another worker may have expired the reservation
        // while the provider request was in flight.
        current = await Order.findById(current._id);
        if (current.inventoryReservationStatus === "confirmed" && current.payment.status === "captured") return confirmedResponse(current);
        if (current.inventoryReservationStatus !== "reserved" || current.inventoryReservationExpiresAt <= new Date()) {
            await releaseRazorpayReservation(current._id);
            throw orderError("This reservation has expired or is no longer active; start a fresh checkout", 409, "RESERVATION_EXPIRED");
        }
        return res.json({ success: true, keyId: config.keyId, order: provider,
            orderNumber: current.orderNumber, razorpayOrderId: provider.id, amount, currency: "INR",
            reservationExpiresAt: current.inventoryReservationExpiresAt.toISOString(), operation: { replayed } });
    } finally {
        try { await redis.eval("if redis.call('GET',KEYS[1]) == ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0",
            { keys: [key], arguments: [owner] }); }
        catch (error) { logger.error("orders.payment_init_lock_release_failed", { errorName: error?.name }); }
    }
}

// Reserve local inventory durably before making any external provider request.
const createRazorpayOrder = async (req, res, next) => {
    try {
        const customer = await checkoutCustomer(req);
        // Preserve early address errors for existing callers.
        await checkoutAddress(req.body?.shippingAddress, customer);
        const { input, idempotencyKey } = checkoutRequest(req);
        const paymentType = String(req.body.paymentType || "PREPAID").toUpperCase();
        if (!["PREPAID", "PARTIAL"].includes(paymentType)) throw orderError("Choose PREPAID or PARTIAL payment");
        const rawPercentage = req.body.advancePercentage;
        if (rawPercentage !== undefined && rawPercentage !== null
            && (!["number", "string"].includes(typeof rawPercentage) || String(rawPercentage).trim() === "" || !Number.isFinite(Number(rawPercentage)))) throw orderError("Invalid advance percentage");
        const percentage = rawPercentage == null ? null : Number(rawPercentage);
        if (paymentType === "PREPAID" && percentage !== null && percentage !== 100) throw orderError("PREPAID requires 100 percent payment");
        if (!getRazorpayConfig(process.env).configured) throw orderError("Payment initialization is not configured", 503);
        let reservation, replayed, cartIntent;
        const customerId = String(customer._id);
        for (let attempt = 0; attempt < 6; attempt += 1) {
            const session = await mongoose.startSession();
            try {
                await session.withTransaction(async () => {
                    const owner = await Customer.findByAnyId(customerId).session(session);
                    if (!owner || owner.role !== "CUSTOMER" || owner.accountStatus !== "ACTIVE") throw orderError("Active customer account required", 403);
                    const existing = await Order.findOne({ customerId, idempotencyKey }).session(session);
                    if (existing) {
                        await assertCheckoutReplay(existing, input, paymentType, percentage);
                        reservation = existing; replayed = true; return;
                    }
                    if (!owner.calculateProfileComplete()) throw orderError("Complete your profile before checkout", 409);
                    const shippingAddress = await checkoutAddress(input.shippingAddress, owner);
                    const billingAddress = input.billingAddress ? await checkoutAddress(input.billingAddress, owner) : { ...shippingAddress };
                    const cart = input.checkoutMode === "BUY_NOW" ? null : await Cart.findOne({ customerId }).session(session);
                    if (input.items === undefined && cartIntent === undefined) cartIntent = {
                        items: (cart?.items || []).map(item => ({ productId: String(item.productId), variantId: String(item.variantId), quantity: item.quantity })),
                        couponCode: cart?.couponCode || "" };
                    const lines = input.items ?? cartIntent?.items;
                    const couponCode = input.couponCode ?? cartIntent?.couponCode ?? cart?.couponCode ?? "";
                    const { deliveryChargesPaise, codChargesPaise, providerDeliveryCostPaise, providerCodCostPaise, quote } = await resolveAndConsumeQuote({
                        quoteId: input.quoteId,
                        customerId,
                        lines,
                        shippingAddress,
                        couponCode,
                        paymentType,
                        advancePercentage: percentage,
                        checkoutMode: input.checkoutMode,
                        session,
                    });
                    const calculated = await calculateOrderTotals(
                        lines,
                        couponCode,
                        session,
                        paymentType,
                        quote ? quote.advancePercentage : percentage,
                        quote
                            ? {
                                applyPolicyCharges: true,
                                waiveCustomerDeliveryAndCodCharges: true,
                                providerDeliveryCostPaise,
                                providerCodCostPaise,
                            }
                            : { applyPolicyCharges: true, waiveCustomerDeliveryAndCodCharges: true }
                    );
                    if (quote) assertQuoteLiveParity(quote, calculated);
                    if (moneyPaise(calculated.amountDue) < 100) throw orderError("Online advance must be at least INR 1 for Razorpay");
                    await adjustInventoryForLineItems(calculated.verifiedItems, -1, session);
                    const now = new Date();
                    const orderNumber = await allocateOrderNumber(now, session);
                    const items = calculated.verifiedItems.map((item, index) => ({ ...item,
                        itemOrderId: orderNumber + "-" + String(index + 1).padStart(3, "0") }));
                    const payment = buildPaymentSnapshot(calculated);
                    payment.provider = "RAZORPAY";
                    const order = new Order({ orderNumber, customerId, idempotencyKey, checkoutMode: input.checkoutMode, customerSnapshot: customerSnapshotFrom(owner),
                        shippingAddress, billingAddress, items, packageSummary: calculated.packageSummary, coupon: calculated.couponSnapshot,
                        financialSummary: buildFinancialSummary(quote?.shipping?.provider === "UNQUOTED"
                            ? { ...calculated, providerDeliveryCost: null, providerCodCost: null } : calculated, paymentType),
                        pricingPolicySnapshot: calculated.policySnapshot,
                        payment, overallStatus: "PENDING",
                        checkoutNote: input.note, notes: input.note, placedAt: now, stockReserved: true, inventoryReservationStatus: "reserved",
                        inventoryReservationExpiresAt: new Date(now.getTime() + RESERVATION_TTL_MS),
                        statusHistory: [{ status: "PENDING", itemOrderIds: items.map(item => item.itemOrderId), occurredAt: now,
                            actor: "SYSTEM", note: "Inventory reserved; awaiting online payment" }] });
                    await order.save({ session });
                    await PaymentAttempt.create([{
                        attemptId: `ATT-${crypto.randomUUID()}`,
                        customerId,
                        orderId: order._id,
                        orderNumber: order.orderNumber,
                        idempotencyKey,
                        provider: "RAZORPAY",
                        amountPaise: moneyPaise(calculated.amountDue),
                        currency: "INR",
                        paymentType,
                        status: "created",
                        expiresAt: order.inventoryReservationExpiresAt,
                    }], { session });
                    reservation = order; replayed = false;
                }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
                break;
            } catch (error) { if (error.code === 11000 && attempt < 5) continue; throw error; }
            finally { await session.endSession(); }
        }
        // Stock is already reserved even if the subsequent provider call fails.
        if (!replayed) await invalidatePublic("products");
        return await initializeProviderOrder(reservation, res, replayed);
    } catch (error) {
        if (error.code === "IDEMPOTENCY_KEY_REUSED" || error.code === "RESERVATION_EXPIRED" || String(error.code || "").startsWith("QUOTE_")) {
            return res.status(error.statusCode || 409).json({ success: false, code: error.code, message: error.message });
        }
        return next(error);
    }
};


function assertReservationDeadline(order) {
    if (!order.inventoryReservationExpiresAt || order.inventoryReservationExpiresAt <= new Date()) {
        const error = orderError("Payment reservation expired; payment requires reconciliation", 409);
        error.code = "RESERVATION_EXPIRED";
        error.reservationId = order._id;
        throw error;
    }
}

async function finalizeRazorpayOrder(req, res, orderData) {
    const { razorpayOrderId, razorpayPaymentId, razorpaySignature } = orderData;
    providerId(razorpayOrderId, "order"); providerId(razorpayPaymentId, "pay");
    if (!getRazorpayConfig(process.env).configured) throw orderError("Payment verification is not configured", 503);
    if (!razorpayClient.verifyCheckoutSignature({ razorpayOrderId, razorpayPaymentId, razorpaySignature })) throw orderError("Razorpay signature verification failed");
    const pending = await Order.findOne({ "payment.providerOrderId": razorpayOrderId });
    if (!pending) throw orderError("The inventory reservation for this payment was not found", 409);
    const customer = await Customer.findByAnyId(req.user.id);
    if (!customer || !orderBelongsToCustomer(pending, customer)) throw orderError("This payment belongs to another customer", 403);
    const payment = await verifiedPayment(pending, razorpayPaymentId);
    const { order, late } = await settleRazorpayPayment(pending._id, payment);
    if (late) {
        void markOrdersChanged();
        void markDashboardChanged();
        void markProductsChanged();
        return res.status(409).json({ success: false, message: "Payment arrived after the reservation was released; refund recorded",
            orderNumber: order.orderNumber, refundStatus: order.payment.refunds.find(refund => refund.providerPaymentId === payment.id)?.status });
    }
    if (!["captured", "refunded"].includes(payment.status)) return res.status(202).json({ success: true, message: "Payment is not captured; order remains unconfirmed", orderNumber: order.orderNumber, paymentStatus: order.payment.status });
    const visible = customerOrderView(order);
    return res.status(201).json({ success: true, data: visible, order: visible, orderNumber: order.orderNumber });
}

async function resolveAndConsumeQuote({ quoteId, customerId, lines, shippingAddress, couponCode, paymentType, advancePercentage, checkoutMode = "CART", session }) {
    if (!quoteId) return { deliveryChargesPaise: 0, codChargesPaise: 0, quote: null };
    const quote = await CheckoutQuote.findOne({ quoteId }).session(session);
    if (!quote || quote.customerId !== customerId) {
        throw orderError("Checkout quote was not found", 404, "QUOTE_NOT_FOUND");
    }
    if (quote.usedAt) {
        throw orderError("This checkout quote has already been used", 409, "QUOTE_ALREADY_USED");
    }
    const now = new Date();
    if (!quote.expiresAt || quote.expiresAt <= now) {
        throw orderError("This checkout quote has expired. Please refresh your quote.", 409, "QUOTE_EXPIRED");
    }
    if (quote.paymentType !== paymentType) {
        throw orderError("Checkout quote payment type does not match this order", 409, "QUOTE_MISMATCH");
    }
    if (String(quote.checkoutMode || "CART") !== checkoutMode) {
        throw orderError("Checkout quote mode does not match this order", 409, "QUOTE_MISMATCH");
    }
    if (paymentType === "PARTIAL" && advancePercentage !== null && quote.advancePercentage !== advancePercentage) {
        throw orderError("Checkout quote advance percentage does not match this order", 409, "QUOTE_MISMATCH");
    }
    if (quote.itemsHash !== hashNormalizedLines(lines)) {
        throw orderError("Checkout items do not match the quote", 409, "QUOTE_MISMATCH");
    }
    if (quote.addressHash !== hashAddress(shippingAddress)) {
        throw orderError("Delivery address does not match the quote", 409, "QUOTE_MISMATCH");
    }
    if (String(quote.couponCode || "") !== String(couponCode || "").trim().toUpperCase()) {
        throw orderError("Coupon code does not match the quote", 409, "QUOTE_MISMATCH");
    }
    const consumed = await CheckoutQuote.updateOne(
        { _id: quote._id, customerId, usedAt: null, expiresAt: { $gt: now } },
        { $set: { usedAt: now } },
        { session }
    );
    if (consumed.matchedCount !== 1) {
        throw orderError("This checkout quote is no longer valid", 409, "QUOTE_ALREADY_USED");
    }
    return {
        deliveryChargesPaise: moneyPaise(quote.pricing.deliveryCharges),
        codChargesPaise: moneyPaise(quote.pricing.codCharges),
        providerDeliveryCostPaise: moneyPaise(quote.providerCosts?.deliveryCharges ?? quote.pricing.deliveryCharges),
        providerCodCostPaise: moneyPaise(quote.providerCosts?.codCharges ?? quote.pricing.codCharges),
        quote,
    };
}

function assertQuoteLiveParity(quote, calculated) {
    if (
        moneyPaise(calculated.subtotal) !== moneyPaise(quote.pricing.subtotal)
        || moneyPaise(calculated.discountAmount) !== moneyPaise(quote.pricing.discountAmount)
        || moneyPaise(calculated.deliveryCharges) !== moneyPaise(quote.pricing.deliveryCharges)
        || moneyPaise(calculated.codCharges) !== moneyPaise(quote.pricing.codCharges)
        || moneyPaise(calculated.taxTotal) !== moneyPaise(quote.pricing.taxTotal)
        || moneyPaise(calculated.total) !== moneyPaise(quote.pricing.total)
        || moneyPaise(calculated.amountDue) !== moneyPaise(quote.pricing.amountDue)
        || moneyPaise(calculated.codDue) !== moneyPaise(quote.pricing.codDue)
        || (quote.providerCosts?.deliveryCharges !== undefined
            && moneyPaise(calculated.providerDeliveryCost) !== moneyPaise(quote.providerCosts.deliveryCharges))
        || (quote.providerCosts?.codCharges !== undefined
            && moneyPaise(calculated.providerCodCost) !== moneyPaise(quote.providerCosts.codCharges))
    ) {
        throw orderError("Catalog pricing, customer charges, or coupon changed since this quote was created. Please refresh your quote.", 409, "QUOTE_STALE");
    }
    if (
        quote.policySnapshot?.policyVersion !== undefined
        && Number(quote.policySnapshot.policyVersion) !== Number(calculated.policySnapshot?.policyVersion)
    ) {
        throw orderError("Pricing policy changed since this quote was created. Please refresh your quote.", 409, "QUOTE_STALE");
    }
    if (
        (quote.packageSummary?.packageHash && quote.packageSummary.packageHash !== calculated.packageSummary?.packageHash)
        || Number(quote.packageSummary?.totalWeightGrams) !== Number(calculated.packageSummary?.totalWeightGrams)
        || Boolean(quote.packageSummary?.hasCompleteMeasurements) !== Boolean(calculated.packageSummary?.hasCompleteMeasurements)
    ) {
        throw orderError("Package weight or dimensions changed since this quote was created. Please refresh your quote.", 409, "QUOTE_STALE");
    }
}

function checkoutRequest(req) {
    const body = req.body || {};
        const headerKey = req.get("Idempotency-Key");
        const bodyKey = body.idempotencyKey;
        if (headerKey && bodyKey && String(headerKey).trim().toLowerCase() !== String(bodyKey).trim().toLowerCase()) throw orderError("Conflicting idempotency keys");
        const suppliedKey = headerKey || bodyKey;
        if (typeof suppliedKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(suppliedKey)) throw orderError("A UUID Idempotency-Key is required for checkout");
        const idempotencyKey = suppliedKey.toLowerCase();
        if (body.items !== undefined && !Array.isArray(body.items)) throw orderError("Provide one valid checkout item array");
        const checkoutMode = String(body.checkoutMode || "CART").trim().toUpperCase();
        if (!["CART", "BUY_NOW"].includes(checkoutMode)) throw orderError("Invalid checkout mode");
        if (body.couponCode !== undefined && typeof body.couponCode !== "string") throw orderError("Provide one valid coupon code");
        if (body.note !== undefined && (typeof body.note !== "string" || body.note.length > 500)) throw orderError("Order note must be a string of at most 500 characters");
        if (body.quoteId !== undefined && body.quoteId !== null && (typeof body.quoteId !== "string" || !body.quoteId.trim() || body.quoteId.trim().length > 64)) {
            throw orderError("Invalid quoteId");
        }
        const rawCoupon = body.couponCode;
        if (rawCoupon !== undefined && (typeof rawCoupon !== "string" || rawCoupon.length > 64)) throw orderError("Invalid coupon code");
        const input = { shippingAddress: body.shippingAddress, billingAddress: body.billingAddress,
            items: body.items,
            checkoutMode,
            quoteId: body.quoteId ? body.quoteId.trim() : null,
            couponCode: rawCoupon === undefined ? undefined : rawCoupon.trim().toUpperCase(), note: (body.note || "").trim() };
        if (input.items !== undefined) normalizedCheckoutLines(input.items);
        if (checkoutMode === "BUY_NOW" && (!Array.isArray(input.items) || normalizedCheckoutLines(input.items).length !== 1)) {
            throw orderError("Buy Now checkout must contain exactly one product pack");
        }
        if (checkoutMode === "BUY_NOW" && !input.quoteId) {
            throw orderError("Buy Now checkout requires a current price and delivery quote", 409, "QUOTE_REQUIRED");
        }
    return { input, idempotencyKey };
}

async function assertCheckoutReplay(order, input, paymentType = "COD", advancePercentage = null) {
    const conflict = () => { const error = orderError("This idempotency key belongs to a different checkout", 409); error.code = "IDEMPOTENCY_KEY_REUSED"; throw error; };
    if (order.payment?.paymentType !== paymentType) conflict();
    if (String(order.checkoutMode || "CART") !== input.checkoutMode) conflict();
    if (paymentType === "PARTIAL" && advancePercentage !== null && order.payment.advancePercentage !== advancePercentage) conflict();
    const customer = order.customerSnapshot;
    const shipping = await checkoutAddress(input.shippingAddress, customer);
    const billing = input.billingAddress ? await checkoutAddress(input.billingAddress, customer) : shipping;
    for (const [expected, stored] of [[shipping, order.shippingAddress], [billing, order.billingAddress]]) {
        if (Object.keys(expected).some(field => String(expected[field] ?? "") !== String(stored?.[field] ?? ""))) conflict();
    }
    if (input.items !== undefined) {
        const storedItems = (order.items || []).map(item => ({ productId: item.productId, variantId: item.variantId, quantity: item.quantity }));
        if (JSON.stringify(normalizedCheckoutLines(input.items)) !== JSON.stringify(normalizedCheckoutLines(storedItems))) conflict();
    }
    if (input.couponCode !== undefined && input.couponCode !== (order.coupon?.code || "")) conflict();
    const originalNote = originalCheckoutNote(order);
    if (originalNote !== undefined && input.note !== originalNote) conflict();
}

// Every COD effect is committed once, protected by a durable customer/key index.
const createOrder = async (req, res, next) => {
    try {
        const body = req.body || {};
        const isCod = String(body.paymentType).toUpperCase() === "COD";
        if (!isCod) return await finalizeRazorpayOrder(req, res, body);
        if (req.user?.role !== "customer" || !req.token) throw orderError("Customer authentication is required", 401);
        const { input, idempotencyKey } = checkoutRequest(req);
        const customerId = String(req.user.id);
        const query = { customerId, idempotencyKey };
        let order, replayed, cartIntent;
        for (let attempt = 0; attempt < 6; attempt += 1) {
            const session = await mongoose.startSession();
            try {
                await session.withTransaction(async () => {
                    const customer = await Customer.findByAnyId(customerId).session(session);
                    if (!customer || customer.role !== "CUSTOMER" || customer.accountStatus !== "ACTIVE") throw orderError("Active customer account required", 403);
                    const existing = await Order.findOne(query).session(session);
                    if (existing) { await assertCheckoutReplay(existing, input); order = existing; replayed = true; return; }
                    if (!customer.calculateProfileComplete()) throw orderError("Complete your profile and delivery address before checkout", 409);
                    const shippingAddress = await checkoutAddress(input.shippingAddress, customer);
                    const billingAddress = input.billingAddress ? await checkoutAddress(input.billingAddress, customer) : { ...shippingAddress };
                    const cart = input.checkoutMode === "BUY_NOW" ? null : await Cart.findOne({ customerId }).session(session);
                    // A transaction retry must not expand the purchase to
                    // include items added after this checkout started.
                    if (input.items === undefined && cartIntent === undefined) {
                        cartIntent = { items: (cart?.items || []).map(item => ({ productId: String(item.productId), variantId: String(item.variantId), quantity: item.quantity })),
                            couponCode: cart?.couponCode || "" };
                    }
                    const lines = input.items ?? cartIntent?.items;
                    const couponCode = input.couponCode ?? cartIntent?.couponCode ?? cart?.couponCode ?? "";
                    const { deliveryChargesPaise, codChargesPaise, providerDeliveryCostPaise, providerCodCostPaise, quote } = await resolveAndConsumeQuote({
                        quoteId: input.quoteId,
                        customerId,
                        lines,
                        shippingAddress,
                        couponCode,
                        paymentType: "COD",
                        advancePercentage: 0,
                        checkoutMode: input.checkoutMode,
                        session,
                    });
                    const calculated = await calculateOrderTotals(
                        lines,
                        couponCode,
                        session,
                        "COD",
                        0,
                        quote
                            ? {
                                applyPolicyCharges: true,
                                waiveCustomerDeliveryAndCodCharges: true,
                                providerDeliveryCostPaise,
                                providerCodCostPaise,
                            }
                            : { applyPolicyCharges: true, waiveCustomerDeliveryAndCodCharges: true }
                    );
                    if (quote) assertQuoteLiveParity(quote, calculated);
                    await adjustInventoryForLineItems(calculated.verifiedItems, -1, session);
                    const now = new Date();
                    const orderNumber = await allocateOrderNumber(now, session);
                    const items = calculated.verifiedItems.map((item, index) => ({ ...item,
                        itemOrderId: `${orderNumber}-${String(index + 1).padStart(3, "0")}`, itemStatus: "CONFIRMED" }));
                    const created = new Order({ orderNumber, customerId, idempotencyKey, checkoutMode: input.checkoutMode,
                        customerSnapshot: customerSnapshotFrom(customer), shippingAddress, billingAddress, items, packageSummary: calculated.packageSummary,
                        coupon: calculated.couponSnapshot,
                        financialSummary: buildFinancialSummary(quote?.shipping?.provider === "UNQUOTED"
                            ? { ...calculated, providerDeliveryCost: null, providerCodCost: null } : calculated, "COD"),
                        pricingPolicySnapshot: calculated.policySnapshot,
                        payment: buildPaymentSnapshot(calculated), overallStatus: "CONFIRMED", velocityDispatch: { state: "PENDING" }, checkoutNote: input.note, notes: input.note,
                        placedAt: now, stockReserved: true, inventoryReservationStatus: "confirmed",
                        statusHistory: [{ status: "CONFIRMED", itemOrderIds: items.map(item => item.itemOrderId), occurredAt: now, actor: "SYSTEM", note: "COD order confirmed" }] });
                    await created.save({ session });
                    if (cart) {
                        const quantities = new Map(items.map(item => [`${item.productId}:${item.variantId}`, item.quantity]));
                        for (const item of cart.items) item.quantity = Math.max(0, item.quantity - (quantities.get(`${item.productId}:${item.variantId}`) || 0));
                        cart.items = cart.items.filter(item => item.quantity > 0);
                        if (!cart.items.length) cart.couponCode = "";
                        await cart.save({ session });
                    }
                    const updated = await Customer.updateOne({ _id: customer._id, role: "CUSTOMER", accountStatus: "ACTIVE" }, { $inc: { totalOrders: 1, version: 1 } }, { session });
                    if (updated.matchedCount !== 1) throw orderError("Customer changed during checkout", 409);
                    if (calculated.validCouponCode) await Coupon.updateOne({ code: calculated.validCouponCode }, { $inc: { timesUsed: 1, version: 1 } }, { session });
                    order = created;
                    replayed = false;
                }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
                break;
            } catch (error) {
                // Retry a first-use unique-key race in a fresh transaction.
                if (error.code === 11000 && attempt < 5) continue;
                throw error;
            } finally { await session.endSession(); }
        }
        await queueVelocityDispatch(order._id);
        const visible = customerOrderView(order);
        return res.status(201).json({ success: true, data: visible, order: visible, orderNumber: order.orderNumber, operation: { replayed } });
    } catch (error) {
        if (error.code === "IDEMPOTENCY_KEY_REUSED" || String(error.code || "").startsWith("QUOTE_")) {
            return res.status(error.statusCode || 409).json({ success: false, code: error.code, message: error.message });
        }
        return next(error);
    }
};


// POST /api/orders/webhook or /api/webhooks/razorpay
// Both callback URLs use the same transactionally idempotent settlement path.
const handleRazorpayWebhook = async (req, res, next) => {
    let claimedEventId = null;
    try {
        if (!getRazorpayConfig(process.env).webhookConfigured) {
            throw orderError("Razorpay webhook signature verification is not configured", 503);
        }
        if (!req.rawBody || !razorpayClient.verifyWebhookSignature(req.rawBody, req.headers["x-razorpay-signature"])) {
            throw orderError("Invalid webhook signature");
        }
        const event = typeof req.body?.event === "string" ? req.body.event : "unknown";
        const headerEventId = req.headers["x-razorpay-event-id"];
        if (headerEventId !== undefined && (typeof headerEventId !== "string" || !headerEventId.trim() || headerEventId.length > 128)) {
            throw orderError("Invalid webhook event identifier");
        }
        const dedupEventId = headerEventId?.trim() || `sha256:${crypto.createHash("sha256").update(req.rawBody).digest("hex")}`;

        try {
            await PaymentWebhookEvent.create({
                provider: "RAZORPAY",
                eventId: dedupEventId,
                event: event.slice(0, 128),
                status: "processing",
                processingStartedAt: new Date(),
                attempts: 1,
            });
            claimedEventId = dedupEventId;
        } catch (error) {
            if (error?.code !== 11000) throw error;
            const existing = await PaymentWebhookEvent.findOne({ provider: "RAZORPAY", eventId: dedupEventId });
            if (existing?.status === "processed") {
                return res.json({ status: "ok", duplicate: true });
            }
            if (existing?.status === "processing") {
                const staleBefore = new Date(Date.now() - WEBHOOK_PROCESSING_LEASE_MS);
                const reclaimed = await PaymentWebhookEvent.findOneAndUpdate(
                    { provider: "RAZORPAY", eventId: dedupEventId, status: "processing",
                        $or: [{ processingStartedAt: { $lte: staleBefore } }, { processingStartedAt: null }] },
                    { $set: { processingStartedAt: new Date(), lastError: "STALE_PROCESSING_RECLAIMED" }, $inc: { attempts: 1, version: 1 } },
                    { new: true }
                );
                if (!reclaimed) {
                    return res.status(503).json({ success: false, message: "Webhook event is currently processing; retry shortly" });
                }
                claimedEventId = dedupEventId;
            }
            if (existing?.status === "failed") {
                const reclaimed = await PaymentWebhookEvent.findOneAndUpdate(
                    { provider: "RAZORPAY", eventId: dedupEventId, status: "failed" },
                    { $set: { status: "processing", processingStartedAt: new Date(), lastError: null }, $inc: { attempts: 1, version: 1 } },
                    { new: true }
                );
                if (!reclaimed) {
                    return res.status(503).json({ success: false, message: "Webhook event is currently processing; retry shortly" });
                }
                claimedEventId = dedupEventId;
            }
        }

        const supportedEvents = ["payment.authorized", "payment.captured", "payment.failed", "order.paid", "refund.created", "refund.processed", "refund.failed"];
        if (!supportedEvents.includes(event)) {
            await PaymentWebhookEvent.updateOne(
                { provider: "RAZORPAY", eventId: claimedEventId },
                { $set: { status: "processed", processedAt: new Date(), processingStartedAt: null, lastError: null }, $inc: { version: 1 } }
            );
            return res.json({ status: "ok", ignored: true });
        }

        const eventId = headerEventId?.trim() || undefined;
        const payload = req.body?.payload;
        if (event.startsWith("refund.")) {
            const entity = payload?.refund?.entity;
            const refundId = providerId(entity?.id, "rfnd");
            const paymentId = providerId(entity?.payment_id, "pay");
            const amountPaise = entity?.amount;
            const status = event === "refund.processed" ? "processed" : event === "refund.failed" ? "failed" : "pending";
            if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0 || entity?.currency !== "INR") {
                throw orderError("Invalid Razorpay refund event amount or currency");
            }
            const order = await Order.findOne({ "payment.transactions": { $elemMatch: { type: "ADVANCE_CAPTURE", providerPaymentId: paymentId } } });
            if (order) {
                const observations = [...(order.payment.providerRefundObservations || [])];
                const existingIndex = observations.findIndex(refund => refund.providerRefundId === refundId);
                if (existingIndex >= 0 && observations[existingIndex].amountPaise !== amountPaise) {
                    throw orderError("Razorpay refund event changed the observed amount", 409);
                }
                const previousStatus = existingIndex >= 0 ? observations[existingIndex].status : null;
                const resolvedStatus = previousStatus === "processed" ? "processed" : status;
                const observation = {
                    providerRefundId: refundId,
                    amountPaise,
                    status: resolvedStatus,
                    lastEventId: eventId || null,
                    occurredAt: new Date(),
                };
                if (existingIndex >= 0) observations[existingIndex] = observation;
                else observations.push(observation);
                const processedObservedPaise = observations.filter(refund => refund.status === "processed")
                    .reduce((sum, refund) => sum + refund.amountPaise, 0);
                const capturedPaise = (order.payment.transactions || []).filter(tx => tx.type === "ADVANCE_CAPTURE" && tx.status === "captured")
                    .reduce((sum, tx) => sum + moneyPaise(tx.amount), 0);
                if (processedObservedPaise > capturedPaise) throw orderError("Provider refund events exceed captured funds", 409);
                order.payment.providerRefundObservations = observations;
                order.payment.providerRefundObservedPaise = Math.max(Number(order.payment.providerRefundObservedPaise || 0), processedObservedPaise);
                order.setOverallStatus("HOLD", { note: "Razorpay dashboard refund event received; Admin reconciliation required" });
                await order.save();
            }
            // A signed provider refund notification is an audit/reconciliation hint
            // only. It must not trigger provider lookups or change refund balances.
        } else {
            const entity = payload?.payment?.entity;
            const paymentId = providerId(entity?.id, "pay");
            const providerOrderId = providerId(entity?.order_id, "order");
            if (payload?.order?.entity?.id && payload.order.entity.id !== providerOrderId) throw orderError("Webhook payment and order identities conflict");
            const order = await Order.findOne({ "payment.providerOrderId": providerOrderId });
            // The provider may notify before initialization has bound its ID.
            if (!order) throw orderError("Payment reservation is not yet linked; retry webhook", 503);
            await settleRazorpayPayment(order._id, await verifiedPayment(order, paymentId), eventId);
        }

        await PaymentWebhookEvent.updateOne(
            { provider: "RAZORPAY", eventId: claimedEventId },
            { $set: { status: "processed", processedAt: new Date(), processingStartedAt: null, lastError: null }, $inc: { version: 1 } }
        );
        return res.json({ status: "ok" });
    } catch (error) {
        if (claimedEventId) {
            await PaymentWebhookEvent.updateOne(
                { provider: "RAZORPAY", eventId: claimedEventId },
                { $set: { status: "failed", processingStartedAt: null, lastError: String(error?.code || error?.name || "ERROR").slice(0, 128) }, $inc: { version: 1 } }
            ).catch(() => {});
        }
        return next(error);
    }
};

function orderLookup(id) {
    return mongoose.Types.ObjectId.isValid(id)
        ? { _id: new mongoose.Types.ObjectId(id) }
        : { orderNumber: id };
}

function selectedItems(order, requestedIds) {
    if (!Array.isArray(requestedIds) || requestedIds.length === 0 || requestedIds.length > order.items.length) {
        throw orderError("itemOrderIds must select at least one order item");
    }
    if (requestedIds.some(value => typeof value !== "string" || value.length > 100)) {
        throw orderError("itemOrderIds must contain valid item identifiers");
    }
    const ids = new Set(requestedIds.map(value => value.trim()));
    if (ids.size !== requestedIds.length || [...ids].some(value => !value)) throw orderError("itemOrderIds must be unique non-empty strings");
    const items = order.items.filter(item => ids.has(item.itemOrderId));
    if (items.length !== ids.size) throw orderError("One or more selected order items do not exist", 404);
    return items;
}

function customerOrderView(order) {
    const data = order.toJSON();
    delete data.notes;
    delete data.checkoutNote;
    delete data.idempotencyKey;
    delete data.checkoutGroupId;
    delete data.velocityDispatch;
    delete data.velocityReverseTracking;
    delete data.stockReserved;
    delete data.inventoryReservationStatus;
    delete data.inventoryReservationExpiresAt;
    delete data.inventoryReservationReleasedAt;
    delete data.pricingPolicySnapshot;
    if (data.financialSummary) {
        delete data.financialSummary.providerDeliveryCost;
        delete data.financialSummary.providerCodCost;
    }
    for (const event of data.statusHistory || []) {
        delete event.adminId;
        delete event.actor;
        if (event.note === "Internal notes updated") delete event.note;
    }
    for (const item of data.items || []) {
        delete item.unitCostPrice;
        if (item.cancellation) delete item.cancellation.carrierVoidStatus;
        if (item.return) delete item.return.stockRestored;
    }
    for (const fulfillment of data.fulfillments || []) {
        for (const shipment of fulfillment.shipments || []) {
            delete shipment.bookingReference;
            delete shipment.labelReference;
            delete shipment.labelCreatedAt;
            delete shipment.shipmentOperationId;
            delete shipment.provider;
            delete shipment.providerOrderId;
            delete shipment.providerShipmentId;
            delete shipment.awbCode;
            delete shipment.bookingState;
            delete shipment.labelStatus;
            delete shipment.pickupStatus;
            delete shipment.lastRawStatus;
            delete shipment.lastError;
        }
    }
    data.tracking = buildCustomerTrackingView(order);
    data.customerDisplayPaymentStatus = paymentStatus(order);
    delete data.trackingState;
    if (data.payment) {
        delete data.payment.providerOrderId;
        delete data.payment.providerRefundObservedPaise;
        delete data.payment.providerRefundObservations;
        delete data.payment.offlineCollections;
        for (const tx of data.payment.transactions || []) {
            delete tx.providerPaymentId;
            delete tx.providerEventId;
        }
        for (const refund of data.payment.refunds || []) {
            delete refund.providerRefundId;
            delete refund.providerPaymentId;
            delete refund.providerEventId;
            delete refund.bankTransferReference;
            delete refund.refundLedgerId;
        }
    }
    return data;
}

function originalCheckoutNote(order) {
    if (order.checkoutNote !== undefined) return order.checkoutNote;
    const notesWereEdited = (order.statusHistory || []).some(event => event.note === "Internal notes updated");
    return notesWereEdited ? undefined : (order.notes || "");
}

function optionalReason(value) {
    if (value === undefined || value === null || value === "") return "";
    if (typeof value !== "string" || value.trim().length > 1000) throw orderError("reason must be at most 1000 characters");
    return value.trim();
}

function roundMoney(value) {
    return Math.round(Number(value || 0) * 100) / 100;
}

const isCancelledLine = item => item.itemStatus === "CANCELLED" || item.cancellation?.status === "CANCELLED";

function refreshAfterCancellation(order) {
    const cancelledAmount = roundMoney(order.items.filter(isCancelledLine)
        .reduce((total, item) => total + Number(item.lineTotal || 0), 0));
    const financial = plain(order.financialSummary);
    const payment = plain(order.payment);
    const currentOrderTotal = roundMoney(Math.max(0, Number(financial.originalOrderTotal || 0) - cancelledAmount));
    const paid = Number(payment.amountPaid || 0);
    financial.cancelledAmount = cancelledAmount;
    financial.currentOrderTotal = currentOrderTotal;
    financial.codDue = payment.paymentType === "COD" ? currentOrderTotal : Math.max(0, currentOrderTotal - paid);
    payment.codDue = financial.codDue;
    payment.remainingAmount = Math.max(0, currentOrderTotal - paid);
    payment.paidPercentage = currentOrderTotal ? Math.min(100, roundMoney(paid / currentOrderTotal * 100)) : 100;
    payment.remainingPercentage = Math.max(0, roundMoney(100 - payment.paidPercentage));
    order.financialSummary = financial;
    order.payment = payment;
}

function derivedOrderStatus(order) {
    const statuses = (order.items || []).map(item => item.itemStatus);
    if (statuses.length && order.items.every(isCancelledLine)) return "CANCELLED";
    if (statuses.includes("RETURN_REQUESTED")) return "HOLD";
    if (statuses.length && statuses.every(status => ["DELIVERED", "RETURNED", "REFUNDED", "CANCELLED"].includes(status))) return "DELIVERED";
    if (statuses.some(status => status === "DISPATCHED")) return "SHIPPED";
    if (statuses.some(status => ["CONFIRMED", "DELIVERED", "RETURN_REQUESTED", "RETURNED", "REFUNDED"].includes(status))) return "CONFIRMED";
    return "PENDING";
}

function findFulfillment(order, itemOrderIds) {
    const target = [...itemOrderIds].sort((a, b) => String(a).localeCompare(String(b))).join("|");
    return (order.fulfillments || []).find(entry => [...entry.itemOrderIds].sort((a, b) => String(a).localeCompare(String(b))).join("|") === target);
}

function shipmentFor(itemOrderIds, value, now) {
    if (value === undefined) return null;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw orderError("shipment must be an object");
    const allowed = new Set(["bookingReference", "packageWeightKg", "lengthCm", "breadthCm", "heightCm", "carrier", "trackingNumber", "labelReference", "lastTrackingDescription"]);
    if (Object.keys(value).some(key => !allowed.has(key))) throw orderError("shipment contains an unsupported field");
    const dimensions = ["packageWeightKg", "lengthCm", "breadthCm", "heightCm"];
    for (const field of dimensions) if (value[field] !== undefined && (!Number.isFinite(Number(value[field])) || Number(value[field]) < 0)) throw orderError(`shipment.${field} must be a non-negative number`);
    return { shipmentId: crypto.randomUUID(), itemOrderIds, status: "DISPATCHED", bookingReference: value.bookingReference || null,
        packageWeightKg: value.packageWeightKg ?? null, lengthCm: value.lengthCm ?? null, breadthCm: value.breadthCm ?? null,
        heightCm: value.heightCm ?? null, carrier: value.carrier || null, trackingNumber: value.trackingNumber || null,
        labelReference: value.labelReference || null, labelCreatedAt: value.labelReference ? now : null,
        pickupConfirmedAt: now, lastTrackingUpdateAt: now, lastTrackingDescription: value.lastTrackingDescription || null, deliveredAt: null };
}

// POST /api/orders/:id/return-request (customer only, delivered orders only)
const requestOrderReturn = async (req, res, next) => {
    try {
        const reason = optionalReason(req.body?.reason) || "Requested by customer";
        const customer = req.user?.role === "customer" ? await Customer.findByAnyId(req.user.id) : null;
        if (!customer) throw orderError("Customer account required", 403);
        const customerIds = new Set(Customer.idValues(customer._id).map(String));

        const order = await Order.findOne(orderLookup(req.params.id));
        if (!order) throw orderError("Order not found", 404);
        if (!customerIds.has(String(order.customerId))) {
            throw orderError("Forbidden: Access to this order is denied", 403);
        }
        if (order.overallStatus !== "DELIVERED" && order.trackingState?.canonicalStatus !== "DELIVERED") {
            throw orderError("Returns can only be requested after the order is delivered.", 409, "RETURN_NOT_ALLOWED_BEFORE_DELIVERY");
        }
        if (["REQUESTED", "APPROVED"].includes(order.customerReturnRequest?.status)) {
            return res.json({
                success: true,
                data: customerOrderView(order),
                returnRequest: {
                    state: order.customerReturnRequest.status,
                    message: order.customerReturnRequest.status === "APPROVED"
                        ? "Return approved and reverse pickup scheduled."
                        : "Return request is already under review.",
                },
            });
        }
        const now = new Date();
        order.customerReturnRequest = {
            status: "REQUESTED",
            reason,
            requestedAt: now,
            resolvedAt: null,
            resolvedBy: null,
            resolutionNote: null,
            reverseOrderId: null,
            reverseAwb: null,
            reverseCarrier: null,
        };
        await order.save();
        void markOrdersChanged();
        return res.status(202).json({
            success: true,
            data: customerOrderView(order),
            returnRequest: {
                state: "REQUESTED",
                message: "Return request submitted. Our team will review and schedule a reverse pickup.",
            },
        });
    } catch (error) {
        if (error?.code && (error?.statusCode || error?.status)) {
            return res.status(error.statusCode || error.status).json({
                success: false,
                code: error.code,
                message: error.message,
                requestId: req.requestId,
            });
        }
        return next(error);
    }
};

// POST /api/orders/:id/return-approve (admin only — triggers Velocity reverse-order-orchestration)
const approveOrderReturnReversePickup = async (req, res, next) => {
    try {
        const note = optionalReason(req.body?.note) || "Approved for reverse pickup";
        const order = await Order.findOne(orderLookup(req.params.id));
        if (!order) throw orderError("Order not found", 404);
        if (order.overallStatus !== "DELIVERED" && order.trackingState?.canonicalStatus !== "DELIVERED") {
            throw orderError("Reverse pickup can only be created for delivered orders.", 409, "RETURN_NOT_ALLOWED_BEFORE_DELIVERY");
        }
        if (order.customerReturnRequest?.status === "APPROVED" && order.customerReturnRequest?.reverseOrderId) {
            return res.json({ success: true, data: adminOrderView(order) });
        }
        const reason = order.customerReturnRequest?.reason || note;
        const reverse = await createVelocityReverseOrder(order, { reason });
        const now = new Date();
        order.customerReturnRequest = {
            status: "APPROVED",
            reason,
            requestedAt: order.customerReturnRequest?.requestedAt || now,
            resolvedAt: now,
            resolvedBy: "ADMIN",
            resolutionNote: note,
            reverseOrderId: reverse.providerOrderId || reverse.returnOrderId,
            reverseAwb: reverse.awbCode,
            reverseCarrier: reverse.carrierName,
        };
        order.velocityReverseTracking = {
            kind: "return",
            status: "return_pickup_scheduled",
            occurredAt: now,
        };
        await order.save();
        void markOrdersChanged();
        return res.json({ success: true, data: adminOrderView(order) });
    } catch (error) {
        if (error?.code && (error?.statusCode || error?.status)) {
            return res.status(error.statusCode || error.status).json({
                success: false,
                code: error.code,
                message: error.message,
                requestId: req.requestId,
            });
        }
        return next(error);
    }
};

// POST /api/orders/:id/return-reject (admin only)
const rejectOrderReturn = async (req, res, next) => {
    try {
        const note = optionalReason(req.body?.note) || "Return request rejected by Admin";
        const order = await Order.findOne(orderLookup(req.params.id));
        if (!order) throw orderError("Order not found", 404);
        const now = new Date();
        order.customerReturnRequest = {
            ...(plain(order.customerReturnRequest)),
            status: "REJECTED",
            reason: order.customerReturnRequest?.reason || note,
            requestedAt: order.customerReturnRequest?.requestedAt || now,
            resolvedAt: now,
            resolvedBy: "ADMIN",
            resolutionNote: note,
        };
        await order.save();
        void markOrdersChanged();
        return res.json({ success: true, data: adminOrderView(order) });
    } catch (error) {
        if (error?.code && (error?.statusCode || error?.status)) {
            return res.status(error.statusCode || error.status).json({
                success: false,
                code: error.code,
                message: error.message,
                requestId: req.requestId,
            });
        }
        return next(error);
    }
};

// POST /api/orders/:id/cancel-request (customer only, owner-scoped, pre-pickup only)
const requestOrderCancellation = async (req, res, next) => {
    try {
        const reason = optionalReason(req.body?.reason) || "Requested by customer";
        const customer = req.user?.role === "customer" ? await Customer.findByAnyId(req.user.id) : null;
        if (!customer) throw orderError("Customer account required", 403);
        const customerIds = new Set(Customer.idValues(customer._id).map(String));

        const initial = await Order.findOne(orderLookup(req.params.id)).lean();
        if (!initial) throw orderError("Order not found", 404);
        if (!customerIds.has(String(initial.customerId))) {
            throw orderError("Forbidden: Access to this order is denied", 403);
        }
        if (initial.overallStatus === "CANCELLED") {
            const existingOrder = await Order.findById(initial._id);
            return res.json({
                success: true,
                data: customerOrderView(existingOrder),
                cancellation: { state: "CANCELLED", message: "Order is already cancelled." },
            });
        }

        const postPickupStatuses = ["SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED", "DELIVERY_ISSUE", "RETURN_TO_ORIGIN"];
        const operations = await ShipmentOperation.find({ orderId: initial._id }).lean();
        const hasPickedUpOp = operations.some(op =>
            op.pickupStatus === "PICKED_UP" || postPickupStatuses.includes(op.trackingStatusCanonical));
        if (postPickupStatuses.includes(initial.trackingState?.canonicalStatus) || hasPickedUpOp) {
            throw orderError("This order has already been picked up or shipped and can no longer be cancelled.", 409, "ORDER_ALREADY_SHIPPED");
        }

        let verifiedVelocityOrderId;
        const knownAwbs = [...new Set(operations
            .filter(op => op.provider === "VELOCITY" && op.bookingState !== "CANCELLED" && op.awbCode)
            .map(op => String(op.awbCode).trim())
            .filter(Boolean))];
        const hasVelocityOrder = Boolean(initial.velocityDispatch?.providerOrderId)
            || knownAwbs.length > 0
            || ["SUBMITTED", "CANCEL_REQUESTED", "NEEDS_REVIEW", "SENDING"].includes(initial.velocityDispatch?.state);

        if (hasVelocityOrder && initial.velocityDispatch?.state !== "VOIDED") {
            const request = await requestVelocityOrderCancellation(initial.orderNumber, { knownAwbs });
            if (request.state === "REQUESTED" || request.state === "AWAITING_VELOCITY_NEW_CANCEL") {
                const now = new Date();
                const reqStatus = request.state === "REQUESTED" ? "CARRIER_CANCEL_REQUESTED" : "REQUESTED";
                const updated = await Order.findOneAndUpdate({
                    _id: initial._id,
                    overallStatus: { $ne: "CANCELLED" },
                    "velocityDispatch.state": { $in: ["SUBMITTED", "CANCEL_REQUESTED", "NEEDS_REVIEW", "SENDING", "PENDING"] },
                }, {
                    $set: {
                        "velocityDispatch.state": "CANCEL_REQUESTED",
                        "velocityDispatch.cancelRequestedAt": initial.velocityDispatch.cancelRequestedAt || now,
                        ...(request.awbs.length ? {
                            "velocityDispatch.cancelRequestedAwbs": request.awbs,
                            "velocityDispatch.cancelConfirmedAwbs": [],
                        } : {}),
                        customerCancellationRequest: {
                            status: reqStatus,
                            reason,
                            requestedAt: initial.customerCancellationRequest?.requestedAt || now,
                            resolvedAt: null,
                            resolvedBy: null,
                            resolutionNote: null,
                        },
                    },
                    $inc: { version: 1 },
                }, { new: true });
                if (!updated) throw orderError("Order changed while cancellation was being requested. Refresh and try again.", 409, "ORDER_CHANGED_DURING_CANCELLATION");
                void markOrdersChanged();
                return res.status(202).json({
                    success: true,
                    data: customerOrderView(updated),
                    cancellation: {
                        state: reqStatus,
                        message: request.state === "REQUESTED"
                            ? "Cancellation request sent to Velocity and Admin. Your order will cancel once Velocity confirms."
                            : "Cancellation request sent to our team. We will cancel your order before dispatch.",
                    },
                });
            }
            verifiedVelocityOrderId = initial.velocityDispatch.providerOrderId;
        }

        const order = await paymentTransaction(async session => {
            const current = await Order.findOne(orderLookup(req.params.id)).session(session);
            if (!current) throw orderError("Order not found", 404);
            if (current.overallStatus === "CANCELLED") return current;
            if (verifiedVelocityOrderId && ["SUBMITTED", "CANCEL_REQUESTED"].includes(current.velocityDispatch?.state)
                && current.velocityDispatch.providerOrderId === verifiedVelocityOrderId) {
                current.customerCancellationRequest = {
                    status: "REQUESTED",
                    reason,
                    requestedAt: current.customerCancellationRequest?.requestedAt || new Date(),
                    resolvedAt: null,
                    resolvedBy: null,
                    resolutionNote: null,
                };
                return finalizeVelocityPendingCancellation(current, session, new Date(), {
                    cancelledBy: "CUSTOMER",
                    reason,
                    resolvedBy: "SYSTEM",
                });
            }
            const currentOps = await ShipmentOperation.find({ orderId: current._id }).session(session).lean();
            if (!canCancelUnshippedOrder(current, currentOps)) {
                throw orderError("This order has entered the shipping flow and can no longer be cancelled.", 409, "ORDER_ALREADY_SHIPPED");
            }
            const items = current.items.filter(item => item.itemStatus !== "CANCELLED");
            if (items.some(item => !["PENDING", "CONFIRMED"].includes(item.itemStatus))) {
                throw orderError("Only unshipped order items can be cancelled", 409, "ORDER_ALREADY_SHIPPED");
            }
            if (!["reserved", "confirmed"].includes(current.inventoryReservationStatus)) {
                throw orderError("Order inventory is not cancellable", 409);
            }
            await adjustInventoryForLineItems(items, 1, session);
            const now = new Date();
            const ids = new Set(items.map(item => item.itemOrderId));
            current.items = current.items.map(item => !ids.has(item.itemOrderId) ? item : {
                ...plain(item),
                itemStatus: "CANCELLED",
                cancellation: {
                    ...plain(item.cancellation),
                    status: "CANCELLED",
                    cancelledBy: "CUSTOMER",
                    reason,
                    requestedAt: now,
                    cancelledAt: now,
                    carrierVoidStatus: "NOT_REQUIRED",
                },
            });
            current.customerCancellationRequest = {
                status: "APPROVED",
                reason,
                requestedAt: current.customerCancellationRequest?.requestedAt || now,
                resolvedAt: now,
                resolvedBy: "SYSTEM",
                resolutionNote: "Cancelled before dispatch",
            };
            refreshAfterCancellation(current);
            if (current.items.every(isCancelledLine)) {
                current.cancelledAt = now;
                current.stockReserved = false;
                current.inventoryReservationStatus = "released";
                current.inventoryReservationReleasedAt = now;
            }
            current.fulfillments = current.fulfillments.map(group => {
                if (group.status !== "CONFIRMED" || !group.itemOrderIds.some(id => ids.has(id))) return group;
                const remaining = group.itemOrderIds.filter(id => !ids.has(id));
                return remaining.length ? { ...plain(group), itemOrderIds: remaining } : { ...plain(group), status: "CANCELLED" };
            });
            current.setOverallStatus(derivedOrderStatus(current), {
                actor: "CUSTOMER",
                itemOrderIds: [...ids],
                note: reason,
            });
            applyCanonicalTrackingUpdate(current, "CANCELLED", { occurredAt: now });
            await current.save({ session });
            return current;
        });

        void markOrdersChanged();
        void markProductsChanged();
        void markDashboardChanged();
        return res.json({
            success: true,
            data: customerOrderView(order),
            cancellation: { state: "CANCELLED", message: "Order cancelled successfully." },
        });
    } catch (error) {
        if (error?.code && (error?.statusCode || error?.status)) {
            return res.status(error.statusCode || error.status).json({
                success: false,
                code: error.code,
                message: error.message,
                requestId: req.requestId,
            });
        }
        return next(error);
    }
};

// POST /api/orders/:id/cancel (admin only).
const cancelOrderItems = async (req, res, next) => {
    try {
        if (req.body?.itemOrderIds !== undefined) throw orderError("This action cancels the entire order", 400, "FULL_ORDER_CANCELLATION_ONLY");
        const reason = optionalReason(req.body?.reason);
        const initial = await Order.findOne(orderLookup(req.params.id)).select("orderNumber velocityDispatch overallStatus trackingState.canonicalStatus customerCancellationRequest").lean();
        if (!initial) throw orderError("Order not found", 404);
        if (["SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED", "DELIVERY_ISSUE", "RETURN_TO_ORIGIN"]
            .includes(initial.trackingState?.canonicalStatus)) {
            throw orderError("This order has entered the shipped or delivery flow and can no longer be cancelled by Admin", 409, "ORDER_CANCELLATION_NOT_AVAILABLE");
        }
        let verifiedVelocityOrderId;
        const adminOps = await ShipmentOperation.find({ orderId: initial._id }).select("provider bookingState awbCode").lean();
        const adminKnownAwbs = [...new Set(adminOps
            .filter(op => op.provider === "VELOCITY" && op.bookingState !== "CANCELLED" && op.awbCode)
            .map(op => String(op.awbCode).trim())
            .filter(Boolean))];
        if (initial.overallStatus !== "CANCELLED" && (["SUBMITTED", "CANCEL_REQUESTED", "NEEDS_REVIEW", "SENDING"].includes(initial.velocityDispatch?.state) || adminKnownAwbs.length > 0)) {
            if (initial.velocityDispatch?.state !== "CANCEL_REQUESTED") {
                const request = await requestVelocityOrderCancellation(initial.orderNumber, { knownAwbs: adminKnownAwbs, allowMissingAsVoided: false });
                if (request.state === "REQUESTED" || request.state === "AWAITING_VELOCITY_NEW_CANCEL") {
                    const pendingOrder = await Order.findOneAndUpdate({
                        _id: initial._id,
                        overallStatus: { $ne: "CANCELLED" },
                    }, {
                        $set: {
                            "velocityDispatch.state": "CANCEL_REQUESTED",
                            "velocityDispatch.cancelRequestedAt": new Date(),
                            "velocityDispatch.cancelRequestedAwbs": request.awbs,
                            "velocityDispatch.cancelConfirmedAwbs": [],
                        },
                        $inc: { version: 1 },
                    }, { new: true });
                    if (!pendingOrder) throw orderError("Order changed while cancellation was being requested. Refresh and try again.", 409, "ORDER_CHANGED_DURING_CANCELLATION");
                    void markOrdersChanged();
                    return res.status(202).json({
                        success: true,
                        data: pendingOrder,
                        cancellation: { state: request.state, message: request.providerMessage },
                    });
                }
                verifiedVelocityOrderId = initial.velocityDispatch?.providerOrderId;
            } else {
                const request = await requestVelocityOrderCancellation(initial.orderNumber, { knownAwbs: adminKnownAwbs, allowMissingAsVoided: true });
                if (request.state !== "VOIDED") {
                    const updateFields = {};
                    if (request.state === "REQUESTED" && request.awbs.length) {
                        updateFields["velocityDispatch.cancelRequestedAwbs"] = request.awbs;
                        updateFields["velocityDispatch.cancelConfirmedAwbs"] = [];
                    }
                    const pendingOrder = Object.keys(updateFields).length
                        ? await Order.findByIdAndUpdate(initial._id, { $set: updateFields, $inc: { version: 1 } }, { new: true }).lean()
                        : await Order.findOne(orderLookup(req.params.id)).lean();
                    return res.status(202).json({
                        success: true,
                        data: pendingOrder,
                        cancellation: {
                            state: request.state,
                            message: request.state === "AWAITING_VELOCITY_NEW_CANCEL"
                                ? request.providerMessage
                                : "Velocity is still processing the cancellation. Bhandar will update when Velocity confirms it.",
                        },
                    });
                }
                verifiedVelocityOrderId = initial.velocityDispatch.providerOrderId;
            }
        }
        const order = await paymentTransaction(async session => {
            const current = await Order.findOne(orderLookup(req.params.id)).session(session);
            if (!current) throw orderError("Order not found", 404);
            if (current.overallStatus === "CANCELLED") return current;
            if (verifiedVelocityOrderId && current.velocityDispatch?.state === "CANCEL_REQUESTED"
                && current.velocityDispatch.providerOrderId === verifiedVelocityOrderId) {
                return finalizeVelocityPendingCancellation(current, session);
            }
            if (verifiedVelocityOrderId && ["SUBMITTED", "CANCEL_REQUESTED"].includes(current.velocityDispatch?.state)
                && current.velocityDispatch.providerOrderId === verifiedVelocityOrderId) {
                current.velocityDispatch.state = "VOIDED";
            }
            const operations = await ShipmentOperation.find({ orderId: current._id }).session(session).lean();
            if (!canCancelUnshippedOrder(current, operations)) {
                throw orderError("This order has been handed to Velocity or already has a picked-up shipment", 409, "ORDER_CANCELLATION_NOT_AVAILABLE");
            }
            const items = current.items.filter(item => item.itemStatus !== "CANCELLED");
            if (items.some(item => !["PENDING", "CONFIRMED"].includes(item.itemStatus))) throw orderError("Only unshipped order items can be cancelled", 409);
            if (!["reserved", "confirmed"].includes(current.inventoryReservationStatus)) throw orderError("Order inventory is not cancellable", 409);
            if (current.inventoryReservationStatus === "reserved"
                && items.length !== current.items.filter(item => item.itemStatus !== "CANCELLED").length) {
                throw orderError("Cancel all remaining items while checkout is awaiting payment", 409);
            }
            await adjustInventoryForLineItems(items, 1, session);
            const now = new Date();
            const ids = new Set(items.map(item => item.itemOrderId));
            current.items = current.items.map(item => !ids.has(item.itemOrderId) ? item : {
                ...plain(item), itemStatus: "CANCELLED", cancellation: { ...plain(item.cancellation), status: "CANCELLED",
                    cancelledBy: "ADMIN", reason: reason || "Cancelled by Admin", requestedAt: now, cancelledAt: now,
                    carrierVoidStatus: "NOT_REQUIRED" }
            });
            refreshAfterCancellation(current);
            const everyItemCancelled = current.items.every(isCancelledLine);
            if (everyItemCancelled) {
                current.cancelledAt = now;
                current.stockReserved = false;
                current.inventoryReservationStatus = "released";
                current.inventoryReservationReleasedAt = now;
            }
            current.fulfillments = current.fulfillments.map(group => {
                if (group.status !== "CONFIRMED" || !group.itemOrderIds.some(id => ids.has(id))) return group;
                const remaining = group.itemOrderIds.filter(id => !ids.has(id));
                return remaining.length ? { ...plain(group), itemOrderIds: remaining } : { ...plain(group), status: "CANCELLED" };
            });
            if (current.customerCancellationRequest?.status && ["REQUESTED", "CARRIER_CANCEL_REQUESTED"].includes(current.customerCancellationRequest.status)) {
                current.customerCancellationRequest.status = "APPROVED";
                current.customerCancellationRequest.resolvedAt = now;
                current.customerCancellationRequest.resolvedBy = "ADMIN";
                current.customerCancellationRequest.resolutionNote = reason || "Approved by Admin";
            }
            current.setOverallStatus(derivedOrderStatus(current), { actor: "ADMIN", adminId: req.user.id, itemOrderIds: [...ids], note: reason || "Order item cancellation approved" });
            applyCanonicalTrackingUpdate(current, "CANCELLED", { occurredAt: now });
            await current.save({ session });
            return current;
        });
        void markOrdersChanged();
        void markProductsChanged();
        void markDashboardChanged();
        return res.json({ success: true, data: order });
    } catch (error) {
        if (error?.code && (error?.statusCode || error?.status)) {
            return res.status(error.statusCode || error.status).json({
                success: false,
                code: error.code,
                message: error.message,
                requestId: req.requestId,
            });
        }
        return next(error);
    }
};

async function finalizeVelocityPendingCancellation(order, session, occurredAt = new Date(), { cancelledBy, reason, resolvedBy = "SYSTEM" } = {}) {
    if (!order || order.overallStatus === "CANCELLED") return order;
    const items = order.items.filter(item => item.itemStatus !== "CANCELLED");
    if (!items.length || items.some(item => !["PENDING", "CONFIRMED"].includes(item.itemStatus))) {
        throw orderError("Velocity cancellation cannot be applied to an order that has already shipped", 409, "ORDER_CANCELLATION_NOT_AVAILABLE");
    }
    if (!["reserved", "confirmed"].includes(order.inventoryReservationStatus)) {
        throw orderError("Order inventory is not cancellable", 409, "ORDER_CANCELLATION_NOT_AVAILABLE");
    }
    await adjustInventoryForLineItems(items, 1, session);
    const hasCustomerRequest = ["REQUESTED", "CARRIER_CANCEL_REQUESTED"].includes(order.customerCancellationRequest?.status);
    const actor = cancelledBy || (hasCustomerRequest ? "CUSTOMER" : "ADMIN");
    const cancelReason = reason || order.customerCancellationRequest?.reason || "Cancelled before pickup";
    const ids = new Set(items.map(item => item.itemOrderId));
    order.items = order.items.map(item => !ids.has(item.itemOrderId) ? item : {
        ...plain(item), itemStatus: "CANCELLED", cancellation: {
            ...plain(item.cancellation), status: "CANCELLED", cancelledBy: actor,
            reason: cancelReason, requestedAt: order.velocityDispatch?.cancelRequestedAt || occurredAt,
            cancelledAt: occurredAt, carrierVoidStatus: "VOIDED",
        },
    });
    if (order.velocityDispatch) {
        order.velocityDispatch.state = "VOIDED";
        order.velocityDispatch.cancelRequestedAwbs = undefined;
        order.velocityDispatch.cancelConfirmedAwbs = undefined;
    }
    if (hasCustomerRequest) {
        order.customerCancellationRequest.status = "APPROVED";
        order.customerCancellationRequest.resolvedAt = occurredAt;
        order.customerCancellationRequest.resolvedBy = resolvedBy;
        order.customerCancellationRequest.resolutionNote = "Confirmed cancelled in Velocity";
    }
    refreshAfterCancellation(order);
    if (order.items.every(isCancelledLine)) {
        order.cancelledAt = occurredAt;
        order.stockReserved = false;
        order.inventoryReservationStatus = "released";
        order.inventoryReservationReleasedAt = occurredAt;
    }
    order.fulfillments = order.fulfillments.map(group => {
        if (group.status !== "CONFIRMED" || !group.itemOrderIds.some(id => ids.has(id))) return group;
        const remaining = group.itemOrderIds.filter(id => !ids.has(id));
        return remaining.length ? { ...plain(group), itemOrderIds: remaining } : { ...plain(group), status: "CANCELLED" };
    });
    order.setOverallStatus(derivedOrderStatus(order), {
        actor: "SYSTEM", itemOrderIds: [...ids], note: "Velocity confirmed cancellation before courier assignment",
    });
    applyCanonicalTrackingUpdate(order, "CANCELLED", { occurredAt, rawStatus: "cancelled" });
    await order.save({ session });
    return order;
}

// POST /api/orders/:id/returns (admin/support only). REQUEST, RECEIVE and REJECT are explicit state transitions.
const manageOrderReturn = async (req, res, next) => {
    try {
        const action = String(req.body?.action || "").toUpperCase();
        if (!["REQUEST", "RECEIVE", "REJECT"].includes(action)) throw orderError("action must be REQUEST, RECEIVE or REJECT");
        const reason = optionalReason(req.body?.reason);
        const order = await paymentTransaction(async session => {
            const current = await Order.findOne(orderLookup(req.params.id)).session(session);
            if (!current) throw orderError("Order not found", 404);
            const items = selectedItems(current, req.body?.itemOrderIds);
            const now = new Date();
            const ids = new Set(items.map(item => item.itemOrderId));
            if (action === "REQUEST") {
                if (items.some(item => item.itemStatus !== "DELIVERED" || item.return?.status !== "NOT_REQUESTED")) throw orderError("Only delivered items without a return request can be returned", 409);
                current.items = current.items.map(item => !ids.has(item.itemOrderId) ? item : { ...plain(item), itemStatus: "RETURN_REQUESTED",
                    return: { ...plain(item.return), status: "REQUESTED", reason: reason || "Support return request", requestedAt: now } });
                current.setOverallStatus("HOLD", { actor: "ADMIN", adminId: req.user.id, itemOrderIds: [...ids], note: reason || "Return requested" });
            } else if (action === "RECEIVE") {
                if (items.some(item => item.itemStatus !== "RETURN_REQUESTED" || item.return?.status !== "REQUESTED")) throw orderError("Only requested returns can be received", 409);
                await adjustInventoryForLineItems(items, 1, session);
                current.items = current.items.map(item => !ids.has(item.itemOrderId) ? item : { ...plain(item), itemStatus: "RETURNED",
                    return: { ...plain(item.return), status: "RECEIVED", receivedAt: now, stockRestored: true } });
                current.setOverallStatus("HOLD", { actor: "ADMIN", adminId: req.user.id, itemOrderIds: [...ids], note: reason || "Returned items received; refund may now be issued" });
            } else {
                if (items.some(item => item.itemStatus !== "RETURN_REQUESTED" || item.return?.status !== "REQUESTED")) throw orderError("Only requested returns can be rejected", 409);
                current.items = current.items.map(item => !ids.has(item.itemOrderId) ? item : { ...plain(item), itemStatus: "DELIVERED",
                    return: { ...plain(item.return), status: "REJECTED", rejectedAt: now } });
                current.setOverallStatus(derivedOrderStatus(current), { actor: "ADMIN", adminId: req.user.id, itemOrderIds: [...ids], note: reason || "Return rejected" });
            }
            await current.save({ session });
            return current;
        });
        await hydrateOrderImages(order);
        return res.json({ success: true, data: order, order });
    } catch (error) { return next(error); }
};

// POST /api/orders/:id/fulfillments (admin/support only).
const updateOrderFulfillment = async (req, res, next) => {
    try {
        const action = String(req.body?.action || "").toUpperCase();
        if (!["CONFIRM", "DISPATCH", "DELIVER"].includes(action)) throw orderError("action must be CONFIRM, DISPATCH or DELIVER");
        const order = await paymentTransaction(async session => {
            const current = await Order.findOne(orderLookup(req.params.id)).session(session);
            if (!current) throw orderError("Order not found", 404);
            const items = selectedItems(current, req.body?.itemOrderIds);
            const ids = items.map(item => item.itemOrderId);
            const now = new Date();
            let fulfillment = findFulfillment(current, ids);
            if (action === "CONFIRM") {
                if (current.inventoryReservationStatus === "reserved") throw orderError("Online payment must be captured before confirmation", 409);
                if (items.some(item => item.itemStatus !== "PENDING")) throw orderError("Only pending items can be confirmed", 409);
                current.items = current.items.map(item => ids.includes(item.itemOrderId) ? { ...plain(item), itemStatus: "CONFIRMED" } : item);
                fulfillment = { fulfillmentId: crypto.randomUUID(), itemOrderIds: ids, status: "CONFIRMED", acceptedAt: now, dispatchedAt: null, deliveredAt: null, shipments: [] };
                current.fulfillments = [...current.fulfillments, fulfillment];
            } else if (action === "DISPATCH") {
                if (current.payment.paymentType !== "COD" && current.payment.status !== "captured") throw orderError("Online payment must be captured before dispatch", 409);
                if (items.some(item => item.itemStatus !== "CONFIRMED")) throw orderError("Only confirmed fulfillment items can be dispatched", 409);
                if (!fulfillment) {
                    if (current.fulfillments.some(group => group.status === "CONFIRMED" && group.itemOrderIds.some(id => ids.includes(id)))) {
                        throw orderError("Select the complete confirmed fulfillment before dispatch", 409);
                    }
                    fulfillment = { fulfillmentId: crypto.randomUUID(), itemOrderIds: ids, status: "CONFIRMED", acceptedAt: now, dispatchedAt: null, deliveredAt: null, shipments: [] };
                    current.fulfillments = [...current.fulfillments, fulfillment];
                }
                if (fulfillment.status !== "CONFIRMED") throw orderError("Only confirmed fulfillment items can be dispatched", 409);
                current.items = current.items.map(item => ids.includes(item.itemOrderId) ? { ...plain(item), itemStatus: "DISPATCHED" } : item);
                const shipment = shipmentFor(ids, req.body?.shipment, now);
                fulfillment = { ...plain(fulfillment), status: "DISPATCHED", dispatchedAt: now, shipments: shipment ? [...(fulfillment.shipments || []), shipment] : fulfillment.shipments || [] };
                current.fulfillments = current.fulfillments.map(entry => entry.fulfillmentId === fulfillment.fulfillmentId ? fulfillment : entry);
            } else {
                if (items.some(item => item.itemStatus !== "DISPATCHED") || !fulfillment || fulfillment.status !== "DISPATCHED") throw orderError("Only dispatched fulfillment items can be delivered", 409);
                current.items = current.items.map(item => ids.includes(item.itemOrderId) ? { ...plain(item), itemStatus: "DELIVERED" } : item);
                fulfillment = { ...plain(fulfillment), status: "DELIVERED", deliveredAt: now,
                    shipments: (fulfillment.shipments || []).map(shipment => ({ ...plain(shipment), status: "DELIVERED", deliveredAt: now, lastTrackingUpdateAt: now })) };
                current.fulfillments = current.fulfillments.map(entry => entry.fulfillmentId === fulfillment.fulfillmentId ? fulfillment : entry);
            }
            const descriptions = { CONFIRM: "Items confirmed", DISPATCH: "Items dispatched", DELIVER: "Items delivered" };
            const trackingMap = { CONFIRM: "CONFIRMED", DISPATCH: "SHIPPED", DELIVER: "DELIVERED" };
            applyCanonicalTrackingUpdate(current, trackingMap[action], { occurredAt: now });
            current.setOverallStatus(derivedOrderStatus(current), { actor: "ADMIN", adminId: req.user.id, itemOrderIds: ids, note: descriptions[action] });
            await current.save({ session });
            return current;
        });
        await hydrateOrderImages(order);
        return res.json({ success: true, data: order, order });
    } catch (error) { return next(error); }
};

// POST /api/orders/:id/refunds (admin/support only). Records a manual bank-transfer refund ledger entry; never calls Razorpay refund APIs.
const refundOrderItems = async (req, res, next) => {
    try {
        const reason = optionalReason(req.body?.reason) || "Support approved manual bank refund";
        const reasonCode = typeof req.body?.reasonCode === "string" ? req.body.reasonCode.trim().toUpperCase().slice(0, 64) : "";
        let saved;
        let createdLedger = null;
        await paymentTransaction(async session => {
            const current = await Order.findOne(orderLookup(req.params.id)).session(session);
            if (!current) throw orderError("Order not found", 404);
            const captured = current.payment.transactions.filter(tx => tx.type === "ADVANCE_CAPTURE" && tx.status === "captured")
                .reduce((total, tx) => total + moneyPaise(tx.amount), 0);
            const offlineCollected = moneyPaise(current.payment?.codCollected || 0);
            const totalPaid = captured + offlineCollected;
            if (totalPaid <= 0) throw orderError("Order has no captured online or offline collected funds to refund", 409);

            const items = selectedItems(current, req.body?.itemOrderIds);
            const ids = items.map(item => item.itemOrderId);
            const existing = current.payment.refunds.find(refund => refund.itemOrderIds.length === ids.length
                && refund.itemOrderIds.every(id => ids.includes(id)) && refund.status !== "failed");
            if (existing) {
                if (existing.refundLedgerId) {
                    createdLedger = await ManualRefundLedger.findOne({ refundLedgerId: existing.refundLedgerId }).session(session);
                }
                saved = { order: current, complete: true };
                return;
            }
            if (current.payment.refunds.some(refund => refund.status !== "failed"
                && refund.itemOrderIds.some(id => ids.includes(id)))) {
                throw orderError("At least one selected item already has a refund", 409);
            }
            if (items.some(item => !["CANCELLED", "RETURNED"].includes(item.itemStatus))) throw orderError("Only cancelled or received-return items can be refunded", 409);

            const onlineAllocated = items.reduce((total, item) => total + moneyPaise(item.advanceAllocatedAtCheckout || 0), 0);
            const offlineAllocated = offlineCollected > 0
                ? Math.min(offlineCollected, items.reduce((total, item) => total + moneyPaise(item.codDueAtCheckout || 0), 0))
                : 0;
            const grossEligiblePaise = Math.min(totalPaid, onlineAllocated + offlineAllocated);
            const claimed = current.payment.refunds.filter(refund => refund.status !== "failed")
                .reduce((total, refund) => total + moneyPaise(refund.amount) + moneyPaise(refund.deductionAmount || 0), 0);
            if (grossEligiblePaise <= 0 || grossEligiblePaise > totalPaid - claimed) {
                throw orderError("The selected items have no refundable paid amount", 409);
            }

            const policy = await getActivePricingPolicy(session);
            const deduction = calculateCancellationDeduction(grossEligiblePaise, reasonCode, policy);
            const netRefundPaise = Math.max(0, grossEligiblePaise - deduction.totalDeductionPaise);
            const paymentId = current.payment.transactions.find(tx => tx.type === "ADVANCE_CAPTURE" && tx.status === "captured")?.providerPaymentId || null;
            const refundId = crypto.createHash("sha256").update(`admin_refund:${current._id}:${[...ids].sort((a, b) => String(a).localeCompare(String(b))).join("|")}`).digest("hex").slice(0, 36);
            const refundLedgerId = `MREF-${crypto.randomUUID()}`;
            const now = new Date();

            const [ledger] = await ManualRefundLedger.create([{
                refundLedgerId,
                idempotencyKey: `admin_refund:${current._id}:${[...ids].sort((a, b) => String(a).localeCompare(String(b))).join("|")}`,
                orderId: current._id,
                orderNumber: current.orderNumber,
                customerId: String(current.customerId),
                caseId: null,
                itemOrderIds: ids,
                reasonCode: reasonCode || "ADMIN_REFUND",
                sourceType: items.some(item => item.itemStatus === "RETURNED") ? "RETURN" : "CANCELLATION",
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
                    note: reason,
                    bankTransferReference: null,
                    occurredAt: now,
                }],
            }], { session });
            createdLedger = ledger;

            current.payment = {
                ...plain(current.payment),
                refunds: [
                    ...current.payment.refunds,
                    {
                        refundId,
                        refundLedgerId,
                        method: "MANUAL_BANK_TRANSFER",
                        providerRefundId: null,
                        providerPaymentId: paymentId,
                        itemOrderIds: ids,
                        amount: netRefundPaise / 100,
                        deductionAmount: deduction.totalDeductionPaise / 100,
                        reason,
                        status: "created",
                        occurredAt: now,
                    },
                ],
            };
            current.setOverallStatus(current.overallStatus, { actor: "ADMIN", adminId: req.user.id, itemOrderIds: ids, note: "Manual bank refund approved" });
            await current.save({ session });
            saved = { order: current, complete: false };
        });
        void markOrdersChanged();
        await hydrateOrderImages(saved.order);
        return res.json({ success: true, data: saved.order, order: saved.order, manualRefund: createdLedger });
    } catch (error) { return next(error); }
};

const updateOrderNotes = async (req, res, next) => {
    try {
        if (typeof req.body?.notes !== "string" || req.body.notes.length > 2000) throw orderError("notes must be a string of at most 2000 characters");
        const order = await Order.findOne(orderLookup(req.params.id));
        if (!order) throw orderError("Order not found", 404);
        if (order.checkoutNote === undefined) {
            const originalNote = originalCheckoutNote(order);
            if (originalNote !== undefined && originalNote.length <= 500) {
                order.set("checkoutNote", originalNote, undefined, { overwriteImmutable: true });
            }
        }
        order.notes = req.body.notes.trim();
        order.setOverallStatus(order.overallStatus, { actor: "ADMIN", adminId: req.user.id, note: "Internal notes updated" });
        await order.save();
        return res.json({ success: true, data: order, order });
    } catch (error) { return next(error); }
};

module.exports = {
    getAllOrders,
    getOrderById,
    cancelOrderItems,
    requestOrderCancellation,
    requestOrderReturn,
    approveOrderReturnReversePickup,
    rejectOrderReturn,
    getMyOrders,
    getOrdersByCustomer,
    createOrder,
    createRazorpayOrder,
    handleRazorpayWebhook,
    updateOrderFulfillment,
    updateOrderNotes,
    reconcilePendingRazorpayRefunds,
    releaseExpiredRazorpayReservations,
    releaseRazorpayReservation,
    calculateOrderTotals,
    buildFinancialSummary,
    buildPaymentSnapshot,
    validRazorpaySignature,
    checkoutAddress,
    allocatePaise,
    finalizeVelocityPendingCancellation,
};

