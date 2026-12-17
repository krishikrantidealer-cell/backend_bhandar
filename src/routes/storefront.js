const express = require("express");
const StorefrontRevision = require("../models/StorefrontRevision");
const validateRequest = require("../middleware/validateRequest");
const { contactEnquiryRateLimiter } = require("../middleware/rateLimiter");
const { sendContactEnquiry } = require("../services/contactEnquiryService");
const { signCatalogImage } = require("../config/gcs");

const router = express.Router();

async function image(value) {
    return value?.url ? { url: await signCatalogImage(value.url), alt: value.alt || "" } : undefined;
}

const publicLink = ({ label, href }) => ({ label, href });

router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });

function safeSupportAndPolicies(sp) {
    if (!sp || typeof sp !== "object") return null;
    return {
        contactEmails: Array.isArray(sp.contactEmails) ? sp.contactEmails.filter(Boolean) : [],
        phoneNumbers: Array.isArray(sp.phoneNumbers) ? sp.phoneNumbers.map(p => ({ label: p.label, number: p.number })) : [],
        whatsappNumber: sp.whatsappNumber || "",
        whatsappLink: sp.whatsappLink || "",
        cancellationPolicy: sp.cancellationPolicy ? {
            summary: sp.cancellationPolicy.summary || "",
            instructions: sp.cancellationPolicy.instructions || "",
            gatewayFeeNote: sp.cancellationPolicy.gatewayFeeNote || "",
            responseWindow: sp.cancellationPolicy.responseWindow || "",
        } : null,
        returnAndExchangePolicy: sp.returnAndExchangePolicy ? {
            summary: sp.returnAndExchangePolicy.summary || "",
            instructions: sp.returnAndExchangePolicy.instructions || "",
            exclusionsNote: sp.returnAndExchangePolicy.exclusionsNote || "",
            conditionRequirements: sp.returnAndExchangePolicy.conditionRequirements || "",
            hubInspectionNote: sp.returnAndExchangePolicy.hubInspectionNote || "",
            notAsShownWindowHours: sp.returnAndExchangePolicy.notAsShownWindowHours ?? null,
            damagedDefectiveWindowHours: sp.returnAndExchangePolicy.damagedDefectiveWindowHours ?? null,
            generalClaimWindowDays: sp.returnAndExchangePolicy.generalClaimWindowDays ?? null,
        } : null,
        refundPolicy: sp.refundPolicy ? {
            summary: sp.refundPolicy.summary || "",
            instructions: sp.refundPolicy.instructions || "",
            manualTransferNote: sp.refundPolicy.manualTransferNote || "",
            kycNote: sp.refundPolicy.kycNote || "",
        } : null,
        paymentPolicy: sp.paymentPolicy ? {
            codExplanation: sp.paymentPolicy.codExplanation || "",
            partialPaymentExplanation: sp.paymentPolicy.partialPaymentExplanation || "",
            prepaidExplanation: sp.paymentPolicy.prepaidExplanation || "",
        } : null,
    };
}

async function storefrontData(row) {
    const { name, logo, favicon, announcement, theme } = row.branding || {};
    const [signedLogo, signedFavicon, sections] = await Promise.all([
        image(logo), image(favicon),
        Promise.all((row.sections || []).map(async section => {
            const [desktopImage, mobileImage] = await Promise.all([image(section.desktopImage), image(section.mobileImage)]);
            const { key, type, title, description, action, references } = section;
            return { key, type, title, description, action: action && publicLink(action), references, desktopImage, mobileImage };
        })),
    ]);
    return {
        branding: { name, logo: signedLogo, favicon: signedFavicon, announcement,
            theme: theme && { primary: theme.primary, accent: theme.accent, background: theme.background, foreground: theme.foreground } },
        navigation: (row.navigation || []).map(publicLink), footerLinks: (row.footerLinks || []).map(publicLink), sections,
        supportAndPolicies: safeSupportAndPolicies(row.supportAndPolicies),
    };
}

router.get("/", async (_req, res) => {
    const row = await StorefrontRevision.findCurrent().select("branding navigation footerLinks sections supportAndPolicies").lean();
    return res.json({ success: true, revision: row ? String(row._id) : null, data: row ? await storefrontData(row) : null });
});

router.get("/support", async (_req, res) => {
    const row = await StorefrontRevision.findCurrent().select("supportAndPolicies publishedAt").lean();
    if (!row || !row.supportAndPolicies) {
        return res.json({ success: true, revision: row ? String(row._id) : null, publishedAt: row?.publishedAt || null, data: null });
    }
    return res.json({
        success: true,
        revision: String(row._id),
        publishedAt: row.publishedAt || null,
        data: safeSupportAndPolicies(row.supportAndPolicies),
    });
});

router.get("/pages/:slug", validateRequest({ params: {
    slug: { type: "string", required: true, maxLength: 120, pattern: /^[a-z0-9]+(?:-[a-z0-9]+)*$/ },
} }), async (req, res) => {
    const row = await StorefrontRevision.findCurrent().select("pages").lean();
    const page = row?.pages?.find(entry => entry.slug === req.params.slug);
    if (!page) return res.status(404).json({ success: false, message: "Published page not found" });
    const { slug, title, description, body } = page;
    return res.json({ success: true, revision: String(row._id), data: { slug, title, description, body, image: await image(page.image) } });
});

router.post("/contact", contactEnquiryRateLimiter, validateRequest({
    body: {
        name: { type: "string", required: true, nonEmpty: true, maxLength: 100 },
        email: { type: "string", required: true, maxLength: 254, pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/ },
        phone: { type: "string", maxLength: 20, pattern: /^(?:[+\d\s()-]{7,20})?$/ },
        message: { type: "string", required: true, minLength: 10, maxLength: 2000 },
    }
}), async (req, res, next) => {
    try {
        await sendContactEnquiry({
            name: req.body.name.trim(),
            email: req.body.email.trim(),
            phone: typeof req.body.phone === "string" ? req.body.phone.trim() : "",
            message: req.body.message.trim(),
        });
        return res.status(200).json({
            success: true,
            message: "Your enquiry has been sent successfully. We will get back to you shortly.",
        });
    } catch (error) {
        return next(error);
    }
});

module.exports = router;
module.exports.storefrontData = storefrontData;
