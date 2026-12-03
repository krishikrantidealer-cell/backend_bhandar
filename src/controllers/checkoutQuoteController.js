const crypto = require("crypto");
const Cart = require("../models/Cart");
const Customer = require("../models/Customer");
const CheckoutQuote = require("../models/CheckoutQuote");
const { getShippingQuote } = require("../services/shippingQuoteService");
const {
    orderError,
    normalizedCheckoutLines,
    hashNormalizedLines,
    hashAddress,
    checkoutAddress,
    calculateOrderTotals,
} = require("../services/checkoutCalculator");

const QUOTE_TTL_MS = 15 * 60 * 1000;

const createCheckoutQuote = async (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    try {
        if (req.user?.role !== "customer") {
            throw orderError("Customer authentication is required", 401);
        }
        const customer = await Customer.findByAnyId(req.user.id);
        if (!customer || customer.role !== "CUSTOMER" || customer.accountStatus !== "ACTIVE") {
            throw orderError("Active customer account required", 403);
        }
        if (!customer.calculateProfileComplete()) {
            throw orderError("Complete your profile and delivery address before checkout", 409);
        }

        const body = req.body || {};
        const paymentType = String(body.paymentType || "COD").trim().toUpperCase();
        if (!["COD", "PREPAID", "PARTIAL"].includes(paymentType)) {
            throw orderError("Choose COD, PREPAID or PARTIAL payment", 400);
        }
        const rawPercentage = body.advancePercentage;
        if (
            rawPercentage !== undefined && rawPercentage !== null
            && (!["number", "string"].includes(typeof rawPercentage) || String(rawPercentage).trim() === "" || !Number.isFinite(Number(rawPercentage)))
        ) {
            throw orderError("Invalid advance percentage", 400);
        }
        const percentage = rawPercentage == null ? null : Number(rawPercentage);
        if (paymentType === "PREPAID" && percentage !== null && percentage !== 100) {
            throw orderError("PREPAID requires 100 percent payment", 400);
        }

        if (body.items !== undefined && !Array.isArray(body.items)) {
            throw orderError("Provide one valid checkout item array", 400);
        }
        if (body.couponCode !== undefined && typeof body.couponCode !== "string") {
            throw orderError("Provide one valid coupon code", 400);
        }
        if (typeof body.couponCode === "string" && body.couponCode.length > 64) {
            throw orderError("Invalid coupon code", 400);
        }

        const shippingAddress = await checkoutAddress(body.shippingAddress, customer);
        const customerId = String(customer._id);
        const cart = await Cart.findOne({ customerId }).lean();
        const lines = body.items !== undefined
            ? body.items
            : (cart?.items || []).map(item => ({
                productId: String(item.productId),
                variantId: String(item.variantId),
                quantity: item.quantity,
            }));
        normalizedCheckoutLines(lines);
        const couponCode = body.couponCode !== undefined
            ? body.couponCode.trim().toUpperCase()
            : String(cart?.couponCode || "").trim().toUpperCase();

        const preQuote = await calculateOrderTotals(lines, couponCode, null, paymentType, percentage);

        const shipping = await getShippingQuote({
            pincode: shippingAddress.pincode,
            city: shippingAddress.city,
            state: shippingAddress.state,
            country: shippingAddress.country,
            paymentType,
            subtotal: preQuote.subtotal,
            merchandiseTotal: preQuote.merchandiseTotal,
            packageSummary: preQuote.packageSummary,
        });

        const calculated = await calculateOrderTotals(lines, couponCode, null, paymentType, percentage, {
            applyPolicyCharges: true,
            providerDeliveryCost: shipping.deliveryCharges,
            providerCodCost: shipping.codCharges,
        });

        const quoteId = `QT-${crypto.randomUUID()}`;
        const expiresAt = new Date(Date.now() + QUOTE_TTL_MS);
        const quoteItems = calculated.verifiedItems.map(item => ({
            productId: item.productId,
            variantId: item.variantId,
            quantity: item.quantity,
            unitPrice: item.unitPrice,
            lineTotal: item.lineTotal,
        }));

        const quoteDoc = await CheckoutQuote.create({
            quoteId,
            customerId,
            items: quoteItems,
            itemsHash: hashNormalizedLines(lines),
            shippingAddress,
            addressHash: hashAddress(shippingAddress),
            couponCode: calculated.validCouponCode || "",
            paymentType,
            advancePercentage: calculated.advancePercentage,
            allowedPaymentTypes: calculated.allowedPaymentTypes,
            pricing: {
                currency: "INR",
                subtotal: calculated.subtotal,
                discountAmount: calculated.discountAmount,
                deliveryCharges: calculated.deliveryCharges,
                codCharges: calculated.codCharges,
                taxTotal: calculated.taxTotal,
                total: calculated.total,
                amountDue: calculated.amountDue,
                codDue: calculated.codDue,
            },
            providerCosts: {
                deliveryCharges: calculated.providerDeliveryCost,
                codCharges: calculated.providerCodCost,
            },
            policySnapshot: calculated.policySnapshot,
            shipping: {
                provider: shipping.provider,
                carrier: shipping.carrier,
                serviceable: shipping.serviceable,
                deliveryCharges: shipping.deliveryCharges,
                codCharges: shipping.codCharges,
                estimatedDays: shipping.estimatedDays,
            },
            packageSummary: {
                totalWeightGrams: calculated.packageSummary.totalWeightGrams,
                hasCompleteMeasurements: calculated.packageSummary.hasCompleteMeasurements,
                totalUnits: calculated.packageSummary.totalUnits,
                packageHash: calculated.packageSummary.packageHash,
            },
            expiresAt,
            usedAt: null,
        });

        return res.status(201).json({
            success: true,
            data: {
                quoteId: quoteDoc.quoteId,
                expiresAt: quoteDoc.expiresAt,
                paymentType: quoteDoc.paymentType,
                advancePercentage: quoteDoc.advancePercentage,
                allowedPaymentTypes: quoteDoc.allowedPaymentTypes,
                couponCode: quoteDoc.couponCode,
                coupon: calculated.couponSnapshot,
                pricing: quoteDoc.pricing,
                // Provider and courier costs are internal reconciliation data.
                // Customer charges are already available under pricing.
                shipping: {
                    serviceable: quoteDoc.shipping.serviceable,
                    estimatedDays: quoteDoc.shipping.estimatedDays,
                },
                packageSummary: quoteDoc.packageSummary,
                items: quoteDoc.items,
                shippingAddress: quoteDoc.shippingAddress,
            },
        });
    } catch (error) {
        if (error?.code && (error?.statusCode || error?.status)) {
            return res.status(error.statusCode || error.status).json({
                success: false,
                code: error.code,
                message: error.message,
            });
        }
        return next(error);
    }
};

module.exports = {
    createCheckoutQuote,
};
