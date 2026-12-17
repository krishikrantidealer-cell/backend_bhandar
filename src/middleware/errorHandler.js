const mongoose = require("mongoose");
const multer = require("multer");
const logger = require("../config/logger");

function normalizeError(err) {
    if (err?.code === "PRODUCT_DIMENSIONS_REQUIRED" && err.statusCode === 400) {
        return { status: 400, code: err.code, message: "Enter positive length, width and height in cm for each new variant" };
    }
    if (err?.code === "REQUEST_VALIDATION") {
        return { status: 400, message: "Request validation failed", code: "REQUEST_VALIDATION", details: err.validationIssues };
    }
    if (err?.type === "entity.too.large") {
        return { status: 413, message: "Request body is too large" };
    }
    if (err instanceof multer.MulterError) {
        const status = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
        return {
            status,
            message: status === 413 ? "Uploaded file is too large" : "Invalid upload request",
        };
    }
    if (err?.type === "request.aborted") {
        return { status: 400, message: "Request was interrupted" };
    }
    if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
        return { status: 400, message: "Invalid JSON request body" };
    }
    if (err instanceof mongoose.Error.ValidationError || err instanceof mongoose.Error.CastError || err instanceof mongoose.Error.StrictModeError) {
        return { status: 400, message: "Invalid request data" };
    }
    if (err?.code === 11000) {
        if (err.keyPattern?.slug) {
            return { status: 409, code: "SLUG_ALREADY_EXISTS", message: "This URL slug is already in use. Choose another slug." };
        }
        return { status: 409, message: "A record with these details already exists" };
    }
    if (err?.name === "VersionError") {
        return { status: 409, message: "The record changed during this request; retry it", code: "VERSION_CONFLICT" };
    }

    const status = Number(err?.status || err?.statusCode);
    if (Number.isInteger(status) && status >= 400 && (status < 500 || [502, 503, 504].includes(status))) {
        const messages = {
            400: "Invalid request",
            401: "Authentication required",
            403: "Access denied",
            404: "Resource not found",
            409: "Request conflicts with the current resource state",
            413: "Request body is too large",
            415: "Unsupported media type",
            422: "Request validation failed",
            429: "Too many requests",
            503: "Service temporarily unavailable",
            502: "Upstream service failed",
            504: "Upstream service timed out",
        };
        const code = typeof err?.code === "string" && /^[A-Z][A-Z0-9_]{1,79}$/.test(err.code)
            ? err.code
            : undefined;
        return { status, message: messages[status] || "Request could not be processed", ...(code ? { code } : {}) };
    }
    return { status: 500, message: "Internal server error" };
}

function errorHandler(err, req, res, next) {
    if (res.headersSent) return next(err);

    const normalized = normalizeError(err);
    const context = {
        requestId: req.requestId,
        method: req.method,
        route: req.route?.path ? `${req.baseUrl || ""}${req.route.path}` : "unmatched",
        status: normalized.status,
        errorName: err?.name,
        errorCode: typeof err?.code === "string" || typeof err?.code === "number"
            ? String(err.code)
            : undefined,
    };

    if (normalized.status >= 500) logger.error("http.request.failed", context);
    else logger.warn("http.request.rejected", context);

    return res.status(normalized.status).json({
        success: false,
        message: normalized.message,
        ...(normalized.code ? { code: normalized.code } : {}),
        ...(normalized.details ? { details: normalized.details } : {}),
        requestId: req.requestId,
    });
}

module.exports = errorHandler;
