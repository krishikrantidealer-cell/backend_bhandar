const { randomUUID, createHmac } = require("node:crypto");
const { once, on } = require("node:events");
const { WebSocket } = require("ws");
const { orderDateKey } = require("../src/models/Counter");

module.exports = async function verifyOperations({ base, http, check, admin, token, addr, makeProduct, models }) {
    const { Product, Order } = models;
    const originalFetch = global.fetch;
    const priorKeyId = process.env.RAZORPAY_KEY_ID;
    process.env.RAZORPAY_KEY_ID = "rzp_test_operations_only";
    const providerOrders = new Map(), payments = new Map(), refunds = new Map();
    let refundPosts = 0;
    let paymentReads = 0;
    let client;
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    global.fetch = async (url, options = {}) => {
        if (!String(url).startsWith("https://api.razorpay.com/")) return originalFetch(url, options);
        const parsed = new URL(url), parts = parsed.pathname.split("/").filter(Boolean), method = options.method || "GET";
        if (parts[1] === "orders") {
            if (method === "GET") return json({ entity: "collection", items: [...providerOrders.values()].filter(order => order.receipt === parsed.searchParams.get("receipt")) });
            const input = JSON.parse(options.body);
            const order = { ...input, id: `order_operations${providerOrders.size + 1}`, entity: "order", status: "created" };
            providerOrders.set(order.id, order);
            return json(order);
        }
        const payment = payments.get(parts[2]);
        if (!payment) throw new Error("Unknown mocked payment");
        if (parts.length === 3) {
            paymentReads += 1;
            return json(payment);
        }
        if (parts[3] === "refund") {
            refundPosts += 1;
            const input = JSON.parse(options.body);
            const previous = [...refunds.values()].find(refund => refund.receipt === input.receipt);
            if (previous) return json(previous);
            const refund = { id: `rfnd_operations${refunds.size + 1}`, entity: "refund", payment_id: payment.id, amount: input.amount,
                currency: "INR", receipt: input.receipt, status: "processed" };
            refunds.set(refund.id, refund);
            return json(refund);
        }
        if (parts[3] === "refunds" && parts[4]) return json(refunds.get(parts[4]));
        if (parts[3] === "refunds") return json({ entity: "collection", items: [...refunds.values()].filter(refund => refund.payment_id === payment.id) });
        throw new Error("Unexpected mocked provider request");
    };
    try {
        const product = await Product.create(makeProduct("POPS001", { variants: [{ sku: "POPS001-V01", label: "Operations pack", isDefault: true,
            packSize: 1, packSizeUnit: "kg", productWeight: 1, dimensions: { length: 10, width: 10, height: 10 }, displayRate: 100,
            printedMrp: 120, pricePerBaseUnit: 100, gstPercentage: 5, stock: 10 }] }));
        const line = { productId: String(product._id), variantId: String(product.variants[0]._id), quantity: 1 };
        const stock = async () => (await Product.findById(product._id)).variants[0].stock;
        const cod = async () => {
            const result = await http("POST", "/api/orders", { paymentType: "COD", shippingAddress: addr, items: [line] }, token, { "Idempotency-Key": randomUUID() });
            check(result.status, 201);
            return Order.findById(result.body.order._id);
        };
        const openCase = async (order, caseType, reasonCode, itemOrderIds, extra = {}) => {
            const response = await http("POST", `/api/orders/${order._id}/cases`, {
                caseType, reasonCode, supportChannel: "PHONE", itemOrderIds, ...extra,
            }, admin);
            check(response.status, 201);
            return response.body.data.caseId;
        };
        const transitionCase = (order, caseId, nextStatus, extra = {}) =>
            http("POST", `/api/orders/${order._id}/cases/${caseId}/transition`, { nextStatus, ...extra }, admin);

        const cancelled = await cod();
        check(await stock(), 9);
        const cancelledId = cancelled.items[0].itemOrderId;
        check((await http("POST", `/api/orders/${cancelled._id}/refunds`, { itemOrderIds: [cancelledId] }, admin)).status, 410);
        check((await http("POST", `/api/orders/${cancelled._id}/cancel`, { itemOrderIds: [cancelledId] }, admin)).status, 410);
        const cancellationCaseId = await openCase(cancelled, "CANCELLATION", "CUSTOMER_REQUEST", [cancelledId]);
        check((await transitionCase(cancelled, cancellationCaseId, "CANCEL_APPROVED")).status, 200);
        check(await stock(), 10, "Admin cancellation restores reserved stock once");
        let saved = await Order.findById(cancelled._id);
        check(saved.items[0].itemStatus, "CANCELLED");
        check(saved.items[0].cancellation.cancelledBy, "ADMIN");
        check(saved.overallStatus, "CANCELLED");
        check((await http("POST", `/api/orders/${cancelled._id}/cancel`, { itemOrderIds: [cancelledId] }, admin)).status, 410);

        if (base) {
            await Order.collection.updateOne({ _id: cancelled._id }, { $unset: { checkoutNote: "" } });
            check((await http("PATCH", `/api/orders/${cancelled._id}/notes`, { notes: "Private support note" }, admin)).status, 200);
            check((await Order.findById(cancelled._id)).checkoutNote, "");
            const checkout = { paymentType: "COD", shippingAddress: addr, items: [line] };
            const headers = { "Idempotency-Key": cancelled.idempotencyKey };
            const replay = await http("POST", "/api/orders", checkout, token, headers);
            check(replay.status, 201);
            check(replay.body.operation.replayed, true);
            check(replay.body.order.notes, undefined);
            check(replay.body.data.checkoutNote, undefined);
            check(replay.body.order.statusHistory.some(entry => entry.adminId), false);
            check(await stock(), 10);
            check((await http("POST", "/api/orders", { ...checkout, note: "Changed request" }, token, headers)).status, 409);
        }

        const returned = await cod();
        const returnedId = returned.items[0].itemOrderId;
        check((await http("POST", `/api/orders/${returned._id}/returns`, { action: "REQUEST", itemOrderIds: [returnedId] }, admin)).status, 410);
        const prematureReturn = await http("POST", `/api/orders/${returned._id}/cases`, {
            caseType: "RETURN", reasonCode: "DAMAGED_DEFECTIVE", supportChannel: "PHONE",
            customerReportedReceiptAt: new Date().toISOString(), itemOrderIds: [returnedId],
        }, admin);
        check(prematureReturn.status, 409, "Undelivered items cannot enter return workflow");
        check((await http("POST", `/api/orders/${returned._id}/fulfillments`, { action: "DISPATCH", itemOrderIds: [returnedId], shipment: { carrier: "Shiprocket", trackingNumber: "TRACK-OPS" } }, admin)).status, 200);
        check((await http("POST", `/api/orders/${returned._id}/cancel`, { itemOrderIds: [returnedId] }, admin)).status, 410);
        check((await http("POST", `/api/orders/${returned._id}/fulfillments`, { action: "DELIVER", itemOrderIds: [returnedId] }, admin)).status, 200);
        saved = await Order.findById(returned._id);
        check(saved.items[0].itemStatus, "DELIVERED");
        check(saved.fulfillments[0].status, "DELIVERED");
        const returnCaseId = await openCase(returned, "RETURN", "DAMAGED_DEFECTIVE", [returnedId], {
            customerReportedReceiptAt: new Date().toISOString(),
            returnCondition: { unused: true, undamaged: true, originalPackaging: true, invoiceIncluded: true },
        });
        check((await transitionCase(returned, returnCaseId, "RETURN_APPROVED")).status, 200);
        check((await transitionCase(returned, returnCaseId, "MANIFEST_ISSUED", { manifestReference: "MAN-OPS-1", hubLocation: "Indore Company Hub" })).status, 200);
        check((await transitionCase(returned, returnCaseId, "PARCEL_RECEIVED")).status, 200);
        check((await transitionCase(returned, returnCaseId, "INSPECTION_APPROVED")).status, 200);
        check(await stock(), 10, "Receiving a return restores stock exactly once");
        saved = await Order.findById(returned._id);
        check(saved.items[0].itemStatus, "RETURNED");
        check(saved.items[0].return.stockRestored, true);
        check((await http("POST", `/api/orders/${returned._id}/returns`, { action: "RECEIVE", itemOrderIds: [returnedId] }, admin)).status, 410);
        check((await http("POST", `/api/orders/${returned._id}/manual-refunds`, { caseId: returnCaseId, reasonCode: "DAMAGED_DEFECTIVE" }, admin,
            { "Idempotency-Key": randomUUID() })).status, 409, "COD has no collected funds to refund");

        const initialization = await http("POST", "/api/orders/razorpay", { paymentType: "PREPAID", shippingAddress: addr, items: [line] }, token, { "Idempotency-Key": randomUUID() });
        check(initialization.status, 200);
        const online = await Order.findOne({ "payment.providerOrderId": initialization.body.razorpayOrderId });
        check(/^ORD-\d{8}-\d{6}$/.test(online.orderNumber), true);
        check(online.items[0].itemOrderId, `${online.orderNumber}-001`);
        check((await http("POST", `/api/orders/${online._id}/fulfillments`, {
            action: "CONFIRM", itemOrderIds: [online.items[0].itemOrderId],
        }, admin)).status, 409);
        const payment = { entity: "payment", id: `pay_operations${payments.size + 1}`, order_id: initialization.body.razorpayOrderId,
            amount: initialization.body.amount, currency: "INR", status: "captured", captured: true, amount_refunded: 0 };
        payments.set(payment.id, payment);
        const signature = createHmac("sha256", process.env.RAZORPAY_KEY_SECRET).update(`${payment.order_id}|${payment.id}`).digest("hex");
        check((await http("POST", "/api/orders", { razorpayOrderId: payment.order_id, razorpayPaymentId: payment.id, razorpaySignature: signature }, token)).status, 201);
        let captured = await Order.findById(online._id);
        const capturedId = captured.items[0].itemOrderId;
        check(captured.payment.status, "captured");
        if (base) {
            check((await http("PATCH", `/api/orders/${captured._id}/notes`, { notes: "Private payment note" }, admin)).status, 200);
            const replay = await http("POST", "/api/orders", { razorpayOrderId: payment.order_id,
                razorpayPaymentId: payment.id, razorpaySignature: signature }, token);
            check(replay.status, 201);
            check(replay.body.order.notes, undefined);
            check(replay.body.order.statusHistory.some(entry => entry.adminId), false);
        }
        const capturedCancelCase = await openCase(captured, "CANCELLATION", "CUSTOMER_REQUEST", [capturedId]);
        check((await transitionCase(captured, capturedCancelCase, "CANCEL_APPROVED")).status, 200);
        captured = await Order.findById(online._id);
        check(captured.overallStatus, "CANCELLED");
        check(captured.payment.status, "captured", "Cancellation never fabricates a refund");
        const refundKey = randomUUID();
        const refund = await http("POST", `/api/orders/${captured._id}/manual-refunds`, {
            caseId: capturedCancelCase, itemOrderIds: [capturedId], reasonCode: "CUSTOMER_REQUEST",
        }, admin, { "Idempotency-Key": refundKey });
        check(refund.status, 201);
        check(refundPosts, 0, "Manual refund policy never calls Razorpay refund APIs");
        check(refund.body.data.status, "APPROVED");
        const transfer = await http("PATCH", `/api/orders/${captured._id}/manual-refunds/${refund.body.data.refundLedgerId}`, {
            status: "BANK_TRANSFER_COMPLETED",
            bankTransferReference: "UTR-PART6-001",
        }, admin);
        check(transfer.status, 200);
        captured = await Order.findById(online._id);
        check(refundPosts, 0);
        check(captured.payment.status, "refunded");
        check(captured.financialSummary.refundedTotal, 100);
        check(captured.items[0].itemStatus, "REFUNDED");
        check(captured.overallStatus, "REFUNDED");
        check(await stock(), 10, "Refund does not restore already-restored cancellation stock a second time");
        const readsBeforeReplay = paymentReads;
        check((await http("POST", `/api/orders/${captured._id}/manual-refunds`, {
            caseId: capturedCancelCase, itemOrderIds: [capturedId], reasonCode: "CUSTOMER_REQUEST",
        }, admin, { "Idempotency-Key": refundKey })).status, 200);
        check(refundPosts, 0, "Repeated refund request reuses its completed durable ledger entry");
        check(paymentReads, readsBeforeReplay, "Completed refund replay does not call the provider");
        let changed;
        if (base) {
            client = new WebSocket(base.replace("http:", "ws:") + "/api/auth/admin/session/ws",
                ["kb-admin.v1", `bearer.${admin}`], { handshakeTimeout: 5000 });
            client.on("error", () => {});
            const [ready] = await once(client, "message", { signal: AbortSignal.timeout(5000) });
            check(JSON.parse(ready).type, "session.ready");
            changed = (async () => {
                for await (const [body] of on(client, "message", { signal: AbortSignal.timeout(10000) })) {
                    const event = JSON.parse(body);
                    if (event.type === "orders.changed") return event;
                }
            })();
        }
        check((await http("PATCH", `/api/orders/${captured._id}/notes`, { notes: "Resolved by support" }, admin)).status, 200);
        if (changed) check(await changed, { type: "orders.changed" });
        check((await Order.findById(captured._id)).notes, "Resolved by support");
        const detail = await http("GET", `/api/orders/${captured._id}`, undefined, admin);
        check(detail.body.data.notes, "Resolved by support");
        check(Boolean(detail.body.data.statusHistory.at(-1).adminId), true);
        const customerDetail = await http("GET", `/api/orders/${captured._id}`, undefined, token);
        check(customerDetail.body.data.notes, undefined);
        check(customerDetail.body.data.statusHistory.some(entry => entry.adminId), false);
        const filter = `search=${captured.orderNumber}&overallStatus=REFUNDED&paymentStatus=refunded`;
        const key = orderDateKey(new Date(captured.createdAt));
        const createdDay = `${key.slice(0, 4)}-${key.slice(4, 6)}-${key.slice(6)}`;
        const orderPage = await http("GET", `/api/orders?${filter}&from=${createdDay}&to=${createdDay}&limit=1&page=1`, undefined, admin);
        check(orderPage.status, 200);
        check(orderPage.headers.get("cache-control"), "private, no-store");
        check(orderPage.body.total, 1);
        check(orderPage.body.data[0].orderNumber, captured.orderNumber);
        check((await http("GET", `/api/orders?${filter}&limit=1&page=2`, undefined, admin)).body.data, []);
        for (const invalid of ["page=0", "limit=501", "from=2026-02-30", "from=2026-11-27&to=2026-11-26", "overallStatus=bogus"]) {
            check((await http("GET", `/api/orders?${invalid}`, undefined, admin)).status, 400);
        }
        check((await http("GET", "/api/orders", undefined, token)).status, 403);
        const rejected = await cod();
        const rejectedIds = [rejected.items[0].itemOrderId];
        const operations = `/api/orders/${rejected._id}`;
        await Order.updateOne({ _id: rejected._id }, {
            $set: { overallStatus: "PENDING", "items.0.itemStatus": "PENDING", fulfillments: [] }
        });
        check((await http("POST", `${operations}/fulfillments`, { action: "CONFIRM", itemOrderIds: rejectedIds }, admin)).status, 200);
        const confirmed = await Order.findById(rejected._id);
        check(confirmed.items[0].itemStatus, "CONFIRMED");
        check(confirmed.fulfillments[0].status, "CONFIRMED");
        check((await http("POST", `${operations}/fulfillments`, { action: "DISPATCH", itemOrderIds: rejectedIds, shipment: { carrier: "Test", trackingNumber: "REJECT-OPS" } }, admin)).status, 200);
        check((await http("POST", `${operations}/fulfillments`, { action: "DELIVER", itemOrderIds: rejectedIds }, admin)).status, 200);
        const rejectedCaseId = await openCase(rejected, "RETURN", "DAMAGED_DEFECTIVE", rejectedIds, {
            customerReportedReceiptAt: new Date().toISOString(),
            returnCondition: { unused: true, undamaged: true, originalPackaging: true, invoiceIncluded: true },
        });
        check((await transitionCase(rejected, rejectedCaseId, "RETURN_APPROVED")).status, 200);
        check((await transitionCase(rejected, rejectedCaseId, "RETURN_REJECTED")).status, 200);
        check((await Order.findById(rejected._id)).items[0].return.status, "REJECTED");
        check(await stock(), 9, "Rejecting a return keeps stock unchanged");
        if (base) {
            await Order.collection.updateOne({ _id: captured._id }, { $set: { createdAt: new Date("2026-11-29T18:30:00Z") } });
            const listByName = await http("GET", "/api/orders?search=Ramesh%20Kumar&from=2026-11-30&to=2026-11-30&overallStatus=REFUNDED", undefined, admin);
            check(listByName.body.data.map(order => order.orderNumber), [captured.orderNumber]);
            check((await http("GET", `/api/orders?search=${captured.orderNumber}&from=2026-11-29&to=2026-11-29`, undefined, admin)).body.total, 0);
            const otherProduct = await Product.create(makeProduct("POPS002", { variants: [{
                ...product.variants[0].toObject(), _id: undefined, sku: "POPS002-V01", stock: 5,
            }] }));
            const secondLine = { productId: String(otherProduct._id), variantId: String(otherProduct.variants[0]._id), quantity: 1 };
            const multi = await http("POST", "/api/orders/razorpay", { paymentType: "PREPAID", shippingAddress: addr, items: [line, secondLine] },
                token, { "Idempotency-Key": randomUUID() });
            check(multi.status, 200);
            const reservation = await Order.findOne({ "payment.providerOrderId": multi.body.razorpayOrderId });
            const [first, second] = reservation.items;
            check((await http("POST", `/api/orders/${reservation._id}/cancel`, { itemOrderIds: [first.itemOrderId] }, admin)).status, 410);
            check(await stock(), 8);
            // Reproduce an older inconsistent reservation: the first line was cancelled and restored already.
            await Order.collection.updateOne({ _id: reservation._id }, { $set: { "items.0.itemStatus": "CANCELLED" } });
            await Product.collection.updateOne({ _id: product._id }, { $inc: { "variants.0.stock": 1 } });
            const latePayment = { ...payment, id: "pay_operationsLegacy", order_id: multi.body.razorpayOrderId,
                amount: multi.body.amount };
            payments.set(latePayment.id, latePayment);
            const lateSignature = createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
                .update(`${latePayment.order_id}|${latePayment.id}`).digest("hex");
            check((await http("POST", "/api/orders", { razorpayOrderId: latePayment.order_id,
                razorpayPaymentId: latePayment.id, razorpaySignature: lateSignature }, token)).status, 409);
            check(await stock(), 9, "Old partial cancellation does not restore its first item twice");
            check((await Product.findById(otherProduct._id)).variants[0].stock, 5);
            const reservationAfterLate = await Order.findById(reservation._id);
            check(reservationAfterLate.items.find(item => item.itemOrderId === second.itemOrderId).itemStatus, "CANCELLED");
            check(reservationAfterLate.overallStatus, "HOLD");
            check(refundPosts, 0);

            const checkout = await http("POST", "/api/orders/razorpay", {
                paymentType: "PREPAID", shippingAddress: addr, items: [line, secondLine],
            }, token, { "Idempotency-Key": randomUUID() });
            check(checkout.status, 200);
            const nextPayment = { ...payment, id: "pay_operationsSuccessive", order_id: checkout.body.razorpayOrderId, amount: checkout.body.amount };
            payments.set(nextPayment.id, nextPayment);
            const nextSignature = createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
                .update(`${nextPayment.order_id}|${nextPayment.id}`).digest("hex");
            const paid = await http("POST", "/api/orders", { razorpayOrderId: nextPayment.order_id,
                razorpayPaymentId: nextPayment.id, razorpaySignature: nextSignature }, token);
            check(paid.status, 201);
            const [firstId, secondId] = paid.body.order.items.map(item => item.itemOrderId);
            const path = `/api/orders/${paid.body.order._id}`;
            const firstCancelCase = await openCase(paid.body.order, "CANCELLATION", "CUSTOMER_REQUEST", [firstId]);
            check((await transitionCase(paid.body.order, firstCancelCase, "CANCEL_APPROVED")).status, 200);
            const firstManualRefund = await http("POST", path + "/manual-refunds", {
                caseId: firstCancelCase, itemOrderIds: [firstId], reasonCode: "CUSTOMER_REQUEST",
            }, admin, { "Idempotency-Key": randomUUID() });
            check(firstManualRefund.status, 201);
            const secondCancelCase = await openCase(paid.body.order, "CANCELLATION", "CUSTOMER_REQUEST", [secondId]);
            check((await transitionCase(paid.body.order, secondCancelCase, "CANCEL_APPROVED")).status, 200);
            const finalCancelledOrder = await Order.findById(paid.body.order._id);
            check(finalCancelledOrder.financialSummary.currentOrderTotal, 0);
            check(finalCancelledOrder.financialSummary.cancelledAmount, 200);
            check(finalCancelledOrder.inventoryReservationStatus, "released");
            check(finalCancelledOrder.overallStatus, "CANCELLED");
        }
        console.log("PASS: admin-only cancellation, fulfillment, return, inventory restoration and Razorpay refund transitions");
    } finally {
        client?.terminate();
        global.fetch = originalFetch;
        if (priorKeyId === undefined) delete process.env.RAZORPAY_KEY_ID; else process.env.RAZORPAY_KEY_ID = priorKeyId;
    }
};
