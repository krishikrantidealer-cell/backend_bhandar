const logger = require("../config/logger");

const defaultUrl = "https://iqsms.airtel.in/api/v1/send-sms";
const requiredSettings = {
    customerId: "AIRTEL_IQ_CUSTOMER_ID",
    username: "AIRTEL_IQ_USERNAME",
    password: "AIRTEL_IQ_PASSWORD",
    sourceAddress: "AIRTEL_IQ_SOURCE_ADDRESS",
    entityId: "AIRTEL_IQ_ENTITY_ID",
    dltTemplateId: "AIRTEL_IQ_DLT_TEMPLATE_ID",
    template: "AIRTEL_IQ_MESSAGE_TEMPLATE",
};

function getAirtelConfig(env = process.env) {
    const config = {};
    for (const [field, name] of Object.entries(requiredSettings)) {
        const value = env[name];
        if (typeof value !== "string" || !value.trim()) throw new Error(`Missing ${name}`);
        config[field] = value;
    }
    if (config.template.split("{otp}").length !== 2 || /[\r\n]/.test(config.template)) {
        throw new Error("AIRTEL_IQ_MESSAGE_TEMPLATE must contain exactly one {otp} placeholder on a single line");
    }
    let url;
    try { url = new URL(env.AIRTEL_IQ_URL || defaultUrl); } catch {
        throw new Error("Invalid AIRTEL_IQ_URL");
    }
    if (url.origin !== "https://iqsms.airtel.in" || url.username || url.password || url.search || url.hash) {
        throw new Error("AIRTEL_IQ_URL must use the Airtel IQ HTTPS origin");
    }
    const rawDomain = typeof env.AIRTEL_IQ_WEBOTP_DOMAIN === "string" ? env.AIRTEL_IQ_WEBOTP_DOMAIN.trim() : "";
    const webOtpDomain = rawDomain.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
    if (rawDomain && (!webOtpDomain || /[\s\r\n@#]/.test(webOtpDomain))) {
        throw new Error("Invalid AIRTEL_IQ_WEBOTP_DOMAIN");
    }
    return { ...config, url: url.href, ...(webOtpDomain ? { webOtpDomain } : {}) };
}

async function sendAirtelOtp(config, phone, otp, fetchSms = fetch) {
    if (!/^91[6-9]\d{9}$/.test(phone) || !/^\d{6}$/.test(otp)) {
        throw new TypeError("Invalid normalized SMS destination or OTP");
    }
    let response;
    try {
        response = await fetchSms(config.url, {
            method: "POST",
            redirect: "manual",
            signal: AbortSignal.timeout(15000),
            headers: {
                "Content-Type": "application/json",
                Accept: "application/json",
                Authorization: `Basic ${Buffer.from(`${config.username}:${config.password}`).toString("base64")}`,
            },
            body: JSON.stringify({
                customerId: config.customerId,
                destinationAddress: phone,
                sourceAddress: config.sourceAddress,
                entityId: config.entityId,
                dltTemplateId: config.dltTemplateId,
                message: config.webOtpDomain
                    ? `${config.template.replace("{otp}", otp)}\n\n@${config.webOtpDomain} #${otp}`
                    : config.template.replace("{otp}", otp),
                messageType: "SERVICE_IMPLICIT",
                otp: true,
            }),
        });
    } catch {
        logger.warn("auth.airtel_sms_outcome_unknown");
        return "unknown";
    }
    // Neither reference documents a response body contract for delivery receipts.
    if (response.body) await response.body.cancel().catch(() => {});
    if (response.ok) return "accepted";
    logger.warn("auth.airtel_sms_http_failure", { status: response.status });
    return response.status >= 500 || response.status === 408 ? "unknown" : "rejected";
}

module.exports = { getAirtelConfig, sendAirtelOtp };
