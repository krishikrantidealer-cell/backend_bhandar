const test = require("node:test");
const assert = require("node:assert/strict");
const Customer = require("../src/models/Customer");
const { generatePhoneOtp, isPhoneOtpValid } = require("../src/controllers/authController");

test("customer normalizes phone/email and hides authentication secrets", async () => {
    const customer = new Customer({
        _id: "customer-model-test",
        firstName: "Ramesh",
        lastName: "Kumar",
        phoneNumber: "9876543210",
        email: "USER@EXAMPLE.COM",
        passwordHash: "hash",
        passwordResetTokenHash: "reset-hash",
        passwordResetExpiresAt: new Date(),
    });
    await customer.validate();
    assert.equal(customer.phoneNumber, "+919876543210");
    assert.equal(customer.email, "user@example.com");
    const output = customer.toJSON();
    assert.equal(output.passwordHash, undefined);
    assert.equal(output.passwordResetTokenHash, undefined);
    assert.equal(output.passwordResetExpiresAt, undefined);
});

test("active customers require an authentication identity", async () => {
    await assert.rejects(() => new Customer({ _id: "customer-no-identity" }).validate(), /identity/);
});

test("customer permits only one default address", async () => {
    const address = { firstName: "Ramesh", phoneNumber: "+919876543210", addressLine1: "Main Road", city: "Karnal", state: "Haryana", country: "IN", pincode: "132001", isDefault: true };
    await assert.rejects(() => new Customer({ _id: "customer-two-defaults", phoneNumber: "+919876543210", addresses: [address, address] }).validate(), /Only one address/);
});

test("customer rejects more than MAX_SAVED_ADDRESSES saved addresses", async () => {
    const addresses = Array.from({ length: Customer.MAX_SAVED_ADDRESSES + 1 }, (_item, index) => ({
        firstName: "Ramesh",
        phoneNumber: "+919876543210",
        addressLine1: `Plot ${index + 1}`,
        city: "Karnal",
        state: "Haryana",
        country: "IN",
        pincode: "132001",
        isDefault: index === 0,
    }));
    await assert.rejects(() => new Customer({ _id: "customer-too-many-addresses", phoneNumber: "+919876543210", addresses }).validate(), /at most 20 addresses/);
});

test("phone OTP is derived without persisting the OTP value", () => {
    const original = process.env.JWT_SECRET;
    process.env.JWT_SECRET = "unit-test-secret-with-at-least-32-characters";
    try {
        const timestamp = 1800000000000;
        const phone = "9876543210";
        const otp = generatePhoneOtp(phone, timestamp);
        assert.match(otp, /^\d{6}$/);
        assert.equal(isPhoneOtpValid(phone, otp, timestamp), true);
        assert.equal(isPhoneOtpValid("9876543211", otp, timestamp), false);
        assert.equal(isPhoneOtpValid(phone, otp, timestamp + 10 * 60 * 1000), false);
    } finally {
        if (original === undefined) delete process.env.JWT_SECRET;
        else process.env.JWT_SECRET = original;
    }
});
