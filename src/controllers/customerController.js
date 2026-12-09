const Customer = require("../models/Customer");
const CustomerStatusAudit = require("../models/CustomerStatusAudit");
const mongoose = require("mongoose");
const Cart = require("../models/Cart");
const Wishlist = require("../models/Wishlist");
const CheckoutQuote = require("../models/CheckoutQuote");
const Review = require("../models/Review");
const ReviewMediaAsset = require("../models/ReviewMediaAsset");
const Product = require("../models/Product");
const { queueReviewMediaForCleanup } = require("../services/reviewMediaLifecycle");
const customerSessionService = require("../services/customerSessionService");
const { MAX_SAVED_ADDRESSES } = Customer;
const Order = require("../models/Order");
const { isValidObjectId } = require("mongoose");
const findShopper = id => Customer.findByAnyId(id).where({ role: "CUSTOMER" });
const publicCustomer = (customer) => customer.toJSON();
const profileComplete = (customer) => { customer.isProfileComplete = customer.calculateProfileComplete(); return customer.isProfileComplete; };

function addressFromBody(raw = {}, customer) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw Object.assign(new Error("Address must be an object"), { status: 400 });
    }
    const allowed = ["_id", "firstName", "lastName", "phoneNumber", "addressLine1", "addressLine2", "villageArea", "city", "state", "country", "pincode", "isDefault"];
    if (Object.keys(raw).some(key => !allowed.includes(key))) throw Object.assign(new Error("Unsupported address field"), { status: 400 });
    if (allowed.some(key => key !== "_id" && key !== "isDefault" && raw[key] !== undefined && typeof raw[key] !== "string")) {
        throw Object.assign(new Error("Address fields must be strings"), { status: 400 });
    }
    if (raw.isDefault !== undefined && typeof raw.isDefault !== "boolean") throw Object.assign(new Error("isDefault must be boolean"), { status: 400 });
    return {
        ...(raw._id ? { _id: raw._id } : {}),
        firstName: String(raw.firstName ?? customer.firstName ?? "").trim(), lastName: String(raw.lastName ?? customer.lastName ?? "").trim(),
        phoneNumber: String(raw.phoneNumber || raw.phone || customer.phoneNumber || "").trim(),
        addressLine1: String(raw.addressLine1 || raw.address1 || raw.street || "").trim(), addressLine2: String(raw.addressLine2 || raw.address2 || "").trim(),
        villageArea: String(raw.villageArea || "").trim(), city: String(raw.city || "").trim(), state: String(raw.state || raw.province || "").trim(),
        country: String(raw.country || "IN").trim().toUpperCase() === "INDIA" ? "IN" : String(raw.country || "IN").trim().toUpperCase(),
        pincode: String(raw.pincode || raw.zip || "").trim(), isDefault: Boolean(raw.isDefault)
    };
}
function selectDefault(customer, addressId, excludedId) {
    let selected = addressId ? customer.addresses.id(addressId) : null;
    if (!selected) selected = customer.addresses.find(address => address.isDefault)
        || customer.addresses.find(address => String(address._id) !== String(excludedId))
        || customer.addresses[0];
    customer.addresses.forEach((address) => { address.isDefault = Boolean(selected && String(address._id) === String(selected._id)); });
}
async function readPage(model, filter, fields, query) {
    const page = Number(query.page ?? 1);
    const limit = Number(query.limit ?? 20);
    const total = await model.countDocuments(filter);
    const offset = (page - 1) * limit;
    const data = offset >= total ? [] : await model.find(filter)
        .select(fields).sort({ createdAt: -1, _id: -1 }).skip(offset).limit(limit).lean();
    return { success: true, total, page, limit, pages: Math.ceil(total / limit), data };
}

const literalSearch = value => new RegExp(value.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&"), "i");
function summarizeCustomerRow(row) {
    const addresses = Array.isArray(row.addresses) ? row.addresses : [];
    const primary = addresses.find((address) => address && address.isDefault) || addresses[0] || null;
    const { addresses: _omitAddresses, ...rest } = row;
    return {
        ...rest,
        addressCount: addresses.length,
        defaultAddress: primary ? {
            city: primary.city || "",
            state: primary.state || "",
            pincode: primary.pincode || "",
            villageArea: primary.villageArea || "",
        } : null,
    };
}

const getAllCustomers = async (req, res, next) => {
    try {
        const baseFilter = { role: "CUSTOMER" };
        const filter = { ...baseFilter };
        const accountStatus = req.query.accountStatus?.trim().toUpperCase();
        if (accountStatus) {
            filter.accountStatus = accountStatus;
        }
        if (req.query.isPhoneVerified !== undefined) {
            filter.isPhoneVerified = String(req.query.isPhoneVerified).toLowerCase() === "true";
        }
        const search = req.query.search?.trim();
        if (search) {
            const phrase = literalSearch(search);
            filter.$or = ["firstName", "lastName", "email", "phoneNumber"].map(field => ({ [field]: phrase }));
            const [first, ...rest] = search.split(/\s+/);
            if (rest.length) filter.$or.push({ firstName: literalSearch(first), lastName: literalSearch(rest.join(" ")) });
            if (/^\+?[\d ()-]+$/.test(search)) {
                const digits = search.replace(/\D/g, "");
                if (digits && digits !== search) filter.$or.push({ phoneNumber: literalSearch(digits) });
            }
            if (/^\d+$/.test(search) || isValidObjectId(search)) {
                filter.$or.push({ _id: { $in: Customer.idValues(search) } });
            }
        }
        const [
            result,
            totalCustomers,
            activeCount,
            blockedCount,
            suspendedCount,
            verifiedPhoneCount,
        ] = await Promise.all([
            readPage(
                Customer,
                filter,
                "firstName lastName email phoneNumber accountStatus totalOrders isPhoneVerified isEmailVerified isProfileComplete preferredLanguage addresses createdAt updatedAt",
                req.query
            ),
            Customer.countDocuments(baseFilter),
            Customer.countDocuments({ ...baseFilter, accountStatus: "ACTIVE" }),
            Customer.countDocuments({ ...baseFilter, accountStatus: "BLOCKED" }),
            Customer.countDocuments({ ...baseFilter, accountStatus: "SUSPENDED" }),
            Customer.countDocuments({ ...baseFilter, isPhoneVerified: true }),
        ]);
        const rows = result.data.map(summarizeCustomerRow);
        res.json({
            ...result,
            data: rows,
            customers: rows,
            summary: {
                totalCustomers,
                activeCount,
                blockedCount,
                suspendedCount,
                verifiedPhoneCount,
            },
        });
    } catch (error) {
        next(error);
    }
};

const getCustomerOrderHistory = async (req, res, next) => {
    try {
        const customer = await findShopper(req.params.id).select("_id").lean();
        if (!customer) return res.status(404).json({ success: false, message: "Customer not found" });
        res.json(await readPage(Order, { customerId: String(customer._id) },
            "orderNumber overallStatus payment.status payment.paymentType financialSummary.currentOrderTotal placedAt createdAt", req.query));
    } catch (error) {
        next(error);
    }
};
const getCurrentCustomer = async (req, res, next) => { try { const customer = await findShopper(req.user.id); if (!customer) return res.status(404).json({ success: false, message: "Customer profile not found" }); profileComplete(customer); const data = publicCustomer(customer); res.json({ success: true, data, customer: data }); } catch (error) { next(error); } };
const getCustomerById = async (req, res, next) => {
    try {
        const query = findShopper(req.params.id);
        const isAdmin = req.user.role === "admin";
        if (isAdmin) query.select("+note");
        const customer = await query;
        if (!customer) return res.status(404).json({ success: false, message: "Customer not found" });
        profileComplete(customer);
        const data = publicCustomer(customer);
        if (isAdmin) data.note = customer.note || "";
        return res.json({ success: true, data, customer: data });
    } catch (error) { return next(error); }
};

const updateCustomer = async (req, res, next) => {
    try {
        const customer = await findShopper(req.params.id);
        if (!customer) return res.status(404).json({ success: false, message: "Customer not found" });
        for (const field of ["firstName", "lastName", "preferredLanguage"]) {
            if (req.body[field] !== undefined) customer[field] = req.body[field].trim();
        }
        if (req.body.email !== undefined) {
            const previousEmail = customer.email;
            customer.email = req.body.email;
            if (previousEmail !== customer.email) {
                customer.isEmailVerified = false;
                customer.passwordResetTokenHash = null;
                customer.passwordResetExpiresAt = null;
            }
        }
        if (req.body.addresses !== undefined) {
            const seen = new Set();
            const previousDefaultId = customer.addresses.find(address => address.isDefault)?._id;
            let previousDefaultExplicitlyCleared = false;
            customer.addresses = req.body.addresses.map(raw => {
                const address = addressFromBody(raw, customer);
                if (Object.hasOwn(raw, "_id")) {
                    const id = typeof raw._id === "string" ? raw._id.toLowerCase() : "";
                    if (!id || !customer.addresses.id(id) || seen.has(id)) {
                        throw Object.assign(new Error("Invalid or duplicate address ID"), { status: 400 });
                    }
                    if (id === String(previousDefaultId) && raw.isDefault === false) previousDefaultExplicitlyCleared = true;
                    seen.add(id);
                }
                return address;
            });
            if (!customer.addresses.some(address => address.isDefault)) {
                if (previousDefaultExplicitlyCleared) selectDefault(customer, null, previousDefaultId);
                else selectDefault(customer, previousDefaultId);
            }
        }
        profileComplete(customer);
        await customer.save();
        const data = publicCustomer(customer);
        return res.json({ success: true, message: "Profile updated successfully", data, customer: data });
    } catch (error) { return next(error); }
};
const addCustomerAddress = async (req, res, next) => {
    try {
        const customer = await findShopper(req.params.id);
        if (!customer) return res.status(404).json({ success: false, message: "Customer not found" });
        if (customer.addresses.length >= MAX_SAVED_ADDRESSES) {
            return next(Object.assign(new Error("Request validation failed"), {
                status: 400,
                code: "REQUEST_VALIDATION",
                validationIssues: [`You can save at most ${MAX_SAVED_ADDRESSES} addresses`],
            }));
        }
        const address = addressFromBody(req.body, customer);
        if (address.isDefault || customer.addresses.length === 0) customer.addresses.forEach((item) => { item.isDefault = false; });
        customer.addresses.push({ ...address, isDefault: address.isDefault || customer.addresses.length === 0 });
        profileComplete(customer);
        await customer.save();
        return res.status(201).json({ success: true, message: "Address added successfully", addresses: customer.addresses, data: customer.addresses, customer: publicCustomer(customer) });
    } catch (error) {
        return next(error);
    }
};
const updateCustomerAddress = async (req, res, next) => {
    try {
        const customer = await findShopper(req.params.id);
        const address = customer?.addresses.id(req.params.addressId.toLowerCase());
        if (!address) return res.status(404).json({ success: false, message: "Address not found" });
        const wasDefault = address.isDefault;
        Object.assign(address, addressFromBody({ ...address.toObject(), ...req.body }, customer));
        if (req.body.isDefault === true) selectDefault(customer, address._id);
        else if (req.body.isDefault === false && wasDefault) selectDefault(customer, null, address._id);
        profileComplete(customer);
        await customer.save();
        return res.json({ success: true, message: "Address updated successfully", addresses: customer.addresses, data: customer.addresses, customer: publicCustomer(customer) });
    } catch (error) { return next(error); }
};
const deleteCustomerAddress = async (req, res, next) => { try { const customer = await findShopper(req.params.id); if (!customer) return res.status(404).json({ success: false, message: "Customer not found" }); const address = customer.addresses.id(req.params.addressId.toLowerCase()); if (!address) return res.status(404).json({ success: false, message: "Address not found" }); const wasDefault = address.isDefault; customer.addresses.pull(address._id); if (wasDefault) selectDefault(customer); profileComplete(customer); await customer.save(); res.json({ success: true, message: "Address deleted successfully", addresses: customer.addresses, data: customer.addresses, customer: publicCustomer(customer) }); } catch (error) { next(error); } };

const updateCustomerStatus = async (req, res, next) => {
    try {
        const nextStatus = String(req.body.accountStatus || "").trim().toUpperCase();
        const actorId = String(req.user.id);
        const existing = await findShopper(req.params.id).select("accountStatus").lean();
        if (!existing) return res.status(404).json({ success: false, message: "Customer not found" });
        if (existing.accountStatus === "SUSPENDED" && nextStatus !== "SUSPENDED") {
            return res.status(409).json({
                success: false,
                code: "CUSTOMER_PERMANENTLY_SUSPENDED",
                message: "A permanently suspended account cannot be reactivated or changed. Permanently delete it if required.",
            });
        }
        // Revoke before reactivation so an incomplete cleanup from a previous
        // block cannot make a stale device session active again.
        if (nextStatus === "ACTIVE" && existing.accountStatus !== "ACTIVE") {
            await customerSessionService.revokeAllCustomerSessions(existing._id);
        }
        const customer = await mongoose.connection.transaction(async (session) => {
            const current = await findShopper(req.params.id).select("+note").session(session);
            if (!current) return null;
            if (current.accountStatus === "SUSPENDED" && nextStatus !== "SUSPENDED") {
                throw Object.assign(new Error("A permanently suspended account cannot be reactivated or changed"), {
                    status: 409, code: "CUSTOMER_PERMANENTLY_SUSPENDED",
                });
            }
            const previousStatus = current.accountStatus;
            current.accountStatus = nextStatus;
            profileComplete(current);
            await current.save({ session });
            if (previousStatus !== nextStatus) {
                await CustomerStatusAudit.create([{
                    customerId: String(current._id),
                    previousStatus,
                    newStatus: nextStatus,
                    actorId,
                    actorRole: "ADMIN",
                }], { session });
            }
            return current;
        });
        if (!customer) return res.status(404).json({ success: false, message: "Customer not found" });
        if (nextStatus !== "ACTIVE") await customerSessionService.revokeAllCustomerSessions(customer._id);
        const data = publicCustomer(customer);
        data.note = customer.note || "";
        return res.json({ success: true, message: "Customer status updated", data, customer: data });
    } catch (error) {
        return next(error);
    }
};

const permanentlyDeleteCustomer = async (req, res, next) => {
    try {
        if (req.body.confirmation !== "DELETE") {
            return res.status(400).json({
                success: false,
                code: "DELETE_CONFIRMATION_REQUIRED",
                message: "Send confirmation: DELETE to permanently delete this suspended customer account.",
            });
        }
        const existing = await findShopper(req.params.id).select("accountStatus").lean();
        if (!existing) return res.status(404).json({ success: false, message: "Customer not found" });
        if (existing.accountStatus !== "SUSPENDED") {
            return res.status(409).json({
                success: false,
                code: "CUSTOMER_MUST_BE_SUSPENDED",
                message: "Only permanently suspended customer accounts can be deleted.",
            });
        }

        const customerId = String(existing._id);
        await customerSessionService.revokeAllCustomerSessions(customerId);
        await mongoose.connection.transaction(async (session) => {
            const customer = await findShopper(req.params.id).session(session);
            if (!customer) return;
            if (customer.accountStatus !== "SUSPENDED") {
                throw Object.assign(new Error("Only permanently suspended customer accounts can be deleted"), {
                    status: 409, code: "CUSTOMER_MUST_BE_SUSPENDED",
                });
            }

            const reviewCustomerIds = customer._id instanceof mongoose.Types.ObjectId ? [customer._id] : [];
            const reviewFilter = { customerId: { $in: reviewCustomerIds } };
            const reviews = await Review.find(reviewFilter).session(session).select("_id productId").lean();
            for (const review of reviews) await queueReviewMediaForCleanup(review._id, session);
            await Review.deleteMany(reviewFilter, { session });
            for (const productId of new Set(reviews.map((review) => String(review.productId)))) {
                await Product.refreshRatingSummary(productId, session);
            }

            // The existing cleanup worker removes staged, interrupted, and
            // attached review objects from GCS with retryable durable jobs.
            await ReviewMediaAsset.updateMany({ customerId, status: { $ne: "CLEANED" } }, {
                $set: { status: "CLEANUP_PENDING", nextAttemptAt: new Date(), leaseUntil: null },
            }, { session });
            await Promise.all([
                Cart.deleteOne({ customerId }, { session }),
                Wishlist.deleteOne({ customerId }, { session }),
                CheckoutQuote.deleteMany({ customerId }, { session }),
            ]);
            const deleted = await Customer.deleteOne({ _id: customer._id, role: "CUSTOMER", accountStatus: "SUSPENDED" }, { session });
            if (deleted.deletedCount !== 1) {
                throw Object.assign(new Error("Customer changed during deletion; reload and retry"), {
                    status: 409, code: "CUSTOMER_DELETE_CONFLICT",
                });
            }
            await CustomerStatusAudit.create([{
                customerId,
                previousStatus: "SUSPENDED",
                newStatus: "DELETED",
                actorId: String(req.user.id),
                actorRole: "ADMIN",
            }], { session });
        });
        return res.status(204).end();
    } catch (error) {
        return next(error);
    }
};

const updateCustomerNote = async (req, res, next) => {
    try {
        const customer = await findShopper(req.params.id).select("+note");
        if (!customer) return res.status(404).json({ success: false, message: "Customer not found" });
        customer.note = String(req.body.note ?? "").trim();
        await customer.save();
        const data = publicCustomer(customer);
        data.note = customer.note || "";
        return res.json({ success: true, message: "Customer note updated", data, customer: data });
    } catch (error) {
        return next(error);
    }
};

module.exports = { getAllCustomers, getCustomerOrderHistory, getCurrentCustomer, getCustomerById, updateCustomer, updateCustomerStatus, permanentlyDeleteCustomer, updateCustomerNote, addCustomerAddress, updateCustomerAddress, deleteCustomerAddress };
