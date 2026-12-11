const { signCatalogImage, readProductImageWidth } = require("../config/gcs");

const WIDTH_LOOKUP_DEADLINE_MS = 1000;

async function readWidths(fields) {
    let timer;
    try {
        return await Promise.race([
            Promise.all(fields.map(readProductImageWidth)),
            new Promise(resolve => { timer = setTimeout(() => resolve([]), WIDTH_LOOKUP_DEADLINE_MS); }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

function catalogImageDelivery({ optional = false, includeWidths = !optional, primaryImageOnly = false } = {}) {
    const links = new Map();
    function sign(value) {
        if (!value) return Promise.resolve(value);
        if (!links.has(value)) {
            const link = signCatalogImage(value);
            links.set(value, optional ? link.catch(() => "") : link);
        }
        return links.get(value);
    }
    async function withGallery(product) {
        const images = product.productImages || [];
        if (primaryImageOnly) {
            const image = images[0];
            const productImages = image ? [{
                _id: image._id,
                url: await sign(image.lowObjectName || image.midObjectName || image.originalObjectName),
                displayOrder: image.displayOrder,
                altText: image.altText,
            }] : [];
            return { ...product, productImages };
        }
        const productImages = await Promise.all(images.map(async image => {
            const fields = ["originalObjectName", "midObjectName", "lowObjectName"];
            const [urls, [mid, low]] = await Promise.all([
                Promise.all(fields.map(field => sign(image[field]))),
                includeWidths ? readWidths(fields.slice(1).map(field => image[field])) : [],
            ]);
            return { ...image, ...Object.fromEntries(fields.map((field, index) => [field, urls[index]])),
                ...(includeWidths ? { imageWidths: { mid, low } } : {}) };
        }));
        return { ...product, productImages };
    }
    return { sign, withGallery };
}

module.exports = catalogImageDelivery;
