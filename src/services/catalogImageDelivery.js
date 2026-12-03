const { signCatalogImage } = require("../config/gcs");

function catalogImageDelivery({ optional = false } = {}) {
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
        const productImages = await Promise.all((product.productImages || []).map(async image => {
            const fields = ["originalObjectName", "midObjectName", "lowObjectName"];
            const urls = await Promise.all(fields.map(field => sign(image[field])));
            return { ...image, ...Object.fromEntries(fields.map((field, index) => [field, urls[index]])) };
        }));
        return { ...product, productImages };
    }
    return { sign, withGallery };
}

module.exports = catalogImageDelivery;
