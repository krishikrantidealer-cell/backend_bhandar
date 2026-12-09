const FIELD_ALLOWLIST = new Set([
    "requestId",
    "method",
    "route",
    "status",
    "durationMs",
    "errorName",
    "errorCode",
    "reason",
    "cleanup",
    "timeoutMs",
    "timedOut",
]);

const STRING_LIMITS = {
    requestId: 64,
    method: 12,
    route: 200,
    errorName: 64,
    errorCode: 40,
    reason: 40,
    cleanup: 64,
};

function safeField(key, value) {
    if (STRING_LIMITS[key]) {
        if (typeof value !== "string" || value.length > STRING_LIMITS[key]) return undefined;
        if ((key === "errorName" && !/^[A-Za-z][A-Za-z0-9_]*$/.test(value))
            || (key === "errorCode" && !/^[A-Z0-9_-]+$/.test(value))) return undefined;
        return value;
    }
    if (key === "status") return Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
    if (key === "durationMs") return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
    if (key === "timeoutMs") return Number.isInteger(value) && value > 0 && value <= 60000 ? value : undefined;
    if (key === "timedOut") return typeof value === "boolean" ? value : undefined;
    return undefined;
}

function write(level, event, context = {}) {
    const fields = {};
    for (const [key, value] of Object.entries(context)) {
        if (FIELD_ALLOWLIST.has(key) && value !== undefined && value !== null) {
            const sanitized = safeField(key, value);
            if (sanitized !== undefined) fields[key] = sanitized;
        }
    }

    const record = JSON.stringify({
        timestamp: new Date().toISOString(),
        level,
        event,
        ...fields,
    });
    const stream = level === "error" ? process.stderr : process.stdout;
    stream.write(`${record}\n`);
}

module.exports = {
    info: (event, context) => write("info", event, context),
    warn: (event, context) => write("warn", event, context),
    error: (event, context) => write("error", event, context),
};
