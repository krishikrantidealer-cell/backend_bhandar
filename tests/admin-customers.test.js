const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Customer = require("../src/models/Customer");
const CustomerStatusAudit = require("../src/models/CustomerStatusAudit");
const customerSessionService = require("../src/services/customerSessionService");
const Order = require("../src/models/Order");
const routes = require("../src/routes/customers");
const {
    getAllCustomers,
    getCustomerOrderHistory,
    updateCustomerStatus,
    updateCustomerNote
} = require("../src/controllers/customerController");

function mockRes() {
    return {
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        }
    };
}

test("admin customer routes enforce authMiddleware and adminMiddleware", () => {
    const findRoute = (path, method) => routes.stack.find(
        (layer) => layer.route?.path === path && layer.route.methods[method]
    );
    const listRoute = findRoute("/", "get");
    assert.ok(listRoute);
    assert.deepEqual(
        listRoute.route.stack.slice(0, 2).map((layer) => layer.name),
        ["authMiddleware", "adminMiddleware"]
    );

    for (const path of ["/:id/status", "/:id/note"]) {
        const route = findRoute(path, "patch");
        assert.ok(route, `Expected PATCH ${path}`);
        const names = route.route.stack.map((layer) => layer.name);
        assert.equal(names[0], "authMiddleware");
        assert.equal(names[1], "adminMiddleware");
        assert.ok(names.includes("rateLimiter") || names.includes("adminWriteRateLimiter") || names.length >= 4);
    }
    const deleteRoute = findRoute("/:id", "delete");
    assert.ok(deleteRoute);
    assert.deepEqual(deleteRoute.route.stack.slice(0, 2).map((layer) => layer.name), ["authMiddleware", "adminMiddleware"]);
});

test("getAllCustomers filters by accountStatus and isPhoneVerified and returns summary + defaultAddress", async () => {
    const origFind = Customer.find;
    const origCount = Customer.countDocuments;
    const recordedQueries = [];
    const sampleRows = [
        {
            _id: "101",
            firstName: "Asha",
            lastName: "Patel",
            phoneNumber: "+919876543210",
            email: "asha@example.com",
            accountStatus: "ACTIVE",
            totalOrders: 4,
            isPhoneVerified: true,
            isEmailVerified: false,
            isProfileComplete: true,
            preferredLanguage: "hi",
            addresses: [
                { city: "Indore", state: "Madhya Pradesh", pincode: "452001", villageArea: "Vijay Nagar", isDefault: true },
                { city: "Bhopal", state: "Madhya Pradesh", pincode: "462001", villageArea: "", isDefault: false }
            ],
            createdAt: new Date("2026-11-01T10:00:00Z")
        }
    ];

    Customer.find = (filter) => {
        recordedQueries.push(filter);
        return {
            select() { return this; },
            sort() { return this; },
            skip() { return this; },
            limit() { return this; },
            async lean() { return sampleRows; }
        };
    };
    Customer.countDocuments = async (filter) => {
        if (filter.accountStatus === "ACTIVE") return 8;
        if (filter.accountStatus === "BLOCKED") return 1;
        if (filter.accountStatus === "SUSPENDED") return 1;
        if (filter.isPhoneVerified === true) return 7;
        return 10;
    };

    try {
        const req = { query: { page: 1, limit: 25, accountStatus: "active", isPhoneVerified: "true" } };
        const res = mockRes();
        await getAllCustomers(req, res, (err) => { throw err; });

        assert.equal(recordedQueries[0].accountStatus, "ACTIVE");
        assert.equal(recordedQueries[0].isPhoneVerified, true);
        assert.equal(res.body.summary.totalCustomers, 10);
        assert.equal(res.body.summary.activeCount, 8);
        assert.equal(res.body.summary.blockedCount, 1);
        assert.equal(res.body.summary.verifiedPhoneCount, 7);
        assert.equal(res.body.data[0].addressCount, 2);
        assert.equal(res.body.data[0].addresses, undefined);
        assert.deepEqual(res.body.data[0].defaultAddress, {
            city: "Indore",
            state: "Madhya Pradesh",
            pincode: "452001",
            villageArea: "Vijay Nagar"
        });
    } finally {
        Customer.find = origFind;
        Customer.countDocuments = origCount;
    }
});

test("updateCustomerStatus and updateCustomerNote update persisted customer fields and record status audit", async () => {
    const origFindByAnyId = Customer.findByAnyId;
    const origAuditCreate = CustomerStatusAudit.create;
    const origTransaction = mongoose.connection.transaction;
    const origRevokeAll = customerSessionService.revokeAllCustomerSessions;
    const audits = [];
    let saved = false;
    const fakeDoc = {
        _id: "101",
        role: "CUSTOMER",
        firstName: "Asha",
        lastName: "Patel",
        phoneNumber: "+919876543210",
        accountStatus: "ACTIVE",
        note: "",
        addresses: [],
        calculateProfileComplete() { return false; },
        async save() { saved = true; },
        toJSON() {
            return {
                _id: this._id,
                firstName: this.firstName,
                lastName: this.lastName,
                accountStatus: this.accountStatus
            };
        }
    };

    Customer.findByAnyId = () => ({
        where() { return this; },
        select() { return this; },
        lean() { return Promise.resolve({ _id: this._id, accountStatus: fakeDoc.accountStatus }); },
        session() { return Promise.resolve(fakeDoc); },
        then(resolve, reject) { return Promise.resolve(fakeDoc).then(resolve, reject); }
    });
    mongoose.connection.transaction = async (work) => work({ session: true });
    customerSessionService.revokeAllCustomerSessions = async () => {};
    CustomerStatusAudit.create = async (entries, options) => {
        assert.deepEqual(options, { session: { session: true } });
        audits.push(entries[0]);
        return entries;
    };

    try {
        const resStatus = mockRes();
        await updateCustomerStatus(
            { params: { id: "101" }, user: { id: "admin-1" }, body: { accountStatus: "BLOCKED" } },
            resStatus,
            (err) => { throw err; }
        );
        assert.equal(saved, true);
        assert.equal(fakeDoc.accountStatus, "BLOCKED");
        assert.equal(resStatus.body.data.accountStatus, "BLOCKED");
        assert.equal(audits.length, 1);
        assert.deepEqual(audits[0], {
            customerId: "101",
            previousStatus: "ACTIVE",
            newStatus: "BLOCKED",
            actorId: "admin-1",
            actorRole: "ADMIN"
        });

        const resSuspend = mockRes();
        await updateCustomerStatus(
            { params: { id: "101" }, user: { id: "admin-1" }, body: { accountStatus: "SUSPENDED" } },
            resSuspend,
            (err) => { throw err; }
        );
        assert.equal(fakeDoc.accountStatus, "SUSPENDED");
        assert.equal(audits[1].previousStatus, "BLOCKED");
        assert.equal(audits[1].newStatus, "SUSPENDED");

        const resRestore = mockRes();
        await updateCustomerStatus(
            { params: { id: "101" }, user: { id: "admin-1" }, body: { accountStatus: "ACTIVE" } },
            resRestore,
            (err) => { throw err; }
        );
        assert.equal(resRestore.statusCode, 409);
        assert.equal(resRestore.body.code, "CUSTOMER_PERMANENTLY_SUSPENDED");
        assert.equal(audits.length, 2);

        const resNote = mockRes();
        await updateCustomerNote(
            { params: { id: "101" }, body: { note: "  VIP customer  " } },
            resNote,
            (err) => { throw err; }
        );
        assert.equal(fakeDoc.note, "VIP customer");
        assert.equal(resNote.body.data.note, "VIP customer");
    } finally {
        Customer.findByAnyId = origFindByAnyId;
        CustomerStatusAudit.create = origAuditCreate;
        mongoose.connection.transaction = origTransaction;
        customerSessionService.revokeAllCustomerSessions = origRevokeAll;
    }
});

test("admin status and note validators reject invalid payloads", () => {
    const findRoute = (path, method) => routes.stack.find(
        (layer) => layer.route?.path === path && layer.route.methods[method]
    );
    const statusRoute = findRoute("/:id/status", "patch");
    const noteRoute = findRoute("/:id/note", "patch");
    const deleteRoute = findRoute("/:id", "delete");
    const statusValidator = statusRoute.route.stack[statusRoute.route.stack.length - 2];
    const noteValidator = noteRoute.route.stack[noteRoute.route.stack.length - 2];

    let statusErr = null;
    statusValidator.handle({ body: { accountStatus: "DELETED" }, query: {}, params: {} }, {}, (err) => { statusErr = err; });
    assert.equal(statusErr?.status, 400);

    let noteErr = null;
    noteValidator.handle({ body: { note: "x".repeat(2001) }, query: {}, params: {} }, {}, (err) => { noteErr = err; });
    assert.equal(noteErr?.status, 400);

    let deleteErr = null;
    deleteRoute.route.stack[deleteRoute.route.stack.length - 2].handle(
        { body: { confirmation: "delete" }, query: {}, params: {} },
        {},
        (err) => { deleteErr = err; }
    );
    assert.equal(deleteErr?.status, 400);
});

test("getCustomerOrderHistory selects paymentType and placedAt", async () => {
    const origFindByAnyId = Customer.findByAnyId;
    const origOrderFind = Order.find;
    const origOrderCount = Order.countDocuments;
    let selectedFields = "";

    Customer.findByAnyId = () => ({
        where() { return this; },
        select() { return this; },
        async lean() { return { _id: "101" }; }
    });
    Order.countDocuments = async () => 1;
    Order.find = () => ({
        select(fields) { selectedFields = fields; return this; },
        sort() { return this; },
        skip() { return this; },
        limit() { return this; },
        async lean() {
            return [{ _id: "o1", orderNumber: "ORD-1", overallStatus: "CONFIRMED" }];
        }
    });

    try {
        const res = mockRes();
        await getCustomerOrderHistory({ params: { id: "101" }, query: { page: 1, limit: 20 } }, res, (err) => { throw err; });
        assert.ok(selectedFields.includes("payment.paymentType"));
        assert.ok(selectedFields.includes("placedAt"));
        assert.equal(res.body.data.length, 1);
    } finally {
        Customer.findByAnyId = origFindByAnyId;
        Order.find = origOrderFind;
        Order.countDocuments = origOrderCount;
    }
});
