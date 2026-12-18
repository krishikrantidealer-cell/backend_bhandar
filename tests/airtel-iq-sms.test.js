const test = require("node:test");
const assert = require("node:assert/strict");
const { getAirtelConfig, sendAirtelOtp } = require("../src/services/airtelIqSms");

const env = {
    AIRTEL_IQ_CUSTOMER_ID: "test-customer",
    AIRTEL_IQ_USERNAME: "test-user",
    AIRTEL_IQ_PASSWORD: "test-password",
    AIRTEL_IQ_SOURCE_ADDRESS: "TEST",
    AIRTEL_IQ_ENTITY_ID: "test-entity",
    AIRTEL_IQ_DLT_TEMPLATE_ID: "test-template",
    AIRTEL_IQ_MESSAGE_TEMPLATE: "Your OTP is {otp}.",
};

test("requires a template and confines provider credentials to the Airtel HTTPS origin", () => {
    assert.throws(() => getAirtelConfig({ ...env, AIRTEL_IQ_MESSAGE_TEMPLATE: "" }), /MESSAGE_TEMPLATE/);
    assert.throws(() => getAirtelConfig({ ...env, AIRTEL_IQ_MESSAGE_TEMPLATE: "{otp} {otp}" }), /exactly one/);
    for (const url of ["http://iqsms.airtel.in/api/v1/send-sms", "https://iqsms.airtel.in.other.test/"]) {
        assert.throws(() => getAirtelConfig({ ...env, AIRTEL_IQ_URL: url }), /HTTPS origin/);
    }
});

test("appends WebOTP domain line when AIRTEL_IQ_WEBOTP_DOMAIN is configured", async () => {
    assert.throws(() => getAirtelConfig({ ...env, AIRTEL_IQ_WEBOTP_DOMAIN: "bad domain" }), /AIRTEL_IQ_WEBOTP_DOMAIN/);
    assert.throws(() => getAirtelConfig({ ...env, AIRTEL_IQ_WEBOTP_DOMAIN: "@example.com" }), /AIRTEL_IQ_WEBOTP_DOMAIN/);

    const config = getAirtelConfig({
        ...env,
        AIRTEL_IQ_WEBOTP_DOMAIN: "https://krishi-bhandar-web-frontend-205278744741.asia-south1.run.app/login",
    });
    assert.equal(config.webOtpDomain, "krishi-bhandar-web-frontend-205278744741.asia-south1.run.app");

    let sentBody = null;
    const result = await sendAirtelOtp(config, "919000000000", "012345", async (_url, options) => {
        sentBody = JSON.parse(options.body);
        return new Response(null, { status: 202 });
    });

    assert.equal(result, "accepted");
    assert.equal(
        sentBody.message,
        "Your OTP is 012345.\n\n@krishi-bhandar-web-frontend-205278744741.asia-south1.run.app #012345"
    );
});

test("sends the reference Airtel payload and preserves leading zeroes", async () => {
    const result = await sendAirtelOtp(getAirtelConfig(env), "919000000000", "012345", async (url, request) => {
        assert.equal(url, "https://iqsms.airtel.in/api/v1/send-sms");
        assert.equal(request.redirect, "manual");
        assert.equal(request.headers.Accept, "application/json");
        assert.equal(request.headers["Content-Type"], "application/json");
        assert.equal(request.headers.Authorization, "Basic " + Buffer.from("test-user:test-password").toString("base64"));
        assert.deepEqual(JSON.parse(request.body), {
            customerId: "test-customer",
            destinationAddress: "919000000000",
            sourceAddress: "TEST",
            entityId: "test-entity",
            dltTemplateId: "test-template",
            message: "Your OTP is 012345.",
            messageType: "SERVICE_IMPLICIT",
            otp: true,
        });
        return new Response(null, { status: 202 });
    });
    assert.equal(result, "accepted");
});

test("distinguishes HTTP rejection from ambiguous network or provider failure", async () => {
    const config = getAirtelConfig(env);
    for (const [status, expected] of [[401, "rejected"], [302, "rejected"], [408, "unknown"], [503, "unknown"]]) {
        assert.equal(await sendAirtelOtp(config, "919000000000", "012345", async () => new Response(null, { status })), expected);
    }
    assert.equal(await sendAirtelOtp(config, "919000000000", "012345", async () => { throw new Error("timeout"); }), "unknown");
});
