const logger = require("../config/logger");
const { getShippingOperationsConfig } = require("../config/runtimeConfig");
const { getVelocityTransport } = require("./velocityQuoteAdapter");

function providerError(message, status = 502, code = "SHIPPING_PROVIDER_ERROR") {
    return Object.assign(new Error(message), { status, statusCode: status, code });
}

function velocityConfig(env) {
    const { velocity } = getShippingOperationsConfig(env);
    if (!velocity.configured) {
        throw providerError("Velocity credentials are not configured", 503, "SHIPPING_PROVIDER_UNCONFIGURED");
    }
    return velocity;
}

// Provider messages can contain customer addresses, phone numbers or tokens.
// Reduce validation responses to a fixed set of diagnostic codes before logging.
function velocityRejectionCode(body) {
    const details = body && typeof body === "object"
        ? [body.message, body.error, body.errors, body.detail, body.details] : [];
    const text = JSON.stringify(details).toLowerCase().slice(0, 12000);
    if (/duplicate|already exists|already created|order.*already/.test(text)) return "VELOCITY_REJECTED_DUPLICATE";
    if (/warehouse/.test(text)) return "VELOCITY_REJECTED_WAREHOUSE";
    if (/pickup.location/.test(text)) return "VELOCITY_REJECTED_PICKUP";
    if (/pincode|postal.code|postcode/.test(text)) return "VELOCITY_REJECTED_PINCODE";
    if (/phone|mobile/.test(text)) return "VELOCITY_REJECTED_PHONE";
    if (/weight|breadth|length|height|dimension/.test(text)) return "VELOCITY_REJECTED_PACKAGE";
    if (/cod_collectible|payment.method|sub_total|shipping.charges/.test(text)) return "VELOCITY_REJECTED_PAYMENT";
    if (/order.items|sku|selling.price/.test(text)) return "VELOCITY_REJECTED_ITEMS";
    if (/address|billing|shipping.city|shipping.state/.test(text)) return "VELOCITY_REJECTED_ADDRESS";
    return "SHIPPING_PROVIDER_REJECTED";
}

async function velocityAuthorizedJson(config, path, options = {}, operation = "request") {
    const transport = getVelocityTransport();
    let response;
    try {
        response = await transport(`${config.baseUrl}${path}`, {
            ...options,
            headers: {
                Authorization: `Bearer ${config.apiToken}`,
                "Content-Type": "application/json",
                Accept: "application/json",
                ...options.headers,
            },
            redirect: "error",
            signal: AbortSignal.timeout(config.timeoutMs),
        });
    } catch (error) {
        logger.warn("shipping.velocity_transport_error", { provider: "velocity", operation, errorName: error?.name });
        throw providerError("Velocity request timed out or failed; check the order in Velocity", 503, "SHIPPING_PROVIDER_UNCERTAIN");
    }

    if (response.status >= 500) {
        logger.warn("shipping.velocity_upstream_5xx", { provider: "velocity", operation, status: response.status });
        throw providerError("Velocity returned a temporary error; check the order in Velocity", 503, "SHIPPING_PROVIDER_UNCERTAIN");
    }
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.status === 0 || body?.status === false || body?.status === "0") {
        const code = velocityRejectionCode(body);
        logger.warn("shipping.velocity_rejected", {
            status: response.status, errorCode: code,
        });
        throw providerError("Velocity rejected the request. Check the recorded diagnostic code.", 502, code);
    }
    if (!body || typeof body !== "object") {
        throw providerError("Velocity returned an invalid response", 502, "SHIPPING_PROVIDER_INVALID");
    }
    return body;
}

function velocityForwardOrderPayload(order, config) {
    const { items } = order;
    if (!config.warehouseId || !config.pickupLocation) {
        throw providerError("Configure the Velocity warehouse ID and pickup location before sending orders", 409, "VELOCITY_WAREHOUSE_REQUIRED");
    }
    const billing = order.billingAddress;
    const shipping = order.shippingAddress;
    const isCod = order.payment?.paymentType === "COD" || order.payment?.paymentType === "PARTIAL";
    const codDue = order.payment?.codDue;
    if (isCod && (!Number.isFinite(codDue) || codDue <= 0
        || codDue !== order.financialSummary?.codDue || order.payment.codCollected > 0)) {
        throw providerError("Verify the outstanding collection amount before sending orders", 409, "VELOCITY_COD_AMOUNT_INVALID");
    }
    const addressFields = (prefix, address) => ({
        [`${prefix}_customer_name`]: [address.firstName, address.lastName].filter(Boolean).join(" "),
        [`${prefix}_address`]: [address.addressLine1, address.addressLine2, address.villageArea].filter(Boolean).join(", "),
        [`${prefix}_city`]: address.city,
        [`${prefix}_state`]: address.state,
        [`${prefix}_pincode`]: String(address.pincode),
        [`${prefix}_country`]: address.country === "IN" ? "India" : address.country,
        [`${prefix}_phone`]: String(address.phoneNumber).replace(/\D/g, "").slice(-10),
    });
    const billingFields = addressFields("billing", billing);
    const shippingFields = addressFields("shipping", shipping);
    const shippingIsBilling = Object.entries(billingFields).every(([key, value]) =>
        shippingFields[key.replace(/^billing_/, "shipping_")] === value);
    const packageSummary = order.packageSummary;
    if (!packageSummary?.hasCompleteMeasurements || !packageSummary.packageDimensions
        || !Number.isFinite(Number(packageSummary.totalWeightGrams)) || Number(packageSummary.totalWeightGrams) <= 0) {
        throw providerError("Add product weight and dimensions before sending this order to Velocity", 409, "VELOCITY_PACKAGE_MEASUREMENTS_REQUIRED");
    }
    return {
        order_id: order.orderNumber,
        order_date: new Date(order.placedAt || Date.now()).toISOString().slice(0, 16).replace("T", " "),
        warehouse_id: config.warehouseId,
        pickup_location: config.pickupLocation,
        ...billingFields,
        shipping_is_billing: shippingIsBilling,
        ...(shippingIsBilling ? {} : shippingFields),
        payment_method: isCod ? "COD" : "Prepaid",
        sub_total: Math.round(items.reduce((sum, item) => sum + Number(item.lineTotal), 0) * 100) / 100,
        cod_collectible: isCod ? codDue : 0,
        shipping_charges: order.financialSummary?.deliveryCharges ?? 0,
        length: Number(packageSummary.packageDimensions.length),
        breadth: Number(packageSummary.packageDimensions.width),
        height: Number(packageSummary.packageDimensions.height),
        weight: Math.round(Number(packageSummary.totalWeightGrams)) / 1000,
        order_items: items.map(item => ({
            name: item.productSnapshot?.title || "Item",
            sku: item.variantSku,
            units: item.quantity,
            selling_price: Number(item.unitPrice),
        })),
    };
}

async function sendVelocityForwardOrder(payload, config) {
    const created = await velocityAuthorizedJson(config, "/custom/api/v1/forward-order", {
        method: "POST",
        body: JSON.stringify(payload),
    }, "create_forward_order");
    return created.payload || created.result || created.data || created;
}

async function submitVelocityDispatchOrder(order, env = process.env) {
    const config = velocityConfig(env);
    const payload = velocityForwardOrderPayload(order, config);
    const data = await sendVelocityForwardOrder(payload, config);
    const providerOrderId = data?.order_id ? String(data.order_id) : null;
    const providerShipmentId = data?.shipment_id ? String(data.shipment_id) : null;
    if (!providerOrderId) {
        throw providerError("Velocity did not confirm order creation", 503, "VELOCITY_ORDER_UNCONFIRMED");
    }
    const autoAssigned = [1, true, "1"].includes(data.awb_generated)
        || Boolean(data.awb_code || data.tracking_number || data.awb);
    return { providerOrderId, providerShipmentId, autoAssigned };
}

const VOIDED_VELOCITY_STATUSES = new Set(["rejected", "cancelled", "canceled"]);
const PRE_PICKUP_VELOCITY_STATUSES = new Set([
    "new",
    "created",
    "pending",
    "processing",
    "awb_assigned",
    "label_generated",
    "manifested",
    "ready_for_pickup",
    "ready_to_ship",
    "pickup_scheduled",
    "not_picked",
]);

function normalizeVelocityStatus(status) {
    return String(status || "").trim().toLowerCase().replace(/\s+/g, "_");
}

async function verifyVelocityOrderVoided(orderNumber, env = process.env) {
    const config = velocityConfig(env);
    const result = await velocityAuthorizedJson(config, "/custom/api/v1/shipments", {
        method: "POST",
        body: JSON.stringify({ order_display_id: [orderNumber], page: 1, per_page: 100 }),
    }, "verify_order_voided");
    const rows = velocityShipmentRows(result).filter(row => velocityOrderDisplayId(row) === orderNumber);
    if (velocityShipmentTotal(result) > rows.length) {
        return false;
    }
    return rows.length === 0
        || rows.every(row => VOIDED_VELOCITY_STATUSES.has(normalizeVelocityStatus(row.status)));
}

const verifyVelocityUnassignedOrderVoided = verifyVelocityOrderVoided;

function velocityShipmentRows(body) {
    const data = body?.data ?? body?.result?.data ?? body?.payload?.data;
    return Array.isArray(data) ? data.map(item => item?.attributes || item) : [];
}

function velocityShipmentTotal(body) {
    return Number(body?.meta?.total ?? body?.result?.meta?.total ?? body?.payload?.meta?.total ?? 0);
}

function velocityOrderDisplayId(row) {
    return String(row?.order?.display_id ?? row?.order_display_id ?? row?.order_id ?? "");
}

async function getVelocityOrderShipments(orderNumber, { status, env = process.env } = {}) {
    const config = velocityConfig(env);
    const query = { order_display_id: [orderNumber], page: 1, per_page: 100 };
    if (status) query.status = status;
    const result = await velocityAuthorizedJson(config, "/custom/api/v1/shipments", {
        method: "POST",
        body: JSON.stringify(query),
    }, "get_order_shipments");
    const rows = velocityShipmentRows(result).filter(row => velocityOrderDisplayId(row) === orderNumber);
    if (velocityShipmentTotal(result) > rows.length) {
        throw providerError("Velocity returned an incomplete order shipment list", 503, "VELOCITY_ORDER_LIST_INCOMPLETE");
    }
    return rows;
}

async function requestVelocityOrderCancellation(orderNumber, { knownAwbs = [], allowMissingAsVoided = false, env = process.env } = {}) {
    const cleanKnownAwbs = [...new Set((knownAwbs || []).map(a => String(a || "").trim()).filter(Boolean))];
    const rows = await getVelocityOrderShipments(orderNumber, { env });
    if (!rows.length) {
        if (cleanKnownAwbs.length) {
            if (cleanKnownAwbs.length > 50) {
                throw providerError("Velocity allows at most 50 AWBs per cancellation request.", 409, "VELOCITY_CANCELLATION_LIMIT");
            }
            const config = velocityConfig(env);
            const response = await velocityAuthorizedJson(config, "/custom/api/v1/cancel-order", {
                method: "POST",
                body: JSON.stringify({ awbs: cleanKnownAwbs }),
            }, "cancel_order");
            return {
                state: "REQUESTED",
                awbs: cleanKnownAwbs,
                providerMessage: String(response.message || "Cancellation request accepted by Velocity"),
            };
        }
        if (allowMissingAsVoided) {
            return {
                state: "VOIDED",
                awbs: [],
                providerMessage: "Velocity no longer lists this order; Bhandar will finalize the cancellation.",
            };
        }
        return {
            state: "AWAITING_VELOCITY_NEW_CANCEL",
            awbs: [],
            providerMessage: "Order is awaiting cancellation in Velocity's New queue (no AWB found yet). Admin must cancel it in Velocity's dashboard.",
        };
    }

    const activeRows = rows.filter(row => !VOIDED_VELOCITY_STATUSES.has(normalizeVelocityStatus(row.status)));
    if (!activeRows.length) {
        return {
            state: "VOIDED",
            awbs: rows.map(row => String(row.tracking_number || "").trim()).filter(Boolean),
            providerMessage: "Velocity already cancelled this order.",
        };
    }

    const pickedUpOrShipped = activeRows.some(row => !PRE_PICKUP_VELOCITY_STATUSES.has(normalizeVelocityStatus(row.status)));
    if (pickedUpOrShipped) {
        throw providerError(
            "This order has already been picked up or shipped in Velocity and can no longer be cancelled.",
            409,
            "VELOCITY_ALREADY_SHIPPED",
        );
    }

    const awbs = [...new Set(activeRows.map(row => String(row.tracking_number || "").trim()).filter(Boolean))];
    if (awbs.length !== activeRows.length) {
        return {
            state: "AWAITING_VELOCITY_NEW_CANCEL",
            awbs: [],
            providerMessage: "This order is in Velocity's New queue without an AWB. Admin must cancel it from Velocity's New orders menu without shipping it.",
        };
    }
    if (awbs.length > 50) {
        throw providerError("Velocity allows at most 50 AWBs per cancellation request.", 409, "VELOCITY_CANCELLATION_LIMIT");
    }

    const config = velocityConfig(env);
    const response = await velocityAuthorizedJson(config, "/custom/api/v1/cancel-order", {
        method: "POST",
        body: JSON.stringify({ awbs }),
    }, "cancel_order");
    return {
        state: "REQUESTED",
        awbs,
        providerMessage: String(response.message || "Cancellation request accepted by Velocity"),
    };
}

async function cancelVelocityAwbsDirect(awbs, env = process.env) {
    if (!Array.isArray(awbs) || awbs.length === 0) return null;
    if (awbs.length > 50) {
        throw providerError("Velocity allows at most 50 AWBs per cancellation request.", 409, "VELOCITY_CANCELLATION_LIMIT");
    }
    const config = velocityConfig(env);
    const response = await velocityAuthorizedJson(config, "/custom/api/v1/cancel-order", {
        method: "POST",
        body: JSON.stringify({ awbs }),
    }, "cancel_order_direct");
    return { state: "REQUESTED", awbs, providerMessage: String(response.message || "Cancellation request accepted by Velocity") };
}

async function createVelocityReverseOrder(order, { reason = "Customer return", itemOrderIds = null } = {}, env = process.env) {
    const config = velocityConfig(env);
    if (!config.warehouseId || !config.pickupLocation) {
        throw providerError("Configure the Velocity warehouse ID and pickup location before creating a reverse pickup", 409, "VELOCITY_WAREHOUSE_REQUIRED");
    }
    const shipping = order.shippingAddress || {};
    const packageSummary = order.packageSummary || {};
    const dims = packageSummary.packageDimensions || { length: 10, width: 10, height: 10 };
    const weightKg = Number(packageSummary.totalWeightGrams) > 0
        ? Math.round(Number(packageSummary.totalWeightGrams)) / 1000
        : 0.5;
    const selectedIds = Array.isArray(itemOrderIds) && itemOrderIds.length ? new Set(itemOrderIds) : null;
    const items = (order.items || []).filter(item =>
        item.itemStatus !== "CANCELLED" && (!selectedIds || selectedIds.has(item.itemOrderId)));
    if (!items.length) {
        throw providerError("No eligible items found for reverse pickup", 400, "VELOCITY_REVERSE_ITEMS_REQUIRED");
    }
    const returnOrderId = `${order.orderNumber}-RET-${Date.now().toString(36).toUpperCase()}`;
    const payload = {
        order_id: returnOrderId,
        order_date: new Date().toISOString().slice(0, 16).replace("T", " "),
        warehouse_id: config.warehouseId,
        pickup_location: config.pickupLocation,
        pickup_customer_name: [shipping.firstName, shipping.lastName].filter(Boolean).join(" ") || "Customer",
        pickup_address: [shipping.addressLine1, shipping.addressLine2, shipping.villageArea].filter(Boolean).join(", "),
        pickup_city: shipping.city,
        pickup_state: shipping.state,
        pickup_pincode: String(shipping.pincode || ""),
        pickup_country: shipping.country === "IN" ? "India" : (shipping.country || "India"),
        pickup_phone: String(shipping.phoneNumber || "").replace(/\D/g, "").slice(-10),
        sub_total: Math.round(items.reduce((sum, item) => sum + Number(item.lineTotal || 0), 0) * 100) / 100,
        length: Number(dims.length) || 10,
        breadth: Number(dims.width) || 10,
        height: Number(dims.height) || 10,
        weight: weightKg,
        reason: String(reason || "Customer return").slice(0, 250),
        order_items: items.map(item => ({
            name: item.productSnapshot?.title || "Item",
            sku: item.variantSku,
            units: item.quantity,
            selling_price: Number(item.unitPrice || 0),
        })),
    };
    const created = await velocityAuthorizedJson(config, "/custom/api/v2/reverse-order-orchestration", {
        method: "POST",
        body: JSON.stringify(payload),
    }, "create_reverse_order");
    const data = created.payload || created.result || created.data || created;
    return {
        returnOrderId,
        providerOrderId: data?.order_id ? String(data.order_id) : null,
        providerShipmentId: data?.shipment_id ? String(data.shipment_id) : null,
        awbCode: data?.awb_code || data?.tracking_number || data?.awb ? String(data.awb_code || data.tracking_number || data.awb) : null,
        carrierName: data?.courier_name || data?.carrier_name ? String(data.courier_name || data.carrier_name) : null,
    };
}

async function getVelocityOrderTracking(awbs, env = process.env) {
    if (!Array.isArray(awbs) || awbs.length === 0) return [];
    if (awbs.length > 50) {
        throw providerError("Velocity allows at most 50 AWBs per tracking request.", 409, "VELOCITY_TRACKING_LIMIT");
    }
    const config = velocityConfig(env);
    const response = await velocityAuthorizedJson(config, "/custom/api/v1/order-tracking", {
        method: "POST",
        body: JSON.stringify({ awbs }),
    }, "order_tracking");
    return Array.isArray(response?.data) ? response.data : [];
}

const MAX_VELOCITY_CHARGE_AWBS = 100;

async function getVelocityShipmentCharges(awbs, env = process.env) {
    if (awbs.length === 0) return [];
    const config = velocityConfig(env);
    const response = await velocityAuthorizedJson(config, "/custom/api/v1/shipping-charges", {
        method: "POST",
        body: JSON.stringify({ awbs }),
    }, "get_shipment_charges");
    if (!Array.isArray(response.data)) {
        throw providerError("Velocity returned invalid shipment charges", 502, "SHIPPING_PROVIDER_INVALID");
    }
    const byAwb = new Map(response.data.map(row => [row?.tracking_number, row]));
    return awbs.map(awbCode => {
        const row = byAwb.get(awbCode);
        const entries = row?.charges;
        if (row?.error || !Array.isArray(entries) || entries.some(entry =>
            typeof entry?.event_type !== "string" || !entry.event_type.trim()
            || !["debit", "credit"].includes(entry.transaction_type)
            || !Number.isFinite(entry.amount_with_gst) || entry.amount_with_gst < 0)) {
            return { awbCode, charges: null };
        }
        return {
            awbCode,
            charges: entries.map(entry => ({
                eventType: entry.event_type,
                transactionType: entry.transaction_type,
                amountWithGst: entry.amount_with_gst,
            })),
        };
    });
}

module.exports = {
    MAX_VELOCITY_CHARGE_AWBS,
    getVelocityShipmentCharges,
    getVelocityOrderTracking,
    submitVelocityDispatchOrder,
    verifyVelocityOrderVoided,
    verifyVelocityUnassignedOrderVoided,
    requestVelocityOrderCancellation,
    requestVelocityPendingOrderCancellation: requestVelocityOrderCancellation,
    cancelVelocityAwbsDirect,
    createVelocityReverseOrder,
};
