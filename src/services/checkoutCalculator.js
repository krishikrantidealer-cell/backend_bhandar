const crypto = require("crypto");
const mongoose = require("mongoose");
const Product = require("../models/Product");
const Category = require("../models/Category");
const Coupon = require("../models/Coupon");
const Customer = require("../models/Customer");
const {
    pickPolicySnapshot,
    getActivePricingPolicy,
    computeDiscountBadge,
    roundPartialAdvancePaise,
} = require("./pricingPolicyService");

function orderError(message, statusCode = 400, code = null) {
    const error = new Error(message);
    error.statusCode = statusCode;
    error.status = statusCode;
    if (code) error.code = code;
    return error;
}

function getVariantStock(variant) {
    const configuredValues = [variant?.stock]
        .filter(value => value !== undefined && value !== null && String(value).trim() !== "")
        .map(Number);
    if (configuredValues.length === 0 || configuredValues.some(value => !Number.isInteger(value) || value < 0)) return null;
    if (configuredValues.some(value => value !== configuredValues[0])) return null;
    return configuredValues[0];
}

function moneyPaise(value) {
    const result = Math.round(Number(value) * 100);
    if (!Number.isFinite(Number(value)) || !Number.isSafeInteger(result) || result < 0) throw orderError("Invalid monetary amount", 409);
    return result;
}

// Allocate whole paise by largest remainder so all line allocations sum exactly.
function allocatePaise(total, weights) {
    const sum = weights.reduce((a, b) => a + b, 0);
    if (!Number.isSafeInteger(total) || total < 0 || !Number.isSafeInteger(sum)
        || weights.some(value => !Number.isSafeInteger(value) || value < 0) || (!sum && total)) throw orderError("Invalid money allocation", 409);
    if (!sum) return weights.map(() => 0);
    const denominator = BigInt(sum);
    const parts = weights.map((weight, index) => {
        const numerator = BigInt(total) * BigInt(weight);
        return { index, amount: Number(numerator / denominator), remainder: numerator % denominator };
    });
    const amounts = parts.map(part => part.amount);
    const remaining = total - amounts.reduce((a, b) => a + b, 0);
    parts.sort((a, b) => a.remainder > b.remainder ? -1 : a.remainder < b.remainder ? 1 : a.index - b.index);
    for (let index = 0; index < remaining; index += 1) amounts[parts[index].index] += 1;
    return amounts;
}

function normalizedCheckoutLines(lines) {
    if (!Array.isArray(lines) || !lines.length || lines.length > 100) throw orderError("Checkout requires between 1 and 100 lines");
    const grouped = new Map();
    for (const line of lines) {
        if (!line || typeof line !== "object" || Array.isArray(line)) throw orderError("Invalid checkout line");
        if (Object.keys(line).some(key => !["productId", "variantId", "quantity"].includes(key))) throw orderError("Checkout items accept only productId, variantId and quantity");
        const productId = String(line.productId || "").trim().toLowerCase();
        let variantId = String(line.variantId || "").trim();
        if (mongoose.isValidObjectId(variantId)) variantId = variantId.toLowerCase();
        const quantity = Number(line.quantity);
        if (!["string", "number"].includes(typeof line.quantity)) throw orderError("Invalid checkout quantity");
        if (!mongoose.isValidObjectId(productId) || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 1000) throw orderError("Invalid checkout line");
        if (!variantId) throw orderError("A variantId is required");
        const key = `${productId}:${variantId}`;
        const quantityTotal = (grouped.get(key) || 0) + quantity;
        if (quantityTotal > 1000) throw orderError("A variant cannot exceed 1000 units per order");
        grouped.set(key, quantityTotal);
    }
    return [...grouped].sort(([a], [b]) => a.localeCompare(b));
}

function hashNormalizedLines(lines) {
    const pairs = normalizedCheckoutLines(lines);
    return crypto.createHash("sha256").update(JSON.stringify(pairs)).digest("hex");
}

function hashAddress(address = {}) {
    const canonical = {
        firstName: String(address.firstName || "").trim(),
        lastName: String(address.lastName || "").trim(),
        phoneNumber: String(address.phoneNumber || "").trim(),
        addressLine1: String(address.addressLine1 || "").trim(),
        addressLine2: String(address.addressLine2 || "").trim(),
        villageArea: String(address.villageArea || "").trim(),
        city: String(address.city || "").trim(),
        state: String(address.state || "").trim(),
        country: String(address.country || "IN").trim().toUpperCase(),
        pincode: String(address.pincode || "").trim(),
    };
    return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

async function checkoutAddress(input, customer) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw orderError("A delivery address is required");
    const allowed = new Set(["firstName", "lastName", "phoneNumber", "addressLine1", "addressLine2", "villageArea", "city", "state", "country", "pincode", "isDefault"]);
    if (Object.keys(input).some(field => !allowed.has(field))) throw orderError("Delivery address contains an unsupported field");
    const snapshot = {
        firstName: input.firstName || customer.firstName,
        lastName: input.lastName ?? customer.lastName,
        phoneNumber: input.phoneNumber || customer.phoneNumber,
        addressLine1: input.addressLine1,
        addressLine2: input.addressLine2 || "",
        villageArea: input.villageArea || "",
        city: input.city,
        state: input.state,
        pincode: input.pincode,
        country: String(input.country || "IN").toUpperCase() === "INDIA" ? "IN" : input.country || "IN"
    };
    // Validate through a detached parent document. Direct validation of an
    // unattached document-array child can throw outside its rejected promise.
    const validationCustomer = new Customer({ phoneNumber: customer.phoneNumber, email: customer.email, addresses: [snapshot] });
    try { await validationCustomer.validate(); }
    catch { throw orderError("Delivery address must include a valid name, phone number, address, city, state, pincode and country"); }
    const { _id, isDefault, ...address } = validationCustomer.addresses[0].toObject();
    return address;
}

function resolveMinimumPartialPercentage(variants, policy) {
    const policyMin = Number(policy?.defaultPartialPaymentPercentage ?? 10);
    const variantMin = variants.length
        ? Math.max(10, ...variants.map(variant => Number(variant.minimumPartialPaymentPercentage || 10)))
        : 10;
    return Math.max(10, Math.min(99, Math.max(policyMin, variantMin)));
}

function resolveOrderAllowedPaymentTypes(variants, policy = null) {
    const minimum = resolveMinimumPartialPercentage(variants, policy);
    return ["PREPAID", "PARTIAL", "COD"].filter(type => {
        const pct = type === "PREPAID" ? 100 : type === "PARTIAL" ? minimum : 0;
        return !Product.validatePaymentEligibility(variants, type, pct);
    });
}

function calculateCouponDiscountPaise(subtotalPaise, coupon) {
    if (!coupon) return 0;
    let discountPaise = 0;
    if (coupon.valueType === "PERCENTAGE" && Number.isFinite(coupon.value) && coupon.value >= 0 && coupon.value <= 100) {
        discountPaise = Math.round(subtotalPaise * coupon.value / 100);
    } else if (coupon.valueType === "FIXED_AMOUNT") {
        discountPaise = moneyPaise(coupon.value);
    } else {
        throw orderError("Invalid coupon configuration", 409);
    }
    return Math.min(subtotalPaise, Math.max(0, discountPaise));
}

function resolveCustomerCharge({
    mode,
    defaultChargePaise,
    thresholdPaise = 0,
    merchandiseTotalPaise,
    providerCostPaise,
    strategy,
    entries,
    weights,
    isQualifying,
    getOverridePaise,
}) {
    let basePaise = 0;
    if (mode === "FREE") basePaise = 0;
    else if (mode === "FLAT") basePaise = defaultChargePaise;
    else if (mode === "FREE_ABOVE_THRESHOLD") basePaise = merchandiseTotalPaise >= thresholdPaise ? 0 : defaultChargePaise;
    else basePaise = providerCostPaise;

    if (!entries.length) return basePaise;
    const qualifyingFlags = entries.map(entry => isQualifying(entry.variant));
    const anyQualifies = qualifyingFlags.some(Boolean);
    const allQualify = qualifyingFlags.every(Boolean);

    if (strategy === "FREE_IF_ANY_QUALIFIES" && anyQualifies) return 0;
    if (strategy === "FREE_ONLY_IF_ALL_QUALIFY" && allQualify) return 0;

    if (strategy === "ALLOCATE_AND_WAIVE_QUALIFYING") {
        const allocated = allocatePaise(basePaise, weights);
        return entries.reduce((sum, entry, index) => {
            if (qualifyingFlags[index]) return sum;
            const override = getOverridePaise(entry.variant);
            return sum + (override !== null ? override : allocated[index]);
        }, 0);
    }

    // If not waived at cart level and all non-qualifying lines specify explicit overrides, respect them; otherwise apply basePaise.
    const explicitOverrides = entries.map(entry => getOverridePaise(entry.variant));
    if (explicitOverrides.every(value => value !== null)) {
        return explicitOverrides.reduce((sum, value) => sum + value, 0);
    }
    return basePaise;
}

// Catalog prices include GST. Provider costs and customer-facing charges are tracked separately.
async function calculateOrderTotals(lineItemsInput, couponCodeInput, session = null, paymentType = null, requestedAdvancePercentage = null, options = {}) {
    if (!Array.isArray(lineItemsInput) || !lineItemsInput.length || lineItemsInput.length > 100) throw orderError("Checkout requires between 1 and 100 lines");
    const policy = options.policy || await getActivePricingPolicy(session);
    const policySnapshot = pickPolicySnapshot(policy);
    const source = new Map();
    for (const item of lineItemsInput) {
        if (!item || typeof item !== "object" || Array.isArray(item)) throw orderError("Invalid checkout line");
        if (Object.keys(item).some(key => !["productId", "variantId", "quantity"].includes(key))) throw orderError("Checkout items accept only productId, variantId and quantity");
        if (!["string", "number"].includes(typeof item.quantity)) throw orderError("Invalid checkout quantity");
        const quantity = Number(item.quantity);
        if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 1000) throw orderError("Each line quantity must be a whole number between 1 and 1000");
        const productId = String(item.productId || "").trim().toLowerCase();
        if (!mongoose.isValidObjectId(productId)) throw orderError("A valid productId is required");
        const productQuery = Product.findById(productId);
        const product = session ? await productQuery.session(session) : await productQuery;
        if (!product || product.status !== "ACTIVE" || product.isDeleted) throw orderError("A product is no longer available", 404);
        const variantId = String(item.variantId || "").trim().toLowerCase();
        const matches = product.variants.filter(variant => String(variant._id) === variantId);
        if (matches.length !== 1 || !matches[0].isActive) throw orderError("A product variant is no longer available", 409);
        const variant = matches[0];
        const price = moneyPaise(variant.displayRate);
        const mrp = moneyPaise(variant.printedMrp);
        if (mrp < price) throw orderError("Catalog MRP is below its sale price", 409);
        const stock = getVariantStock(variant);
        if (stock === null) throw orderError("Variant stock is unavailable", 409);
        const key = `${productId}:${variant._id}`;
        const existing = source.get(key);
        const totalQuantity = (existing?.quantity || 0) + quantity;
        if (totalQuantity > 1000) throw orderError("A variant cannot exceed 1000 units per order");
        if (totalQuantity > stock) throw orderError("Insufficient stock for a selected variant", 409);
        if (existing) { existing.quantity = totalQuantity; continue; }
        const categoryQuery = Category.findOne({ $or: [{ _id: product.categoryId }, { "subCategories._id": product.categoryId }] });
        const category = session ? await categoryQuery.session(session) : await categoryQuery;
        if (!category) throw orderError("The product category is unavailable", 409);
        const selected = category.subCategories.find(row => String(row._id) === String(product.categoryId)) || category;
        const image = product.productImages.slice().sort((a, b) => a.displayOrder - b.displayOrder)[0];
        source.set(key, {
            product, variant, price, mrp, quantity, categoryName: selected.name,
            image: image?.lowObjectName || image?.midObjectName || image?.originalObjectName || ""
        });
    }
    const entries = [...source.values()].sort((a, b) => `${a.product._id}:${a.variant._id}`.localeCompare(`${b.product._id}:${b.variant._id}`));
    const variants = entries.map(entry => entry.variant);
    const minimum = resolveMinimumPartialPercentage(variants, policy);
    const advancePercentage = paymentType === "PREPAID" ? 100 : paymentType === "PARTIAL" ? (requestedAdvancePercentage ?? minimum) : 0;
    if (paymentType) {
        const error = Product.validatePaymentEligibility(variants, paymentType, advancePercentage);
        if (error) throw orderError(error);
        if (paymentType === "PARTIAL" && advancePercentage < minimum) {
            throw orderError(`Partial payment requires at least ${minimum}% advance`);
        }
    }
    const allowedPaymentTypes = resolveOrderAllowedPaymentTypes(variants, policy);
    const weights = entries.map(entry => entry.price * entry.quantity);
    const subtotalPaise = weights.reduce((a, b) => a + b, 0);
    const grossPaise = entries.reduce((sum, entry) => sum + entry.mrp * entry.quantity, 0);
    if (!Number.isSafeInteger(subtotalPaise) || !Number.isSafeInteger(grossPaise)) throw orderError("Checkout amount exceeds the safe range");

    let discountPaise = 0;
    let couponSnapshot = null;
    let validCouponCode = "";
    if (couponCodeInput) {
        if (typeof couponCodeInput !== "string" || couponCodeInput.length > 64) throw orderError("Invalid coupon code");
        const query = Coupon.findOne({ code: couponCodeInput.trim().toUpperCase() });
        const coupon = session ? await query.session(session) : await query;
        const now = new Date();
        if (!coupon || coupon.status !== "ACTIVE" || coupon.startDate > now || (coupon.endDate && coupon.endDate < now)
            || subtotalPaise < moneyPaise(coupon.minimumPurchase)) throw orderError("Coupon is unavailable or its minimum purchase is not met");
        discountPaise = calculateCouponDiscountPaise(subtotalPaise, coupon);
        validCouponCode = coupon.code;
        couponSnapshot = { code: coupon.code, valueType: coupon.valueType, value: coupon.value, discountAmount: discountPaise / 100 };
    }

    const merchandiseTotalPaise = subtotalPaise - discountPaise;
    const productSavingsPaise = Math.max(0, grossPaise - subtotalPaise);

    const providerDeliveryCostPaise = Number.isSafeInteger(options.providerDeliveryCostPaise) && options.providerDeliveryCostPaise >= 0
        ? options.providerDeliveryCostPaise
        : moneyPaise(options.providerDeliveryCost ?? options.deliveryCharges ?? 0);
    const providerCodCostPaise = Number.isSafeInteger(options.providerCodCostPaise) && options.providerCodCostPaise >= 0
        ? options.providerCodCostPaise
        : moneyPaise(options.providerCodCost ?? options.codCharges ?? 0);

    let deliveryChargesPaise;
    if (options.useExplicitCharges) {
        deliveryChargesPaise = Number.isSafeInteger(options.deliveryChargesPaise) && options.deliveryChargesPaise >= 0
            ? options.deliveryChargesPaise
            : moneyPaise(options.deliveryCharges ?? 0);
    } else if (options.applyPolicyCharges) {
        deliveryChargesPaise = resolveCustomerCharge({
            mode: policySnapshot.shippingChargeMode,
            defaultChargePaise: moneyPaise(policySnapshot.defaultShippingCharge),
            thresholdPaise: moneyPaise(policySnapshot.freeShippingThreshold),
            merchandiseTotalPaise,
            providerCostPaise: providerDeliveryCostPaise,
            strategy: policySnapshot.mixedCartShippingStrategy,
            entries,
            weights,
            isQualifying: (variant) => Boolean(variant.freeShipping) || variant.shippingChargeOverride === 0,
            getOverridePaise: (variant) => variant.shippingChargeOverride !== null && variant.shippingChargeOverride !== undefined
                ? moneyPaise(variant.shippingChargeOverride)
                : null,
        });
    } else {
        deliveryChargesPaise = Number.isSafeInteger(options.deliveryChargesPaise) && options.deliveryChargesPaise >= 0
            ? options.deliveryChargesPaise
            : moneyPaise(options.deliveryCharges ?? 0);
    }

    let rawCodChargesPaise;
    if (options.useExplicitCharges) {
        rawCodChargesPaise = Number.isSafeInteger(options.codChargesPaise) && options.codChargesPaise >= 0
            ? options.codChargesPaise
            : moneyPaise(options.codCharges ?? 0);
    } else if (options.applyPolicyCharges) {
        rawCodChargesPaise = resolveCustomerCharge({
            mode: policySnapshot.codChargeMode,
            defaultChargePaise: moneyPaise(policySnapshot.defaultCodCharge),
            thresholdPaise: 0,
            merchandiseTotalPaise,
            providerCostPaise: providerCodCostPaise,
            strategy: policySnapshot.mixedCartCodStrategy,
            entries,
            weights,
            isQualifying: (variant) => variant.codChargeOverride === 0,
            getOverridePaise: (variant) => {
                if (variant.codChargeOverride !== null && variant.codChargeOverride !== undefined) {
                    return moneyPaise(variant.codChargeOverride);
                }
                if (Number(variant.codCharge) > 0) return moneyPaise(variant.codCharge);
                return null;
            },
        });
    } else {
        rawCodChargesPaise = Number.isSafeInteger(options.codChargesPaise) && options.codChargesPaise >= 0
            ? options.codChargesPaise
            : moneyPaise(options.codCharges ?? 0);
    }

    // Delivery and COD are free to the customer. Provider costs remain captured
    // separately above for internal carrier-cost and profit reporting.
    if (options.waiveCustomerDeliveryAndCodCharges === true) {
        deliveryChargesPaise = 0;
        rawCodChargesPaise = 0;
    }

    const effectiveCodChargesPaise = paymentType === "COD" ? rawCodChargesPaise : 0;
    const effectiveProviderCodCostPaise = paymentType === "COD" ? providerCodCostPaise : 0;

    const totalPaise = merchandiseTotalPaise + deliveryChargesPaise + effectiveCodChargesPaise;
    if (!Number.isSafeInteger(totalPaise)) throw orderError("Checkout amount exceeds the safe range");

    const duePaise = paymentType === "COD"
        ? 0
        : paymentType === "PARTIAL"
            ? roundPartialAdvancePaise(Math.round(totalPaise * advancePercentage / 100), totalPaise, policySnapshot.partialAdvanceRoundingMode)
            : totalPaise;

    const discounts = allocatePaise(discountPaise, weights);
    const lineTotals = weights.map((value, index) => value - discounts[index]);
    const itemDueTarget = Math.min(duePaise, merchandiseTotalPaise);
    const advances = allocatePaise(itemDueTarget, lineTotals);

    const verifiedItems = entries.map((entry, index) => {
        const lineTotal = lineTotals[index];
        const rate = Number(entry.variant.gstPercentage);
        if (!Number.isFinite(rate) || rate < 0 || rate > 100) throw orderError("Invalid product GST rate", 409);
        const taxAmount = Math.round(lineTotal * rate / (100 + rate));
        const unitSalePaise = entry.price;
        const unitSavingsPaise = Math.max(0, entry.mrp - unitSalePaise);
        const discountPercentage = computeDiscountBadge(entry.mrp, unitSalePaise, policySnapshot.discountBadgeRoundingMode);
        return {
            itemOrderId: "ITEM-" + String(index + 1).padStart(3, "0"),
            productId: String(entry.product._id),
            categoryId: String(entry.product.categoryId),
            variantId: String(entry.variant._id),
            variantSku: entry.variant.sku,
            productSnapshot: {
                title: entry.product.title,
                variantLabel: entry.variant.label,
                hsnCode: entry.product.hsnCode,
                taxRatePercentage: rate,
                imageObjectName: entry.image,
                categoryName: entry.categoryName
            },
            variantSnapshot: {
                label: entry.variant.label,
                unit: entry.variant.packSizeUnit,
                packSize: entry.variant.packSize,
                packSizeUnit: entry.variant.packSizeUnit,
                packQuantity: entry.variant.packQuantity
            },
            quantity: entry.quantity,
            listPrice: entry.mrp / 100,
            discountAmount: unitSavingsPaise / 100,
            discountPercentage,
            unitPrice: Math.round(lineTotal / entry.quantity) / 100,
            unitCostPrice: entry.variant.costPrice ?? null,
            taxAmount: taxAmount / 100,
            lineTotal: lineTotal / 100,
            advanceAllocatedAtCheckout: advances[index] / 100,
            codDueAtCheckout: (lineTotal - advances[index]) / 100,
            itemStatus: "PENDING",
            cancellation: { status: "NOT_REQUESTED", cancelledBy: null, reason: null, requestedAt: null, cancelledAt: null, carrierVoidStatus: "NOT_REQUIRED" }
        };
    });

    const totalWeightGrams = entries.reduce((sum, entry) => sum + Math.max(0, Number(entry.variant.productWeight) || 0) * entry.quantity, 0);
    const totalUnits = entries.reduce((sum, entry) => sum + entry.quantity, 0);
    const hasCompleteMeasurements = entries.every(entry => {
        const weight = Number(entry.variant.productWeight);
        const dims = entry.variant.dimensions || {};
        return Number.isFinite(weight) && weight > 0
            && Number(dims.length) > 0 && Number(dims.width) > 0 && Number(dims.height) > 0;
    });
    const packageDimensions = hasCompleteMeasurements ? {
        // Initial packed-box estimate from product dimensions; dispatch can
        // replace these with actual packed measurements in Velocity.
        length: Math.max(...entries.map(entry => Number(entry.variant.dimensions.length))),
        width: Math.max(...entries.map(entry => Number(entry.variant.dimensions.width))),
        height: entries.reduce((sum, entry) => sum + Number(entry.variant.dimensions.height) * entry.quantity, 0),
    } : null;
    const singleItemDimensions = entries.length === 1 && entries[0].quantity === 1 && hasCompleteMeasurements
        ? {
            length: Number(entries[0].variant.dimensions.length),
            width: Number(entries[0].variant.dimensions.width),
            height: Number(entries[0].variant.dimensions.height),
        }
        : null;
    const packageFingerprintSource = entries.map(entry => ({
        productId: String(entry.product._id),
        variantId: String(entry.variant._id),
        quantity: entry.quantity,
        productWeight: Number(entry.variant.productWeight) || 0,
        length: Number(entry.variant.dimensions?.length) || 0,
        width: Number(entry.variant.dimensions?.width) || 0,
        height: Number(entry.variant.dimensions?.height) || 0,
    }));
    const packageHash = crypto.createHash("sha256").update(JSON.stringify(packageFingerprintSource)).digest("hex");

    return {
        subtotal: subtotalPaise / 100,
        discountAmount: discountPaise / 100,
        merchandiseTotal: merchandiseTotalPaise / 100,
        productSavingsTotal: productSavingsPaise / 100,
        couponDiscountTotal: discountPaise / 100,
        deliveryCharges: deliveryChargesPaise / 100,
        codCharges: effectiveCodChargesPaise / 100,
        providerDeliveryCost: providerDeliveryCostPaise / 100,
        providerCodCost: effectiveProviderCodCostPaise / 100,
        total: totalPaise / 100,
        grossMerchandiseValue: grossPaise / 100,
        discountTotal: (grossPaise - merchandiseTotalPaise) / 100,
        taxTotal: Math.round(verifiedItems.reduce((sum, item) => sum + item.taxAmount, 0) * 100) / 100,
        validCouponCode,
        couponSnapshot,
        paymentType,
        advancePercentage,
        amountDue: duePaise / 100,
        codDue: (totalPaise - duePaise) / 100,
        allowedPaymentTypes,
        minimumPartialPaymentPercentage: minimum,
        policySnapshot,
        packageSummary: {
            totalWeightGrams: Math.round(totalWeightGrams * 100) / 100,
            hasCompleteMeasurements,
            totalUnits,
            packageDimensions,
            singleItemDimensions,
            packageHash,
        },
        normalizedLines: entries.map(entry => ({
            productId: String(entry.product._id),
            variantId: String(entry.variant._id),
            quantity: entry.quantity,
        })),
        verifiedItems
    };
}

function buildFinancialSummary(calculated, paymentType) {
    const total = Number(calculated.total || 0);
    const advanceAmountDue = paymentType === "PARTIAL"
        ? Number(calculated.amountDue || 0)
        : paymentType === "PREPAID" ? total : 0;
    return {
        currency: "INR",
        grossMerchandiseValue: Number(calculated.grossMerchandiseValue ?? calculated.subtotal ?? 0),
        productSavingsTotal: Number(calculated.productSavingsTotal ?? 0),
        couponDiscountTotal: Number(calculated.couponDiscountTotal ?? calculated.discountAmount ?? 0),
        discountTotal: Number(calculated.discountTotal ?? calculated.discountAmount ?? 0),
        taxTotal: Number(calculated.taxTotal || 0),
        deliveryCharges: Number(calculated.deliveryCharges || 0),
        codCharges: Number(calculated.codCharges || 0),
        providerDeliveryCost: calculated.providerDeliveryCost === null ? null : Number(calculated.providerDeliveryCost ?? calculated.deliveryCharges ?? 0),
        providerCodCost: calculated.providerCodCost === null ? null : Number(calculated.providerCodCost ?? calculated.codCharges ?? 0),
        originalOrderTotal: total,
        advanceAmountDue,
        onlineAmountCaptured: 0,
        netOnlineAmountRetained: 0,
        codDue: paymentType === "COD" ? total : Math.max(0, Math.round((total - advanceAmountDue) * 100) / 100),
        cancelledAmount: 0,
        currentOrderTotal: total,
        refundedTotal: 0,
        manualRefundTotal: 0,
    };
}

function buildPaymentSnapshot(calculated, providerOrderId = "") {
    const paymentType = calculated.paymentType || "COD";
    const total = Number(calculated.total || 0);
    const advanceAmountDue = paymentType === "PARTIAL"
        ? Number(calculated.amountDue || 0)
        : paymentType === "PREPAID" ? total : 0;
    const codDue = paymentType === "COD" ? total : Math.max(0, Math.round((total - advanceAmountDue) * 100) / 100);
    return {
        paymentType,
        status: "created",
        advancePercentage: Number(calculated.advancePercentage || 0),
        amountPaid: 0,
        advanceAmountDue,
        advanceAmountPaid: 0,
        codDue,
        codCollected: 0,
        remainingAmount: total,
        paidPercentage: 0,
        remainingPercentage: total ? 100 : 0,
        provider: providerOrderId || paymentType !== "COD" ? "RAZORPAY" : "COD",
        providerOrderId: providerOrderId || null,
        transactions: [],
        refunds: []
    };
}

module.exports = {
    orderError,
    getVariantStock,
    moneyPaise,
    allocatePaise,
    normalizedCheckoutLines,
    hashNormalizedLines,
    hashAddress,
    checkoutAddress,
    resolveMinimumPartialPercentage,
    resolveOrderAllowedPaymentTypes,
    calculateCouponDiscountPaise,
    resolveCustomerCharge,
    calculateOrderTotals,
    buildFinancialSummary,
    buildPaymentSnapshot,
};
