const mongoose = require("mongoose");

const PAYMENT_STATUSES = ["created", "authorized", "captured", "refunded", "failed"];
const ORDER_STATUSES = ["PENDING", "CONFIRMED", "SHIPPED", "DELIVERED", "CANCELLED", "REFUNDED", "HOLD", "FAILED"];
const money = { type: Number, required: true, min: 0 };

const OrderAddressSchema = new mongoose.Schema({
    firstName: { type: String, required: true, trim: true, maxlength: 255 },
    lastName: { type: String, default: "", trim: true, maxlength: 255 },
    phoneNumber: { type: String, required: true, trim: true, maxlength: 32 },
    addressLine1: { type: String, required: true, trim: true, maxlength: 300 },
    addressLine2: { type: String, default: "", trim: true, maxlength: 300 },
    villageArea: { type: String, default: "", trim: true, maxlength: 150 },
    city: { type: String, required: true, trim: true, maxlength: 100 },
    state: { type: String, required: true, trim: true, maxlength: 100 },
    country: { type: String, required: true, trim: true, uppercase: true, maxlength: 2 },
    pincode: { type: String, required: true, trim: true, maxlength: 20 }
}, { _id: false, strict: "throw" });

const CustomerSnapshotSchema = new mongoose.Schema({
    firstName: { type: String, required: true, trim: true, maxlength: 255 },
    lastName: { type: String, default: "", trim: true, maxlength: 255 },
    phoneNumber: { type: String, required: true, trim: true, maxlength: 32 },
    email: { type: String, default: null, lowercase: true, trim: true, maxlength: 254 }
}, { _id: false, strict: "throw" });

const CancellationSchema = new mongoose.Schema({
    status: { type: String, enum: ["NOT_REQUESTED", "CANCELLED"], default: "NOT_REQUESTED" },
    cancelledBy: { type: String, enum: ["CUSTOMER", "ADMIN", "SYSTEM"], default: null },
    reason: { type: String, default: null, trim: true, maxlength: 1000 },
    requestedAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    carrierVoidStatus: { type: String, enum: ["NOT_REQUIRED", "PENDING", "VOIDED", "FAILED"], default: "NOT_REQUIRED" }
}, { _id: false, strict: "throw" });

const ReturnSchema = new mongoose.Schema({
    status: { type: String, enum: ["NOT_REQUESTED", "REQUESTED", "RECEIVED", "REJECTED"], default: "NOT_REQUESTED" },
    reason: { type: String, default: null, trim: true, maxlength: 1000 },
    requestedAt: { type: Date, default: null },
    receivedAt: { type: Date, default: null },
    rejectedAt: { type: Date, default: null },
    stockRestored: { type: Boolean, default: false }
}, { _id: false, strict: "throw" });

const ProductSnapshotSchema = new mongoose.Schema({
    title: { type: String, required: true, trim: true, maxlength: 300 },
    variantLabel: { type: String, default: "", trim: true, maxlength: 200 },
    hsnCode: { type: String, default: "", trim: true, maxlength: 64 },
    taxRatePercentage: { type: Number, default: 0, min: 0, max: 100 },
    imageObjectName: { type: String, default: "", trim: true, maxlength: 1000 },
    categoryName: { type: String, default: "", trim: true, maxlength: 200 }
}, { _id: false, strict: "throw" });

const VariantSnapshotSchema = new mongoose.Schema({
    label: { type: String, default: "", trim: true, maxlength: 200 },
    unit: { type: String, default: "", trim: true, maxlength: 32 },
    packSize: { type: Number, default: null, min: 0 },
    packSizeUnit: { type: String, default: "", trim: true, maxlength: 32 },
    packQuantity: { type: Number, default: null, min: 0 }
}, { _id: false, strict: "throw" });

const OrderItemSchema = new mongoose.Schema({
    itemOrderId: { type: String, required: true, trim: true, immutable: true, maxlength: 100 },
    productId: { type: String, required: true, trim: true, immutable: true, maxlength: 64 },
    categoryId: { type: String, required: true, trim: true, immutable: true, maxlength: 64 },
    variantId: { type: String, required: true, trim: true, immutable: true, maxlength: 64 },
    variantSku: { type: String, required: true, trim: true, immutable: true, maxlength: 100 },
    productSnapshot: { type: ProductSnapshotSchema, required: true },
    variantSnapshot: { type: VariantSnapshotSchema, required: true },
    quantity: { type: Number, required: true, min: 1, validate: Number.isInteger },
    listPrice: money,
    discountAmount: money,
    discountPercentage: { type: Number, required: true, min: 0, max: 100 },
    unitPrice: money,
    unitCostPrice: { ...money, required: false, default: null },
    taxAmount: money,
    lineTotal: money,
    advanceAllocatedAtCheckout: { ...money, default: 0 },
    codDueAtCheckout: { ...money, default: 0 },
    itemStatus: { type: String, enum: ["PENDING", "CONFIRMED", "DISPATCHED", "DELIVERED", "CANCELLED", "RETURN_REQUESTED", "RETURNED", "REFUNDED"], required: true },
    cancellation: { type: CancellationSchema, default: () => ({}) },
    return: { type: ReturnSchema, default: () => ({}) }
}, {
    _id: false, strict: "throw",
    toJSON: { transform: (_doc, item) => { delete item.productSku; return item; } }
});

const ShipmentSchema = new mongoose.Schema({
    shipmentId: { type: String, required: true, trim: true, maxlength: 100 },
    bookingReference: { type: String, default: null, trim: true, maxlength: 200 },
    itemOrderIds: { type: [{ type: String, trim: true }], required: true, validate: value => Array.isArray(value) && value.length > 0 },
    packageWeightKg: { type: Number, default: null, min: 0 },
    lengthCm: { type: Number, default: null, min: 0 },
    breadthCm: { type: Number, default: null, min: 0 },
    heightCm: { type: Number, default: null, min: 0 },
    status: { type: String, enum: ["PENDING", "DISPATCHED", "DELIVERED", "CANCELLED"], required: true },
    carrier: { type: String, default: null, trim: true, maxlength: 100 },
    trackingNumber: { type: String, default: null, trim: true, maxlength: 200 },
    labelReference: { type: String, default: null, trim: true, maxlength: 1000 },
    labelCreatedAt: { type: Date, default: null },
    pickupConfirmedAt: { type: Date, default: null },
    lastTrackingUpdateAt: { type: Date, default: null },
    lastTrackingDescription: { type: String, default: null, trim: true, maxlength: 1000 },
    deliveredAt: { type: Date, default: null },
    shipmentOperationId: { type: String, default: null, trim: true, maxlength: 64 },
    provider: { type: String, enum: ["SHIPROCKET", "VELOCITY", null], default: null },
    providerOrderId: { type: String, default: null, trim: true, maxlength: 120 },
    providerShipmentId: { type: String, default: null, trim: true, maxlength: 120 },
    awbCode: { type: String, default: null, trim: true, maxlength: 120 },
    bookingState: { type: String, enum: ["PENDING", "BOOKING", "BOOKED", "UNCERTAIN", "FAILED", "CANCELLED", null], default: null },
    labelStatus: { type: String, enum: ["NOT_REQUESTED", "GENERATED", "FAILED", "UNSUPPORTED", null], default: null },
    pickupStatus: { type: String, enum: ["NOT_REQUESTED", "SCHEDULED", "PICKUP_EXCEPTION", "PICKED_UP", "FAILED", "UNSUPPORTED", null], default: null },
    lastRawStatus: { type: String, default: null, trim: true, maxlength: 128 },
    lastError: { type: String, default: null, trim: true, maxlength: 500 },
}, { _id: false, strict: "throw" });

const FulfillmentSchema = new mongoose.Schema({
    fulfillmentId: { type: String, required: true, trim: true, maxlength: 100 },
    itemOrderIds: { type: [{ type: String, trim: true }], required: true, validate: value => Array.isArray(value) && value.length > 0 },
    status: { type: String, enum: ["CONFIRMED", "DISPATCHED", "DELIVERED", "CANCELLED"], required: true },
    acceptedAt: { type: Date, default: null },
    dispatchedAt: { type: Date, default: null },
    deliveredAt: { type: Date, default: null },
    shipments: { type: [ShipmentSchema], default: [] }
}, { _id: false, strict: "throw" });

const FinancialSummarySchema = new mongoose.Schema({
    currency: { type: String, required: true, enum: ["INR"], default: "INR" },
    grossMerchandiseValue: money,
    productSavingsTotal: { ...money, default: 0 },
    couponDiscountTotal: { ...money, default: 0 },
    discountTotal: money,
    taxTotal: money,
    deliveryCharges: money,
    codCharges: money,
    providerDeliveryCost: { type: Number, min: 0, default: 0 },
    providerCodCost: { type: Number, min: 0, default: 0 },
    originalOrderTotal: money,
    advanceAmountDue: money,
    onlineAmountCaptured: money,
    netOnlineAmountRetained: money,
    codDue: money,
    cancelledAmount: money,
    currentOrderTotal: money,
    refundedTotal: money,
    manualRefundTotal: { ...money, default: 0 },
}, { _id: false, strict: "throw" });

const TransactionSchema = new mongoose.Schema({
    transactionId: { type: String, required: true, trim: true, maxlength: 100 },
    type: { type: String, enum: ["ADVANCE_CAPTURE", "AUTHORIZATION", "PAYMENT_FAILED"], required: true },
    amount: money,
    status: { type: String, enum: ["created", "authorized", "captured", "failed"], required: true },
    provider: { type: String, enum: ["RAZORPAY"], required: true },
    providerPaymentId: { type: String, default: null, trim: true, maxlength: 100 },
    providerEventId: { type: String, default: null, trim: true, maxlength: 200 },
    referenceBankName: { type: String, default: null, trim: true, maxlength: 200 },
    referenceNumber: { type: String, default: null, trim: true, maxlength: 200 },
    paymentProofUrl: { type: String, default: null, trim: true, maxlength: 1000 },
    occurredAt: { type: Date, required: true }
}, { _id: false, strict: "throw" });

const OfflineCollectionSchema = new mongoose.Schema({
    collectionId: { type: String, required: true, trim: true, maxlength: 100 },
    idempotencyKey: { type: String, required: true, trim: true, maxlength: 100 },
    collectionType: { type: String, enum: ["COD", "PARTIAL_BALANCE"], required: true },
    amount: money,
    amountPaise: { type: Number, required: true, min: 1, validate: Number.isInteger },
    reference: { type: String, default: "", trim: true, maxlength: 120 },
    notes: { type: String, default: "", trim: true, maxlength: 500 },
    recordedBy: { type: String, required: true, trim: true, maxlength: 64 },
    collectedAt: { type: Date, required: true },
}, { _id: false, strict: "throw" });

const ProviderRefundObservationSchema = new mongoose.Schema({
    providerRefundId: { type: String, required: true, trim: true, maxlength: 100 },
    amountPaise: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    status: { type: String, enum: ["pending", "processed", "failed"], required: true },
    lastEventId: { type: String, default: null, trim: true, maxlength: 200 },
    occurredAt: { type: Date, required: true },
}, { _id: false, strict: "throw" });

const RefundSchema = new mongoose.Schema({
    refundId: { type: String, required: true, trim: true, maxlength: 100 },
    refundLedgerId: { type: String, default: null, trim: true, maxlength: 64 },
    method: { type: String, enum: ["PROVIDER", "MANUAL_BANK_TRANSFER"], default: "MANUAL_BANK_TRANSFER" },
    itemOrderIds: { type: [{ type: String, trim: true }], default: [] },
    providerRefundId: { type: String, default: null, trim: true, maxlength: 100 },
    providerPaymentId: { type: String, default: null, trim: true, maxlength: 100 },
    providerEventId: { type: String, default: null, trim: true, maxlength: 200 },
    bankTransferReference: { type: String, default: null, trim: true, maxlength: 120 },
    amount: money,
    deductionAmount: { ...money, default: 0 },
    reason: { type: String, required: true, trim: true, maxlength: 1000 },
    status: { type: String, enum: ["created", "refunded", "failed"], required: true },
    occurredAt: { type: Date, default: null }
}, { _id: false, strict: "throw" });

const PaymentSchema = new mongoose.Schema({
    paymentType: { type: String, enum: ["PREPAID", "PARTIAL", "COD"], required: true },
    status: { type: String, enum: PAYMENT_STATUSES, required: true, default: "created" },
    advancePercentage: { type: Number, default: 0, min: 0, max: 100 },
    amountPaid: { ...money, default: 0 },
    // Set only when an authenticated Razorpay payment response reports an
    // exceptional Dashboard refund; Admin must reconcile this before any payout.
    providerRefundObservedPaise: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
    providerRefundObservations: { type: [ProviderRefundObservationSchema], default: [] },
    advanceAmountDue: { ...money, default: 0 },
    advanceAmountPaid: { ...money, default: 0 },
    codDue: { ...money, default: 0 },
    codCollected: { ...money, default: 0 },
    remainingAmount: { ...money, default: 0 },
    paidPercentage: { type: Number, default: 0, min: 0, max: 100 },
    remainingPercentage: { type: Number, default: 100, min: 0, max: 100 },
    provider: { type: String, enum: ["RAZORPAY", "COD"], required: true },
    providerOrderId: { type: String, default: null, trim: true, maxlength: 100 },
    transactions: { type: [TransactionSchema], default: [] },
    offlineCollections: { type: [OfflineCollectionSchema], default: [] },
    refunds: { type: [RefundSchema], default: [] }
}, { _id: false, strict: "throw" });

const CouponSnapshotSchema = new mongoose.Schema({
    code: { type: String, required: true, trim: true, uppercase: true, maxlength: 64 },
    valueType: { type: String, enum: ["PERCENTAGE", "FIXED_AMOUNT"], required: true },
    value: money,
    discountAmount: money
}, { _id: false, strict: "throw" });

const StatusHistorySchema = new mongoose.Schema({
    status: { type: String, enum: ORDER_STATUSES, required: true },
    itemOrderIds: { type: [{ type: String, trim: true }], default: [] },
    occurredAt: { type: Date, required: true },
    actor: { type: String, enum: ["SYSTEM", "ADMIN", "CUSTOMER"], required: true },
    adminId: { type: String, trim: true, maxlength: 64 },
    note: { type: String, default: "", trim: true, maxlength: 1000 }
}, { _id: false, strict: "throw" });

const TrackingTimelineEntrySchema = new mongoose.Schema({
    status: { type: String, required: true, trim: true, maxlength: 64 },
    label: { type: String, required: true, trim: true, maxlength: 120 },
    message: { type: String, default: "", trim: true, maxlength: 300 },
    occurredAt: { type: Date, required: true },
}, { _id: false, strict: "throw" });

const TrackingStateSchema = new mongoose.Schema({
    canonicalStatus: {
        type: String,
        enum: ["ORDER_PLACED", "CONFIRMED", "PROCESSING", "SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED", "DELIVERY_ISSUE", "RETURN_TO_ORIGIN", "CANCELLED"],
        default: "ORDER_PLACED",
    },
    label: { type: String, default: "Order Placed", trim: true, maxlength: 120 },
    message: { type: String, default: "Order received", trim: true, maxlength: 300 },
    lastEventAt: { type: Date, default: null },
    lastRawStatus: { type: String, default: null, trim: true, maxlength: 128 },
    reviewRequired: { type: Boolean, default: false },
    timeline: { type: [TrackingTimelineEntrySchema], default: [] },
}, { _id: false, strict: "throw" });

const PackageSummarySchema = new mongoose.Schema({
    totalWeightGrams: { type: Number, min: 0, default: 0 },
    hasCompleteMeasurements: { type: Boolean, default: false },
    totalUnits: { type: Number, min: 0, default: 0 },
    packageDimensions: {
        length: { type: Number, min: 0, default: null },
        width: { type: Number, min: 0, default: null },
        height: { type: Number, min: 0, default: null },
    },
    singleItemDimensions: {
        length: { type: Number, min: 0, default: null },
        width: { type: Number, min: 0, default: null },
        height: { type: Number, min: 0, default: null },
    },
    packageHash: { type: String, default: "", trim: true, maxlength: 128 },
}, { _id: false, strict: "throw" });

const OrderSchema = new mongoose.Schema({
    schemaVersion: { type: Number, enum: [3], default: 3 },
    orderNumber: { type: String, required: true, trim: true, immutable: true, maxlength: 100 },
    checkoutGroupId: { type: String, default: null, trim: true, maxlength: 100 },
    idempotencyKey: { type: String, required: true, trim: true, immutable: true, maxlength: 100 },
    // Apply the default only to new orders. During hydration it can conflict
    // with a stored BUY_NOW value on this immutable path.
    checkoutMode: { type: String, enum: ["CART", "BUY_NOW"], default: function () {
        return this.isNew ? "CART" : undefined;
    }, immutable: true },
    customerId: { type: String, required: true, trim: true, immutable: true, index: true, maxlength: 64 },
    customerSnapshot: { type: CustomerSnapshotSchema, required: true },
    shippingAddress: { type: OrderAddressSchema, required: true },
    billingAddress: { type: OrderAddressSchema, required: true },
    items: { type: [OrderItemSchema], required: true, validate: value => Array.isArray(value) && value.length > 0 },
    packageSummary: { type: PackageSummarySchema, default: undefined },
    fulfillments: { type: [FulfillmentSchema], default: [] },
    trackingState: { type: TrackingStateSchema, default: () => ({}) },
    financialSummary: { type: FinancialSummarySchema, required: true },
    pricingPolicySnapshot: { type: mongoose.Schema.Types.Mixed, default: null },
    coupon: { type: CouponSnapshotSchema, default: null },
    payment: { type: PaymentSchema, required: true },
    overallStatus: { type: String, enum: ORDER_STATUSES, required: true, default: "PENDING", index: true },
    velocityDispatch: {
        type: new mongoose.Schema({
            state: { type: String, enum: ["PENDING", "SENDING", "SUBMITTED", "NEEDS_REVIEW", "CANCEL_REQUESTED", "VOIDED"], required: true },
            startedAt: Date,
            cancelRequestedAt: Date,
            cancelRequestedAwbs: { type: [String], default: undefined },
            cancelConfirmedAwbs: { type: [String], default: undefined },
            providerOrderId: String,
            providerShipmentId: String,
            errorCode: String,
        }, { _id: false, strict: "throw" }),
        default: undefined,
    },
    velocityReverseTracking: {
        type: new mongoose.Schema({ kind: String, status: String, occurredAt: Date }, { _id: false, strict: "throw" }),
        default: undefined,
    },
    customerCancellationRequest: {
        type: new mongoose.Schema({
            status: {
                type: String,
                enum: ["NONE", "REQUESTED", "CARRIER_CANCEL_REQUESTED", "APPROVED", "REJECTED"],
                default: "NONE",
            },
            reason: { type: String, default: null, trim: true, maxlength: 500 },
            requestedAt: { type: Date, default: null },
            resolvedAt: { type: Date, default: null },
            resolvedBy: { type: String, enum: ["SYSTEM", "ADMIN"], default: null },
            resolutionNote: { type: String, default: null, trim: true, maxlength: 500 },
        }, { _id: false, strict: "throw" }),
        default: undefined,
    },
    customerReturnRequest: {
        type: new mongoose.Schema({
            status: {
                type: String,
                enum: ["NONE", "REQUESTED", "APPROVED", "REJECTED"],
                default: "NONE",
            },
            reason: { type: String, default: null, trim: true, maxlength: 500 },
            requestedAt: { type: Date, default: null },
            resolvedAt: { type: Date, default: null },
            resolvedBy: { type: String, enum: ["SYSTEM", "ADMIN"], default: null },
            resolutionNote: { type: String, default: null, trim: true, maxlength: 500 },
            reverseOrderId: { type: String, default: null, trim: true, maxlength: 100 },
            reverseAwb: { type: String, default: null, trim: true, maxlength: 100 },
            reverseCarrier: { type: String, default: null, trim: true, maxlength: 120 },
        }, { _id: false, strict: "throw" }),
        default: undefined,
    },
    statusHistory: { type: [StatusHistorySchema], required: true, validate: value => Array.isArray(value) && value.length > 0 },
    checkoutNote: { type: String, trim: true, maxlength: 500, immutable: true },
    notes: { type: String, default: "", trim: true, maxlength: 2000 },
    placedAt: { type: Date, required: true, immutable: true },
    cancelledAt: { type: Date, default: null },
    stockReserved: { type: Boolean, default: false },
    inventoryReservationStatus: { type: String, enum: ["none", "reserved", "confirmed", "released"], default: "none", index: true },
    inventoryReservationExpiresAt: { type: Date, default: null, index: true },
    inventoryReservationReleasedAt: { type: Date, default: null }
}, { timestamps: true, versionKey: "version", strict: "throw", optimisticConcurrency: true });

OrderSchema.methods.setPaymentStatus = function setPaymentStatus(status, details = {}) {
    const normalized = String(status || "").toLowerCase();
    if (!PAYMENT_STATUSES.includes(normalized)) throw new Error(`Unsupported payment status: ${status}`);
    this.payment = { ...(this.payment?.toObject?.() || this.payment || {}), ...details, status: normalized };
};

OrderSchema.methods.setOverallStatus = function setOverallStatus(status, { actor = "SYSTEM", adminId, note = "", itemOrderIds, occurredAt = new Date() } = {}) {
    const normalized = String(status || "").toUpperCase().replace(/[ -]/g, "_");
    if (!ORDER_STATUSES.includes(normalized)) throw new Error(`Unsupported order status: ${status}`);
    this.overallStatus = normalized;
    this.statusHistory = [...(this.statusHistory || []), {
        status: normalized,
        itemOrderIds: itemOrderIds || (this.items || []).map(item => item.itemOrderId),
        occurredAt,
        actor,
        ...(actor === "ADMIN" && adminId ? { adminId } : {}),
        note
    }];
};

OrderSchema.methods.recalculateFinancialSummary = function recalculateFinancialSummary() {
    const items = this.items || [];
    const round = value => Math.round(Number(value || 0) * 100) / 100;
    const gross = round(items.reduce((sum, item) => sum + Number(item.listPrice || 0) * Number(item.quantity || 0), 0));
    const merchandise = round(items.reduce((sum, item) => sum + Number(item.lineTotal || 0), 0));
    const discounts = round(gross - merchandise);
    const taxes = round(items.reduce((sum, item) => sum + Number(item.taxAmount || 0), 0));
    const current = round(Math.max(0, merchandise + Number(this.financialSummary?.deliveryCharges || 0)
        + Number(this.financialSummary?.codCharges || 0) - Number(this.financialSummary?.cancelledAmount || 0)));
    this.financialSummary = {
        ...(this.financialSummary?.toObject?.() || this.financialSummary || {}),
        currency: "INR", grossMerchandiseValue: gross, discountTotal: discounts, taxTotal: taxes,
        originalOrderTotal: this.financialSummary?.originalOrderTotal ?? current, currentOrderTotal: current
    };
    return current;
};

OrderSchema.pre("validate", function validateOrder(next) {
    const itemOrderIds = new Set();
    for (const item of this.items || []) {
        if (itemOrderIds.has(item.itemOrderId)) this.invalidate("items", "itemOrderId values must be unique");
        itemOrderIds.add(item.itemOrderId);
        if (Number(item.discountAmount || 0) > Number(item.listPrice || 0)) this.invalidate("items", "Item discount cannot exceed its list price");
    }
    const paid = Number(this.payment?.amountPaid || 0);
    const refunded = Number(this.financialSummary?.refundedTotal || 0);
    if (refunded > paid) this.invalidate("financialSummary.refundedTotal", "Refunded total cannot exceed paid amount");
    next();
});

OrderSchema.index({ customerId: 1, createdAt: -1 });
OrderSchema.index({ orderNumber: 1 }, { unique: true, name: "uniq_order_number" });
OrderSchema.index({ customerId: 1, idempotencyKey: 1 }, { unique: true, name: "uniq_customer_checkout_key" });
OrderSchema.index({ overallStatus: 1, createdAt: -1 });
OrderSchema.index({ "payment.status": 1, createdAt: -1 });
OrderSchema.index({ "payment.providerOrderId": 1 }, { unique: true, name: "uniq_provider_order_id", partialFilterExpression: { "payment.providerOrderId": { $type: "string", $gt: "" } } });
OrderSchema.index({ "payment.transactions.providerPaymentId": 1 }, { sparse: true });
OrderSchema.index({ orderNumber: "text", "customerSnapshot.firstName": "text", "customerSnapshot.lastName": "text", "customerSnapshot.phoneNumber": "text", "customerSnapshot.email": "text" });
OrderSchema.index({ inventoryReservationStatus: 1, inventoryReservationExpiresAt: 1 });
OrderSchema.index({ "payment.refunds.status": 1, "payment.refunds.providerPaymentId": 1 }, { name: "pending_refund_reconciliation" });

module.exports = mongoose.model("Order", OrderSchema, "orders");
