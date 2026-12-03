const express = require("express");
const router = express.Router();
const { authMiddleware, adminMiddleware } = require("../middleware/auth");
const validateRequest = require("../middleware/validateRequest");
const { adminWriteRateLimiter } = require("../middleware/rateLimiter");
router.use((_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
});
const {
    getAllOrders,
    getOrderById,
    getMyOrders,
    getOrdersByCustomer,
    createOrder,
    createRazorpayOrder,
    handleRazorpayWebhook,
    updateOrderFulfillment,
    updateOrderNotes
} = require("../controllers/orderController");
const {
    getOrderCasesAndLedger,
    createOfflineCase,
    transitionOfflineCase,
    updateCaseKycChecklist,
    recordOfflineCollection,
    approveManualRefund,
    updateManualRefundTransfer,
} = require("../controllers/offlineCaseController");
const {
    getOrderTracking,
    getOrderShipments,
    bookShipment,
    reconcileShipment,
    generateLabel,
    schedulePickup,
    syncTracking,
    recordDeliveryException,
} = require("../controllers/shipmentController");

const validateOrderId = validateRequest({ params: { id: { type: "string", required: true, nonEmpty: true, maxLength: 64 } } });
const validateCustomerOrderLookup = validateRequest({ params: { emailOrPhone: { type: "string", required: true, nonEmpty: true, maxLength: 254 } } });
const validateCustomerOrderPagination = validateRequest({ query: {
    page: { type: "integer", min: 1, max: 1000000 },
    limit: { type: "integer", min: 1, max: 50 },
} });
const validateAdminOrderQuery = validateRequest({ query: {
    page: { type: "integer", min: 1, max: 1000 },
    limit: { type: "integer", min: 1, max: 500 },
    search: { type: "string", maxLength: 120 },
    overallStatus: { type: "string", pattern: /^(PENDING|CONFIRMED|SHIPPED|DELIVERED|CANCELLED|REFUNDED|HOLD|FAILED)$/i },
    paymentStatus: { type: "string", pattern: /^(created|authorized|captured|refunded|failed)$/i },
    paymentMethod: { type: "string", pattern: /^(PREPAID|PARTIAL|COD)$/i },
    fulfillmentStatus: { type: "string", pattern: /^(CONFIRMED|DISPATCHED|DELIVERED|CANCELLED)$/i },
    from: { type: "string", pattern: /^\d{4}-\d{2}-\d{2}$/ },
    to: { type: "string", pattern: /^\d{4}-\d{2}-\d{2}$/ },
} });
const customerOnly = (req, res, next) => req.user?.role === "customer" ? next()
    : res.status(403).json({ success: false, message: "Customer account required" });

// GET /api/orders                     — list all (with pagination, search, status filters, protected - admin only)
router.get("/", authMiddleware, adminMiddleware, validateAdminOrderQuery, getAllOrders);

// Operational mutations are deliberately admin/support-only. Cancellation, return and
// refund actions must go through the audited offline-case workflow below.
const adminOrderWrite = [authMiddleware, adminMiddleware, validateOrderId, adminWriteRateLimiter];
const offlineWorkflowRequired = (_req, res) => res.status(410).json({
    success: false,
    code: "OFFLINE_CASE_WORKFLOW_REQUIRED",
    message: "Use the audited offline case workflow for cancellation, returns, and manual refunds.",
});
router.post("/:id/cancel", ...adminOrderWrite, offlineWorkflowRequired);
router.post("/:id/returns", ...adminOrderWrite, offlineWorkflowRequired);
router.post("/:id/refunds", ...adminOrderWrite, offlineWorkflowRequired);
router.post("/:id/fulfillments", ...adminOrderWrite, updateOrderFulfillment);
router.patch("/:id/notes", ...adminOrderWrite, updateOrderNotes);
router.get("/:id/cases", authMiddleware, adminMiddleware, validateOrderId, getOrderCasesAndLedger);
router.post("/:id/cases", ...adminOrderWrite, createOfflineCase);
router.post("/:id/cases/:caseId/transition", ...adminOrderWrite, transitionOfflineCase);
router.patch("/:id/cases/:caseId/kyc", ...adminOrderWrite, updateCaseKycChecklist);
router.post("/:id/offline-collections", ...adminOrderWrite, recordOfflineCollection);
router.post("/:id/manual-refunds", ...adminOrderWrite, approveManualRefund);
router.patch("/:id/manual-refunds/:refundLedgerId", ...adminOrderWrite, updateManualRefundTransfer);

// Module 7: Admin shipment operations
router.get("/:id/shipments", authMiddleware, adminMiddleware, validateOrderId, getOrderShipments);
router.post("/:id/shipments/book", ...adminOrderWrite, bookShipment);
router.post("/:id/shipments/:operationId/reconcile", ...adminOrderWrite, reconcileShipment);
router.post("/:id/shipments/:operationId/label", ...adminOrderWrite, generateLabel);
router.post("/:id/shipments/:operationId/pickup", ...adminOrderWrite, schedulePickup);
router.post("/:id/shipments/:operationId/tracking-sync", ...adminOrderWrite, syncTracking);
router.post("/:id/shipments/:operationId/exception", ...adminOrderWrite, recordDeliveryException);

// POST /api/orders/webhook           — Razorpay Webhook handler (public callback with signature verification)
router.post("/webhook", handleRazorpayWebhook);

// POST /api/orders/razorpay           — customer-only stock reservation and provider initialization
router.post("/razorpay", authMiddleware, customerOnly, createRazorpayOrder);

// POST /api/orders                    — customer-only COD confirmation or online settlement callback
router.post("/", authMiddleware, customerOnly, createOrder);

// GET /api/orders/me — authenticated customer's own order history
router.get("/me", authMiddleware, customerOnly, validateCustomerOrderPagination, getMyOrders);

// GET /api/orders/customer/:emailOrPhone — compatibility route for customer order history
router.get("/customer/:emailOrPhone", authMiddleware, validateCustomerOrderLookup, validateCustomerOrderPagination, (req, res, next) => {
    if (req.user?.role !== "customer") {
        return res.status(403).json({ success: false, message: "Customer account required" });
    }
    next();
}, getOrdersByCustomer);

// GET /api/orders/:id/tracking        — owner-scoped canonical delivery tracking view
router.get("/:id/tracking", validateOrderId, authMiddleware, getOrderTracking);

// GET /api/orders/:id                 — single order by order number or ObjectId
router.get("/:id", validateOrderId, authMiddleware, getOrderById);

module.exports = router;
