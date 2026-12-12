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
    if (!config.warehouseId || !config.pickupLocation) {
        throw providerError("Configure the Velocity warehouse ID and pickup location before booking", 409, "VELOCITY_WAREHOUSE_REQUIRED");
    }
    if (items.length !== order.items?.length) {
        throw providerError("Velocity booking requires all order items in one shipment", 409, "VELOCITY_SPLIT_UNSUPPORTED");
    }
    const packageKeys = ["weightKg", "lengthCm", "breadthCm", "heightCm"];
    if (packageKeys.some(key => !Number.isFinite(packageOverrides?.[key]) || packageOverrides[key] <= 0)) {
        throw providerError("Enter the actual packed weight and box dimensions before booking", 400, "VELOCITY_PACKAGE_REQUIRED");
    }
    const pkg = packageOverrides;
    const billing = order.billingAddress;
    const shipping = order.shippingAddress;
    const isCod = order.payment?.paymentType === "COD" || order.payment?.paymentType === "PARTIAL";
    const codDue = order.payment?.codDue;
    if (isCod && (!Number.isFinite(codDue) || codDue <= 0
        || codDue !== order.financialSummary?.codDue || order.payment.codCollected > 0)) {
        throw providerError("Verify the outstanding collection amount before booking", 409, "VELOCITY_COD_AMOUNT_INVALID");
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
    const payload = {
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
        weight: pkg.weightKg,
        length: pkg.lengthCm,
        breadth: pkg.breadthCm,
        height: pkg.heightCm,
        order_items: items.map(item => ({
            name: item.productSnapshot?.title || "Item",
            sku: item.variantSku,
            units: item.quantity,
            selling_price: Number(item.unitPrice),
        })),
    };

    const created = await velocityAuthorizedJson(config, "/custom/api/v1/forward-order", {
        method: "POST",
        body: JSON.stringify(payload),
    }, "create_forward_order");
    const createdData = created.payload || created.result || created.data || created;
    const providerOrderId = createdData?.order_id ? String(createdData.order_id) : null;
    const providerShipmentId = createdData?.shipment_id ? String(createdData.shipment_id) : null;
    const uncertain = () => Object.assign(
        providerError("Velocity booking could not be confirmed; reconcile before retrying", 503, "SHIPPING_PROVIDER_UNCERTAIN"),
        { providerOrderId, providerShipmentId }
    );
    if (!providerOrderId || !providerShipmentId) {
        throw uncertain();
    }

    let shipData = createdData;
    if (!createdData.awb_code && !createdData.tracking_number && !createdData.awb) {
        try {
            const assigned = await velocityAuthorizedJson(config, "/custom/api/v1/forward-order-shipment", {
                method: "POST",
                body: JSON.stringify({ shipment_id: providerShipmentId, carrier_id: courierId || "" }),
            }, "assign_shipment");
            shipData = assigned.payload || assigned.result || assigned.data || assigned;
        } catch {
            throw uncertain();
        }
    }
    const awb = shipData.awb_code || shipData.tracking_number || shipData.awb;
    if (!awb) throw uncertain();

    return {
        provider: "VELOCITY",
        providerOrderId,
        providerShipmentId,
        awbCode: String(awb),
        courierId: shipData?.carrier_id ? String(shipData.carrier_id) : (courierId ? String(courierId) : null),
        carrier: shipData?.courier_name || shipData?.carrier_name || null,
        rawStatus: shipData?.status ? String(shipData.status) : "CREATED",
        labelStatus: [createdData, shipData].some(data => [1, true].includes(data.label_generated))
            ? "GENERATED" : undefined,
        pickupStatus: [createdData, shipData].some(data => [1, true].includes(data.pickup_generated))
            ? "SCHEDULED" : undefined,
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

    const resp = await velocityAuthorizedJson(resolved.config, "/custom/api/v1/shipments", {
        method: "POST",
        body: JSON.stringify({ order_display_id: [order.orderNumber], page: 1, per_page: 2 }),
    }, "reconcile_shipment");
    // The shipment list returns internal UUIDs, while booking returns public provider IDs.
    const item = resp?.data?.length === 1 && resp.data[0]?.attributes;
    const awb = item?.tracking_number;
    if (!awb || item.order?.display_id !== order.orderNumber
        || (operation.awbCode && String(awb) !== operation.awbCode)) {
        throw providerError("Velocity could not verify an assigned shipment; check the provider before retrying", 409, "SHIPMENT_RECONCILE_REQUIRED");
    }
    return {
        found: true,
        provider: "VELOCITY",
        providerOrderId: operation.providerOrderId || null,
        providerShipmentId: operation.providerShipmentId || null,
        awbCode: String(awb),
        carrier: item.carrier?.name || operation.carrier || null,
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
        rawStatus: "PICKUP SCHEDULED",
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

    if (awbCode) {
        const awb = String(awbCode);
        const resp = await velocityAuthorizedJson(resolved.config, "/custom/api/v1/order-tracking", {
            method: "POST",
            body: JSON.stringify({ awbs: [awb] }),
        }, "track_awb");
        const tracking = resp?.result?.[awb]?.tracking_data;
        const rawStatus = tracking?.shipment_status;
        if (typeof rawStatus !== "string" || !rawStatus.trim()) {
            throw providerError("Velocity did not return a tracking status for this AWB", 502, "SHIPPING_PROVIDER_INVALID");
        }
        return {
            rawStatus: rawStatus.trim(),
            occurredAt: new Date(),
            labelStatus: tracking.label_url ? "GENERATED" : undefined,
        };
    }

    if (!providerShipmentId) {
        throw providerError("providerShipmentId or AWB code is required to track a Velocity shipment", 409, "SHIPMENT_NOT_BOOKED");
    }
    const q = `shipment_id=${encodeURIComponent(providerShipmentId)}`;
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
