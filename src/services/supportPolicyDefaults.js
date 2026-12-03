const VERIFIED_SUPPORT_AND_POLICIES = Object.freeze({
    contactEmails: [
        "support@krishibhandar.com",
        "support@essentialbiosciences.com",
    ],
    phoneNumbers: [
        { label: "Sales & Orders", number: "+919399022060" },
        { label: "Farmer Support", number: "+919098544263" },
    ],
    whatsappNumber: "+919399022060",
    whatsappLink: "https://wa.me/919399022060",
    cancellationPolicy: {
        summary: "Order cancellations are handled offline by our support team before dispatch.",
        instructions: "Contact customer support via WhatsApp, phone, or email before your order is dispatched. Online self-service cancellation is not available.",
        gatewayFeeNote: "When an online-paid order is cancelled without a qualifying reason, a conditional 3% gateway fee plus applicable GST may be deducted if enabled by store policy.",
        responseWindow: "Before dispatch",
    },
    returnAndExchangePolicy: {
        summary: "Returns and exchanges are reviewed offline by customer support within the applicable claim window.",
        instructions: "Email customer support with your order number, issue description, and receipt date. Approved returns are manifested to our company hub for physical inspection—never ship returns to the manufacturer. Exchanges are reviewed manually by support.",
        exclusionsNote: "Seeds and Live Plants are non-refundable.",
        conditionRequirements: "Returned items must be unused, undamaged, in original packaging, and accompanied by the original invoice/receipt.",
        hubInspectionNote: "Refunds or exchanges for returned parcels are approved only after the parcel reaches the company hub and passes inspection.",
        notAsShownWindowHours: 24,
        damagedDefectiveWindowHours: 48,
        generalClaimWindowDays: 7,
    },
    refundPolicy: {
        summary: "Approved refunds are settled via manual bank transfer after support review.",
        instructions: "Our support team coordinates any required verification offline over email and records the manual bank transfer once approved.",
        manualTransferNote: "Refunds are processed as manual bank transfers recorded by Admin; no automated gateway refund is issued.",
        kycNote: "Do not upload Aadhaar, PAN, cancelled cheque, or passbook documents on the website; support coordinates verification offline if required.",
    },
    paymentPolicy: {
        codExplanation: "Cash on Delivery (COD): 100% of the order balance is collected offline at delivery.",
        partialPaymentExplanation: "Partial Payment: Pay the configured online advance (default 10%, rounded to the nearest whole rupee) via Razorpay at checkout, and pay the remaining balance offline at delivery.",
        prepaidExplanation: "Prepaid: Pay 100% online via Razorpay at checkout.",
    },
});

module.exports = { VERIFIED_SUPPORT_AND_POLICIES };
