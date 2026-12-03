const { once, on } = require("node:events");
const { randomUUID } = require("node:crypto");
const { WebSocket } = require("ws");
const bcrypt = require("bcryptjs");
const Customer = require("../src/models/Customer");

module.exports = async function verifyCustomers({ base, http, admin, categoryId, check }) {
    const addr = { firstName: "Asha", lastName: "Patel", phoneNumber: "+919876543214",
        addressLine1: "Fixture Road", city: "Karnal", state: "Haryana", country: "IN", pincode: "132001", isDefault: true };
    const password = "CustomersFixture!123";
    const email = "customers@verification.invalid";
    const person = await Customer.create({ firstName: addr.firstName, lastName: addr.lastName,
        phoneNumber: addr.phoneNumber, email, isPhoneVerified: true, isEmailVerified: true, addresses: [addr],
        note: "Internal customer note", passwordHash: await bcrypt.hash(password, 4),
        passwordResetTokenHash: "Fixture reset digest", passwordResetExpiresAt: new Date(Date.now() + 60000) });
    const legacy = await Customer.create({ _id: "100000000002", firstName: "Imported", accountStatus: "SUSPENDED" });
    const login = await http("POST", "/api/auth/customer-login", { email, password });
    check(login.status, 200);
    check(login.body.customer.note, undefined);
    const customer = login.body.token;
    const profile = `/api/customers/${person._id}`;
    check((await http("GET", "/api/customers")).status, 401);
    check((await http("GET", "/api/customers", undefined, customer)).status, 403);
    check((await http("GET", `/api/customers/${legacy._id}`, undefined, customer)).status, 403);
    const page = await http("GET", "/api/customers?page=1&limit=1", undefined, admin);
    check(page.headers.get("cache-control"), "private, no-store");
    check(page.body.total, 2);
    check(page.body.data.length, 1);
    check((await http("GET", "/api/customers?page=2&limit=1", undefined, admin)).body.data.length, 1);
    check((await http("GET", "/api/customers?page=3&limit=1", undefined, admin)).body.data, []);
    check((await http("GET", "/api/customers?limit=101", undefined, admin)).status, 400);
    for (const search of ["Asha Patel", "+91 (98765) 43214", email, String(person._id)]) {
        const result = await http("GET", `/api/customers?search=${encodeURIComponent(search)}`, undefined, admin);
        check(result.body.data.map(row => row._id), [String(person._id)]);
        check(result.body.data[0].note, undefined);
    }
    check((await http("GET", "/api/customers?search=.*", undefined, admin)).body.total, 0);
    check((await http("GET", `/api/customers?search=${legacy._id}`, undefined, admin)).body.data[0].accountStatus, "SUSPENDED");
    const detail = await http("GET", profile, undefined, admin);
    check(detail.body.data.note, "Internal customer note");
    check(detail.body.data.addresses.length, 1);
    for (const field of ["passwordHash", "passwordResetTokenHash", "passwordResetExpiresAt"]) check(detail.body.data[field], undefined);
    check((await http("GET", profile, undefined, customer)).body.data.note, undefined);
    check((await http("GET", "/api/customers/me", undefined, customer)).body.data.note, undefined);
    check((await http("GET", "/api/customers/me", undefined, admin)).status, 404);
    check((await http("PUT", profile, { note: "Forbidden" }, customer)).status, 400);
    check((await http("PUT", profile, { accountStatus: "BLOCKED" }, customer)).status, 400);

    const socket = new WebSocket(base.replace("http:", "ws:") + "/api/auth/admin/session/ws",
        ["kb-admin.v1", `bearer.${admin}`], { handshakeTimeout: 5000 });
    socket.on("error", () => {});
    try {
        const [ready] = await once(socket, "message", { signal: AbortSignal.timeout(5000) });
        check(JSON.parse(ready).type, "session.ready");
        const changed = (async () => {
            for await (const [body] of on(socket, "message", { signal: AbortSignal.timeout(10000) })) {
                const message = JSON.parse(body);
                if (message.type === "customers.changed") return message;
            }
        })();
        const second = await http("POST", profile + "/addresses", { ...addr, addressLine1: "Second address", isDefault: false }, customer);
        check(second.status, 201);
        check(await changed, { type: "customers.changed" });
        const [first, other] = second.body.addresses;
        const update = await http("PATCH", profile + "/addresses/" + first._id.toUpperCase(), { isDefault: false }, customer);
        check(update.status, 200);
        check(update.body.addresses.filter(row => row.isDefault).map(row => row._id), [other._id]);
        const { isDefault: firstDefault, ...firstWithoutDefault } = first;
        const { isDefault: otherDefault, ...otherWithoutDefault } = other;
        const replaced = await http("PUT", profile, { addresses: [firstWithoutDefault, otherWithoutDefault] }, customer);
        check(replaced.status, 200);
        check(replaced.body.data.addresses.filter(row => row.isDefault).map(row => row._id), [other._id]);
        for (const value of [null, "", false]) {
            check((await http("PUT", profile, { addresses: [{ ...firstWithoutDefault, _id: value }] }, customer)).status, 400);
        }
        const duplicate = { ...addr, _id: first._id };
        check((await http("PUT", profile, { addresses: [duplicate, duplicate] }, customer)).status, 400);
        check((await http("PUT", profile, { addresses: [{ ...duplicate, _id: "aaaaaaaaaaaaaaaaaaaaaaaa" }] }, customer)).status, 400);
        check((await http("PUT", profile, { addresses: [{ ...duplicate, city: 3 }] }, customer)).status, 400);
        const emailUpdate = await http("PUT", profile, { email: "new-customer@verification.invalid" }, customer);
        check(emailUpdate.status, 200);
        check(emailUpdate.body.data.isEmailVerified, false);
        const authState = await Customer.findById(person._id).select("+passwordResetTokenHash +passwordResetExpiresAt").lean();
        check(authState.passwordResetTokenHash, null);
        check(authState.passwordResetExpiresAt, null);
        const removed = await http("DELETE", profile + "/addresses/" + other._id, undefined, customer);
        check(removed.body.addresses.filter(row => row.isDefault).map(row => row._id), [first._id]);
    } finally {
        socket.terminate();
    }

    const item = await http("POST", "/api/products", { title: "Customer order fixture", categoryId, status: "ACTIVE",
        variants: [{ label: "1 g", isDefault: true, packSize: 1, packSizeUnit: "g", productWeight: 1,
            displayRate: 50, printedMrp: 70, pricePerBaseUnit: 50 }] }, admin);
    check(item.status, 201);
    const product = item.body.product;
    const variantId = product.variants[0]._id;
    check((await http("POST", `/api/products/admin/${product._id}/variants/${variantId}/stock-adjustments`, {
        adjustmentId: randomUUID(), delta: 2, reason: "Customer order fixture",
    }, admin)).status, 201);
    const purchased = await http("POST", "/api/orders", { paymentType: "COD", shippingAddress: addr,
        items: [{ productId: product._id, variantId, quantity: 1 }] }, customer, { "Idempotency-Key": randomUUID() });
    check(purchased.status, 201);
    const history = await http("GET", profile + "/orders?limit=1", undefined, admin);
    check(history.status, 200);
    check(history.headers.get("cache-control"), "private, no-store");
    check(history.body.data.map(order => order._id), [purchased.body.order._id]);
    check(Object.keys(history.body.data[0]).sort(), ["_id", "createdAt", "financialSummary", "orderNumber", "overallStatus", "payment", "placedAt"]);
    check(history.body.data[0].placedAt, purchased.body.order.placedAt);
    check((await http("GET", profile + "/orders?page=2&limit=1", undefined, admin)).body.data, []);
    check((await http("GET", `/api/customers/${legacy._id}/orders`, undefined, admin)).body.total, 0);
    check((await http("GET", profile + "/orders", undefined, customer)).status, 403);
    check((await http("GET", `/api/orders/${purchased.body.order._id}`, undefined, admin)).status, 200);
};
