const { getRedisClient } = require("../config/redis");
const { createHash } = require("node:crypto");
const { redisDeadline } = require("./publicCache");

const base = "https://apiv2.shiprocket.in/v1/external";
const pincodePattern = /^[1-9]\d{5}$/;
let token, tokenExpiry = 0, login;

function unavailable(status = 503) {
    return Object.assign(new Error("Delivery availability temporarily unavailable"), { status });
}

async function provider(path, options) {
    try {
        return await fetch(base + path, { ...options, redirect: "error", signal: AbortSignal.timeout(4000) });
    } catch { throw unavailable(502); }
}

async function authToken(email, password) {
    if (token && Date.now() < tokenExpiry) return token;
    if (!login) login = (async () => {
        const response = await provider("/auth/login", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email, password }),
        });
        if (!response.ok) throw unavailable(502);
        const body = await response.json().catch(() => null);
        if (typeof body?.token !== "string" || !body.token || body.token.length > 4096) throw unavailable(502);
        token = body.token;
        tokenExpiry = Date.now() + 30 * 60 * 1000;
        return token;
    })().finally(() => { login = null; });
    return login;
}

async function checkServiceability(pincode, cod) {
    const { SHIPROCKET_API_EMAIL: email, SHIPROCKET_API_PASSWORD: password,
        SHIPROCKET_PICKUP_PINCODE: pickup, SHIPROCKET_PROBE_WEIGHT_KG: weightRaw } = process.env;
    const weight = Number(weightRaw);
    if (!email || !password || !pincodePattern.test(pickup || "") || !Number.isFinite(weight) || weight <= 0) throw unavailable();
    let redis, key;
    try {
        redis = await redisDeadline(getRedisClient);
        const scope = createHash("sha256").update(JSON.stringify([email, pickup, weight])).digest("hex");
        key = `public:v1:shiprocket:${scope}:${pincode}:${Number(cod)}`;
        const cached = await redisDeadline(() => redis.get(key));
        if (cached === "yes" || cached === "no") return cached === "yes";
        // Shared budget across instances limits paid upstream calls on cache misses.
        const count = await redisDeadline(() => redis.eval("local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],60) end; return n", {
            keys: [`public:v1:shiprocket:budget:${scope}`], arguments: [],
        }));
        if (Number(count) > 60) throw unavailable(429);
    } catch (error) { throw unavailable(error.status === 429 ? 429 : 503); }

    const bearer = await authToken(email, password);
    const query = new URLSearchParams({ pickup_postcode: pickup, delivery_postcode: pincode,
        weight: String(weight), cod: cod ? "1" : "0" });
    const response = await provider(`/courier/serviceability/?${query}`, { headers: { Authorization: `Bearer ${bearer}` } });
    if (response.status === 401 && token === bearer) { token = null; tokenExpiry = 0; }
    if (!response.ok) throw unavailable(response.status === 429 ? 503 : 502);
    const body = await response.json().catch(() => null);
    const couriers = body?.data?.available_courier_companies;
    if (!Array.isArray(couriers) || couriers.some(courier => !courier || typeof courier !== "object")) throw unavailable(502);
    const available = couriers.length > 0;
    void redis.setEx(key, 120, available ? "yes" : "no").catch(() => {});
    return available;
}

module.exports = { pincodePattern, checkServiceability };
