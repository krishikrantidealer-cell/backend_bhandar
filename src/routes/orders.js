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
    cancelOrderItems,
    requestOrderCancellation,
    requestOrderReturn,
    approveOrderReturnReversePickup,
    rejectOrderReturn,
} = require("../controllers/orderController");
const {
    getOrderTracking,
    getOrderShipments,
    getOrderShipmentCharges,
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
    orderStatus: { type: "string", pattern: /^(PENDING|PROCESSING|SHIPPED|OUT_FOR_DELIVERY|DELIVERED|CANCELLED|RTO)$/i },
    paymentDisplayStatus: { type: "string", pattern: /^(PENDING|PREPAID|PARTIALLY_PAID|FAILED)$/i },
    paymentMethod: { type: "string", pattern: /^(PREPAID|PARTIAL|COD)$/i },
    from: { type: "string", pattern: /^\d{4}-\d{2}-\d{2}$/ },
    to: { type: "string", pattern: /^\d{4}-\d{2}-\d{2}$/ },
} });
const customerOnly = (req, res, next) => req.user?.role === "customer" ? next()
    : res.status(403).json({ success: false, message: "Customer account required" });

// GET /api/orders                     — list all (with pagination, search, status filters, protected - admin only)
router.get("/", authMiddleware, adminMiddleware, validateAdminOrderQuery, getAllOrders);

// Admin monitors fulfillment and may cancel an eligible unshipped order.
const adminOrderWrite = [authMiddleware, adminMiddleware, validateOrderId, adminWriteRateLimiter];
router.post("/:id/cancel", ...adminOrderWrite, cancelOrderItems);
router.post("/:id/return-approve", ...adminOrderWrite, approveOrderReturnReversePickup);
router.post("/:id/return-reject", ...adminOrderWrite, rejectOrderReturn);
router.get("/:id/shipments", authMiddleware, adminMiddleware, validateOrderId, getOrderShipments);
router.get("/:id/shipments/charges", authMiddleware, adminMiddleware, validateOrderId, getOrderShipmentCharges);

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

// POST /api/orders/:id/cancel-request — customer-only pre-pickup cancellation request
router.post("/:id/cancel-request", authMiddleware, customerOnly, validateOrderId, adminWriteRateLimiter, requestOrderCancellation);

// POST /api/orders/:id/return-request — customer-only post-delivery return request
router.post("/:id/return-request", authMiddleware, customerOnly, validateOrderId, adminWriteRateLimiter, requestOrderReturn);

// GET /api/orders/:id/tracking        — owner-scoped canonical delivery tracking view
router.get("/:id/tracking", validateOrderId, authMiddleware, getOrderTracking);

// GET /api/orders/:id                 — single order by order number or ObjectId
router.get("/:id", validateOrderId, authMiddleware, getOrderById);

module.exports = router;
