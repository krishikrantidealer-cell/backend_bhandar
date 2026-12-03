const logger = require("../config/logger");
const { getShippingOperationsConfig } = require("../config/runtimeConfig");
const { authenticateShiprocket, fetchWithTimeout } = require("./shiprocketQuoteAdapter");
const { getVelocityTransport } = require("./velocityQuoteAdapter");

function providerError(message, status = 502, code = "SHIPPING_PROVIDER_ERROR") {
    return Object.assign(new Error(message), { status, statusCode: status, code });
}

function resolveProviderConfig(providerName, env = process.env) {
    let opsConfig;
    try {
        opsConfig = getShippingOperationsConfig(env);
    } catch {
        throw providerError("Shipping provider configuration is invalid", 503, "SHIPPING_PROVIDER_UNCONFIGURED");
    }
    const normalized = String(providerName || opsConfig.activeProvider || "").trim().toUpperCase();
    if (!["SHIPROCKET", "VELOCITY"].includes(normalized)) {
        throw providerError("No shipping provider is configured for booking", 503, "SHIPPING_PROVIDER_UNCONFIGURED");
    }
    const cfg = normalized === "SHIPROCKET" ? opsConfig.shiprocket : opsConfig.velocity;
    if (!cfg || !cfg.configured) {
        throw providerError(`${normalized} shipping credentials are not configured`, 503, "SHIPPING_PROVIDER_UNCONFIGURED");
    }
    return { provider: normalized, config: cfg };
}

function formatShiprocketDate(dateValue) {
    const d = dateValue ? new Date(dateValue) : new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function computeOrderPackageMetrics(items, packageOverrides = {}) {
    const weightKg = Number(packageOverrides.weightKg) > 0
        ? Number(packageOverrides.weightKg)
        : Math.max(0.1, items.reduce((sum, item) => sum + ((Number(item.variantSnapshot?.productWeight || 0) * Number(item.quantity || 1)) / 1000), 0));
    const lengthCm = Number(packageOverrides.lengthCm) > 0 ? Number(packageOverrides.lengthCm) : 10;
    const breadthCm = Number(packageOverrides.breadthCm) > 0 ? Number(packageOverrides.breadthCm) : 10;
    const heightCm = Number(packageOverrides.heightCm) > 0 ? Number(packageOverrides.heightCm) : 10;
    return {
        weightKg: Math.round(weightKg * 1000) / 1000,
        weightGrams: Math.max(100, Math.round(weightKg * 1000)),
        lengthCm,
        breadthCm,
        heightCm,
    };
}

async function shiprocketAuthorizedJson(config, path, options = {}, operation = "request") {
    const token = await authenticateShiprocket(config);
    let response;
    try {
        response = await fetchWithTimeout(`${config.baseUrl}${path}`, {
            ...options,
            headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
                Accept: "application/json",
                ...options.headers,
            },
        }, config.timeoutMs);
    } catch (error) {
        logger.warn("shipping.shiprocket_transport_error", { provider: "shiprocket", operation, errorName: error?.name });
        throw providerError("Shiprocket request timed out or failed; reconcile before retrying", 503, "SHIPPING_PROVIDER_UNCERTAIN");
    }

    if (response.status >= 500) {
        logger.warn("shipping.shiprocket_upstream_5xx", { provider: "shiprocket", operation, status: response.status });
        throw providerError("Shiprocket returned a temporary error; reconcile before retrying", 503, "SHIPPING_PROVIDER_UNCERTAIN");
    }
    const body = await response.json().catch(() => null);
    if (!response.ok) {
        logger.warn("shipping.shiprocket_rejected", { provider: "shiprocket", operation, status: response.status });
        throw providerError(body?.message || "Shiprocket rejected the shipment request", 502, "SHIPPING_PROVIDER_REJECTED");
    }
    if (!body || typeof body !== "object") {
        throw providerError("Shiprocket returned an invalid response", 502, "SHIPPING_PROVIDER_INVALID");
    }
    return body;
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
        throw providerError("Velocity request timed out or failed; reconcile before retrying", 503, "SHIPPING_PROVIDER_UNCERTAIN");
    }

    if (response.status >= 500) {
        logger.warn("shipping.velocity_upstream_5xx", { provider: "velocity", operation, status: response.status });
        throw providerError("Velocity returned a temporary error; reconcile before retrying", 503, "SHIPPING_PROVIDER_UNCERTAIN");
    }
    const body = await response.json().catch(() => null);
    if (!response.ok) {
        logger.warn("shipping.velocity_rejected", { provider: "velocity", operation, status: response.status });
        throw providerError(body?.message || "Velocity rejected the shipment request", 502, "SHIPPING_PROVIDER_REJECTED");
    }
    if (!body || typeof body !== "object") {
        throw providerError("Velocity returned an invalid response", 502, "SHIPPING_PROVIDER_INVALID");
    }
    return body;
}

async function createShiprocketBooking({ order, items, packageOverrides, courierId }, config) {
    const pkg = computeOrderPackageMetrics(items, packageOverrides);
    const addr = order.shippingAddress;
    const isCod = order.payment?.paymentType === "COD" || order.payment?.paymentType === "PARTIAL";
    const subTotal = Math.max(1, Math.round(items.reduce((sum, item) => sum + Number(item.lineTotal || 0), 0) * 100) / 100);
    const payload = {
        order_id: order.orderNumber,
        order_date: formatShiprocketDate(order.placedAt),
        pickup_location: config.pickupLocation || "Primary",
        channel_id: config.channelId || "",
        billing_customer_name: addr.firstName,
        billing_last_name: addr.lastName || "",
        billing_address: addr.addressLine1,
        billing_address_2: addr.addressLine2 || "",
        billing_city: addr.city,
        billing_pincode: String(addr.pincode),
        billing_state: addr.state,
        billing_country: "India",
        billing_email: order.customerSnapshot?.email || "noreply@krishibhandar.com",
        billing_phone: String(addr.phoneNumber).replace(/\D/g, "").slice(-10),
        shipping_is_billing: true,
        order_items: items.map(item => ({
            name: item.productSnapshot?.title || "Item",
            sku: item.variantSku,
            units: item.quantity,
            selling_price: Number(item.unitPrice || 0),
            discount: 0,
            tax: 0,
            hsn: item.productSnapshot?.hsnCode || "",
        })),
        payment_method: isCod ? "COD" : "Prepaid",
        sub_total: subTotal,
        length: pkg.lengthCm,
        breadth: pkg.breadthCm,
        height: pkg.heightCm,
        weight: pkg.weightKg,
    };

    const created = await shiprocketAuthorizedJson(config, "/orders/create/adhoc", {
        method: "POST",
        body: JSON.stringify(payload),
    }, "create_order");

    const providerOrderId = created.order_id !== undefined && created.order_id !== null ? String(created.order_id) : null;
    const providerShipmentId = created.shipment_id !== undefined && created.shipment_id !== null ? String(created.shipment_id) : null;
    if (!providerOrderId || !providerShipmentId) {
        throw providerError("Shiprocket order creation response missing order_id or shipment_id", 502, "SHIPPING_PROVIDER_INVALID");
    }

    let awbCode = created.awb_code ? String(created.awb_code) : null;
    let carrier = created.courier_name ? String(created.courier_name) : null;
    let assignedCourierId = courierId ? String(courierId) : null;

    if (!awbCode) {
        const awbBody = { shipment_id: Number(providerShipmentId) || providerShipmentId };
        if (assignedCourierId) awbBody.courier_id = Number(assignedCourierId) || assignedCourierId;
        const awbResp = await shiprocketAuthorizedJson(config, "/courier/assign/awb", {
            method: "POST",
            body: JSON.stringify(awbBody),
        }, "assign_awb");
        const awbData = awbResp?.response?.data || awbResp?.data || awbResp;
        awbCode = awbData?.awb_code ? String(awbData.awb_code) : awbCode;
        carrier = awbData?.courier_name ? String(awbData.courier_name) : carrier;
        if (awbData?.courier_company_id) assignedCourierId = String(awbData.courier_company_id);
    }

    return {
        provider: "SHIPROCKET",
        providerOrderId,
        providerShipmentId,
        awbCode,
        courierId: assignedCourierId,
        carrier,
        rawStatus: "AWB ASSIGNED",
    };
}

async function createVelocityBooking({ order, items, packageOverrides, courierId }, config) {
    const pkg = computeOrderPackageMetrics(items, packageOverrides);
    const addr = order.shippingAddress;
    const isCod = order.payment?.paymentType === "COD" || order.payment?.paymentType === "PARTIAL";
    const subTotal = Math.max(1, Math.round(items.reduce((sum, item) => sum + Number(item.lineTotal || 0), 0) * 100) / 100);
    const payload = {
        order_id: order.orderNumber,
        order_date: new Date(order.placedAt || Date.now()).toISOString(),
        pickup_pincode: config.pickupPincode,
        customer_name: `${addr.firstName} ${addr.lastName || ""}`.trim(),
        customer_phone: String(addr.phoneNumber).replace(/\D/g, "").slice(-10),
        customer_address: addr.addressLine1,
        customer_city: addr.city,
        customer_state: addr.state,
        customer_pincode: String(addr.pincode),
        payment_method: isCod ? "cod" : "prepaid",
        order_amount: subTotal,
        weight: pkg.weightGrams,
        length: pkg.lengthCm,
        width: pkg.breadthCm,
        height: pkg.heightCm,
        items: items.map(item => ({
            name: item.productSnapshot?.title || "Item",
            sku: item.variantSku,
            quantity: item.quantity,
            price: Number(item.unitPrice || 0),
        })),
    };

    const created = await velocityAuthorizedJson(config, "/custom/api/v1/forward-order", {
        method: "POST",
        body: JSON.stringify(payload),
    }, "create_forward_order");
    const createdData = created.result || created.data || created;
    const providerOrderId = createdData?.order_id ? String(createdData.order_id) : null;
    if (!providerOrderId) {
        throw providerError("Velocity forward-order response missing order_id", 502, "SHIPPING_PROVIDER_INVALID");
    }

    const shipPayload = { order_id: providerOrderId };
    if (courierId) shipPayload.carrier_id = courierId;
    const assigned = await velocityAuthorizedJson(config, "/custom/api/v1/forward-order-shipment", {
        method: "POST",
        body: JSON.stringify(shipPayload),
    }, "assign_shipment");
    const shipData = assigned.result || assigned.data || assigned;

    return {
        provider: "VELOCITY",
        providerOrderId,
        providerShipmentId: shipData?.shipment_id ? String(shipData.shipment_id) : null,
        awbCode: shipData?.tracking_number || shipData?.awb ? String(shipData.tracking_number || shipData.awb) : null,
        courierId: shipData?.carrier_id ? String(shipData.carrier_id) : (courierId ? String(courierId) : null),
        carrier: shipData?.carrier_name ? String(shipData.carrier_name) : null,
        rawStatus: shipData?.status ? String(shipData.status) : "CREATED",
    };
}

async function createShipmentBooking({ provider, order, items, packageOverrides, courierId }, env = process.env) {
    const resolved = resolveProviderConfig(provider, env);
    if (resolved.provider === "SHIPROCKET") {
        return await createShiprocketBooking({ order, items, packageOverrides, courierId }, resolved.config);
    }
    return await createVelocityBooking({ order, items, packageOverrides, courierId }, resolved.config);
}

async function reconcileShipmentBooking({ provider, order, operation }, env = process.env) {
    const resolved = resolveProviderConfig(provider || operation?.provider, env);
    if (resolved.provider === "SHIPROCKET") {
        const resp = await shiprocketAuthorizedJson(resolved.config, `/orders?search=${encodeURIComponent(order.orderNumber)}`, {
            method: "GET",
        }, "reconcile_order");
        const list = Array.isArray(resp?.data) ? resp.data : [];
        const match = list.find(entry => String(entry.channel_order_id || entry.order_id || "") === order.orderNumber) || list[0];
        if (!match) {
            return { found: false };
        }
        const shipment = Array.isArray(match.shipments) ? match.shipments[0] : null;
        return {
            found: true,
            provider: "SHIPROCKET",
            providerOrderId: match.id ? String(match.id) : (operation.providerOrderId || null),
            providerShipmentId: shipment?.id ? String(shipment.id) : (operation.providerShipmentId || null),
            awbCode: shipment?.awb ? String(shipment.awb) : (operation.awbCode || null),
            carrier: shipment?.courier ? String(shipment.courier) : (operation.carrier || null),
            rawStatus: match.status ? String(match.status) : "NEW",
        };
    }

    const q = operation.providerShipmentId
        ? `shipment_id=${encodeURIComponent(operation.providerShipmentId)}`
        : `order_id=${encodeURIComponent(operation.providerOrderId || order.orderNumber)}`;
    const resp = await velocityAuthorizedJson(resolved.config, `/custom/api/v1/shipments?${q}`, {
        method: "GET",
    }, "reconcile_shipment");
    const data = resp?.result || resp?.data || resp;
    const item = Array.isArray(data) ? data[0] : data;
    if (!item || (!item.shipment_id && !item.order_id)) {
        return { found: false };
    }
    return {
        found: true,
        provider: "VELOCITY",
        providerOrderId: item.order_id ? String(item.order_id) : (operation.providerOrderId || null),
        providerShipmentId: item.shipment_id ? String(item.shipment_id) : (operation.providerShipmentId || null),
        awbCode: item.tracking_number ? String(item.tracking_number) : (operation.awbCode || null),
        carrier: item.carrier_name ? String(item.carrier_name) : (operation.carrier || null),
        rawStatus: item.status ? String(item.status) : "CREATED",
    };
}

async function generateShipmentLabel({ provider, providerShipmentId }, env = process.env) {
    const resolved = resolveProviderConfig(provider, env);
    if (resolved.provider !== "SHIPROCKET") {
        throw providerError("Shipping label generation is not supported by the Velocity adapter contract", 409, "PROVIDER_CAPABILITY_UNSUPPORTED");
    }
    if (!providerShipmentId) {
        throw providerError("providerShipmentId is required to generate a label", 409, "SHIPMENT_NOT_BOOKED");
    }
    const resp = await shiprocketAuthorizedJson(resolved.config, "/courier/generate/label", {
        method: "POST",
        body: JSON.stringify({ shipment_id: [Number(providerShipmentId) || providerShipmentId] }),
    }, "generate_label");
    const labelUrl = resp?.label_url ? String(resp.label_url) : null;
    if (!labelUrl) {
        throw providerError("Shiprocket did not return a label_url", 502, "SHIPPING_PROVIDER_INVALID");
    }
    return { labelUrl };
}

async function scheduleShipmentPickup({ provider, providerShipmentId }, env = process.env) {
    const resolved = resolveProviderConfig(provider, env);
    if (resolved.provider !== "SHIPROCKET") {
        throw providerError("Pickup scheduling is not supported by the Velocity adapter contract", 409, "PROVIDER_CAPABILITY_UNSUPPORTED");
    }
    if (!providerShipmentId) {
        throw providerError("providerShipmentId is required to schedule pickup", 409, "SHIPMENT_NOT_BOOKED");
    }
    const resp = await shiprocketAuthorizedJson(resolved.config, "/courier/generate/pickup", {
        method: "POST",
        body: JSON.stringify({ shipment_id: [Number(providerShipmentId) || providerShipmentId] }),
    }, "generate_pickup");
    return {
        pickupStatus: "SCHEDULED",
        pickupScheduledAt: new Date(),
        rawStatus: resp?.response?.data || resp?.pickup_status ? "PICKUP SCHEDULED" : "PICKUP SCHEDULED",
    };
}

async function syncShipmentTracking({ provider, providerShipmentId, awbCode }, env = process.env) {
    const resolved = resolveProviderConfig(provider, env);
    if (resolved.provider === "SHIPROCKET") {
        if (!awbCode) {
            throw providerError("AWB code is required to track a Shiprocket shipment", 409, "AWB_REQUIRED");
        }
        const resp = await shiprocketAuthorizedJson(resolved.config, `/courier/track/awb/${encodeURIComponent(awbCode)}`, {
            method: "GET",
        }, "track_awb");
        const trackingData = resp?.tracking_data || resp;
        const shipmentTrack = Array.isArray(trackingData?.shipment_track) ? trackingData.shipment_track[0] : null;
        const rawStatus = shipmentTrack?.current_status || trackingData?.shipment_status || null;
        return {
            rawStatus: rawStatus ? String(rawStatus) : null,
            occurredAt: shipmentTrack?.updated_time_stamp ? new Date(shipmentTrack.updated_time_stamp) : new Date(),
        };
    }

    if (!providerShipmentId && !awbCode) {
        throw providerError("providerShipmentId or AWB code is required to track a Velocity shipment", 409, "SHIPMENT_NOT_BOOKED");
    }
    const q = providerShipmentId
        ? `shipment_id=${encodeURIComponent(providerShipmentId)}`
        : `tracking_number=${encodeURIComponent(awbCode)}`;
    const resp = await velocityAuthorizedJson(resolved.config, `/custom/api/v1/shipments?${q}`, {
        method: "GET",
    }, "track_shipment");
    const data = resp?.result || resp?.data || resp;
    const item = Array.isArray(data) ? data[0] : data;
    return {
        rawStatus: item?.status ? String(item.status) : null,
        occurredAt: item?.updated_at ? new Date(item.updated_at) : new Date(),
    };
}

module.exports = {
    resolveProviderConfig,
    createShipmentBooking,
    reconcileShipmentBooking,
    generateShipmentLabel,
    scheduleShipmentPickup,
    syncShipmentTracking,
};
