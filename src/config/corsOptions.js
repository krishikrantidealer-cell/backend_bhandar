const configuredOrigins = (process.env.CORS_ALLOWED_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

for (const origin of configuredOrigins) {
    let parsed;
    try {
        parsed = new URL(origin);
    } catch {
        throw new Error("CORS_ALLOWED_ORIGINS must contain valid absolute origins");
    }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.origin !== origin) {
        throw new Error("CORS_ALLOWED_ORIGINS entries must be origins without paths or credentials");
    }
}

const allowedOrigins = new Set(configuredOrigins);

function isLocalDevelopmentOrigin(origin) {
    if (process.env.NODE_ENV === "production") return false;
    try {
        const { protocol, hostname, port } = new URL(origin);
        return ["http:", "https:"].includes(protocol)
            && ["localhost", "127.0.0.1", "[::1]"].includes(hostname)
            && (!port || /^\d{1,5}$/.test(port));
    } catch {
        return false;
    }
}

module.exports = {
    origin(origin, callback) {
        if (!origin || allowedOrigins.has(origin) || isLocalDevelopmentOrigin(origin)) {
            return callback(null, true);
        }

        const error = new Error("Origin is not allowed");
        error.status = 403;
        return callback(error);
    },
    optionsSuccessStatus: 204,
    maxAge: 600,
    credentials: true,
};
