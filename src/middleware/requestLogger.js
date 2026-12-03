const { randomUUID } = require("crypto");
const logger = require("../config/logger");

function requestLogger(req, res, next) {
    req.requestId = randomUUID();
    res.setHeader("X-Request-Id", req.requestId);

    // Keep request IDs present on errors created by legacy route-level responses too.
    const sendJson = res.json.bind(res);
    res.json = (body) => {
        if (res.statusCode >= 400 && body && typeof body === "object" && !Array.isArray(body)) {
            body = {
                ...body,
                success: false,
                message: typeof body.message === "string" ? body.message : "Request could not be processed",
                requestId: req.requestId,
            };
        }
        return sendJson(body);
    };

    const startedAt = process.hrtime.bigint();
    res.on("finish", () => {
        const routePath = req.route?.path;
        const route = routePath
            ? `${req.baseUrl || ""}${routePath}`
            : "unmatched";
        const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;

        logger.info("http.request.completed", {
            requestId: req.requestId,
            method: req.method,
            route,
            status: res.statusCode,
            durationMs: Math.round(durationMs * 100) / 100,
        });
    });

    next();
}

module.exports = requestLogger;
