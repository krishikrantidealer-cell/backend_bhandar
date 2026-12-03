const { once, on } = require("node:events");
const { randomUUID } = require("node:crypto");
const assert = require("node:assert/strict");
const { WebSocket } = require("ws");
const sharp = require("sharp");
const Product = require("../src/models/Product");
const { deleteFromGCS } = require("../src/config/gcs");

module.exports = async function verifyPhase3({ base, http, admin, categoryId, check }) {
    const list = "/api/products/admin";
    const layout = `${list}/featured-layout`;
    const pathsToDelete = [];
    const client = new WebSocket(base.replace("http:", "ws:") + "/api/auth/admin/session/ws",
        ["kb-admin.v1", `bearer.${admin}`], { handshakeTimeout: 5000 });
    client.on("error", () => {});
    const [ready] = await once(client, "message", { signal: AbortSignal.timeout(8000) });
    check(JSON.parse(ready).type, "session.ready");
    try {
        const fixture = { title: "Phase 3 fixture", categoryId, isFeatured: true, status: "ACTIVE",
            variants: [{ label: "250 g", isDefault: true, packSize: 250, packSizeUnit: "g",
                productWeight: 250, displayRate: 120, printedMrp: 150, pricePerBaseUnit: 120 }] };
        check((await http("POST", "/api/products", { ...fixture, title: 12 }, admin)).status, 400);
        check((await http("POST", "/api/products", { ...fixture, variants: [null] }, admin)).status, 400);
        let uploaded;
        if (process.argv.includes("--gcs")) {
            const png = await sharp({ create: { width: 500, height: 300, channels: 3, background: "#078453" } }).png().toBuffer();
            const form = new FormData();
            form.set("folder", "products");
            form.set("file", new Blob([png], { type: "image/png" }), "phase3.png");
            const response = await fetch(base + "/api/upload", { method: "POST", body: form, headers: { Authorization: `Bearer ${admin}` } });
            check(response.status, 201);
            uploaded = await response.json();
            for (const canonical of Object.values(uploaded.productImage)) {
                const object = new URL(canonical);
                assert.match(object.pathname, /^\/krishi-bhandar-products-media-us\/products\/[a-f0-9-]{36}-(original\.png|mid\.webp|low\.webp)$/);
                pathsToDelete.push(object.pathname.split("/").slice(2).join("/"));
            }
            check(pathsToDelete.length, 3);
            check((await fetch(uploaded.productImage.originalObjectName, { method: "HEAD" })).ok, false);
            for (const [name, signed] of Object.entries(uploaded.previews)) {
                const image = await fetch(signed);
                check(image.status, 200);
                const metadata = await sharp(Buffer.from(await image.arrayBuffer())).metadata();
                check(metadata.format, name === "originalObjectName" ? "png" : "webp");
                check(metadata.width, name === "lowObjectName" ? 400 : 500);
            }
        }
        const signals = on(client, "message", { signal: AbortSignal.timeout(10000) });
        const first = await http("POST", "/api/products",
            { ...fixture, ...(uploaded ? { productImages: [{ originalObjectName: uploaded.previews.originalObjectName }] } : {}) }, admin);
        check(first.status, 201);
        const firstProduct = first.body.product;
        const item = firstProduct.variants[0];
        check(item.sku, `${firstProduct._id}-v0`);
        check(item.stock, 0);
        for await (const [message] of signals) {
            if (JSON.parse(message).type === "products.changed") {
                check(JSON.parse(message), { type: "products.changed" });
                break;
            }
        }
        if (uploaded) {
            const stored = await Product.findById(firstProduct._id).lean();
            for (const [field, canonical] of Object.entries(uploaded.productImage)) {
                check(stored.productImages[0][field], canonical);
            }
            const reopened = await http("GET", `${list}/${firstProduct._id}`, undefined, admin);
            const preview = await fetch(reopened.body.product.productImages[0].lowObjectName);
            check(preview.status, 200);
            await preview.arrayBuffer();
        }
        const second = await http("POST", "/api/products", { ...fixture, title: "Phase 3 second fixture" }, admin);
        check(second.status, 201);
        const ids = [firstProduct._id, second.body.product._id];
        const current = await http("GET", layout, undefined, admin);
        check(current.status, 200);
        check((await http("PUT", layout, { ids, revision: current.body.revision }, admin)).status, 200);
        check((await http("PUT", layout, { ids: [...ids].reverse(), revision: current.body.revision }, admin)).status, 409);
        check((await http("GET", "/api/products?featured=true&sort=featured")).body.products.map(row => row._id), ids);
        const stockPath = `${list}/${firstProduct._id}/variants/${item._id}/stock-adjustments`;
        const change = { adjustmentId: randomUUID(), delta: 7, reason: "Fixture opening stock" };
        const attempts = await Promise.all([http("POST", stockPath, change, admin),
            http("POST", stockPath, { ...change, adjustmentId: change.adjustmentId.toUpperCase() }, admin)]);
        check(attempts.map(response => response.status).sort(), [200, 201]);
        check((await http("POST", stockPath, { ...change, delta: 8 }, admin)).status, 409);
        check((await http("POST", stockPath, { ...change, adjustmentId: randomUUID(), delta: -8 }, admin)).status, 409);
        const history = await http("GET", stockPath, undefined, admin);
        check(history.body.adjustments.length, 1);
        check(history.body.adjustments[0].newStock, 7);
        const update = await http("PUT", `/api/products/${firstProduct._id}`, { title: "Phase 3 edited fixture" }, admin);
        check(update.status, 200);
        check(update.body.product.variants[0].stock, 7);
        const listed = await http("GET", `${list}?limit=500&availability=IN_STOCK&categoryId=${categoryId}`, undefined, admin);
        check(listed.headers.get("cache-control"), "no-store");
        check(listed.body.products.map(row => row._id), [firstProduct._id]);
        check((await http("DELETE", `/api/products/${firstProduct._id}`, undefined, admin)).status, 200);
        check((await http("GET", `/api/products/${firstProduct._id}`)).status, 404);
    } finally {
        client.terminate();
        await Promise.all(pathsToDelete.map(deleteFromGCS));
    }
};
