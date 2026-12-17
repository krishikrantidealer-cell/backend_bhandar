const fs = require("node:fs");
const path = require("node:path");
const nodemailer = require("nodemailer");
const sharp = require("sharp");
const { getContactEmailConfig } = require("../config/runtimeConfig");
const logger = require("../config/logger");

const LOGO_SVG_PATH = path.join(__dirname, "..", "assets", "krishi-bhandar-logo.svg");
let cachedLogoPngPromise = null;

function escapeHtml(value) {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function stripHeaderBreaks(value) {
    return String(value ?? "").replace(/[\r\n]+/g, " ").trim();
}

async function getLogoAttachment() {
    if (!cachedLogoPngPromise) {
        cachedLogoPngPromise = fs.promises.readFile(LOGO_SVG_PATH)
            .then((svgBuffer) => sharp(svgBuffer).resize({ width: 220, withoutEnlargement: true }).png().toBuffer())
            .then((pngBuffer) => ({
                filename: "krishi-bhandar-logo.png",
                content: pngBuffer,
                cid: "krishi-logo",
                contentType: "image/png",
            }))
            .catch(() => null);
    }
    return cachedLogoPngPromise;
}

function formatIstDateTime(dateInput) {
    const date = dateInput instanceof Date ? dateInput : new Date(dateInput || Date.now());
    return date.toLocaleString("en-IN", {
        timeZone: "Asia/Kolkata",
        dateStyle: "medium",
        timeStyle: "short",
    });
}

function buildContactEnquiryEmail({ name, email, phone, message, submittedAt = new Date(), hasLogoCid = true }) {
    const cleanName = stripHeaderBreaks(name);
    const cleanEmail = stripHeaderBreaks(email);
    const cleanPhone = stripHeaderBreaks(phone);
    const cleanMessage = String(message || "").trim();
    const formattedTime = formatIstDateTime(submittedAt);

    const safeName = escapeHtml(cleanName);
    const safeEmail = escapeHtml(cleanEmail);
    const safePhone = cleanPhone ? escapeHtml(cleanPhone) : "Not provided";
    const safeMessage = escapeHtml(cleanMessage);
    const safeTime = escapeHtml(formattedTime);
    const replySubject = encodeURIComponent(`Re: Your enquiry with Krishi Bhandar`);

    const logoBlock = hasLogoCid
        ? `<img src="cid:krishi-logo" alt="Krishi Bhandar" width="160" style="display:block;max-width:160px;height:auto;border:0;margin:0 auto 10px;" />`
        : `<div style="font-size:20px;font-weight:800;color:#1d422f;letter-spacing:-0.02em;margin-bottom:8px;">Krishi Bhandar</div>`;

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>New Customer Enquiry — Krishi Bhandar</title>
</head>
<body style="margin:0;padding:24px 12px;background-color:#f4f6f1;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#162c22;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #dfe5da;border-radius:14px;overflow:hidden;">
    <tr>
      <td style="padding:24px 28px 18px;text-align:center;background:#fbfaf6;border-bottom:1px solid #e5eadf;">
        ${logoBlock}
        <span style="display:inline-block;padding:4px 12px;border-radius:999px;background:#e8f3ea;color:#1d422f;font-size:12px;font-weight:700;letter-spacing:0.04em;text-transform:uppercase;">
          New Customer Enquiry
        </span>
      </td>
    </tr>
    <tr>
      <td style="padding:24px 28px;">
        <p style="margin:0 0 18px;font-size:14px;line-height:1.5;color:#4b5c56;">
          A customer submitted an enquiry from the Krishi Bhandar Contact Us page. Details are below:
        </p>

        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5eadf;border-radius:10px;border-collapse:separate;overflow:hidden;margin-bottom:20px;">
          <tr>
            <td style="width:130px;padding:11px 14px;background:#f8faf6;border-bottom:1px solid #e5eadf;font-size:13px;font-weight:700;color:#4b5c56;">Customer Name</td>
            <td style="padding:11px 14px;border-bottom:1px solid #e5eadf;font-size:14px;font-weight:600;color:#123b2a;">${safeName}</td>
          </tr>
          <tr>
            <td style="width:130px;padding:11px 14px;background:#f8faf6;border-bottom:1px solid #e5eadf;font-size:13px;font-weight:700;color:#4b5c56;">Email</td>
            <td style="padding:11px 14px;border-bottom:1px solid #e5eadf;font-size:14px;">
              <a href="mailto:${safeEmail}" style="color:#1d422f;font-weight:600;text-decoration:underline;">${safeEmail}</a>
            </td>
          </tr>
          <tr>
            <td style="width:130px;padding:11px 14px;background:#f8faf6;border-bottom:1px solid #e5eadf;font-size:13px;font-weight:700;color:#4b5c56;">Phone</td>
            <td style="padding:11px 14px;border-bottom:1px solid #e5eadf;font-size:14px;color:#162c22;">${safePhone}</td>
          </tr>
          <tr>
            <td style="width:130px;padding:11px 14px;background:#f8faf6;font-size:13px;font-weight:700;color:#4b5c56;">Submitted</td>
            <td style="padding:11px 14px;font-size:13px;color:#4b5c56;">${safeTime} IST</td>
          </tr>
        </table>

        <div style="margin-bottom:22px;">
          <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:#4b5c56;margin-bottom:8px;">
            Customer Message
          </div>
          <div style="padding:14px 16px;border-radius:10px;background:#f8faf6;border:1px solid #e5eadf;font-size:14px;line-height:1.6;color:#162c22;white-space:pre-wrap;">${safeMessage}</div>
        </div>

        <table role="presentation" cellpadding="0" cellspacing="0">
          <tr>
            <td style="border-radius:999px;background:#1d422f;">
              <a href="mailto:${safeEmail}?subject=${replySubject}" style="display:inline-block;padding:11px 22px;font-size:14px;font-weight:700;color:#ffffff;text-decoration:none;">
                Reply to ${safeName}
              </a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
    <tr>
      <td style="padding:14px 28px;background:#fbfaf6;border-top:1px solid #e5eadf;font-size:12px;color:#6b7a73;text-align:center;">
        Sent from Krishi Bhandar Customer Support Form
      </td>
    </tr>
  </table>
</body>
</html>`;

    const text = [
        "Krishi Bhandar — New Customer Enquiry",
        "-------------------------------------",
        `Name: ${cleanName}`,
        `Email: ${cleanEmail}`,
        `Phone: ${cleanPhone || "Not provided"}`,
        `Submitted: ${formattedTime} IST`,
        "",
        "Message:",
        cleanMessage,
    ].join("\n");

    return {
        subject: `[Krishi Bhandar Enquiry] ${cleanName}`,
        html,
        text,
    };
}

async function sendContactEnquiry(payload, deps = {}) {
    const getConfig = deps.getContactEmailConfig || getContactEmailConfig;
    const config = getConfig(deps.env || process.env);
    if (!config) {
        throw Object.assign(
            new Error("Contact email service is currently unavailable. Please contact us via phone or WhatsApp."),
            { status: 503, code: "CONTACT_EMAIL_UNCONFIGURED" }
        );
    }

    const logoAttachment = deps.getLogoAttachment ? await deps.getLogoAttachment() : await getLogoAttachment();
    const emailContent = buildContactEnquiryEmail({
        ...payload,
        hasLogoCid: Boolean(logoAttachment),
    });

    const createTransport = deps.createTransport || nodemailer.createTransport.bind(nodemailer);
    const transport = createTransport(config.transport);

    await transport.sendMail({
        from: config.from,
        to: config.to,
        replyTo: stripHeaderBreaks(payload.email),
        subject: emailContent.subject,
        text: emailContent.text,
        html: emailContent.html,
        attachments: logoAttachment ? [logoAttachment] : [],
    });

    logger.info("storefront.contact_enquiry_sent");
    return { delivered: true };
}

module.exports = {
    buildContactEnquiryEmail,
    sendContactEnquiry,
    getLogoAttachment,
};
