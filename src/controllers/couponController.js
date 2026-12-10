const Coupon = require("../models/Coupon");
const mongoose = require("mongoose");

function payload(body) {
    const allowed = ["code", "valueType", "value", "minimumPurchase", "status", "startDate", "endDate"];
    if (!body || typeof body !== "object" || Array.isArray(body) || !Object.keys(body).length
        || Object.keys(body).some(key => !allowed.includes(key))) {
        throw Object.assign(new Error("Unsupported coupon fields"), { status: 400 });
    }
    const data = { ...body };
    for (const key of ["value", "minimumPurchase"]) {
        if (data[key] !== undefined && !Number.isFinite(data[key])) {
            throw Object.assign(new Error(key + " must be a number"), { status: 400 });
        }
    }
    for (const key of ["startDate", "endDate"]) {
        const value = data[key];
        if (value === undefined || (key === "endDate" && value === null)) continue;
        if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value) || !Number.isFinite(Date.parse(value))
            || new Date(value.slice(0, 10)).toISOString().slice(0, 10) !== value.slice(0, 10)) {
            throw Object.assign(new Error(key + " must be a valid ISO date"), { status: 400 });
        }
    }
    for (const field of ["code", "valueType", "status"]) {
        if (data[field] !== undefined) {
            if (typeof data[field] !== "string") throw Object.assign(new Error("Invalid coupon field"), { status: 400 });
            data[field] = data[field].trim().toUpperCase();
        }
    }
    return data;
}
const findCoupon = async id => {
    const ids = mongoose.isValidObjectId(id) ? [id, new mongoose.Types.ObjectId(id)] : [id];
    return await Coupon.findOne({ _id: { $in: ids } })
        || Coupon.findOne({ code: id.trim().toUpperCase() });
};

const publicFields = "code valueType value minimumPurchase status startDate endDate";
function availableCouponFilter(now = new Date()) {
    return { status: "ACTIVE", startDate: { $lte: now }, $or: [{ endDate: null }, { endDate: { $gte: now } }] };
}

const getAllCoupons = async (req, res, next) => {
    try {
        const page = Number(req.query.page || 1), limit = Number(req.query.limit || 20);
        const filter = availableCouponFilter();
        if (typeof req.query.status === "string" && req.query.status.toUpperCase() !== "ACTIVE") filter._id = { $in: [] };
        if (typeof req.query.search === "string" && req.query.search.trim()) filter.$text = { $search: req.query.search.trim() };
        const [data, total] = await Promise.all([Coupon.find(filter).select(publicFields).sort({ createdAt: -1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(), Coupon.countDocuments(filter)]);
        return res.json({ success: true, count: data.length, coupons: data, data, total, page, pages: Math.ceil(total / limit) });
    } catch (error) { return next(error); }
};
const getCouponByCode = async (req, res, next) => {
    try {
        const coupon = await Coupon.findOne({ ...availableCouponFilter(), code: req.params.code.trim().toUpperCase() }).select(publicFields).lean();
        if (!coupon) return res.status(404).json({ success: false, message: "Coupon not found" });
        return res.json({ success: true, coupon, data: coupon });
    } catch (error) { return next(error); }
};
const getAdminCoupons = async (req, res, next) => {
    try {
        const { search, status, page = 1, limit = 20 } = req.query;
        const now = new Date();
        const filter = {};
        if (search?.trim()) filter.code = new RegExp(search.trim().replace(/[.*+?^$(){}|[\]\\]/g, "\\$&"), "i");
        const currentWindow = { $or: [{ endDate: null }, { endDate: { $gte: now } }] };
        if (status === "ACTIVE") Object.assign(filter, availableCouponFilter(now));
        if (status === "INACTIVE") Object.assign(filter, currentWindow, { status: "INACTIVE" });
        if (status === "SCHEDULED") Object.assign(filter, currentWindow, { status: "ACTIVE", startDate: { $gt: now } });
        if (status === "EXPIRED") filter.$or = [{ status: "EXPIRED" }, { endDate: { $lt: now } }];
        const [total, activeCount, scheduledCount, inactiveCount, expiredCount, redemptionsAgg] = await Promise.all([
            Coupon.countDocuments(filter),
            Coupon.countDocuments(availableCouponFilter(now)),
            Coupon.countDocuments({ ...currentWindow, status: "ACTIVE", startDate: { $gt: now } }),
            Coupon.countDocuments({ ...currentWindow, status: "INACTIVE" }),
            Coupon.countDocuments({ $or: [{ status: "EXPIRED" }, { endDate: { $lt: now } }] }),
            Coupon.aggregate([{ $group: { _id: null, totalRedemptions: { $sum: "$timesUsed" } } }]),
        ]);
        const totalCoupons = activeCount + scheduledCount + inactiveCount + expiredCount;
        const totalRedemptions = redemptionsAgg?.[0]?.totalRedemptions ?? 0;
        const skip = (page - 1) * limit;
        const coupons = skip >= total ? [] : await Coupon.find(filter)
            .select(publicFields + " timesUsed createdAt updatedAt")
            .sort({ createdAt: -1, _id: -1 }).skip(skip).limit(Number(limit)).lean();
        const data = coupons.map(coupon => ({
            ...coupon,
            effectiveStatus: coupon.status === "EXPIRED" || (coupon.endDate && coupon.endDate < now) ? "EXPIRED"
                : coupon.status === "ACTIVE" && coupon.startDate > now ? "SCHEDULED" : coupon.status
        }));
        res.json({
            success: true,
            data,
            page: Number(page),
            limit: Number(limit),
            total,
            pages: Math.ceil(total / limit),
            summary: {
                totalCoupons,
                activeCount,
                scheduledCount,
                inactiveCount,
                expiredCount,
                totalRedemptions,
            },
        });
    } catch (error) { next(error); }
};
const createCoupon = async (req, res, next) => {
    try {
        const data = payload(req.body);
        if (data.startDate === undefined) data.startDate = new Date();
        const coupon = await Coupon.create(data);
        return res.status(201).json({ success: true, data: coupon });
    } catch (error) { return next(error); }
};
const updateCoupon = async (req, res, next) => {
    try {
        const data = payload(req.body);
        const coupon = await findCoupon(req.params.id);
        if (!coupon) return res.status(404).json({ success: false, message: "Coupon not found" });
        coupon.set(data);
        await coupon.save();
        return res.json({ success: true, coupon, data: coupon });
    } catch (error) { return next(error); }
};
const deleteCoupon = async (req, res, next) => {
    try {
        const coupon = await findCoupon(req.params.id);
        if (!coupon || !await Coupon.findOneAndDelete({ _id: coupon._id })) {
            return res.status(404).json({ success: false, message: "Coupon not found" });
        }
        return res.json({ success: true, message: "Coupon deleted successfully" });
    } catch (error) { return next(error); }
};
module.exports = { getAllCoupons, getAdminCoupons, getCouponByCode, createCoupon, updateCoupon, deleteCoupon };
