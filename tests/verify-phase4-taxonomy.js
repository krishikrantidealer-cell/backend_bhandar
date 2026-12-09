const assert = require("node:assert/strict");
const { once, on } = require("node:events");
const { WebSocket } = require("ws");
const sharp = require("sharp");
const { File } = require("@google-cloud/storage");
const Category = require("../src/models/Category");
const Collection = require("../src/models/Collection");
const { deleteFromGCS } = require("../src/config/gcs");

function blankPdf() {
    const objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>",
    ];
    let result = "%PDF-1.4\n";
    const offsets = objects.map((object, index) => {
        const offset = result.length;
        result += `${index + 1} 0 obj\n${object}\nendobj\n`;
        return offset;
    });
    const start = result.length;
    result += "xref\n0 4\n0000000000 65535 f \n";
    for (const offset of offsets) result += `${String(offset).padStart(10, "0")} 00000 n \n`;
    return Buffer.from(result + `trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`);
}

module.exports = async function verifyTaxonomy({ base, http, admin, category, check }) {
    const client = new WebSocket(base.replace("http:", "ws:") + "/api/auth/admin/session/ws",
        ["kb-admin.v1", `bearer.${admin}`], { handshakeTimeout: 5000 });
    client.on("error", () => {});
    const paths = [];
    try {
        const [ready] = await once(client, "message", { signal: AbortSignal.timeout(5000) });
        check(JSON.parse(ready).type, "session.ready");
        async function upload(slot, blob, fileName, token = admin) {
            const form = new FormData();
            form.set("file", blob, fileName);
            return fetch(`${base}/api/upload/taxonomy/${slot}`, {
                method: "POST", body: form, headers: token ? { Authorization: `Bearer ${token}` } : {},
            });
        }
        async function verifyUpload(slot, blob, fileName, suffix, contentType) {
            const response = await upload(slot, blob, fileName);
            check(response.status, 201);
            const result = await response.json();
            const canonical = new URL(result.objectUrl || result.url);
            const path = canonical.pathname.split("/").slice(2).join("/");
            assert.match(path, new RegExp(`^${suffix}/[a-f0-9-]{36}\\.(webp|pdf)$`));
            paths.push(path);
            canonical.search = "";
            const read = await fetch(result.url);
            check(read.status, 200);
            check(read.headers.get("content-type"), contentType);
            await read.arrayBuffer();
            return { signed: result.url, canonical: canonical.href };
        }
        const invalidPdf = new Blob(["not a PDF"], { type: "application/pdf" });
        check((await upload("category-catalogue", invalidPdf, "fixture.pdf", "")).status, 401);
        check((await upload("category-catalogue", invalidPdf, "fixture.pdf")).status, 400);
        let media = {};
        if (process.argv.includes("--gcs")) {
            const png = await sharp({ create: { width: 80, height: 60, channels: 3, background: "#637927" } }).png().toBuffer();
            const image = new Blob([png], { type: "image/png" });
            for (const [slot, prefix] of [
                ["category-banner", "categories/categories_banners"], ["category-main", "categories/categories_main"],
                ["collection-banner", "collections/collections_mainImage"], ["collection-strip", "collections/collections_banners"],
                ["subcollection-image", "collections/subcollection"],
            ]) media[slot] = await verifyUpload(slot, image, "fixture.png", prefix, "image/webp");
            media.pdf = await verifyUpload("category-catalogue", new Blob([blankPdf()], { type: "application/pdf" }),
                "fixture.pdf", "categories/categories_cataloguePdf", "application/pdf");
            check((await fetch(media.pdf.canonical, { method: "HEAD" })).ok, false);
        }
        const changed = (async () => {
            for await (const [message] of on(client, "message", { signal: AbortSignal.timeout(10000) })) {
                const event = JSON.parse(message);
                if (event.type === "taxonomy.changed") return event;
            }
        })();
        const child = category.subCategories[0];
        const categoryPath = `/api/categories/${category._id}`;
        const duplicateCategorySlug = await http("POST", "/api/categories", {
            name: "Duplicate taxonomy slug fixture", slug: child.slug,
        }, admin);
        check(duplicateCategorySlug.status, 409);
        check(duplicateCategorySlug.body.code, "SLUG_CONFLICT");
        const categoryData = { name: category.name, version: category.version,
            subCategories: [{ _id: child._id, name: child.name, displayOrder: 8, isActive: false }],
            bannerImage: media["category-banner"]?.signed, mainImage: media["category-main"]?.signed, cataloguePdf: media.pdf?.signed };
        const categoryEdit = await http("PUT", categoryPath, categoryData, admin);
        check(categoryEdit.status, 200);
        check(await changed, { type: "taxonomy.changed" });
        check((await http("GET", `/api/categories/${child._id.toUpperCase()}`)).status, 404);
        check((await http("GET", `/api/products?categoryId=${child._id.toUpperCase()}`)).body.total, 0);
        const staleCategory = await http("PUT", categoryPath, categoryData, admin);
        check(staleCategory.status, 409);
        check(staleCategory.body.code, "CATEGORY_VERSION_CONFLICT");
        const categoryRetain = await http("PUT", categoryPath, {
            name: category.name, version: categoryEdit.body.data.version, subCategories: [{ _id: child._id, name: "Renamed child" }],
        }, admin);
        check(categoryRetain.status, 200);
        check(categoryRetain.body.data.subCategories[0].displayOrder, 8);
        check(categoryRetain.body.data.subCategories[0].isActive, false);

        const create = await http("POST", "/api/collections", {
            name: "Phase 4 fixture", priority: 7, bannerImage: media["collection-banner"]?.signed,
            stripBanner: media["collection-strip"]?.signed,
            subCollections: [{ name: "Hidden fixture", image: media["subcollection-image"]?.signed, isActive: false }],
        }, admin);
        check(create.status, 201);
        const collection = create.body.data;
        const sub = collection.subCollections[0];
        const collectionPath = `/api/collections/${collection._id}`;
        const update = { name: collection.name, version: collection.version, subCollections: [{ _id: sub._id, name: "Renamed collection child" }] };
        const saved = await http("PUT", collectionPath, update, admin);
        check(saved.status, 200);
        check(saved.body.data.subCollections[0].isActive, false);
        const staleCollection = await http("PUT", collectionPath, update, admin);
        check(staleCollection.status, 409);
        check(staleCollection.body.code, "COLLECTION_VERSION_CONFLICT");
        check((await http("GET", `/api/collections/${sub._id.toUpperCase()}`)).status, 404);
        const adminCategory = await http("GET", `/api/categories/admin/${category._id}`, undefined, admin);
        const adminCollection = await http("GET", `/api/collections/admin/${collection._id}`, undefined, admin);
        check(adminCategory.headers.get("cache-control"), "no-store");
        check(adminCollection.headers.get("cache-control"), "no-store");
        if (process.argv.includes("--gcs")) {
            const [categoryDoc, collectionDoc] = await Promise.all([
                Category.findById(category._id).lean(), Collection.findById(collection._id).lean(),
            ]);
            check(categoryDoc.bannerImage, media["category-banner"].canonical);
            check(categoryDoc.mainImage, media["category-main"].canonical);
            check(categoryDoc.cataloguePdf, media.pdf.canonical);
            check(collectionDoc.bannerImage, media["collection-banner"].canonical);
            check(collectionDoc.stripBanner, media["collection-strip"].canonical);
            check(collectionDoc.subCollections[0].image, media["subcollection-image"].canonical);
            const reopenedPdf = await fetch(adminCategory.body.data.cataloguePdf);
            check(reopenedPdf.status, 200);
            assert.match(reopenedPdf.headers.get("content-disposition"), /attachment/);
            await reopenedPdf.arrayBuffer();

            const sign = File.prototype.getSignedUrl;
            File.prototype.getSignedUrl = async () => { throw new Error("Simulated signing outage"); };
            try {
                const changedCategory = await http("PUT", categoryPath, { name: "Category saved during outage" }, admin);
                const changedCollection = await http("PUT", collectionPath, { name: "Collection saved during outage" }, admin);
                check(changedCategory.status, 200);
                check(changedCategory.body.data.cataloguePdf, media.pdf.canonical);
                check(changedCollection.status, 200);
                check(changedCollection.body.data.subCollections[0].image, media["subcollection-image"].canonical);
            } finally {
                File.prototype.getSignedUrl = sign;
            }
            const recovered = await http("GET", `/api/categories/admin/${category._id}`, undefined, admin);
            check(recovered.body.data.name, "Category saved during outage");
            check(new URL(recovered.body.data.cataloguePdf).searchParams.has("X-Goog-Signature"), true);
        }
        const product = await http("POST", "/api/products", {
            title: "Taxonomy fixture product", categoryId: child._id, assignedCollections: [sub._id, collection._id],
            status: "ACTIVE", variants: [{ label: "1 g", isDefault: true, packSize: 1, packSizeUnit: "g", productWeight: 1,
                displayRate: 100, printedMrp: 120, pricePerBaseUnit: 100 }],
        }, admin);
        check(product.status, 201);
        check((await http("GET", `/api/products?categoryId=${child._id.toUpperCase()}`)).body.total, 0);
        check((await http("GET", `/api/products?collectionId=${sub._id.toUpperCase()}`)).body.total, 0);
        check((await http("GET", `/api/collections/admin/${collection._id}`, undefined, admin)).body.data.productsCount, 1);
        const draft = await http("POST", "/api/products", {
            title: "Draft with inactive variant", categoryId: child._id, assignedCollections: [sub._id],
            status: "DRAFT", variants: [{ label: "1 g", isActive: false, packSize: 1, packSizeUnit: "g", productWeight: 1,
                displayRate: 100, printedMrp: 120, pricePerBaseUnit: 100 }],
        }, admin);
        check(draft.status, 201);
        for (const query of [`categoryId=${category._id}`, `collectionId=${collection._id}`, `categoryId=${child._id}`]) {
            const result = await http("GET", `/api/products/admin?${query}&availability=OUT_OF_STOCK&status=DRAFT`, undefined, admin);
            check(result.body.products.map(item => item._id), [draft.body.data._id]);
        }
        check((await http("PUT", categoryPath, { name: category.name, subCategories: [] }, admin)).status, 409);
        check((await http("DELETE", collectionPath, undefined, admin)).status, 409);
        const collisions = await Promise.all([
            http("POST", "/api/categories", { name: "Shared slug parent" }, admin),
            http("POST", "/api/categories", { name: "Different parent", subCategories: [{ name: "Shared slug parent" }] }, admin),
        ]);
        check(collisions.map(response => response.status).sort(), [201, 409]);
        const raceCategory = await http("POST", "/api/categories", { name: "Assignment Race" }, admin);
        check(raceCategory.status, 201);
        const raceId = raceCategory.body.data._id;
        const [deleted, assigned] = await Promise.all([
            http("DELETE", `/api/categories/${raceId}`, undefined, admin),
            http("POST", "/api/products", {
                title: "Assignment test", categoryId: raceId,
                variants: [{ label: "1 g", isDefault: true, packSize: 1, packSizeUnit: "g", productWeight: 1,
                    displayRate: 100, printedMrp: 120, pricePerBaseUnit: 100 }],
            }, admin),
        ]);
        if (deleted.status === 200) check(assigned.status, 400);
        else check([deleted.status, assigned.status], [409, 201]);
    } finally {
        client.terminate();
        await Promise.all(paths.map(deleteFromGCS));
    }
};
