const test = require("node:test");
const assert = require("node:assert/strict");

test("OTP controller handles acceptance, rejection, uncertainty and Redis outage", async t => {
    const settings = {
        OTP_DELIVERY_MODE: "airtel",
        AIRTEL_IQ_URL: "https://iqsms.airtel.in/api/v1/send-sms",
        AIRTEL_IQ_CUSTOMER_ID: "fixture",
        AIRTEL_IQ_USERNAME: "fixture",
        AIRTEL_IQ_PASSWORD: "fixture",
        AIRTEL_IQ_SOURCE_ADDRESS: "TEST",
        AIRTEL_IQ_ENTITY_ID: "fixture",
        AIRTEL_IQ_DLT_TEMPLATE_ID: "fixture",
        AIRTEL_IQ_MESSAGE_TEMPLATE: "Your code is {otp}.",
    };
    for (const [key, value] of Object.entries(settings)) {
        const previous = process.env[key];
        process.env[key] = value;
        t.after(() => {
            if (previous === undefined) delete process.env[key];
            else process.env[key] = previous;
        });
    }
    const redis = require("../src/config/redis");
    const records = new Map();
    let redisUnavailable = false;
    let simulateReplacement = false;
    t.mock.method(redis, "getRedisKeyHmacSecret", () => "fixture-only-otp-secret");
    t.mock.method(redis, "getRedisClient", async () => {
        if (redisUnavailable) throw new Error("Redis unavailable");
        return {
            set: async (key, value, options) => {
                assert.equal(options.EX, 600);
                assert.deepEqual(Object.keys(JSON.parse(value)).sort(), ["issuedAt", "nonce"]);
                records.set(key, value);
            },
            eval: async (_script, { keys: [key], arguments: [expected] }) => {
                if (simulateReplacement) records.set(key, "newer challenge");
                if (records.get(key) !== expected) return 0;
                return Number(records.delete(key));
            },
        };
    });
    const { sendOtp } = require("../src/controllers/authController");
    let providerStatus = 200;
    const provider = t.mock.method(global, "fetch", async (_url, request) => {
        assert.equal(records.size, 1, "persist the challenge before calling Airtel");
        assert.match(JSON.parse(request.body).message, /^Your code is \d{6}\.$/);
        if (providerStatus === null) throw new Error("Timeout");
        return new Response(null, { status: providerStatus });
    });
    async function send() {
        const res = {
            setHeader(name, value) { assert.equal(name, "Cache-Control"); assert.equal(value, "no-store"); },
            status(code) { this.code = code; return this; },
            json(body) { this.body = body; return this; },
        };
        await sendOtp({ body: { phone: "+919000000000" } }, res, error => { throw error; });
        return res;
    }
    assert.equal((await send()).code, 200);
    assert.equal(records.size, 1);
    providerStatus = 400;
    assert.equal((await send()).code, 502);
    assert.equal(records.size, 0);
    simulateReplacement = true;
    assert.equal((await send()).code, 502);
    assert.deepEqual([...records.values()], ["newer challenge"]);
    simulateReplacement = false;
    records.clear();
    providerStatus = null;
    assert.equal((await send()).code, 202);
    assert.equal(records.size, 1);
    const calls = provider.mock.callCount();
    redisUnavailable = true;
    await assert.rejects(send, /Redis unavailable/);
    assert.equal(provider.mock.callCount(), calls);
});
