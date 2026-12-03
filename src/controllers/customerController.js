const Customer = require("../models/Customer");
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
            deletedCount,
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
            Customer.countDocuments({ ...baseFilter, accountStatus: "DELETED" }),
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
                deletedCount,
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
        const customer = await findShopper(req.params.id).select("+note");
        if (!customer) return res.status(404).json({ success: false, message: "Customer not found" });
        customer.accountStatus = String(req.body.accountStatus || "").trim().toUpperCase();
        profileComplete(customer);
        await customer.save();
        const data = publicCustomer(customer);
        data.note = customer.note || "";
        return res.json({ success: true, message: "Customer status updated", data, customer: data });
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

module.exports = { getAllCustomers, getCustomerOrderHistory, getCurrentCustomer, getCustomerById, updateCustomer, updateCustomerStatus, updateCustomerNote, addCustomerAddress, updateCustomerAddress, deleteCustomerAddress };
