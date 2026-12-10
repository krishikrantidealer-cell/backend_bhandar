const Cart = require("../models/Cart");
const { MAX_CART_LINES } = Cart;
const catalogImageDelivery = require("../services/catalogImageDelivery");
const Product = require("../models/Product");
const Coupon = require("../models/Coupon");
const mongoose = require("mongoose");
const crypto = require("crypto");
const { getActivePricingPolicy } = require("../services/pricingPolicyService");
const {
    calculateCouponDiscountPaise,
    resolveMinimumPartialPercentage,
    resolveOrderAllowedPaymentTypes,
} = require("../services/checkoutCalculator");

const MAX_CART_LINE_QUANTITY = 1000;
const MAX_MIGRATION_RECEIPTS = 5000;
const MAX_BULK_ADD_RECEIPTS = 5000;
const MAX_SINGLE_ADD_RECEIPTS = 5000;
const DEFAULT_RECEIPT_RETENTION_HOURS = 24;

function getReceiptRetentionMs() {
    const hours = Number(process.env.CART_RECEIPT_RETENTION_HOURS);
    const effectiveHours = Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_RECEIPT_RETENTION_HOURS;
    return effectiveHours * 60 * 60 * 1000;
}

function pruneExpiredReceipts(receipts = [], now = Date.now()) {
    const cutoff = now - getReceiptRetentionMs();
    return receipts.filter((receipt) => receipt?.createdAt && new Date(receipt.createdAt).getTime() >= cutoff);
}

function findActiveReceipt(receipts = [], key, now = Date.now()) {
    const cutoff = now - getReceiptRetentionMs();
    return receipts.find((receipt) => receipt?.key === key
        && receipt?.createdAt
        && new Date(receipt.createdAt).getTime() >= cutoff);
}

function migrationRejected(res, status, message, code = "GUEST_CART_MIGRATION_REJECTED") {
    return res.status(status).json({ success: false, code, message });
}

function cartBatchRejected(res, status, message, code = "CART_BATCH_REJECTED") {
    return res.status(status).json({ success: false, code, message });
}

function getTrackedStock(variant) {
    if (!variant?.isActive) return null;
    const values = [variant?.stock]
        .filter(value => value !== undefined && value !== null && String(value).trim() !== "")
        .map(Number);
    if (values.length === 0 || values.some(value => !Number.isInteger(value) || value < 0)) return null;
    if (values.some(value => value !== values[0])) return null;
    return values[0];
}

function cartError(message, statusCode = 409) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

function cartItemMatchesVariant(item, productId, variantId, variantSku, allowSkuFallback) {
    if (String(item.productId) !== String(productId)) return false;
    if (variantId && item.variantId) return String(item.variantId) === String(variantId);
    return Boolean(allowSkuFallback && variantSku && item.variantSku === variantSku);
}

async function matchingCartLines(cart, key) {
    const byId = cart.items.filter(item => String(item.variantId) === key);
    if (byId.length) return byId;
    const products = await Product.find({ _id: { $in: cart.items.map(item => item.productId) } }).select("variants").lean();
    return cart.items.filter(item => products.some(product => String(product._id) === String(item.productId)
        && product.variants.some(variant => String(variant._id) === String(item.variantId) && variant.sku === key)));
}

// Calculate from current catalog/coupon records; calculated values are never
// persisted in the Cart document.
async function recalculateCart(cart, catalog = null) {
    let subtotalPaise = 0;
    const variants = [];
    for (const item of cart.items) {
        const product = catalog ? catalog.get(String(item.productId)) : await Product.findById(item.productId).lean();
        if (!product || product.status !== "ACTIVE" || product.isDeleted) throw cartError("A product in your cart is no longer available. Remove it and add the product again.");
        const variant = product.variants?.find(v => String(v._id) === String(item.variantId));
        if (!variant || !variant.isActive) throw cartError("A product pack in your cart is no longer available. Remove it and add the pack again.");
        const price = Number(variant.displayRate);
        const stock = getTrackedStock(variant);
        if (!Number.isFinite(price) || price < 0 || stock === null || Number(item.quantity) > stock) throw cartError("A product pack has unavailable price or stock.");
        subtotalPaise += Math.round(price * 100) * item.quantity;
        variants.push(variant);
    }
    const policy = await getActivePricingPolicy();
    const subtotal = subtotalPaise / 100;
    let discountPaise = 0;
    let couponCode = "";
    if (cart.couponCode) {
        const coupon = await Coupon.findOne({ code: cart.couponCode.toUpperCase() });
        const now = new Date();
        if (coupon && coupon.status === "ACTIVE" && coupon.startDate <= now && (!coupon.endDate || coupon.endDate >= now) && subtotalPaise >= Math.round(Number(coupon.minimumPurchase || 0) * 100)) {
            discountPaise = calculateCouponDiscountPaise(subtotalPaise, coupon);
            couponCode = coupon.code;
        }
    }
    const discountAmount = discountPaise / 100;
    cart.couponCode = couponCode;
    const minimumPartialPaymentPercentage = variants.length
        ? resolveMinimumPartialPercentage(variants, policy) : null;
    const paymentOptions = variants.length ? resolveOrderAllowedPaymentTypes(variants, policy) : [];
    return { subtotal, discountAmount, total: Math.max(0, (subtotalPaise - discountPaise) / 100), couponCode,
        paymentOptions, minimumPartialPaymentPercentage, checkoutAllowed: variants.length > 0 };
}

async function buildCartData(cart) {
    const raw = cart.toObject({ virtuals: false });
    const products = await Product.find({ _id: { $in: raw.items.map(item => item.productId) } }).select("title slug productImages status isDeleted variants").lean();
    const { withGallery } = catalogImageDelivery({ optional: true });
    const withImages = await Promise.all(products.map(withGallery));
    const byId = new Map(withImages.map(product => [String(product._id), product]));
    const items = raw.items.map(item => {
        const product = byId.get(String(item.productId));
        const variant = product?.variants?.find(candidate => String(candidate._id) === String(item.variantId));
        const stock = getTrackedStock(variant);
        const available = Boolean(product && product.status === "ACTIVE" && !product.isDeleted && variant?.isActive
            && stock !== null && stock >= item.quantity && Number.isFinite(variant.displayRate) && variant.displayRate >= 0);
        const price = available ? Number(variant.displayRate) : null;
        return { productId: String(item.productId), variantId: String(item.variantId), quantity: item.quantity, product: product ? { _id: product._id, title: product.title, slug: product.slug, productImages: product.productImages } : null, variant: variant ? { _id: variant._id, sku: variant.sku, label: variant.label, displayRate: price, printedMrp: variant.printedMrp, stock: stock ?? 0 } : null, available, price, lineTotal: available ? Math.round(price * 100) * item.quantity / 100 : null };
    });
    let summary;
    try { summary = await recalculateCart(cart, byId); }
    catch (error) {
        if (error.statusCode !== 409) throw error;
        summary = { subtotal: null, discountAmount: null, total: null, couponCode: raw.couponCode || "",
            paymentOptions: [], minimumPartialPaymentPercentage: null, checkoutAllowed: false,
            availabilityMessage: error.message };
    }
    return { _id: raw._id, customerId: raw.customerId, items, ...summary,
        createdAt: raw.createdAt, updatedAt: raw.updatedAt, version: raw.version };
}

// GET /api/cart
const getCart = async (req, res, next) => {
    try {
        const customerId = req.user.id;
        let cart = await Cart.findOne({ customerId });

        if (!cart) {
            return res.json({
                success: true,
                data: {
                    customerId,
                    items: [],
                    couponCode: "",
                    subtotal: 0,
                    discountAmount: 0,
                    total: 0,
                    paymentOptions: [], minimumPartialPaymentPercentage: null, checkoutAllowed: false
                }
            });
        }

        res.json({ success: true, data: await buildCartData(cart) });
    } catch (error) {
        return next(error);
    }
};

const getCartItemCount = async (req, res, next) => {
    try {
        const cart = await Cart.findOne({ customerId: req.user.id }).select("items.quantity").lean();
        const items = cart?.items || [];
        const itemCount = items.reduce((total, item) => total + Math.max(0, Number(item.quantity) || 0), 0);
        return res.json({ success: true, itemCount, lineCount: items.length });
    } catch (error) { return next(error); }
};

// POST /api/cart/items
const addToCart = async (req, res, next) => {
    try {
        const customerId = req.user.id;
        const { productId, variantSku, variantId, quantity = 1 } = req.body;

        if (!productId) {
            return res.status(400).json({ success: false, message: "productId is required" });
        }
        if (!mongoose.Types.ObjectId.isValid(String(productId))) {
            return res.status(400).json({ success: false, message: "productId must be a valid catalog product ID" });
        }
        if (!variantSku && !variantId) {
            return res.status(400).json({ success: false, message: "Either variantSku or variantId is required" });
        }

        const requestedQuantity = Number(quantity);
        if (!Number.isInteger(requestedQuantity) || requestedQuantity < 1 || requestedQuantity > MAX_CART_LINE_QUANTITY) {
            return res.status(400).json({ success: false, message: `quantity must be a whole number between 1 and ${MAX_CART_LINE_QUANTITY}` });
        }

        const idempotencyKey = String(req.get("Idempotency-Key") || "").trim();
        const idempotencyPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
        if (idempotencyKey && !idempotencyPattern.test(idempotencyKey)) {
            return cartBatchRejected(res, 400, "Idempotency-Key must be a UUID");
        }
        const normalizedProductId = String(productId).trim();
        const normalizedVariantId = String(variantId || "").trim();
        const normalizedVariantSku = String(variantSku || "").trim();
        const fingerprint = crypto.createHash("sha256")
            .update(`${normalizedProductId}:${normalizedVariantId}:${normalizedVariantSku}:${requestedQuantity}`)
            .digest("hex");
        if (idempotencyKey) {
            const existingCart = await Cart.findOne({ customerId }).select("+processedSingleAdds");
            const receipt = findActiveReceipt(existingCart?.processedSingleAdds, idempotencyKey);
            if (receipt) {
                if (receipt.fingerprint !== fingerprint) {
                    return cartBatchRejected(res, 409, "This Idempotency-Key was already used for a different cart addition", "IDEMPOTENCY_KEY_REUSED");
                }
                const populatedCart = await buildCartData(existingCart);
                return res.json({ success: true, data: populatedCart, operation: { replayed: true } });
            }
        }

        const product = await Product.findById(productId);
        if (!product || product.status !== "ACTIVE" || product.isDeleted) {
            return res.status(404).json({ success: false, message: "Product not found" });
        }

        // Find the variant
        let variant;
        if (variantId) {
            variant = product.variants.find(v => v._id && v._id.toString() === variantId.toString());
        } else if (variantSku) {
            const skuMatches = product.variants.filter(v => v.sku === variantSku);
            if (skuMatches.length > 1) {
                return res.status(409).json({ success: false, message: "This SKU matches multiple product packs; provide the variantId" });
            }
            variant = skuMatches[0];
        }

        if (!variant) {
            return res.status(404).json({ success: false, message: "Product variant not found" });
        }
        if (!variant.isActive) {
            return res.status(409).json({ success: false, message: "This product pack is no longer available" });
        }
        if (variantSku && variantSku !== variant.sku) {
            return res.status(400).json({ success: false, message: "variantId and variantSku identify different product packs" });
        }

        const price = Number(variant.displayRate);
        if (!Number.isFinite(price) || price < 0) {
            return res.status(409).json({ success: false, message: "Product pack price is unavailable" });
        }
        const stock = getTrackedStock(variant);
        if (stock === null) {
            return res.status(409).json({ success: false, message: "Product pack stock is unavailable; please contact support" });
        }
        if (stock < 1) {
            return res.status(409).json({ success: false, message: "This product pack is out of stock" });
        }
        const title = product.title;
        const option = variant.label;
        const resolvedSku = variant.sku || "";
        const resolvedVariantId = variant._id;
        const skuMatches = resolvedSku ? product.variants.filter(v => v.sku === resolvedSku).length : 0;

        for (let attempt = 0; attempt < 6; attempt += 1) {
            let cart = await Cart.findOne({ customerId }).select("+processedMigrations +processedSingleAdds");
            if (!cart) cart = new Cart({ customerId, items: [] });
            const now = Date.now();
            cart.processedSingleAdds = pruneExpiredReceipts(cart.processedSingleAdds, now);
            if (idempotencyKey) {
                const previous = findActiveReceipt(cart.processedSingleAdds, idempotencyKey, now);
                if (previous) {
                    if (previous.fingerprint !== fingerprint) {
                        return cartBatchRejected(res, 409, "This Idempotency-Key was already used for a different cart addition", "IDEMPOTENCY_KEY_REUSED");
                    }
                    const populatedCart = await buildCartData(cart);
                    return res.json({ success: true, data: populatedCart, operation: { replayed: true } });
                }
                if (cart.processedSingleAdds.length >= MAX_SINGLE_ADD_RECEIPTS) {
                    return cartBatchRejected(res, 409, "Cart operation retry capacity is reached; contact support before retrying", "IDEMPOTENCY_LEDGER_FULL");
                }
            }

            const matchingIndexes = cart.items
                .map((item, index) => cartItemMatchesVariant(item, productId, resolvedVariantId, resolvedSku, skuMatches === 1) ? index : -1)
                .filter(index => index >= 0);
            if (matchingIndexes.length > 1) {
                return res.status(409).json({ success: false, message: "Duplicate cart lines were found for this product pack. Refresh the cart before adding more." });
            }
            const existingItemIndex = matchingIndexes[0] ?? -1;
            const nextQuantity = existingItemIndex > -1
                ? Number(cart.items[existingItemIndex].quantity) + requestedQuantity
                : requestedQuantity;
            if (existingItemIndex === -1 && cart.items.length >= MAX_CART_LINES) {
                return cartBatchRejected(res, 400, `Cart can contain at most ${MAX_CART_LINES} product lines`, "CART_LINE_LIMIT_REACHED");
            }
            if (nextQuantity > MAX_CART_LINE_QUANTITY) {
                return res.status(400).json({ success: false, message: `A product pack can have a maximum quantity of ${MAX_CART_LINE_QUANTITY} per cart line` });
            }
            if (nextQuantity > stock) {
                return res.status(409).json({
                    success: false,
                    message: `Only ${stock} pack${stock === 1 ? "" : "s"} available for ${option || "this variant"}`
                });
            }

            if (existingItemIndex > -1) {
                cart.items[existingItemIndex].quantity = nextQuantity;
                cart.items[existingItemIndex].price = price;
                cart.items[existingItemIndex].variantId = resolvedVariantId;
                cart.items[existingItemIndex].variantSku = resolvedSku;
            } else {
                cart.items.push({ productId, variantId: resolvedVariantId, variantSku: resolvedSku, quantity: requestedQuantity, price, title, option });
            }

            await recalculateCart(cart);
            if (idempotencyKey) cart.processedSingleAdds.push({ key: idempotencyKey, fingerprint, createdAt: new Date() });
            try {
                await cart.save();
                const populatedCart = await buildCartData(cart);
                return res.json({ success: true, data: populatedCart, ...(idempotencyKey ? { operation: { replayed: false } } : {}) });
            } catch (saveError) {
                if (saveError.name === "VersionError" || saveError.code === 11000) continue;
                throw saveError;
            }
        }
        return res.status(409).json({ success: false, message: "Cart changed while it was being updated. Please retry." });
    } catch (error) {
        return next(error);
    }
};

// POST /api/cart/items/bulk — all selected variants are applied in one cart-document save.
const addCartItemsBulk = async (req, res, next) => {
    try {
        const customerId = req.user.id;
        const idempotencyKey = String(req.get("Idempotency-Key") || "").trim();
        const rawItems = req.body?.items;
        const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
        if (!uuidPattern.test(idempotencyKey)) return cartBatchRejected(res, 400, "A valid UUID Idempotency-Key header is required");
        if (!Array.isArray(rawItems) || rawItems.length < 1 || rawItems.length > 100) {
            return cartBatchRejected(res, 400, "items must contain between 1 and 100 cart lines");
        }

        const lines = [];
        for (const [index, item] of rawItems.entries()) {
            if (!item || typeof item !== "object" || Array.isArray(item)) return cartBatchRejected(res, 400, `items[${index}] must be an object`);
            const productId = String(item.productId || "").trim();
            const variantId = String(item.variantId || "").trim();
            const variantSku = String(item.variantSku || "").trim();
            const quantity = Number(item.quantity);
            if (!mongoose.Types.ObjectId.isValid(productId)) return cartBatchRejected(res, 400, `items[${index}].productId must be a valid catalog product ID`);
            if (!variantId && !variantSku) return cartBatchRejected(res, 400, `items[${index}] requires variantId or variantSku`);
            if (variantId && !mongoose.Types.ObjectId.isValid(variantId)) return cartBatchRejected(res, 400, `items[${index}].variantId must be valid`);
            if (variantSku.length > 128 || !Number.isInteger(quantity) || quantity < 1 || quantity > MAX_CART_LINE_QUANTITY) {
                return cartBatchRejected(res, 400, `items[${index}] has an invalid SKU or quantity`);
            }
            lines.push({ productId, variantId, variantSku, quantity });
        }

        const fingerprintInput = lines.map(line => `${line.productId}:${line.variantId || `sku:${line.variantSku}`}:${line.quantity}`).sort((a, b) => a.localeCompare(b)).join("|");
        const fingerprint = crypto.createHash("sha256").update(fingerprintInput).digest("hex");
        const existingCart = await Cart.findOne({ customerId }).select("+processedBulkAdds");
        const existingReceipt = findActiveReceipt(existingCart?.processedBulkAdds, idempotencyKey);
        if (existingReceipt) {
            if (existingReceipt.fingerprint !== fingerprint) return cartBatchRejected(res, 409, "This Idempotency-Key was already used for a different cart selection", "IDEMPOTENCY_KEY_REUSED");
            const populatedCart = await buildCartData(existingCart);
            return res.json({ success: true, data: populatedCart, operation: { replayed: true } });
        }

        const products = await Product.find({ _id: { $in: [...new Set(lines.map(line => line.productId))] }, status: "ACTIVE", isDeleted: false });
        const productsById = new Map(products.map(product => [String(product._id), product]));
        const grouped = new Map();
        for (const line of lines) {
            const product = productsById.get(line.productId);
            if (!product) return cartBatchRejected(res, 404, "A selected product is no longer available");
            let variant;
            if (line.variantId) variant = product.variants?.find(candidate => String(candidate._id) === line.variantId);
            else {
                const matches = (product.variants || []).filter(candidate => candidate.sku === line.variantSku);
                if (matches.length > 1) return cartBatchRejected(res, 409, `SKU ${line.variantSku} is ambiguous; provide variantId`);
                variant = matches[0];
            }
            if (!variant || !variant.isActive) return cartBatchRejected(res, 409, "A selected product pack is no longer available");
            if (line.variantSku && line.variantSku !== variant.sku) return cartBatchRejected(res, 409, "variantId and variantSku identify different product packs");
            const price = Number(variant.displayRate);
            const stock = getTrackedStock(variant);
            if (!Number.isFinite(price) || price < 0 || stock === null) return cartBatchRejected(res, 409, "A selected product pack has unavailable price or stock data");
            const key = `${product._id}:${variant._id}`;
            const entry = grouped.get(key) || { product, variant, price, stock, quantity: 0 };
            entry.quantity += line.quantity;
            if (entry.quantity > MAX_CART_LINE_QUANTITY) return cartBatchRejected(res, 400, "A selected product pack exceeds the maximum cart quantity");
            grouped.set(key, entry);
        }

        for (let attempt = 0; attempt < 6; attempt += 1) {
            let cart = await Cart.findOne({ customerId }).select("+processedBulkAdds");
            if (!cart) cart = new Cart({ customerId, items: [] });
            const now = Date.now();
            cart.processedBulkAdds = pruneExpiredReceipts(cart.processedBulkAdds, now);
            const previous = findActiveReceipt(cart.processedBulkAdds, idempotencyKey, now);
            if (previous) {
                if (previous.fingerprint !== fingerprint) return cartBatchRejected(res, 409, "This Idempotency-Key was already used for a different cart selection", "IDEMPOTENCY_KEY_REUSED");
                const populatedCart = await buildCartData(cart);
                return res.json({ success: true, data: populatedCart, operation: { replayed: true } });
            }
            if (cart.processedBulkAdds.length >= MAX_BULK_ADD_RECEIPTS) {
                return cartBatchRejected(res, 409, "Cart operation retry capacity is reached; contact support before retrying", "IDEMPOTENCY_LEDGER_FULL");
            }

            const plans = [];
            let newLines = 0;
            for (const [key, entry] of grouped) {
                const matches = cart.items.map((item, index) =>
                    String(item.productId) === String(entry.product._id) && (
                        String(item.variantId || "") === String(entry.variant._id)
                        || (!item.variantId && entry.variant.sku && item.variantSku === entry.variant.sku)
                    ) ? index : -1
                ).filter(index => index >= 0);
                if (matches.length > 1) return cartBatchRejected(res, 409, "Duplicate cart lines were found for a selected pack; refresh the cart and retry");
                const existingIndex = matches[0] ?? -1;
                if (existingIndex >= 0 && !cart.items[existingIndex].variantId
                    && (entry.product.variants || []).filter(variant => variant.sku === entry.variant.sku).length !== 1) {
                    return cartBatchRejected(res, 409, "An existing cart line has an ambiguous SKU; refresh the cart and retry");
                }
                const existingQuantity = existingIndex >= 0 ? Number(cart.items[existingIndex].quantity) : 0;
                if (!Number.isInteger(existingQuantity) || existingQuantity < 0 || existingQuantity > MAX_CART_LINE_QUANTITY) {
                    return cartBatchRejected(res, 409, "An existing cart line has an invalid quantity; no items were added");
                }
                const quantity = existingQuantity + entry.quantity;
                if (quantity > MAX_CART_LINE_QUANTITY || quantity > entry.stock) {
                    return cartBatchRejected(res, 409, `Not enough stock is available for ${entry.variant.label || entry.product.title}; no selected items were added`);
                }
                if (existingIndex === -1) newLines += 1;
                plans.push({ entry, existingIndex, quantity });
            }
            if (cart.items.length + newLines > MAX_CART_LINES) {
                return cartBatchRejected(res, 400, `Cart can contain at most ${MAX_CART_LINES} product lines`, "CART_LINE_LIMIT_REACHED");
            }

            for (const { entry, existingIndex, quantity } of plans) {
                const { product, variant, price } = entry;
                if (existingIndex >= 0) {
                    Object.assign(cart.items[existingIndex], {
                        quantity,
                        price,
                        variantId: variant._id,
                        variantSku: variant.sku || "",
                        title: product.title || cart.items[existingIndex].title,
                        option: variant.label || cart.items[existingIndex].option,
                    });
                } else {
                    cart.items.push({
                        productId: product._id,
                        variantId: variant._id,
                        variantSku: variant.sku || "",
                        quantity: entry.quantity,
                        price,
                        title: product.title || "",
                        option: variant.label || "",
                    });
                }
            }

            await recalculateCart(cart);
            cart.processedBulkAdds.push({ key: idempotencyKey, fingerprint, createdAt: new Date() });
            try {
                await cart.save();
                const populatedCart = await buildCartData(cart);
                return res.json({ success: true, data: populatedCart, operation: { replayed: false } });
            } catch (saveError) {
                if (saveError.name === "VersionError" || saveError.code === 11000) continue;
                throw saveError;
            }
        }
        return res.status(409).json({ success: false, code: "CART_WRITE_CONFLICT", message: "Cart changed while selected packs were being added. Retry the same request with the same Idempotency-Key." });
    } catch (error) {
        return next(error);
    }
};

// POST /api/cart/migrate — atomically merge the signed-in customer's guest cart.
const migrateGuestCart = async (req, res, next) => {
    try {
        const customerId = req.user.id;
        const migrationKey = String(req.get("Idempotency-Key") || "").trim();
        const rawItems = req.body?.items;
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(migrationKey)) {
            return migrationRejected(res, 400, "A valid UUID Idempotency-Key header is required");
        }
        if (!Array.isArray(rawItems) || rawItems.length < 1 || rawItems.length > 100) {
            return migrationRejected(res, 400, "items must contain between 1 and 100 cart lines");
        }

        const normalizedLines = [];
        for (const [index, line] of rawItems.entries()) {
            if (!line || typeof line !== "object" || Array.isArray(line)) {
                return migrationRejected(res, 400, `items[${index}] must be an object`);
            }
            const productId = String(line.productId || "").trim();
            const variantId = String(line.variantId || "").trim();
            const variantSku = String(line.variantSku || line.sku || "").trim();
            const quantity = Number(line.quantity);
            if (!mongoose.Types.ObjectId.isValid(productId)) {
                return migrationRejected(res, 400, `items[${index}].productId must be a valid catalog product ID`);
            }
            if (!variantId && !variantSku) {
                return migrationRejected(res, 400, `items[${index}] requires variantId or variantSku`);
            }
            if (variantId && !mongoose.Types.ObjectId.isValid(variantId)) {
                return migrationRejected(res, 400, `items[${index}].variantId must be valid`);
            }
            if (variantSku.length > 128 || !Number.isInteger(quantity) || quantity < 1 || quantity > MAX_CART_LINE_QUANTITY) {
                return migrationRejected(res, 400, `items[${index}] has an invalid SKU or quantity`);
            }
            normalizedLines.push({ productId, variantId, variantSku, quantity });
        }

        const fingerprintPayload = normalizedLines
            .map(line => `${line.productId}:${line.variantId || `sku:${line.variantSku}`}:${line.quantity}`)
            .sort((a, b) => a.localeCompare(b))
            .join("|");
        const fingerprint = crypto.createHash("sha256").update(fingerprintPayload).digest("hex");
        const existingCart = await Cart.findOne({ customerId }).select("+processedMigrations");
        const existingReceipt = findActiveReceipt(existingCart?.processedMigrations, migrationKey);
        if (existingReceipt) {
            if (existingReceipt.fingerprint !== fingerprint) {
                return migrationRejected(res, 409, "This Idempotency-Key was already used for a different guest cart", "IDEMPOTENCY_KEY_REUSED");
            }
            const populatedCart = await buildCartData(existingCart);
            return res.json({ success: true, data: populatedCart, migration: { replayed: true } });
        }

        const products = await Product.find({ _id: { $in: [...new Set(normalizedLines.map(line => line.productId))] }, status: "ACTIVE", isDeleted: false });
        const productById = new Map(products.map(product => [String(product._id), product]));
        const grouped = new Map();
        for (const line of normalizedLines) {
            const product = productById.get(line.productId);
            if (!product) return migrationRejected(res, 404, "A product in the guest cart is no longer available");
            let variant;
            if (line.variantId) variant = product.variants?.find(candidate => String(candidate._id) === line.variantId);
            else {
                const skuMatches = (product.variants || []).filter(candidate => candidate.sku === line.variantSku);
                if (skuMatches.length > 1) return migrationRejected(res, 409, `SKU ${line.variantSku} is ambiguous; refresh the guest cart`);
                variant = skuMatches[0];
            }
            if (!variant || !variant.isActive) return migrationRejected(res, 409, "A product pack in the guest cart is no longer available");
            if (line.variantSku && variant.sku !== line.variantSku) {
                return migrationRejected(res, 409, "variantId and variantSku identify different product packs");
            }
            const price = Number(variant.displayRate);
            const stock = getTrackedStock(variant);
            if (!Number.isFinite(price) || price < 0 || stock === null) {
                return migrationRejected(res, 409, "A product pack has unavailable price or stock data; no cart items were merged");
            }
            const key = `${product._id}:${variant._id}`;
            const current = grouped.get(key) || { product, variant, quantity: 0, price, stock };
            current.quantity += line.quantity;
            if (current.quantity > MAX_CART_LINE_QUANTITY) {
                return migrationRejected(res, 400, "A product pack exceeds the maximum cart quantity");
            }
            grouped.set(key, current);
        }

        for (let attempt = 0; attempt < 6; attempt += 1) {
            let cart = await Cart.findOne({ customerId }).select("+processedMigrations");
            if (!cart) cart = new Cart({ customerId, items: [] });
            const now = Date.now();
            cart.processedMigrations = pruneExpiredReceipts(cart.processedMigrations, now);
            const previous = findActiveReceipt(cart.processedMigrations, migrationKey, now);
            if (previous) {
                if (previous.fingerprint !== fingerprint) {
                    return migrationRejected(res, 409, "This Idempotency-Key was already used for a different guest cart", "IDEMPOTENCY_KEY_REUSED");
                }
                const populatedCart = await buildCartData(cart);
                return res.json({ success: true, data: populatedCart, migration: { replayed: true } });
            }
            if (cart.processedMigrations.length >= MAX_MIGRATION_RECEIPTS) {
                return migrationRejected(res, 409, "Cart migration retry capacity is reached; contact support before retrying", "MIGRATION_LEDGER_FULL");
            }
            let newLines = 0;

            for (const [key, entry] of grouped) {
                const existingIndexes = cart.items.map((item, index) =>
                    String(item.productId) === String(entry.product._id) && (
                        String(item.variantId || "") === String(entry.variant._id)
                        || (!item.variantId && entry.variant.sku && item.variantSku === entry.variant.sku)
                    ) ? index : -1
                ).filter(index => index >= 0);
                if (existingIndexes.length > 1) {
                    return migrationRejected(res, 409, "Duplicate remote cart lines were found; refresh the cart before migration");
                }
                if (existingIndexes.length === 1 && !cart.items[existingIndexes[0]].variantId
                    && (entry.product.variants || []).filter(variant => variant.sku === entry.variant.sku).length !== 1) {
                    return migrationRejected(res, 409, "An existing cart line has an ambiguous SKU; refresh the cart before migration");
                }
                const existingIndex = existingIndexes[0] ?? -1;
                const existingQuantity = existingIndex >= 0 ? Number(cart.items[existingIndex].quantity) : 0;
                if (!Number.isInteger(existingQuantity) || existingQuantity < 0 || existingQuantity > MAX_CART_LINE_QUANTITY) {
                    return migrationRejected(res, 409, "An existing cart line has an invalid quantity; no guest items were merged");
                }
                const nextQuantity = entry.quantity + existingQuantity;
                if (nextQuantity > MAX_CART_LINE_QUANTITY || nextQuantity > entry.stock) {
                    return migrationRejected(res, 409, `Not enough stock is available for ${entry.variant.label || entry.product.title}; no cart items were merged`);
                }
                if (existingIndex >= 0) {
                    cart.items[existingIndex].quantity = nextQuantity;
                    cart.items[existingIndex].price = entry.price;
                    cart.items[existingIndex].variantSku = entry.variant.sku || "";
                    cart.items[existingIndex].title = entry.product.title || cart.items[existingIndex].title;
                    cart.items[existingIndex].option = entry.variant.label || cart.items[existingIndex].option;
                } else {
                    cart.items.push({
                        productId: entry.product._id,
                        variantId: entry.variant._id,
                        variantSku: entry.variant.sku || "",
                        quantity: entry.quantity,
                        price: entry.price,
                        title: entry.product.title || "",
                        option: entry.variant.label || "",
                    });
                    newLines += 1;
                }
            }
            if (cart.items.length > MAX_CART_LINES) {
                return migrationRejected(res, 400, `Cart can contain at most ${MAX_CART_LINES} product lines`);
            }

            await recalculateCart(cart);
            cart.processedMigrations.push({ key: migrationKey, fingerprint, createdAt: new Date() });
            try {
                await cart.save();
                const populatedCart = await buildCartData(cart);
                return res.json({ success: true, data: populatedCart, migration: { replayed: false } });
            } catch (saveError) {
                if (saveError.name === "VersionError" || saveError.code === 11000) continue;
                throw saveError;
            }
        }
        return res.status(409).json({ success: false, code: "CART_WRITE_CONFLICT", message: "Cart changed while guest items were being merged. Retry with the same Idempotency-Key." });
    } catch (error) {
        return next(error);
    }
};

// PUT /api/cart/items/:variantIdOrSku
const updateCartItem = async (req, res, next) => {
    try {
        const customerId = req.user.id;
        const { variantIdOrSku } = req.params;
        const { quantity } = req.body;

        if (quantity === undefined) {
            return res.status(400).json({ success: false, message: "quantity is required" });
        }
        const parsedQuantity = Number(quantity);
        if (!Number.isInteger(parsedQuantity) || parsedQuantity < 0 || parsedQuantity > MAX_CART_LINE_QUANTITY) {
            return res.status(400).json({ success: false, message: `quantity must be a whole number between 0 and ${MAX_CART_LINE_QUANTITY}` });
        }

        for (let attempt = 0; attempt < 6; attempt += 1) {
            const cart = await Cart.findOne({ customerId }).select("+processedMigrations");
            if (!cart) return res.status(404).json({ success: false, message: "Cart not found" });

            const matches = (await matchingCartLines(cart, variantIdOrSku)).map(item => cart.items.indexOf(item));
            if (matches.length > 1) {
                return res.status(409).json({ success: false, message: "This SKU identifies multiple cart lines; use the variantId to update the intended pack" });
            }
            const itemIndex = matches[0] ?? -1;
            if (itemIndex === -1) return res.status(404).json({ success: false, message: "Item not found in cart" });

            if (parsedQuantity === 0) {
                cart.items.splice(itemIndex, 1);
            } else {
                const item = cart.items[itemIndex];
                const product = await Product.findById(item.productId);
                const variant = product?.variants?.find(v =>
                    (item.variantId && String(v._id) === String(item.variantId)) || (!item.variantId && item.variantSku && v.sku === item.variantSku)
                );
                const stock = getTrackedStock(variant);
                if (!product || product.status !== "ACTIVE" || product.isDeleted || !variant || stock === null) {
                    return res.status(409).json({ success: false, message: "Product pack stock is unavailable; please remove it and try again" });
                }
                if (parsedQuantity > stock) {
                    return res.status(409).json({ success: false, message: `Only ${stock} pack${stock === 1 ? "" : "s"} available` });
                }
                cart.items[itemIndex].quantity = parsedQuantity;
            }

            if (parsedQuantity !== 0) await recalculateCart(cart);
            try {
                await cart.save();
                const populatedCart = await buildCartData(cart);
                return res.json({ success: true, data: populatedCart });
            } catch (saveError) {
                if (saveError.name === "VersionError") continue;
                throw saveError;
            }
        }
        return res.status(409).json({ success: false, code: "CART_WRITE_CONFLICT", message: "Cart changed while it was being updated. Please retry." });
    } catch (error) {
        return next(error);
    }
};

// DELETE /api/cart/items/:variantIdOrSku
const removeFromCart = async (req, res, next) => {
    try {
        const customerId = req.user.id;
        const { variantIdOrSku } = req.params;

        for (let attempt = 0; attempt < 6; attempt += 1) {
            const cart = await Cart.findOne({ customerId }).select("+processedMigrations");
            if (!cart) return res.status(404).json({ success: false, message: "Cart not found" });

            const matches = await matchingCartLines(cart, variantIdOrSku);
            if (matches.length > 1) {
                return res.status(409).json({ success: false, message: "This SKU identifies multiple cart lines; use the variantId to remove the intended pack" });
            }
            if (matches.length === 0) return res.status(404).json({ success: false, message: "Item not found in cart" });
            const target = matches[0];
            cart.items = cart.items.filter(item => item !== target);

            try {
                await cart.save();
                const populatedCart = await buildCartData(cart);
                return res.json({ success: true, data: populatedCart });
            } catch (saveError) {
                if (saveError.name === "VersionError") continue;
                throw saveError;
            }
        }
        return res.status(409).json({ success: false, code: "CART_WRITE_CONFLICT", message: "Cart changed while it was being updated. Please retry." });
    } catch (error) {
        return next(error);
    }
};

// POST /api/cart/apply-coupon
const applyCoupon = async (req, res, next) => {
    try {
        const customerId = req.user.id;
        const { couponCode } = req.body;

        if (!couponCode) {
            return res.status(400).json({ success: false, message: "couponCode is required" });
        }

        const coupon = await Coupon.findOne({ code: couponCode.toUpperCase().trim() });
        if (!coupon) return res.status(404).json({ success: false, message: "Invalid coupon code" });
        if (coupon.status !== "ACTIVE") return res.status(400).json({ success: false, message: "Coupon has expired or is inactive" });
        const now = new Date();
        if (coupon.startDate > now) return res.status(400).json({ success: false, message: "Coupon is not active yet" });
        if (coupon.endDate && coupon.endDate < now) return res.status(400).json({ success: false, message: "Coupon has expired" });

        for (let attempt = 0; attempt < 6; attempt += 1) {
            const cart = await Cart.findOne({ customerId }).select("+processedMigrations");
            if (!cart) return res.status(404).json({ success: false, message: "Cart not found" });

            cart.couponCode = coupon.code;
            await recalculateCart(cart);
            if (!cart.couponCode) {
                return res.status(400).json({
                    success: false,
                    message: `Minimum purchase of INR ${coupon.minimumPurchase} is required for this coupon.`
                });
            }

            try {
                await cart.save();
                const populatedCart = await buildCartData(cart);
                return res.json({ success: true, message: "Coupon applied successfully", data: populatedCart });
            } catch (saveError) {
                if (saveError.name === "VersionError") continue;
                throw saveError;
            }
        }
        return res.status(409).json({ success: false, code: "CART_WRITE_CONFLICT", message: "Cart changed while applying the coupon. Please retry." });
    } catch (error) {
        return next(error);
    }
};

// DELETE /api/cart/coupon
const removeCoupon = async (req, res, next) => {
    try {
        const customerId = req.user.id;
        for (let attempt = 0; attempt < 6; attempt += 1) {
            const cart = await Cart.findOne({ customerId }).select("+processedMigrations");
            if (!cart) return res.status(404).json({ success: false, message: "Cart not found" });
            cart.couponCode = "";
            try {
                await cart.save();
                const populatedCart = await buildCartData(cart);
                return res.json({ success: true, message: "Coupon removed successfully", data: populatedCart });
            } catch (saveError) {
                if (saveError.name === "VersionError") continue;
                throw saveError;
            }
        }
        return res.status(409).json({ success: false, code: "CART_WRITE_CONFLICT", message: "Cart changed while removing the coupon. Please retry." });
    } catch (error) {
        return next(error);
    }
};

// DELETE /api/cart
const clearCart = async (req, res, next) => {
    try {
        const customerId = req.user.id;
        for (let attempt = 0; attempt < 6; attempt += 1) {
            let cart = await Cart.findOne({ customerId }).select("+processedMigrations");
            if (!cart) {
                cart = new Cart({ customerId, items: [] });
            } else {
                cart.items = [];
                cart.couponCode = "";
            }
            try {
                await cart.save();
                const data = await buildCartData(cart);
                return res.json({ success: true, message: "Cart cleared successfully", data });
            } catch (saveError) {
                if (saveError.name === "VersionError" || saveError.code === 11000) continue;
                throw saveError;
            }
        }
        return res.status(409).json({ success: false, code: "CART_WRITE_CONFLICT", message: "Cart changed while clearing. Please retry." });
    } catch (error) {
        return next(error);
    }
};

module.exports = {
    getCart,
    getCartItemCount,
    addToCart,
    addCartItemsBulk,
    migrateGuestCart,
    updateCartItem,
    removeFromCart,
    applyCoupon,
    removeCoupon,
    clearCart
};
