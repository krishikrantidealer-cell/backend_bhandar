const mongoose = require("mongoose");
const MAX_SAVED_ADDRESSES = 20;

function normalizePhoneNumber(value) {
    if (value === null || value === undefined || value === "") return null;
    const digits = String(value).trim().replace(/\D/g, "");
    if (/^91[6-9]\d{9}$/.test(digits)) return `+${digits}`;
    if (/^[6-9]\d{9}$/.test(digits)) return `+91${digits}`;
    throw new Error("phoneNumber must be a valid Indian E.164 phone number");
}

function normalizeEmail(value) {
    if (value === null || value === undefined || String(value).trim() === "") return null;
    const email = String(value).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("email must be valid");
    return email;
}

const CustomerAddressSchema = new mongoose.Schema({
    firstName: { type: String, required: true, trim: true, maxlength: 255 },
    lastName: { type: String, default: "", trim: true, maxlength: 255 },
    phoneNumber: { type: String, required: true, trim: true, set: normalizePhoneNumber },
    addressLine1: { type: String, required: true, trim: true, maxlength: 255 },
    addressLine2: { type: String, default: "", trim: true, maxlength: 255 },
    villageArea: { type: String, default: "", trim: true, maxlength: 120 },
    city: { type: String, required: true, trim: true, maxlength: 120 },
    state: { type: String, required: true, trim: true, maxlength: 120 },
    country: { type: String, default: "IN", uppercase: true, trim: true, minlength: 2, maxlength: 2 },
    pincode: { type: String, required: true, trim: true, match: /^\d{6}$/ },
    isDefault: { type: Boolean, default: false }
}, { _id: true, strict: "throw" });

const CustomerSchema = new mongoose.Schema({
    // Existing installations use stable numeric string IDs. Keeping them avoids
    // rewriting 44k customer references; new records may use ObjectIds.
    _id: { type: mongoose.Schema.Types.Mixed, required: true, default: () => new mongoose.Types.ObjectId() },
    firstName: { type: String, default: "", trim: true, maxlength: 255 },
    lastName: { type: String, default: "", trim: true, maxlength: 255 },
    phoneNumber: { type: String, default: null, set: normalizePhoneNumber },
    email: { type: String, default: null, set: normalizeEmail },
    note: { type: String, default: "", select: false },
    passwordHash: { type: String, default: null, select: false },
    passwordResetTokenHash: { type: String, default: null, select: false },
    passwordResetExpiresAt: { type: Date, default: null, select: false },
    isPhoneVerified: { type: Boolean, default: false },
    isEmailVerified: { type: Boolean, default: false },
    role: { type: String, enum: ["CUSTOMER", "ADMIN"], default: "CUSTOMER" },
    addresses: { type: [CustomerAddressSchema], default: [] },
    isProfileComplete: { type: Boolean, default: false },
    accountStatus: { type: String, enum: ["ACTIVE", "BLOCKED", "SUSPENDED"], default: "ACTIVE", index: true },
    preferredLanguage: { type: String, enum: ["en", "hi"], default: "en" },
    totalOrders: { type: Number, min: 0, default: 0, validate: Number.isSafeInteger }
}, {
    timestamps: true,
    autoIndex: false,
    versionKey: "version",
    optimisticConcurrency: true,
    strict: "throw",
    toJSON: { transform: (_doc, ret) => { delete ret.note; delete ret.passwordHash; delete ret.passwordResetTokenHash; delete ret.passwordResetExpiresAt; return ret; } }
});

CustomerSchema.index({ phoneNumber: 1 }, { unique: true, partialFilterExpression: { phoneNumber: { $type: "string" } } });
CustomerSchema.index({ email: 1 }, { unique: true, partialFilterExpression: { email: { $type: "string" } } });
CustomerSchema.index({ role: 1 }, { name: "single_admin", unique: true, partialFilterExpression: { role: "ADMIN" } });
CustomerSchema.index({ firstName: "text", lastName: "text", email: "text", phoneNumber: "text" });
CustomerSchema.index({ createdAt: -1 });
// Existing databases use autoIndex:false; add these through the explicit
// dry-run-first migration rather than changing indexes during app startup.
CustomerSchema.index({ role: 1, createdAt: -1, _id: -1 }, { name: "customer_directory_role_created" });
CustomerSchema.index({ role: 1, accountStatus: 1, createdAt: -1, _id: -1 }, { name: "customer_directory_status_created" });
CustomerSchema.index({ role: 1, isPhoneVerified: 1, createdAt: -1, _id: -1 }, { name: "customer_directory_phone_verified_created" });

// Customer IDs from the existing database are numeric strings, while new
// records can use ObjectIds. This query helper keeps both representations
// addressable without rewriting order/cart ownership references.
CustomerSchema.statics.findByAnyId = function findByAnyId(id) {
    return this.findOne({ _id: { $in: this.idValues(id) } });
};
CustomerSchema.statics.idValues = function idValues(id) {
    const values = [id];
    if (mongoose.isValidObjectId(id)) values.push(new mongoose.Types.ObjectId(String(id)));
    return values;
};

// Non-persisted aliases keep older controllers/tests readable during migration.
CustomerSchema.virtual("phone").get(function getPhone() { return this.phoneNumber; }).set(function setPhone(value) { this.phoneNumber = value; });
CustomerSchema.virtual("password").get(function getPassword() { return this.passwordHash; }).set(function setPassword(value) { this.passwordHash = value; });
CustomerSchema.virtual("status").get(function getStatus() { return this.accountStatus?.toLowerCase(); }).set(function setStatus(value) { this.accountStatus = String(value || "").toUpperCase(); });

CustomerSchema.methods.calculateProfileComplete = function calculateProfileComplete() {
    const address = (this.addresses || []).find((item) => item.isDefault) || (this.addresses || [])[0];
    return Boolean(this.firstName && this.lastName && this.phoneNumber && this.isPhoneVerified
        && address && address.addressLine1 && address.city && address.state && address.pincode && address.country);
};

CustomerSchema.pre("validate", function enforceOneDefaultAddress(next) {
    if (this.role === "ADMIN") {
        if (!this.email) this.invalidate("email", "An administrator must have an email");
        return next();
    }
    const addresses = this.addresses || [];
    if (addresses.length > MAX_SAVED_ADDRESSES) {
        this.invalidate("addresses", `You can save at most ${MAX_SAVED_ADDRESSES} addresses`);
    }
    const defaults = addresses.filter((address) => address.isDefault);
    if (defaults.length > 1) this.invalidate("addresses", "Only one address may be default");
    if (this.accountStatus === "ACTIVE" && !this.phoneNumber && !this.email) {
        this.invalidate("phoneNumber", "An active customer must have a phone number or email identity");
    }
    this.isProfileComplete = this.calculateProfileComplete();
    next();
});

module.exports = mongoose.model("Customer", CustomerSchema, "customers");
module.exports.normalizePhoneNumber = normalizePhoneNumber;
module.exports.normalizeEmail = normalizeEmail;
module.exports.MAX_SAVED_ADDRESSES = MAX_SAVED_ADDRESSES;
