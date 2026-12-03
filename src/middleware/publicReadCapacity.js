// Per-instance protection for expensive reads. The ingress can additionally enforce per-IP limits.
const catalogRead = /^\/api\/(?:products(?:\/(?:category\/)?[^/]+)?|categories(?:\/[^/]+)?|collections(?:\/[^/]+)?|banners|blogs(?:\/[^/]+)?|coupons(?:\/[^/]+)?|reviews|storefront(?:\/pages\/[^/]+)?|checkout\/serviceability)\/?$/i;
const adminPath = /^\/api\/(?:products|categories|collections|blogs|coupons)\/admin(?:\/|$)/i;

function createPublicReadCapacity(limit = 48) {
    let active = 0;
    return (req, res, next) => {
        if (!["GET", "HEAD"].includes(req.method) || !catalogRead.test(req.path) || adminPath.test(req.path)) return next();
        if (active >= limit) {
            res.set("Retry-After", "1");
            return res.status(503).json({ success: false, code: "PUBLIC_READ_BUSY", message: "Storefront is busy. Try again shortly." });
        }
        active += 1;
        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            active -= 1;
        };
        res.once("finish", release);
        res.once("close", release);
        return next();
    };
}

module.exports = createPublicReadCapacity;
