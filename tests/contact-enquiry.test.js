const test = require("node:test");
const assert = require("node:assert/strict");
const { getContactEmailConfig } = require("../src/config/runtimeConfig");
const { buildContactEnquiryEmail, sendContactEnquiry, getLogoAttachment } = require("../src/services/contactEnquiryService");

test("getContactEmailConfig defaults recipient to ashutoshshrivastav1009@gmail.com", () => {
    const cfg = getContactEmailConfig({
        CONTACT_SMTP_URL: "smtps://user:pass@smtp.gmail.com:465",
        CONTACT_FROM_EMAIL: "support@krishibhandar.com",
    });
    assert.equal(cfg.to, "ashutoshshrivastav1009@gmail.com");
    assert.equal(cfg.from, "support@krishibhandar.com");
    assert.equal(cfg.transport.host, "smtp.gmail.com");
    assert.equal(cfg.transport.port, 465);
    assert.equal(cfg.transport.secure, true);
});

test("buildContactEnquiryEmail escapes HTML and includes logo cid and customer details", () => {
    const result = buildContactEnquiryEmail({
        name: "Ramesh <Patel>",
        email: "ramesh@example.com",
        phone: "9876543210",
        message: "Need bulk pricing for <script>alert(1)</script> Emamectin.",
        submittedAt: new Date("2026-12-17T07:00:00.000Z"),
        hasLogoCid: true,
    });
    assert.equal(result.subject, "[Krishi Bhandar Enquiry] Ramesh <Patel>");
    assert.ok(result.html.includes('src="cid:krishi-logo"'));
    assert.ok(result.html.includes("Ramesh &lt;Patel&gt;"));
    assert.ok(result.html.includes("ramesh@example.com"));
    assert.ok(result.html.includes("9876543210"));
    assert.ok(!result.html.includes("<script>alert(1)</script>"));
    assert.ok(result.html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.ok(result.text.includes("Ramesh <Patel>"));
});

test("getLogoAttachment renders PNG from SVG logo asset", async () => {
    const attachment = await getLogoAttachment();
    assert.ok(attachment);
    assert.equal(attachment.cid, "krishi-logo");
    assert.equal(attachment.contentType, "image/png");
    assert.ok(Buffer.isBuffer(attachment.content) && attachment.content.length > 500);
});

test("sendContactEnquiry sends mail with logo attachment and replyTo", async () => {
    let sentMail = null;
    const result = await sendContactEnquiry(
        {
            name: "Sita Devi",
            email: "sita@example.com",
            phone: "9988776655",
            message: "Please share delivery timeline for my order.",
        },
        {
            env: {
                CONTACT_SMTP_URL: "smtps://user:pass@smtp.gmail.com:465",
                CONTACT_FROM_EMAIL: "noreply@krishibhandar.com",
            },
            createTransport: () => ({
                async sendMail(mail) {
                    sentMail = mail;
                    return { messageId: "test-msg-id" };
                },
            }),
        }
    );
    assert.deepEqual(result, { delivered: true });
    assert.equal(sentMail.to, "ashutoshshrivastav1009@gmail.com");
    assert.equal(sentMail.replyTo, "sita@example.com");
    assert.equal(sentMail.attachments.length, 1);
    assert.equal(sentMail.attachments[0].cid, "krishi-logo");
});

test("sendContactEnquiry returns 503 when SMTP is not configured", async () => {
    await assert.rejects(
        () => sendContactEnquiry(
            { name: "Test", email: "test@example.com", phone: "", message: "Hello team, checking status." },
            { env: {} }
        ),
        (err) => err.status === 503 && err.code === "CONTACT_EMAIL_UNCONFIGURED"
    );
});
