const mongoose = require("mongoose");
const Wishlist = require("../models/Wishlist");
const Product = require("../models/Product");
const catalogImageDelivery = require("../services/catalogImageDelivery");

const MAX_ITEMS = 500;

function findVariant(product, variantId, variantSku) {
    const byId = variantId ? product.variants.find(item => String(item._id) === String(variantId)) : null;
    const bySku = variantSku ? product.variants.filter(item => String(item.sku || "").toLowerCase() === String(variantSku).trim().toLowerCase()) : [];
    if (variantId && !byId) return null;
    if (variantSku && (bySku.length !== 1 || (byId && String(byId._id) !== String(bySku[0]._id)))) return null;
    const variant = byId || bySku[0];
    return variant?.isActive ? variant : null;
}

async function resolveActiveItem(productId, variantId, variantSku) {
    if (!mongoose.Types.ObjectId.isValid(productId)) return null;
    const product = await Product.findOne({ _id: productId, status: "ACTIVE", isDeleted: false }).select("_id title slug productImages variants").lean();
    if (!product) return null;
    const variant = findVariant(product, variantId, variantSku);
    return variant ? { product, variant } : null;
}

async function resolveRemovableItem(productId, variantId, variantSku) {
    if (!mongoose.Types.ObjectId.isValid(productId)) return null;
    if (variantId) return { product: { _id: productId }, variant: { _id: variantId } };
    const product = await Product.findById(productId).select("_id variants").lean();
    if (!product) return null;
    const bySku = variantSku ? (product.variants || []).filter(item => String(item.sku || "").toLowerCase() === String(variantSku).trim().toLowerCase()) : [];
    return bySku.length === 1 ? { product, variant: bySku[0] } : null;
}

async function serializeWishlist(wishlist) {
    const ids = wishlist?.items || [];
    const products = await Product.find({ _id: { $in: ids.map(item => item.productId) } }).select("_id title slug productImages status isDeleted variants").lean();
    const { withGallery } = catalogImageDelivery({ optional: true });
    const withImages = await Promise.all(products.map(withGallery));
    const byId = new Map(withImages.map(product => [String(product._id), product]));
    const valid = ids.filter(item => {
        const product = byId.get(String(item.productId));
        const variant = product?.variants?.find(candidate => String(candidate._id) === String(item.variantId));
        return product && product.status === "ACTIVE" && !product.isDeleted && variant?.isActive;
    });
    const items = valid.map(item => {
        const product = byId.get(String(item.productId));
        const variant = product.variants.find(candidate => String(candidate._id) === String(item.variantId));
        return { productId: String(item.productId), variantId: String(item.variantId), product: { _id: product._id, title: product.title, slug: product.slug, productImages: product.productImages }, variant: { _id: variant._id, sku: variant.sku, label: variant.label, displayRate: variant.displayRate, stock: variant.stock } };
    });
    return { items, productIds: [...new Set(items.map(item => item.productId))] };
}

const getWishlist = async (req, res, next) => {
    try {
        const wishlist = await Wishlist.findOne({ customerId: String(req.user.id) });
        const data = await serializeWishlist(wishlist);
        return res.json({ success: true, ...data });
    } catch (error) { return next(error); }
};

const addWishlistItem = async (req, res, next) => {
    try {
        const { productId, variantId, variantSku } = req.body;
        if (!variantId && !String(variantSku || "").trim()) return res.status(400).json({ success: false, message: "variantId or variantSku is required" });
        const resolved = await resolveActiveItem(productId, variantId, variantSku);
        if (!resolved) return res.status(404).json({ success: false, message: "Active product variant not found" });
        const customerId = String(req.user.id);
        for (let attempt = 0; attempt < 6; attempt += 1) {
            let wishlist = await Wishlist.findOne({ customerId });
            if (!wishlist) wishlist = new Wishlist({ customerId, items: [] });
            const exists = wishlist.items.some(item => String(item.productId) === String(resolved.product._id) && String(item.variantId) === String(resolved.variant._id));
            if (!exists) {
                if (wishlist.items.length >= MAX_ITEMS) return res.status(409).json({ success: false, message: "Wishlist limit reached" });
                wishlist.items.push({ productId: resolved.product._id, variantId: resolved.variant._id });
                try { await wishlist.save(); }
                catch (error) { if (error.name === "VersionError" || error.code === 11000) continue; throw error; }
            }
            const data = await serializeWishlist(wishlist);
            return res.json({ success: true, ...data });
        }
        return res.status(409).json({ success: false, message: "Wishlist changed; retry the request" });
    } catch (error) { return next(error); }
};

const removeWishlistItem = async (req, res, next) => {
    try {
        const { productId, variantId, variantSku } = req.body;
        const resolved = await resolveRemovableItem(productId, variantId, variantSku);
        if (!resolved) return res.status(404).json({ success: false, message: "Product variant not found" });
        const wishlist = await Wishlist.findOne({ customerId: String(req.user.id) });
        if (wishlist) {
            wishlist.items = wishlist.items.filter(item => !(String(item.productId) === String(resolved.product._id) && String(item.variantId) === String(resolved.variant._id)));
            await wishlist.save();
        }
        const data = await serializeWishlist(wishlist);
        return res.json({ success: true, ...data });
    } catch (error) { return next(error); }
};

const clearWishlist = async (req, res, next) => {
    try { await Wishlist.deleteOne({ customerId: String(req.user.id) }); return res.json({ success: true, items: [], productIds: [] }); }
    catch (error) { return next(error); }
};

// Compatibility endpoints for older storefront builds; storage remains variant-based.
const addWishlistProduct = async (req, res, next) => {
    try {
        const productId = req.body?.productId;
        if (typeof productId !== "string" || !mongoose.Types.ObjectId.isValid(productId)) {
            return res.status(400).json({ success: false, message: "A valid productId is required" });
        }
        const product = await Product.findOne({ _id: productId, status: "ACTIVE", isDeleted: false }).select("variants").lean();
        const variant = product?.variants?.find(item => item.isActive && item.isDefault)
            || product?.variants?.find(item => item.isActive);
        if (!variant) return res.status(404).json({ success: false, message: "Active product variant not found" });
        req.body.variantId = String(variant._id);
        return addWishlistItem(req, res, next);
    } catch (error) { return next(error); }
};

const removeWishlistProduct = async (req, res, next) => {
    try {
        const wishlist = await Wishlist.findOne({ customerId: String(req.user.id) });
        if (wishlist) { wishlist.items = wishlist.items.filter(item => String(item.productId) !== String(req.params.productId)); await wishlist.save(); }
        const data = await serializeWishlist(wishlist);
        return res.json({ success: true, ...data });
    } catch (error) { return next(error); }
};

module.exports = { getWishlist, addWishlistItem, removeWishlistItem, clearWishlist, addWishlistProduct, removeWishlistProduct };
