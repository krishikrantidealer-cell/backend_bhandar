const DEFAULT_TTL_MS = 60 * 1000;
const entries = new Map();

function isDisabled() {
    return process.env.NODE_ENV === "test";
}

function getCached(key) {
    if (isDisabled()) return null;
    const hit = entries.get(key);
    if (!hit) return null;
    if (hit.expiresAt <= Date.now()) {
        entries.delete(key);
        return null;
    }
    return hit.value;
}

function setCached(key, value, ttlMs = DEFAULT_TTL_MS) {
    if (isDisabled()) return value;
    if (entries.size >= 500) entries.delete(entries.keys().next().value);
    entries.set(key, { value, expiresAt: Date.now() + ttlMs });
    return value;
}

function invalidatePrefix(prefix) {
    for (const key of entries.keys()) {
        if (key.startsWith(prefix)) entries.delete(key);
    }
}

module.exports = { getCached, setCached, invalidatePrefix };
