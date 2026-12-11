const errorResponse = {
    description: "Request failed",
    content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
};

const jsonBody = (schema, required = true) => ({
    required,
    content: { "application/json": { schema: { $ref: `#/components/schemas/${schema}` } } },
});

const response = (description, schema = "ApiSuccess") => ({
    description,
    content: { "application/json": { schema: { $ref: `#/components/schemas/${schema}` } } },
});

const idParam = (name, description = "Resource identifier") => ({
    name,
    in: "path",
    required: true,
    description,
    schema: { type: "string" },
});
const addressIdParam = { ...idParam("addressId", "MongoDB subdocument address identifier"), schema: { type: "string", pattern: "^[a-fA-F0-9]{24}$" } };
const customerAddressProperties = {
    firstName: { type: "string", maxLength: 255 }, lastName: { type: "string", maxLength: 255 },
    phoneNumber: { type: "string", maxLength: 16 }, addressLine1: { type: "string", minLength: 1, maxLength: 255 },
    addressLine2: { type: "string", maxLength: 255 }, villageArea: { type: "string", maxLength: 120 },
    city: { type: "string", minLength: 1, maxLength: 120 }, state: { type: "string", minLength: 1, maxLength: 120 },
    pincode: { type: "string", pattern: "^[0-9]{6}$" }, country: { type: "string", minLength: 2, maxLength: 2 },
    isDefault: { type: "boolean" },
};

const pagination = (maxLimit = 250) => [
    { name: "page", in: "query", required: false, schema: { type: "integer", minimum: 1, default: 1 } },
    { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: maxLimit } },
];

const bearer = [{ BearerAuth: [] }];
const optionalBearer = [{}, { BearerAuth: [] }];
const commonErrors = {
    "400": errorResponse,
    "401": errorResponse,
    "403": errorResponse,
    "404": errorResponse,
    "413": errorResponse,
    "429": errorResponse,
    "500": errorResponse,
    "502": errorResponse,
    "503": errorResponse,
    "504": errorResponse,
};

const paymentWebhook = { post: {
    tags: ["Orders"], summary: "Receive a signed Razorpay event", security: [],
    description: "HMAC SHA256 validates the original request bytes using the configured webhook secret. Provider event IDs (x-razorpay-event-id or payload SHA-256 fallback) are persisted and uniquely deduplicated in MongoDB before lifecycle mutation; duplicate processed events return 200 { status: 'ok', duplicate: true } without re-mutating state, and failed durable processing returns a retryable error instead of acknowledging. Payment and refund IDs are verified with Razorpay before mutation. Shared transactional settlement prevents duplicate capture, cart consumption and counter increments across callback/webhook retries. Stale events do not regress captured or refunded state. A late capture records a durable refund intent; retries use the same provider idempotency key and body. Unsupported event types are acknowledged without mutation.",
    parameters: [{ name: "x-razorpay-signature", in: "header", required: true, schema: { type: "string" } },
        { name: "x-razorpay-event-id", in: "header", required: false, schema: { type: "string", maxLength: 128 } }],
    requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["event", "payload"], properties: { event: { type: "string" }, payload: { type: "object", additionalProperties: true } } } } } },
    responses: { "200": response("Event applied or safely replayed"), "409": errorResponse, ...commonErrors },
} };

const openapi = {
    openapi: "3.0.3",
    info: {
        title: "Krishi Bhandar Customer API",
        version: "1.0.0",
        description: "Customer storefront, public catalog, checkout, payment confirmation, signed webhooks, and the integrated administrator authentication and dashboard routes. Schemas describe current route/controller behavior.",
    },
    servers: [{ url: "/", description: "Current API origin" }],
    tags: [
        { name: "Catalog" }, { name: "Authentication" }, { name: "Customer" },
        { name: "Cart" }, { name: "Coupons" }, { name: "Reviews" },
        { name: "Orders" }, { name: "Media" }, { name: "Wishlist" }, { name: "Blogs" }, { name: "Admin Dashboard" }, { name: "Admin Products" }, { name: "Admin Categories" }, { name: "Admin Collections" },
    ],
    paths: {
        "/api/storefront": { get: {
            tags: ["Catalog"], security: [], summary: "Read the active storefront revision",
            description: "Returns the current published branding, navigation, footer links and sections. A null revision and data mean the client should use its default storefront. Scheduled and expired revisions are evaluated at request time.",
            responses: { "200": response("Published storefront or default selection"), ...commonErrors },
        } },
        "/api/storefront/pages/{slug}": { get: {
            tags: ["Catalog"], security: [], summary: "Read a published storefront page",
            parameters: [idParam("slug")],
            responses: { "200": response("A page from the active storefront revision"), ...commonErrors },
        } },
        "/api/admin/storefront": {
            get: { tags: ["Catalog"], security: bearer, summary: "List storefront revisions", parameters: pagination(25).slice(0, 1), responses: { "200": response("Revision history"), ...commonErrors } },
            post: { tags: ["Catalog"], security: bearer, summary: "Create a storefront draft", requestBody: jsonBody("StorefrontContent"), responses: { "201": response("Draft created"), ...commonErrors } },
        },
        "/api/admin/storefront/{id}": {
            get: { tags: ["Catalog"], security: bearer, summary: "Read a stored revision", parameters: [idParam("id")], responses: { "200": response("Stored revision"), ...commonErrors } },
            patch: { tags: ["Catalog"], security: bearer, summary: "Update an unpublished draft", parameters: [idParam("id")],
                requestBody: jsonBody("StorefrontDraftUpdate"), responses: { "200": response("Draft updated"), "409": errorResponse, ...commonErrors } },
        },
        "/api/admin/storefront/{id}/preview": { get: {
            tags: ["Catalog"], security: bearer, summary: "Preview a revision with signed media", parameters: [idParam("id")],
            responses: { "200": response("Private preview"), ...commonErrors },
        } },
        "/api/admin/storefront/{id}/clone": { post: {
            tags: ["Catalog"], security: bearer, summary: "Copy an earlier revision into a new draft", parameters: [idParam("id")],
            responses: { "201": response("Draft copied"), ...commonErrors },
        } },
        "/api/admin/storefront/{id}/publish": { post: {
            tags: ["Catalog"], security: bearer, summary: "Publish now or schedule the draft", parameters: [idParam("id")],
            requestBody: jsonBody("StorefrontPublication"), responses: { "200": response("Revision published or scheduled"), "409": errorResponse, ...commonErrors },
        } },
        "/api/admin/storefront/{id}/archive": { post: {
            tags: ["Catalog"], security: bearer, summary: "Archive a revision or cancel a scheduled publication", parameters: [idParam("id")],
            requestBody: jsonBody("StorefrontVersion"), responses: { "200": response("Revision archived"), "409": errorResponse, ...commonErrors },
        } },
        "/api/admin/pricing-policy": {
            get: {
                tags: ["Admin Dashboard"], security: bearer, summary: "Get active pricing and charge policy (admin only)",
                description: "Admin only. Returns the versioned pricing policy (badge rounding, partial payment percentage/rounding, inclusive tax mode, shipping/COD modes, mixed-cart strategies) and recent audit entries. Customers receive 403.",
                responses: { "200": response("Active pricing policy", "PricingPolicyResponse"), "403": errorResponse, ...commonErrors },
            },
            put: {
                tags: ["Admin Dashboard"], security: bearer, summary: "Update pricing and charge policy (admin only)",
                description: "Admin only. Updates bounded pricing/charge policy fields with optimistic concurrency (version), increments policyVersion (invalidating affected unused checkout quotes), and writes a PricingPolicyAudit record. Cancellation deductions remain disabled unless a fee GST percentage and fee-applicable reason codes are explicitly configured.",
                requestBody: jsonBody("PricingPolicyUpdateRequest"),
                responses: { "200": response("Updated pricing policy", "PricingPolicyResponse"), "403": errorResponse, "409": errorResponse, ...commonErrors },
            },
        },
        "/api/checkout/serviceability": { get: {
            tags: ["Catalog"], security: [], summary: "Check indicative Shiprocket availability",
            description: "Checks availability for a configured sample shipment. It does not quote delivery fees or guarantee checkout eligibility. Returns 503 if configuration or required dependencies are unavailable.",
            parameters: [
                { name: "pincode", in: "query", required: true, schema: { type: "string", pattern: "^[1-9][0-9]{5}$" } },
                { name: "cod", in: "query", schema: { type: "boolean", default: false } },
            ],
            responses: { "200": response("Indicative result", "ServiceabilityResponse"), ...commonErrors },
        } },
        "/api/checkout/quote": { post: {
            tags: ["Orders"], security: bearer, summary: "Compute an authoritative checkout quote",
            description: "Customer only, rate-limited per customer and IP, with Cache-Control: private, no-store. Reads current catalog pricing, stock, package weight/dimensions, payment eligibility, coupon rules, and the configured shipping quote provider (CHECKOUT_SHIPPING_PROVIDER=shiprocket|velocity) without mutating stock, cart, or coupon counters. Persists a 15-minute single-use quoteId bound to checkoutMode, item, address, coupon, paymentType, and package-measurement hashes. BUY_NOW quotes contain exactly one product pack and never read or mutate the customer's cart. Stable error codes: SHIPPING_QUOTE_UNCONFIGURED (503), SHIPPING_QUOTE_UNAVAILABLE (503), SHIPPING_QUOTE_INVALID (502), SHIPPING_NO_VALID_RATE (502), DELIVERY_UNSERVICEABLE (409), PACKAGE_DATA_INCOMPLETE (409), QUOTE_RATE_LIMITED (429).",
            requestBody: jsonBody("CheckoutQuoteRequest"),
            responses: { "201": response("Checkout quote", "CheckoutQuoteResponse"), "409": errorResponse, "429": errorResponse, "502": errorResponse, "503": errorResponse, ...commonErrors },
        } },
        "/": { get: { tags: ["Catalog"], summary: "API liveness", responses: { "200": response("API process is responding"), "500": errorResponse } } },
        "/health/live": { get: { tags: ["Catalog"], summary: "Process liveness probe", responses: { "200": response("Process is live") } } },
        "/health/ready": { get: { tags: ["Catalog"], summary: "Dependency readiness probe", description: "Reports MongoDB and Redis readiness, GCS bucket configuration, and safe shippingQuote/razorpay configuration status (without exposing secrets).", responses: { "200": response("Required dependencies are configured and connected"), "503": errorResponse } } },
        "/api/dashboard/stats": { get: {
            tags: ["Admin Dashboard"], summary: "Load the admin dashboard", security: bearer,
            description: "IST calendar ranges (default last 7 days), current inventory and all-date attention backlog. Order and online-capture totals use order creation date; gateway refunds use the provider-observed refund amount. Manual bank-transfer refunds are reported separately: completed transfers use transfer completion date, while unsettled refunds are current all-time backlog. Net online captured excludes COD and provider-observed gateway refunds. COD due is the recorded due at order placement; COD collected is recorded separately. Readiness flags for GCS and external providers indicate configuration only, not a successful live access/merchant test. The page parameter applies to each list, with 10 records per list. List search and status filters do not change summary metrics. The admin session WebSocket sends dashboard.changed as a refresh hint.",
            parameters: [
                { name: "period", in: "query", schema: { type: "string", enum: ["today", "7d", "30d", "custom"], default: "7d" } },
                { name: "from", in: "query", description: "Required with custom period; inclusive IST date", schema: { type: "string", format: "date" } },
                { name: "to", in: "query", description: "Required with custom period; inclusive IST date, no later than today; maximum 366 days", schema: { type: "string", format: "date" } },
                { name: "search", in: "query", schema: { type: "string", maxLength: 100 } },
                { name: "page", in: "query", schema: { type: "integer", minimum: 1, maximum: 99999, default: 1 } },
                { name: "status", in: "query", schema: { type: "string", enum: ["PENDING", "CONFIRMED", "SHIPPED", "DELIVERED", "CANCELLED", "REFUNDED", "HOLD", "FAILED"] } },
                { name: "attention", in: "query", schema: { type: "string", enum: ["HOLD", "PENDING_FULFILLMENT", "RETURN_REQUESTED"] } },
                { name: "stock", in: "query", schema: { type: "string", enum: ["all", "out"], default: "all" } },
            ],
            responses: { "200": response("Dashboard metrics and bounded lists", "AdminDashboardResponse"), ...commonErrors },
        } },
        "/api/products/admin": { get: {
            tags: ["Admin Products"], summary: "List products for administration", security: bearer,
            description: "Parent category and collection filters include all embedded children. A child ID selects that child alone. OUT_OF_STOCK means no active variant has positive stock.",
            parameters: [
                { name: "page", in: "query", schema: { type: "integer", minimum: 1, default: 1 } },
                { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 500, default: 50 } },
                { name: "status", in: "query", schema: { type: "string", enum: ["ALL", "ACTIVE", "INACTIVE", "DRAFT"] } },
                { name: "availability", in: "query", schema: { type: "string", enum: ["IN_STOCK", "OUT_OF_STOCK", "LOW_STOCK"] } },
                { name: "includeDeleted", in: "query", schema: { type: "boolean", default: false } },
                { name: "featured", in: "query", schema: { type: "boolean" } },
                { name: "categoryId", in: "query", schema: { type: "string", pattern: "^[a-fA-F0-9]{24}$" } },
                { name: "collectionId", in: "query", schema: { type: "string", pattern: "^[a-fA-F0-9]{24}$" } },
                { name: "search", in: "query", schema: { type: "string", maxLength: 200 } },
                { name: "sort", in: "query", schema: { type: "string", enum: ["newest", "oldest", "title_asc", "title_desc", "featured", "stock_asc", "stock_desc"] } },
            ], responses: { "200": response("Paged product list including inactive variants", "AdminProductPageResponse"), ...commonErrors },
        } },
        "/api/products/admin/{id}": { get: {
            tags: ["Admin Products"], summary: "Get product details for administration", security: bearer, parameters: [idParam("id")],
            responses: { "200": response("Full product including inactive variants", "AdminProductResponse"), "404": errorResponse, ...commonErrors },
        } },
        "/api/products/admin/featured-layout": {
            get: { tags: ["Admin Products"], summary: "Read the current featured layout", security: bearer,
                responses: { "200": response("Eligible products and their layout revision", "AdminFeaturedLayoutResponse"), "409": errorResponse, ...commonErrors } },
            put: { tags: ["Admin Products"], summary: "Save the featured layout", security: bearer,
                description: "Submit the entire eligible list in display order and the revision from the read endpoint. A stale revision or changed set returns 409. The storefront uses this order with featured=true and sort=featured.",
                requestBody: jsonBody("AdminFeaturedLayoutWrite"), responses: { "200": response("Revised featured layout", "AdminFeaturedLayoutSaved"), "409": errorResponse, ...commonErrors } },
        },
        "/api/products/admin/{id}/featured": { patch: {
            tags: ["Admin Products"], summary: "Set featured status", security: bearer, parameters: [idParam("id")],
            requestBody: jsonBody("ProductFeaturedRequest"), responses: { "200": response("Featured state updated", "AdminProductResponse"), "404": errorResponse, "409": errorResponse, ...commonErrors },
        } },
        "/api/products/admin/{id}/restore": { patch: {
            tags: ["Admin Products"], summary: "Restore a soft-deleted product", security: bearer, parameters: [idParam("id")],
            description: "Restores the record without publishing or featuring it. Products with a valid active default variant are restored as INACTIVE; otherwise they are restored as DRAFT with variants inactive for Admin review.",
            responses: { "200": response("Product restored for Admin review", "AdminProductResponse"), "404": errorResponse, "409": errorResponse, ...commonErrors },
        } },
        "/api/products/admin/{id}/variants/{variantId}/stock-adjustments": {
            get: { tags: ["Admin Products"], summary: "List variant stock history", security: bearer,
                parameters: [idParam("id"), idParam("variantId"), { name: "page", in: "query", schema: { type: "integer", minimum: 1 } }, { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100 } }],
                responses: { "200": response("Paged immutable inventory history", "InventoryAdjustmentPageResponse"), "404": errorResponse, ...commonErrors } },
            post: { tags: ["Admin Products"], summary: "Adjust variant stock", security: bearer,
                description: "Updates stock and creates the immutable history record in one MongoDB transaction. Requires a replica-set or sharded deployment. adjustmentId is a UUID idempotency key.",
                parameters: [idParam("id"), idParam("variantId")], requestBody: jsonBody("InventoryAdjustmentRequest"),
                responses: { "201": response("Stock adjusted and history recorded"), "200": response("Idempotent replay without a second stock change"), "404": errorResponse, "409": errorResponse, ...commonErrors } },
        },
        "/api/products": { get: {
            tags: ["Catalog"], summary: "List products", parameters: [
                ...pagination(500),
                { name: "search", in: "query", schema: { type: "string", maxLength: 200 } },
                { name: "featured", in: "query", schema: { type: "boolean", enum: [true] } },
                { name: "technical", in: "query", description: "When true, matches search terms against technicalName if present, or falls back to description and catalog fields if technicalName is unpopulated, prioritizing explicit technicalName matches first. Public results contain ACTIVE, non-deleted products and active variants only.", schema: { type: "boolean" } },
                { name: "category", in: "query", schema: { type: "string", maxLength: 120 } },
                { name: "categoryId", in: "query", schema: { type: "string", maxLength: 64 } },
                { name: "collection", in: "query", schema: { type: "string", maxLength: 120 } },
                { name: "collectionId", in: "query", schema: { type: "string", maxLength: 64 } },
                { name: "buy1get1", in: "query", schema: { type: "boolean" } },
                { name: "status", in: "query", schema: { type: "string", maxLength: 32 } },
                { name: "sort", in: "query", schema: { type: "string", enum: ["price_asc", "price_desc", "title_asc", "title_desc", "a-z", "z-a", "oldest", "newest", "featured"] } },
            ], responses: { "200": response("Product page", "ProductListResponse"), ...commonErrors },
        }, post: {
            tags: ["Admin Products"], summary: "Create a product (admin only)", security: bearer,
            description: "The backend generates a missing slug and assigns each variant a SKU in the form <product ObjectId>-v<index>. New variants start at zero stock. Use the stock adjustment API to add opening inventory.",
            requestBody: jsonBody("AdminProductWriteRequest"), responses: { "201": response("Product created", "AdminProductResponse"), ...commonErrors },
        } },
        "/api/products/category/{categoryId}": { get: {
            tags: ["Catalog"], summary: "List products by category", parameters: [idParam("categoryId"), ...pagination(500)],
            responses: { "200": response("Product page", "ProductListResponse"), ...commonErrors },
        } },
        "/api/products/{handle}": { get: {
            tags: ["Catalog"], summary: "Get active product by slug or ObjectId", parameters: [idParam("handle", "Product slug or ObjectId; route parameter name retained for compatibility")],
            responses: { "200": response("Product details"), ...commonErrors },
        }, put: {
            tags: ["Admin Products"], summary: "Update a product (admin only)", security: bearer, parameters: [idParam("handle", "Product ObjectId")],
            description: "Stock changes must use the audited stock-adjustment API. Variants referenced by orders or inventory history cannot be removed; deactivate them instead.",
            requestBody: jsonBody("AdminProductWriteRequest"), responses: { "200": response("Product updated", "AdminProductResponse"), "409": errorResponse, ...commonErrors },
        }, delete: {
            tags: ["Admin Products"], summary: "Soft-delete a product (admin only)", security: bearer, parameters: [idParam("handle", "Product ObjectId")],
            responses: { "200": response("Product soft-deleted"), ...commonErrors },
        } },
        "/api/upload/banner": { post: {
            tags: ["Admin Banners"], summary: "Upload banner image to the dedicated banner GCS bucket",
            description: "Admin only. Stages one PNG, JPEG, or WebP in the placement folder as full (up to 1600 px) and medium (up to 800 px). Save both image fields to attach them. Unattached files are eligible for cleanup after 24 hours.",
            security: bearer,
            responses: { "201": response("Signed banner previews and canonical object URLs", "BannerMediaUploadResponse"), ...commonErrors }
        } },
        "/api/upload/taxonomy/{slot}": { post: {
            tags: ["Admin Categories", "Admin Collections"], summary: "Upload a catalog taxonomy image", security: bearer,
            description: "Accepts one JPEG, PNG, or WebP up to 8 MiB. Card and icon slots use up to 800 px and wide slots use up to 1600 px. The preview URL is signed for six hours. Saving the canonical reference attaches the image.",
            parameters: [{ ...idParam("slot"), schema: { type: "string", enum: ["category-banner", "category-main", "category-icon", "collection-banner", "collection-main", "collection-strip", "subcollection-image"] } }],
            requestBody: { required: true, content: { "multipart/form-data": { schema: { type: "object", required: ["file"], properties: { file: { type: "string", format: "binary" } } } } } },
            responses: { "201": { description: "Image uploaded", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" }, url: { type: "string", format: "uri" } } } } } }, ...commonErrors }
        } },
        "/api/upload/taxonomy/category-catalogue": { post: {
            tags: ["Admin Categories"], summary: "Upload a category catalogue PDF", security: bearer,
            description: "Accepts one PDF up to 10 MiB. url is a six-hour signed download and objectUrl is the canonical private GCS reference. Save either as cataloguePdf on the category.",
            requestBody: { required: true, content: { "multipart/form-data": { schema: { type: "object", required: ["file"], properties: { file: { type: "string", format: "binary" } } } } } },
            responses: { "201": response("Catalogue PDF uploaded", "CategoryCatalogueUploadResponse"), ...commonErrors },
        } },
        "/api/categories/admin": { get: {
            tags: ["Admin Categories"], summary: "List categories for administration", security: bearer,
            description: "Includes active and inactive parent categories and every embedded subcategory. Product counts are calculated from MongoDB. Results are paged and capped at 500 per request.",
            parameters: [...pagination(500), { name: "status", in: "query", schema: { type: "string", enum: ["ALL", "ACTIVE", "INACTIVE"] } }, { name: "search", in: "query", schema: { type: "string", maxLength: 200 } }, { name: "sort", in: "query", schema: { type: "string", enum: ["display_order", "name_asc", "name_desc", "newest"] } }],
            responses: { "200": response("Paged admin category list", "AdminCategoryPageResponse"), ...commonErrors },
        } },
        "/api/categories/admin/{id}": { get: { tags: ["Admin Categories"], summary: "Get a category for administration", security: bearer, parameters: [{ ...idParam("id", "Category ObjectId"), schema: { type: "string", pattern: "^[a-fA-F0-9]{24}$" } }], responses: { "200": response("Category and complete subcategory hierarchy", "CategoryDetailResponse"), ...commonErrors } } },
        "/api/categories": { get: { tags: ["Catalog"], summary: "List active categories", description: "Returns active parent categories in display order. Inactive embedded subcategories are omitted.", responses: { "200": response("Category list", "CategoryListResponse"), ...commonErrors } }, post: { tags: ["Admin Categories"], summary: "Create a category", description: "Category and subcategory slugs share one global uniqueness namespace. A duplicate returns 409 SLUG_CONFLICT.", security: bearer, requestBody: jsonBody("CategoryWriteRequest"), responses: { "201": response("Category created", "CategoryDetailResponse"), "409": errorResponse, ...commonErrors } } },
        "/api/categories/{id}": { get: { tags: ["Catalog"], summary: "Get an active category or embedded subcategory", parameters: [idParam("id", "Parent or embedded subcategory ObjectId or slug")], responses: { "200": response("Category details", "CategoryDetailResponse"), ...commonErrors } }, put: { tags: ["Admin Categories"], summary: "Update category fields and subcategory hierarchy", description: "409 codes include SLUG_CONFLICT, CATEGORY_VERSION_CONFLICT, VERSION_CONFLICT, and SUBCATEGORY_IN_USE.", security: bearer, parameters: [idParam("id", "Category ObjectId")], requestBody: jsonBody("CategoryWriteRequest"), responses: { "200": response("Category updated", "CategoryDetailResponse"), "409": errorResponse, ...commonErrors } }, delete: { tags: ["Admin Categories"], summary: "Delete an unreferenced category", security: bearer, parameters: [idParam("id", "Category ObjectId")], responses: { "200": response("Category deleted"), "409": errorResponse, ...commonErrors } } },
        "/api/collections/admin": { get: {
            tags: ["Admin Collections"], summary: "List collections for administration", security: bearer,
            description: "Includes active and inactive parent collections and every embedded subcollection. Product counts are calculated from MongoDB. Results are paged and capped at 500 per request.",
            parameters: [...pagination(500), { name: "status", in: "query", schema: { type: "string", enum: ["ALL", "ACTIVE", "INACTIVE"] } }, { name: "search", in: "query", schema: { type: "string", maxLength: 200 } }, { name: "sort", in: "query", schema: { type: "string", enum: ["priority", "name_asc", "name_desc", "oldest"] } }],
            responses: { "200": response("Paged admin collection list", "AdminCollectionPageResponse"), ...commonErrors },
        } },
        "/api/collections/admin/{id}": { get: { tags: ["Admin Collections"], summary: "Get a collection for administration", security: bearer, parameters: [{ ...idParam("id", "Collection ObjectId"), schema: { type: "string", pattern: "^[a-fA-F0-9]{24}$" } }], responses: { "200": response("Collection and complete subcollection hierarchy", "CollectionDetailResponse"), ...commonErrors } } },
        "/api/collections": { get: { tags: ["Catalog"], summary: "List active collections", description: "Returns active parent collections in priority order with response-only product counts. Inactive embedded subcollections are omitted.", responses: { "200": response("Collection list", "CollectionListResponse"), ...commonErrors } }, post: { tags: ["Admin Collections"], summary: "Create a collection", description: "Collection and subcollection slugs share one global uniqueness namespace. A duplicate returns 409 SLUG_CONFLICT.", security: bearer, requestBody: jsonBody("CollectionWriteRequest"), responses: { "201": response("Collection created", "CollectionDetailResponse"), "409": errorResponse, ...commonErrors } } },
        "/api/collections/{id}/products": { put: { tags: ["Admin Collections"], summary: "Replace products assigned to a collection or subcollection", description: "Product membership is stored in each existing product's assignedCollections field. The request is atomic, accepts up to 3000 non-deleted product IDs, and does not create a collection.", security: bearer, parameters: [{ ...idParam("id", "Collection or embedded subcollection ObjectId"), schema: { type: "string", pattern: "^[a-fA-F0-9]{24}$" } }], requestBody: jsonBody("CollectionProductsRequest"), responses: { "200": response("Product assignments replaced"), "409": errorResponse, ...commonErrors } } },
        "/api/collections/{slug}": { get: { tags: ["Catalog"], summary: "Get an active collection or embedded subcollection", parameters: [idParam("slug", "Parent or embedded subcollection ObjectId or globally unique slug")], responses: { "200": response("Collection details", "CollectionDetailResponse"), ...commonErrors } }, put: { tags: ["Admin Collections"], summary: "Update collection fields and subcollection hierarchy", description: "409 codes include SLUG_CONFLICT, COLLECTION_VERSION_CONFLICT, VERSION_CONFLICT, and SUBCOLLECTION_IN_USE.", security: bearer, parameters: [idParam("slug", "Collection ObjectId")], requestBody: jsonBody("CollectionWriteRequest"), responses: { "200": response("Collection updated", "CollectionDetailResponse"), "409": errorResponse, ...commonErrors } }, delete: { tags: ["Admin Collections"], summary: "Delete an unreferenced collection", security: bearer, parameters: [idParam("slug", "Collection ObjectId")], responses: { "200": response("Collection deleted"), "409": errorResponse, ...commonErrors } } },
        "/api/banners": { get: {
            tags: ["Catalog"], summary: "List active banners",
            description: "Returns active banners ordered by displayOrder, createdAt, and ID. Saved type and linkType values are uppercase.",
            parameters: [{ name: "type", in: "query", schema: { type: "string", pattern: "^[a-zA-Z0-9_ -]{2,40}$" } }],
            responses: { "200": response("Banner list", "ListResponse"), ...commonErrors },
        }, post: {
            tags: ["Catalog"], summary: "Create a banner (admin only)", security: bearer,
            requestBody: jsonBody("BannerRequest"), responses: { "201": response("Banner created"), ...commonErrors }
        } },
        "/api/banners/{id}": {
            put: { tags: ["Catalog"], summary: "Update a banner (admin only)", security: bearer, parameters: [idParam("id")],
                requestBody: jsonBody("BannerUpdateRequest"), responses: { "200": response("Banner updated"), ...commonErrors } },
            delete: { tags: ["Catalog"], summary: "Delete a banner (admin only)", security: bearer, parameters: [idParam("id")],
                responses: { "200": response("Banner deleted"), ...commonErrors } }
        },
        "/api/coupons": { get: {
            tags: ["Coupons"], summary: "List coupons", parameters: [
                ...pagination(250),
                { name: "status", in: "query", schema: { type: "string", enum: ["ACTIVE", "INACTIVE", "EXPIRED"] } },
                { name: "search", in: "query", schema: { type: "string", maxLength: 200 } },
            ], responses: { "200": response("Coupon page", "CouponListResponse"), ...commonErrors },
        }, post: {
            tags: ["Admin Coupons"], summary: "Create a coupon", security: bearer,
            requestBody: jsonBody("CouponCreate"), responses: { "201": response("Created coupon", "CouponWriteResponse"), "409": errorResponse, ...commonErrors }
        } },
        "/api/coupons/admin/list": { get: {
            tags: ["Admin Coupons"], summary: "List admin coupons", security: bearer,
            description: "Returns every saved coupon unless filtered. An elapsed end date or explicit EXPIRED status takes precedence; an active future coupon is SCHEDULED.",
            parameters: [
                { name: "page", in: "query", schema: { type: "integer", minimum: 1, maximum: 1000, default: 1 } },
                { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 20 } },
                { name: "search", in: "query", schema: { type: "string", maxLength: 64 } },
                { name: "status", in: "query", schema: { type: "string", enum: ["ACTIVE", "INACTIVE", "SCHEDULED", "EXPIRED"] } },
            ],
            responses: { "200": response("Admin coupon page", "AdminCouponPage"), ...commonErrors }
        } },
        "/api/coupons/{code}": {
            get: { tags: ["Coupons"], summary: "Get coupon by code", parameters: [idParam("code")], responses: { "200": response("Coupon details"), ...commonErrors } },
            put: { tags: ["Admin Coupons"], summary: "Update a coupon by ID or code", security: bearer, parameters: [idParam("code")],
                requestBody: jsonBody("CouponWrite"), responses: { "200": response("Updated coupon", "CouponWriteResponse"), "409": errorResponse, ...commonErrors } },
            delete: { tags: ["Admin Coupons"], summary: "Delete a coupon by ID or code", security: bearer, parameters: [idParam("code")],
                responses: { "200": response("Coupon deleted"), ...commonErrors } }
        },
        "/api/auth/login": { post: {
            tags: ["Authentication"], summary: "Sign in the administrator with email and password",
            requestBody: jsonBody("AdminLoginRequest"), responses: { "200": response("Admin session created", "AdminLoginResponse"), ...commonErrors },
        } },
        "/api/auth/admin/me": { get: {
            tags: ["Authentication"], summary: "Get the signed-in administrator identity", security: bearer,
            responses: { "200": response("Current administrator identity", "AdminIdentityResponse"), ...commonErrors },
        } },
        "/api/auth/admin/logout": { post: {
            tags: ["Authentication"], summary: "Revoke the signed-in administrator session", security: bearer,
            description: "Revokes only the bearer token used for this request. Administrator sessions do not use the customer refresh-cookie flow.",
            responses: { "200": response("Administrator session revoked"), ...commonErrors },
        } },
        "/api/auth/admin/change-password": { post: {
            tags: ["Authentication"], summary: "Change the signed-in administrator's password", security: bearer,
            description: "Provide the current password and a new password. Incorrect current passwords return 400 and preserve the session. A successful change invalidates existing sessions and outstanding reset tokens.",
            requestBody: jsonBody("AdminChangePasswordRequest"), responses: { "200": response("Admin password changed"), "409": errorResponse, ...commonErrors },
        } },
        "/api/auth/admin/forgot-password": { post: {
            tags: ["Authentication"], summary: "Request an administrator password reset",
            description: "Sends a one-time link to the registered admin email when ADMIN_RESET_SMTP_URL, ADMIN_RESET_FROM_EMAIL and ADMIN_PASSWORD_RESET_URL are configured. The link targets the Flutter hash route #/reset-password and carries email and token in its URL fragment query. The token expires after 15 minutes. There is a separate limit of three reset requests per email per minute. With email delivery unconfigured, development prints the token to the backend console and other environments return 503.",
            requestBody: jsonBody("PasswordResetRequest"), responses: { "200": response("Generic password reset response"), ...commonErrors },
        } },
        "/api/auth/admin/reset-password": { post: {
            tags: ["Authentication"], summary: "Reset the administrator password using a one-time token",
            description: "Submit the email and one-time token from the reset link. A successful reset invalidates all previously issued administrator sessions.",
            requestBody: jsonBody("AdminResetPasswordRequest"), responses: { "200": response("Admin password reset"), ...commonErrors },
        } },
        "/api/auth/send-otp": { post: {
            tags: ["Authentication"], summary: "Request a customer OTP", requestBody: jsonBody("SendOtpRequest"),
            description: "OTP values are never returned in API responses. When NODE_ENV=development and OTP_DELIVERY_MODE=console (or the development default), check the backend console. Console delivery is rejected outside development. Enforces distributed Redis throttling per phone (60s cooldown, 5/10m), per trusted client IP (15/10m behind TRUST_PROXY), and global SMS budget (500/1h), returning 429 with Retry-After and OTP_COOLDOWN_ACTIVE or OTP_RATE_LIMITED. Returns 202 if Airtel delivery outcome is uncertain (e.g., timeout), 502 on confirmed Airtel rejection, and 503 if Redis or Airtel configuration is unavailable.",
            responses: { "200": response("OTP delivery request accepted"), "202": response("OTP delivery outcome unconfirmed; challenge retained"), ...commonErrors, "502": errorResponse },
        } },
        "/api/auth/verify-otp": { post: {
            tags: ["Authentication"], summary: "Verify customer OTP and create a session", requestBody: jsonBody("VerifyOtpRequest"),
            description: "Consumes the single-use challenge atomically in Redis and enforces a 5-attempt limit per challenge plus per-phone/per-IP rate limits. Creates an ACTIVE CUSTOMER record if needed. BLOCKED accounts receive 403 ACCOUNT_BLOCKED; permanently SUSPENDED accounts receive 403 ACCOUNT_SUSPENDED. Sets the HttpOnly kb_customer_refresh cookie and returns bearer token and csrfToken only for ACTIVE customers.",
            responses: { "200": response("Customer session created", "AuthResponse"), ...commonErrors },
        } },
        "/api/auth/customer-login": { post: {
            tags: ["Authentication"], summary: "Sign in a customer with email and password", requestBody: jsonBody("CustomerPasswordLoginRequest"),
            description: "Supports active CUSTOMER accounts with a configured passwordHash. Customer password setup, email verification, and production password-reset delivery are pending a product decision and approved email delivery configuration.",
            responses: { "200": response("Customer session created", "AuthResponse"), ...commonErrors },
        } },
        "/api/auth/password-reset/request": { post: {
            tags: ["Authentication"], summary: "Request a customer password reset", requestBody: jsonBody("PasswordResetRequest"),
            description: "Development-only preview flow; returns 503 outside NODE_ENV=development until customer email ownership verification and an approved customer email delivery provider are configured.",
            responses: { "200": response("Generic password reset response"), ...commonErrors },
        } },
        "/api/auth/password-reset/confirm": { post: {
            tags: ["Authentication"], summary: "Set a new customer password", requestBody: jsonBody("PasswordResetConfirmRequest"),
            description: "Validates a one-time reset token, updates passwordHash, and revokes all active customer sessions and refresh families. Production reset token delivery is unavailable until customer email delivery is approved.",
            responses: { "200": response("Password reset completed"), ...commonErrors },
        } },
        "/api/auth/refresh": { post: {
            tags: ["Authentication"], summary: "Rotate the customer refresh token and issue a new access token",
            description: "Customer-only. The refresh token is set as an HttpOnly cookie and is rotated on each successful call. Send the csrfToken returned at login/refresh in X-CSRF-Token. Simultaneous in-flight refreshes for the same family return 409 REFRESH_IN_PROGRESS with Retry-After: 1 without revoking the fresh session. Sequential reuse of a rotated token revokes that session family (401 REFRESH_REPLAY_DETECTED).",
            parameters: [{ name: "X-CSRF-Token", in: "header", required: true, schema: { type: "string" } }],
            responses: { "200": response("Rotated customer session", "RefreshResponse"), "401": errorResponse, "403": errorResponse, "409": errorResponse, ...commonErrors },
        } },
        "/api/auth/logout": { post: { tags: ["Authentication"], summary: "Log out current session", description: "Revokes the current customer refresh family when authenticated with a bearer access token. If the access token has expired or is invalid, falls back to the HttpOnly kb_customer_refresh cookie and X-CSRF-Token header (returning 403 LOGOUT_CSRF_INVALID if a valid cookie is paired with a mismatched CSRF token), clears the cookie, and returns 200.", security: optionalBearer, parameters: [{ name: "X-CSRF-Token", in: "header", required: false, schema: { type: "string" } }], responses: { "200": response("Session logged out"), ...commonErrors } } },
        "/api/auth/logout-all": { post: { tags: ["Authentication"], summary: "Log out all sessions", security: bearer, responses: { "200": response("Sessions logged out"), ...commonErrors } } },
        "/api/customers/me": { get: { tags: ["Customer"], summary: "Get current customer", description: "Returns the signed-in customer profile with Cache-Control: private, no-store. Checkout requires isProfileComplete=true (firstName, lastName, phoneNumber, isPhoneVerified, and a default address with addressLine1, city, state, 6-digit pincode, and country).", security: bearer, responses: { "200": response("Customer profile", "CustomerResponse"), ...commonErrors } } },
        "/api/customers": { get: {
            tags: ["Admin Customers"], summary: "List customers", security: bearer,
            description: "Admin only. Searches names, email, formatted Indian phone numbers, and exact customer IDs, with optional accountStatus and isPhoneVerified filters. Returns directory fields and excludes the admin account. The authenticated admin socket sends customers.changed as a refresh hint.",
            parameters: [
                ...pagination(100),
                { name: "search", in: "query", schema: { type: "string", maxLength: 200 } },
                { name: "accountStatus", in: "query", schema: { type: "string", enum: ["ACTIVE", "BLOCKED", "SUSPENDED"] } },
                { name: "isPhoneVerified", in: "query", schema: { type: "string", enum: ["true", "false"] } },
            ],
            responses: { "200": response("Customer directory page", "CustomerDirectoryPage"), ...commonErrors }
        } },
        "/api/customers/{id}/orders": { get: {
            tags: ["Admin Customers"], summary: "List a customer's orders", security: bearer,
            description: "Admin only. Uses the customer ID to find orders. Open the order detail for full information.",
            parameters: [idParam("id"), ...pagination(50)],
            responses: { "200": response("Customer order history page", "CustomerOrderHistoryPage"), ...commonErrors }
        } },
        "/api/customers/{id}/status": { patch: {
            tags: ["Admin Customers"], summary: "Update customer account status", security: bearer,
            description: "Admin only. ACTIVE and BLOCKED can be toggled; BLOCKED logs the customer out of all devices and prevents sign-in until an Admin restores ACTIVE. SUSPENDED is permanent, denies access, and cannot be restored; only suspended accounts may use the permanent-delete endpoint.",
            parameters: [idParam("id")],
            requestBody: jsonBody("CustomerStatusUpdateRequest"),
            responses: { "200": response("Customer status updated", "CustomerResponse"), ...commonErrors }
        } },
        "/api/customers/{id}/note": { patch: {
            tags: ["Admin Customers"], summary: "Update internal customer note", security: bearer,
            description: "Admin only. Updates the internal admin note on the customer profile (never exposed on customer-facing endpoints).",
            parameters: [idParam("id")],
            requestBody: jsonBody("CustomerNoteUpdateRequest"),
            responses: { "200": response("Customer note updated", "CustomerResponse"), ...commonErrors }
        } },
        "/api/customers/{id}": {
            get: { tags: ["Customer", "Admin Customers"], summary: "Get customer profile", description: "Accessible to the customer or admin. Includes saved addresses. Only the admin profile response includes the internal customer note.", security: bearer, parameters: [idParam("id")], responses: { "200": response("Customer profile", "CustomerResponse"), ...commonErrors } },
            put: { tags: ["Customer", "Admin Customers"], summary: "Update customer personal details", description: "Accessible to the customer (self) or admin. May change firstName, lastName, email, preferredLanguage, and up to 20 saved addresses. Protected fields (role, accountStatus, note, phoneNumber, isPhoneVerified, isEmailVerified, totalOrders) and unknown fields are rejected with 400. Existing address IDs must belong to the customer and appear at most once. An email change clears its verification and invalidates outstanding password reset tokens. Concurrent edits return 409.", security: bearer, parameters: [idParam("id")], requestBody: jsonBody("ProfileUpdateRequest"), responses: { "200": response("Updated profile", "CustomerResponse"), "409": errorResponse, ...commonErrors } },
            delete: { tags: ["Admin Customers"], summary: "Permanently delete a suspended customer", description: "Admin only and irreversible. Requires accountStatus=SUSPENDED and { confirmation: 'DELETE' }. Deletes the customer account, cart, wishlist, checkout quotes, reviews, and queues review-media cleanup. Retains order snapshots and financial/operational history. Returns 204.", security: bearer, parameters: [idParam("id")], requestBody: jsonBody("CustomerPermanentDeleteRequest"), responses: { "204": { description: "Customer account permanently deleted" }, "400": errorResponse, "409": errorResponse, ...commonErrors } },
        },
        "/api/customers/{id}/addresses": { post: {
            tags: ["Customer", "Admin Customers"], summary: "Add customer address", security: bearer, parameters: [idParam("id")], requestBody: jsonBody("AddressRequest"),
            description: "Accessible to the customer (self) or admin. Adds a saved address up to a maximum of 20 addresses per customer. The first saved address automatically becomes default; setting isDefault=true clears isDefault on existing addresses. Concurrent edits return 409.",
            responses: { "201": response("Address added", "CustomerResponse"), "409": errorResponse, ...commonErrors },
        } },
        "/api/customers/{id}/addresses/{addressId}": {
            patch: {
                tags: ["Customer", "Admin Customers"], summary: "Update a saved customer address or set it as default", security: bearer,
                parameters: [idParam("id"), addressIdParam], requestBody: jsonBody("AddressPatchRequest"),
                description: "Accessible to the customer (self) or admin. Send any supported address fields to update them. Send { isDefault: true } to select the address as default; the selected address is set true, every other saved address is set false, and the profile defaultAddress copy is synchronized. A complete address with a six-digit pincode is required before an address can become default.",
                responses: { "200": response("Address updated", "CustomerResponse"), ...commonErrors },
            },
            delete: {
                tags: ["Customer", "Admin Customers"], summary: "Delete customer address", security: bearer, parameters: [idParam("id"), addressIdParam],
                description: "Accessible to the customer (self) or admin. Deleting the default address promotes the first remaining saved address, or clears the default when none remain.",
                responses: { "200": response("Address deleted", "CustomerResponse"), ...commonErrors },
            },
        },
        "/api/cart": {
            get: { tags: ["Cart"], summary: "Get current cart", description: "Customer-only (Cache-Control: private, no-store). Recalculates line prices, stock availability, and coupon eligibility from live catalog and coupon records.", security: bearer, responses: { "200": response("Cart state", "CartResponse"), ...commonErrors } },
            delete: { tags: ["Cart"], summary: "Clear current cart", description: "Clears cart items and couponCode while preserving active idempotency receipts within the retention window.", security: bearer, responses: { "200": response("Cart cleared", "CartResponse"), ...commonErrors } },
        },
        "/api/cart/count": { get: { tags: ["Cart"], summary: "Get the authenticated customer's cart item count", security: bearer, responses: { "200": response("Quantity and line count") , ...commonErrors } } },
        "/api/cart/items": {
            post: {
                tags: ["Cart"], summary: "Add or increment a product variant", security: bearer,
                description: "Customer-only. Enforces up to 100 distinct cart lines and 1,000 units per line. Optional UUID Idempotency-Key receipts are retained for 24 hours (configurable via CART_RECEIPT_RETENTION_HOURS) up to 5,000 active receipts.",
                parameters: [{ name: "Idempotency-Key", in: "header", required: false, schema: { type: "string", format: "uuid" }, description: "Optional for legacy callers; customer storefront sends a UUID and must reuse it for the same retry." }],
                requestBody: jsonBody("CartItemRequest"), responses: { "200": response("Updated cart or idempotent replay", "CartResponse"), "409": errorResponse, ...commonErrors },
            },
        },
        "/api/cart/items/bulk": {
            post: {
                tags: ["Cart"], summary: "Atomically add multiple product variants", security: bearer,
                description: "Customer-only. Atomically adds 1–100 lines within the 100-line cart cap. Requires a UUID Idempotency-Key (24h retention, up to 5,000 active receipts).",
                parameters: [{ name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", format: "uuid" }, description: "Reuse this UUID unchanged when retrying the same selected variants." }],
                requestBody: jsonBody("BulkCartItemsRequest"),
                responses: { "200": response("All selected variants added or idempotent replay", "CartResponse"), "400": errorResponse, "409": errorResponse, ...commonErrors },
            },
        },
        "/api/cart/migrate": {
            post: {
                tags: ["Cart"], summary: "Atomically merge guest cart items into the authenticated customer's cart", security: bearer,
                description: "Customer-only. Validates 1–100 guest lines against live catalog price/stock, adds guest quantities to existing lines (capped at 1,000/line and 100 total lines), and records an idempotency receipt (24h retention).",
                parameters: [{ name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", format: "uuid" }, description: "Reuse this UUID unchanged when retrying the same migration." }],
                requestBody: jsonBody("GuestCartMigrationRequest"),
                responses: { "200": response("Guest cart merged or idempotent replay", "CartResponse"), "400": errorResponse, "409": errorResponse, ...commonErrors },
            },
        },
        "/api/cart/items/{variantIdOrSku}": {
            put: { tags: ["Cart"], summary: "Update or remove a cart variant quantity", security: bearer, parameters: [idParam("variantIdOrSku")], requestBody: jsonBody("CartQuantityRequest"), responses: { "200": response("Updated cart", "CartResponse"), ...commonErrors } },
            delete: { tags: ["Cart"], summary: "Remove a cart variant", security: bearer, parameters: [idParam("variantIdOrSku")], responses: { "200": response("Updated cart", "CartResponse"), ...commonErrors } },
        },
        "/api/cart/apply-coupon": { post: { tags: ["Cart"], summary: "Apply coupon to current cart", security: bearer, requestBody: jsonBody("ApplyCouponRequest"), "x-postman-body-key": "code", "x-implementation-body-key": "couponCode", responses: { "200": response("Coupon applied", "CartResponse"), ...commonErrors } } },
        "/api/cart/coupon": { delete: { tags: ["Cart"], summary: "Remove coupon from current cart", security: bearer, responses: { "200": response("Coupon removed", "CartResponse"), ...commonErrors } } },
        "/api/wishlist": {
            get: { tags: ["Wishlist"], summary: "Get the authenticated customer's saved product variants", security: bearer, responses: { "200": response("Variant wishlist", "WishlistResponse"), ...commonErrors } },
            delete: { tags: ["Wishlist"], summary: "Clear the authenticated customer's wishlist", security: bearer, responses: { "200": response("Empty wishlist", "WishlistResponse"), ...commonErrors } },
            post: { tags: ["Wishlist"], summary: "Save an active product to the authenticated customer's wishlist", security: bearer, requestBody: jsonBody("WishlistAddRequest"), responses: { "200": response("Updated wishlist", "WishlistResponse"), "409": errorResponse, ...commonErrors } },
        },
        "/api/wishlist/items": {
            put: { tags: ["Wishlist"], summary: "Add a product variant idempotently", description: "Customer-only. Enforces a 500-item cap and verifies active product/variant state.", security: bearer, requestBody: jsonBody("WishlistItemRequest"), responses: { "200": response("Updated variant wishlist", "WishlistResponse"), "409": errorResponse, ...commonErrors } },
            delete: { tags: ["Wishlist"], summary: "Remove one product variant", description: "Customer-only. Removes a saved variant by variantId or variantSku even if the product or variant was later disabled.", security: bearer, requestBody: jsonBody("WishlistItemRequest"), responses: { "200": response("Updated variant wishlist", "WishlistResponse"), ...commonErrors } },
        },
        "/api/wishlist/{productId}": { delete: { tags: ["Wishlist"], summary: "Remove a product from the authenticated customer's wishlist", security: bearer, parameters: [idParam("productId", "MongoDB product ObjectId")], responses: { "200": response("Updated wishlist", "WishlistResponse"), ...commonErrors } } },
        "/api/blogs": { get: {
            tags: ["Blogs"], summary: "List published blogs", parameters: [
                { name: "page", in: "query", schema: { type: "integer", minimum: 1, maximum: 10000, default: 1 } },
                { name: "size", in: "query", schema: { type: "integer", minimum: 1, maximum: 50, default: 10 } },
                { name: "category", in: "query", schema: { type: "string", maxLength: 120 } },
                { name: "tag", in: "query", schema: { type: "string", maxLength: 80 } },
                { name: "featured", in: "query", schema: { type: "boolean" } },
            ], responses: { "200": response("Published blog page", "BlogListResponse"), ...commonErrors },
        }, post: { tags: ["Blogs"], summary: "Create a blog draft (admin only)", security: bearer,
            requestBody: jsonBody("BlogWriteRequest"), responses: { "201": response("Blog draft created"), ...commonErrors }
        } },
        "/api/blogs/admin": { get: { tags: ["Blogs"], summary: "List blogs in all statuses (admin only)", security: bearer, parameters: [
            { name: "page", in: "query", schema: { type: "integer", minimum: 1, maximum: 10000, default: 1 } },
            { name: "size", in: "query", schema: { type: "integer", minimum: 1, maximum: 50, default: 10 } },
            { name: "status", in: "query", schema: { type: "string", enum: ["DRAFT", "PUBLISHED", "SCHEDULED", "ARCHIVED"] } },
            { name: "search", in: "query", schema: { type: "string", maxLength: 120 } },
            { name: "category", in: "query", schema: { type: "string", maxLength: 120 } },
            { name: "tag", in: "query", schema: { type: "string", maxLength: 80 } },
            { name: "featured", in: "query", schema: { type: "boolean" } },
        ],
            responses: { "200": response("Admin blog page"), ...commonErrors } } },
        "/api/blogs/admin/{id}": { get: { tags: ["Blogs"], summary: "Get a blog with audit fields (admin only)", security: bearer,
            parameters: [idParam("id")], responses: { "200": response("Admin blog details"), ...commonErrors } } },
        "/api/blogs/{id}/publish": { patch: { tags: ["Blogs"], summary: "Publish, schedule, unpublish or archive a blog (admin only)",
            security: bearer, parameters: [idParam("id")], requestBody: jsonBody("BlogPublishRequest"),
            responses: { "200": response("Publication updated"), ...commonErrors } } },
        "/api/blogs/categories": { get: { tags: ["Blogs"], summary: "List categories used by published blogs", responses: { "200": response("Published blog categories") , ...commonErrors } } },
        "/api/blogs/tags": { get: { tags: ["Blogs"], summary: "List tags used by published blogs", responses: { "200": response("Published blog tags") , ...commonErrors } } },
        "/api/blogs/{slug}": {
            get: { tags: ["Blogs"], summary: "Get a published blog by slug or exact title", parameters: [idParam("slug", "URL-encoded slug or title")], responses: { "200": response("Published blog details", "BlogDetailResponse"), "404": errorResponse, ...commonErrors } },
            put: { tags: ["Blogs"], summary: "Update a blog by ObjectId (admin only)", security: bearer,
                parameters: [idParam("slug", "Blog ObjectId")], requestBody: jsonBody("BlogUpdateRequest"), responses: { "200": response("Blog updated"), ...commonErrors } },
            delete: { tags: ["Blogs"], summary: "Delete a blog by ObjectId (admin only)", security: bearer,
                parameters: [idParam("slug", "Blog ObjectId")], responses: { "200": response("Blog deleted"), ...commonErrors } }
        },
        "/api/reviews": {
            get: {
                tags: ["Reviews"], summary: "List approved reviews and rating summary", parameters: [
                    { name: "productId", in: "query", required: true, schema: { type: "string" } },
                    ...pagination(10),
                    { name: "rating", in: "query", schema: { type: "integer", minimum: 1, maximum: 5 } },
                    { name: "hasImages", in: "query", schema: { type: "string", enum: ["", "true", "false"] } },
                ], responses: { "200": response("Review page and aggregate statistics", "ReviewListResponse"), ...commonErrors },
            },
            post: {
                tags: ["Reviews"], summary: "Submit a product review", security: bearer, requestBody: jsonBody("ReviewRequest"),
                description: "Requires an active customer account with an ObjectId. New reviews are pending moderation. The server derives the display name from the account and checks delivered order items to set the informational verified-buyer badge; a delivered purchase is not required to submit. Each customer can have one active review per product.",
                responses: { "201": response("Review created", "ReviewResponse"), "409": errorResponse, ...commonErrors },
            },
        },
        "/api/reviews/me": { get: {
            tags: ["Reviews"], summary: "List the authenticated customer's reviews and moderation statuses", security: bearer,
            parameters: pagination(50),
            responses: { "200": response("Private customer review history", "CustomerReviewListResponse"), "403": errorResponse, ...commonErrors },
        } },
        "/api/reviews/eligibility": { get: {
            tags: ["Reviews"], summary: "Check current review eligibility for a product", security: bearer,
            parameters: [{ name: "productId", in: "query", required: true, schema: { type: "string", pattern: "^[a-fA-F0-9]{24}$" } }],
            description: "Matches current backend rules: the customer and product must be active, and the customer must not already have a non-deleted review for the product. Verified-buyer status is informational and is based on a delivered order item; it is not a submission requirement.",
            responses: { "200": response("Eligibility and existing review status", "ReviewEligibilityResponse"), "403": errorResponse, ...commonErrors },
        } },
        "/api/reviews/admin": { get: {
            tags: ["Reviews"], summary: "List reviews for the Admin moderation queue", security: bearer,
            parameters: [...pagination(50), { name: "status", in: "query", schema: { type: "string", enum: ["PENDING", "APPROVED", "REJECTED"] } },
                { name: "productId", in: "query", schema: { type: "string", pattern: "^[a-fA-F0-9]{24}$" } },
                { name: "rating", in: "query", schema: { type: "integer", minimum: 1, maximum: 5 } }],
            responses: { "200": response("Admin review moderation queue", "AdminReviewListResponse"), "403": errorResponse, ...commonErrors },
        } },
        "/api/reviews/{id}/status": { patch: {
            tags: ["Reviews"], summary: "Update review moderation status (admin only)", security: bearer,
            parameters: [idParam("id")], requestBody: jsonBody("ReviewStatusRequest"),
            responses: { "200": response("Review status updated", "ReviewResponse"), ...commonErrors },
        } },
        "/api/reviews/{id}": { delete: {
            tags: ["Reviews"], summary: "Soft delete a review (admin only)", security: bearer,
            parameters: [idParam("id")],
            responses: { "200": response("Review deleted"), ...commonErrors },
        } },
        "/api/upload": { post: {
            tags: ["Media"], summary: "Upload review media or one generic image",
            description: "For an administrator uploading one product image, set folder=products. Accepts JPEG, PNG, or WebP up to 8 MiB and returns the original plus 1200px and 400px WebP variants in the private product bucket. productImage contains canonical references and previews contains six-hour signed URLs.",
            security: bearer,
            requestBody: { required: true, content: { "multipart/form-data": { schema: { $ref: "#/components/schemas/UploadRequest" } } } },
            responses: { "201": response("Uploaded media URLs", "UploadResponse"), ...commonErrors },
        } },
        "/api/upload/reviews": { delete: {
            tags: ["Media"], summary: "Delete this customer's unsubmitted review media", security: bearer,
            requestBody: jsonBody("DeleteReviewMediaRequest"),
            responses: { "200": response("Review media removed"), "202": response("Media cleanup queued for retry"), "403": errorResponse, ...commonErrors },
        } },
        "/api/orders/razorpay": { post: {
            tags: ["Orders"], summary: "Reserve inventory and initialize PREPAID or PARTIAL checkout", security: bearer,
            parameters: [{ name: "Idempotency-Key", in: "header", required: false, schema: { type: "string", format: "uuid" }, description: "Required unless idempotencyKey is supplied in the JSON body. Reuse the same key for retries." }],
            description: "New orders use ORD-YYYYMMDD-NNNNNN in India time. Item IDs append a three-digit suffix, for example ORD-20261119-000001-001. Requires a complete customer profile and validated address. Stock and the pending order are reserved transactionally for 15 minutes. Provider initialization occurs outside the transaction using a stable receipt. A 202 response means initialization is in progress: retry the same key after retryAfterSeconds. Provider timeouts retain the reservation for reconciliation; explicit provider rejection releases it. Neither the cart nor Customer/Coupon counters change before payment confirmation. PARTIAL uses the highest cart minimum (at least 10%, at most 99%); the full advance is collected online and the balance is COD. Online advances below INR 1 are rejected. Expired/released keys cannot create another reservation. Captured checkouts replay with paymentAlreadyConfirmed=true.",
            requestBody: jsonBody("OnlineOrderRequest"),
            responses: { "200": response("Provider order ready, or paymentAlreadyConfirmed=true for a captured checkout", "OnlineOrderResponse"),
                "202": response("Initialization in progress; retry the same key", "PaymentInitializationPending"), "409": errorResponse, ...commonErrors },
        } },
        "/api/orders": { get: {
            tags: ["Orders"], summary: "List orders for administration", security: bearer,
            description: "Admin only. Newest orders first with stable pagination. Date filters include both selected calendar days in Asia/Kolkata. Search includes order number and customer or shipping contact, including full names. The authenticated admin socket sends orders.changed as a refresh hint.",
            parameters: [
                { name: "page", in: "query", schema: { type: "integer", minimum: 1, maximum: 1000, default: 1 } },
                { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 500, default: 20 } },
                { name: "search", in: "query", schema: { type: "string", maxLength: 120 } },
                { name: "overallStatus", in: "query", schema: { type: "string", enum: ["PENDING", "CONFIRMED", "SHIPPED", "DELIVERED", "CANCELLED", "REFUNDED", "HOLD", "FAILED"] } },
                { name: "paymentStatus", in: "query", schema: { type: "string", enum: ["created", "authorized", "captured", "refunded", "failed"] } },
                { name: "paymentMethod", in: "query", schema: { type: "string", enum: ["PREPAID", "PARTIAL", "COD"] } },
                { name: "fulfillmentStatus", in: "query", schema: { type: "string", enum: ["CONFIRMED", "DISPATCHED", "DELIVERED", "CANCELLED"] } },
                ...["from", "to"].map(name => ({ name, in: "query", schema: { type: "string", format: "date" } })),
            ],
            responses: { "200": response("Admin order page", "AdminOrderListResponse"), ...commonErrors },
        }, post: {
            tags: ["Orders"], summary: "Create a COD order or confirm a Razorpay payment", security: bearer,
            parameters: [{ name: "Idempotency-Key", in: "header", required: false, schema: { type: "string", format: "uuid" }, description: "Required unless the JSON idempotencyKey field is supplied. Reuse the key for retries of the same checkout. A different checkout with the same customer/key returns 409." }],
            description: "New orders use ORD-YYYYMMDD-NNNNNN in India time. Item IDs append a three-digit suffix, for example ORD-20261119-000001-001. Requires a live customer session, completed profile and validated delivery address. COD confirmation is transactional: inventory, order number, customer/coupon counts and purchased cart quantities commit together. Identical retries replay the committed order, even if catalog data changes. Unpurchased and concurrently added cart quantities are preserved. displayRate includes GST; GST is reported inside the total and COD handling is free. Invalid coupons reject checkout. Identity, snapshots and totals are server-owned. payment.status uses created, authorized, captured, refunded or failed.",
            requestBody: { required: true, content: { "application/json": { schema: { oneOf: [{ $ref: "#/components/schemas/CodOrderRequest" }, { $ref: "#/components/schemas/OnlinePaymentConfirmation" }] } } } },
            responses: { "201": response("Order confirmed or replayed", "OrderResponse"), "202": response("Payment authorized or pending; order remains unconfirmed"), "409": errorResponse, ...commonErrors },
        } },
        "/api/orders/webhook": paymentWebhook,
        "/api/webhooks/razorpay": paymentWebhook,
        "/api/orders/me": { get: {
            tags: ["Orders"], summary: "List the authenticated customer's own orders", security: bearer,
            parameters: pagination(50),
            description: "Derives the customer strictly from the authenticated session (Cache-Control: private, no-store). Sorted deterministically newest-first (createdAt desc, _id desc). Limit defaults to 10 and is capped at 50. Out-of-range pages return an empty list without a deep-skip query. Internal notes, admin IDs, inventory reservation state, and provider operational identifiers are omitted.",
            responses: { "200": response("Authenticated customer's order page", "OrderListResponse"), ...commonErrors },
        } },
        "/api/orders/customer/{emailOrPhone}": { get: {
            tags: ["Orders"], summary: "List the authenticated customer's own orders (compatibility route)", security: bearer,
            parameters: [idParam("emailOrPhone", "The signed-in customer's registered phone or email"), ...pagination(50)],
            description: "Preserved compatibility route. The contact path value must match the signed-in customer's profile. Results are filtered by customerId and paginated with stable newest-first ordering (createdAt desc, _id desc). Limit defaults to 10 and is capped at 50.",
            responses: { "200": response("Authenticated customer's order page", "OrderListResponse"), ...commonErrors },
        } },
        "/api/orders/{id}": { get: {
            tags: ["Orders"], summary: "Get order after ownership check", security: bearer, parameters: [idParam("id")],
            description: "The order owner and administrator can read the order (Cache-Control: private, no-store). Customer responses omit internal notes, checkout/idempotency keys, inventory reservation state, admin history identifiers/actors, carrier/label operational references, and provider event/payment/refund IDs.",
            responses: { "200": response("Order details", "OrderResponse"), ...commonErrors },
        } },
        "/api/orders/{id}/cancel": { post: {
            tags: ["Orders"], summary: "Deprecated cancellation route (use offline cases)", security: bearer,
            parameters: [idParam("id")], requestBody: jsonBody("OrderItemActionRequest"),
            description: "Returns 410 OFFLINE_CASE_WORKFLOW_REQUIRED. Open and transition an audited offline case instead.",
            responses: { "410": errorResponse, "403": errorResponse, ...commonErrors },
        } },
        "/api/orders/{id}/returns": { post: {
            tags: ["Orders"], summary: "Deprecated return route (use offline cases)", security: bearer,
            parameters: [idParam("id")], requestBody: jsonBody("OrderReturnRequest"),
            description: "Returns 410 OFFLINE_CASE_WORKFLOW_REQUIRED. Open and transition an audited offline case instead.",
            responses: { "410": errorResponse, "403": errorResponse, ...commonErrors },
        } },
        "/api/orders/{id}/fulfillments": { post: {
            tags: ["Orders"], summary: "Confirm, dispatch or deliver fulfillment items (admin/support only)", security: bearer,
            description: "An online reservation awaiting payment cannot be confirmed or dispatched.",
            parameters: [idParam("id")], requestBody: jsonBody("OrderFulfillmentRequest"),
            responses: { "200": response("Fulfillment updated", "OrderResponse"), "403": errorResponse, "409": errorResponse, ...commonErrors },
        } },
        "/api/orders/{id}/refunds": { post: {
            tags: ["Orders"], summary: "Deprecated refund route (use manual-refunds)", security: bearer,
            parameters: [idParam("id")], requestBody: jsonBody("OrderItemActionRequest"),
            description: "Returns 410 OFFLINE_CASE_WORKFLOW_REQUIRED so refund approvals cannot bypass the offline case state machine.",
            responses: { "410": errorResponse, "403": errorResponse, ...commonErrors },
        } },
        "/api/orders/{id}/cases": {
            get: {
                tags: ["Orders"], summary: "Get offline cases, offline collections, and manual refund ledger (admin only)", security: bearer,
                parameters: [idParam("id")],
                responses: { "200": response("Offline cases and reconciled ledger"), "403": errorResponse, "404": errorResponse, ...commonErrors },
            },
            post: {
                tags: ["Orders"], summary: "Open an offline cancellation, return, or exchange support case (admin only)", security: bearer,
                parameters: [idParam("id")],
                description: "Enforces 24h (not as shown), 48h (damaged/defective), and 7d (general) policy windows, product exclusions (seeds/live plants non-refundable), and support contact timestamps.",
                responses: { "201": response("Offline case created"), "400": errorResponse, "403": errorResponse, "409": errorResponse, ...commonErrors },
            },
        },
        "/api/orders/{id}/cases/{caseId}/transition": { post: {
            tags: ["Orders"], summary: "Transition an offline support case state (admin only)", security: bearer,
            parameters: [idParam("id"), idParam("caseId")],
            description: "Validates state machine transitions, return condition checks, company-hub manifest (forbids manufacturer returns), parcel receipt, hub inspection, and single-time stock restoration.",
            responses: { "200": response("Case transitioned"), "403": errorResponse, "409": errorResponse, ...commonErrors },
        } },
        "/api/orders/{id}/cases/{caseId}/kyc": { patch: {
            tags: ["Orders"], summary: "Update external KYC verification checklist metadata (admin only)", security: bearer,
            parameters: [idParam("id"), idParam("caseId")],
            description: "Records external KYC verification status/reference only; rejects Aadhaar/PAN, cheque, passbook, or document image storage.",
            responses: { "200": response("KYC checklist updated"), "400": errorResponse, "403": errorResponse, ...commonErrors },
        } },
        "/api/orders/{id}/offline-collections": { post: {
            tags: ["Orders"], summary: "Record offline COD or PARTIAL balance collection (admin only)", security: bearer,
            parameters: [idParam("id")],
            description: "Idempotent by UUID Idempotency-Key. Records COD or PARTIAL_BALANCE collections separate from Razorpay captured funds.",
            responses: { "201": response("Offline collection recorded"), "200": response("Idempotent replay"), "403": errorResponse, "409": errorResponse, ...commonErrors },
        } },
        "/api/orders/{id}/manual-refunds": { post: {
            tags: ["Orders"], summary: "Approve a manual bank-transfer refund ledger entry (admin only)", security: bearer,
            parameters: [idParam("id")],
            description: "Idempotent by UUID Idempotency-Key. Requires a linked approved cancellation or hub-inspected return case whose item IDs exactly match; accepts optional integer amountPaise, enforces non-refundable exclusions, applies calculateCancellationDeduction, and caps refunds at collected online + offline funds.",
            responses: { "201": response("Manual refund approved"), "200": response("Idempotent replay"), "400": errorResponse, "403": errorResponse, "409": errorResponse, ...commonErrors },
        } },
        "/api/orders/{id}/manual-refunds/{refundLedgerId}": { patch: {
            tags: ["Orders"], summary: "Update manual bank-transfer payout status and UTR reference (admin only)", security: bearer,
            parameters: [idParam("id"), idParam("refundLedgerId")],
            responses: { "200": response("Manual refund transfer updated"), "400": errorResponse, "403": errorResponse, "409": errorResponse, ...commonErrors },
        } },
        "/api/orders/{id}/notes": { patch: {
            tags: ["Orders"], summary: "Update internal order notes (admin/support only)", security: bearer,
            parameters: [idParam("id")], requestBody: jsonBody("OrderNotesRequest"),
            responses: { "200": response("Notes updated", "OrderResponse"), "403": errorResponse, ...commonErrors },
        } },
        "/api/orders/{id}/tracking": { get: {
            tags: ["Orders"], summary: "Get owner-scoped canonical delivery tracking view", security: bearer,
            parameters: [idParam("id")],
            description: "Returns canonical customer-safe delivery status (ORDER_PLACED, CONFIRMED, PROCESSING, SHIPPED, OUT_FOR_DELIVERY, DELIVERED, DELIVERY_ISSUE, RETURN_TO_ORIGIN, CANCELLED) and timeline without carrier, AWB, tracking URL, or provider payload leaks.",
            responses: { "200": response("Canonical order tracking"), "403": errorResponse, "404": errorResponse, ...commonErrors },
        } },
        "/api/orders/{id}/shipments": { get: {
            tags: ["Orders"], summary: "Get Admin shipment operations and raw carrier status (admin only)", security: bearer,
            parameters: [idParam("id")],
            responses: { "200": response("Admin shipment operations"), "403": errorResponse, "404": errorResponse, ...commonErrors },
        } },
        "/api/orders/{id}/shipments/book": { post: {
            tags: ["Orders"], summary: "Book carrier shipment idempotently via Shiprocket or Velocity (admin only)", security: bearer,
            parameters: [idParam("id")],
            responses: { "201": response("Shipment booked"), "200": response("Idempotent booking replay"), "409": errorResponse, "503": errorResponse, ...commonErrors },
        } },
        "/api/orders/{id}/shipments/{operationId}/reconcile": { post: {
            tags: ["Orders"], summary: "Reconcile uncertain or booked provider shipment (admin only)", security: bearer,
            parameters: [idParam("id"), idParam("operationId")],
            responses: { "200": response("Reconciliation result"), "403": errorResponse, "404": errorResponse, ...commonErrors },
        } },
        "/api/orders/{id}/shipments/{operationId}/label": { post: {
            tags: ["Orders"], summary: "Generate shipping label where supported (admin only)", security: bearer,
            parameters: [idParam("id"), idParam("operationId")],
            responses: { "200": response("Shipping label URL"), "409": errorResponse, ...commonErrors },
        } },
        "/api/orders/{id}/shipments/{operationId}/pickup": { post: {
            tags: ["Orders"], summary: "Schedule carrier pickup or record pickup exception (admin only)", security: bearer,
            parameters: [idParam("id"), idParam("operationId")],
            responses: { "200": response("Pickup scheduled or exception recorded"), "409": errorResponse, ...commonErrors },
        } },
        "/api/orders/{id}/shipments/{operationId}/tracking-sync": { post: {
            tags: ["Orders"], summary: "Sync tracking from carrier API (admin only)", security: bearer,
            parameters: [idParam("id"), idParam("operationId")],
            responses: { "200": response("Tracking synced"), "409": errorResponse, ...commonErrors },
        } },
        "/api/orders/{id}/shipments/{operationId}/exception": { post: {
            tags: ["Orders"], summary: "Record delivery exception or resume tracking (admin only)", security: bearer,
            parameters: [idParam("id"), idParam("operationId")],
            responses: { "200": response("Tracking exception recorded"), "409": errorResponse, ...commonErrors },
        } },
        "/api/webhooks/shiprocket": { post: {
            tags: ["Orders"], summary: "Shiprocket tracking webhook callback (authenticated via SHIPROCKET_WEBHOOK_SECRET)",
            responses: { "200": response("Webhook processed"), "401": errorResponse, "503": errorResponse },
        } },
        "/api/webhooks/velocity": { post: {
            tags: ["Orders"], summary: "Velocity tracking webhook callback (authenticated via VELOCITY_WEBHOOK_SECRET)",
            responses: { "200": response("Webhook processed"), "401": errorResponse, "503": errorResponse },
        } },
        "/api/storefront/support": { get: {
            tags: ["Orders"], summary: "Get published support contacts and store policy content (public, no drafts)",
            responses: { "200": response("Published support and policy content"), ...commonErrors },
        } },
        "/api/admin/storefront/seed-defaults": { post: {
            tags: ["Orders"], summary: "Seed verified support & policy defaults into a draft revision (admin only)", security: bearer,
            responses: { "200": response("Existing draft returned"), "201": response("Seeded draft created"), "403": errorResponse, ...commonErrors },
        } },
        "/api/admin/storefront/{id}/unpublish": { post: {
            tags: ["Orders"], summary: "Unpublish a published storefront revision back to draft and invalidate cache (admin only)", security: bearer,
            parameters: [idParam("id")],
            responses: { "200": response("Revision unpublished"), "403": errorResponse, "409": errorResponse, ...commonErrors },
        } },
    },
    components: {
        securitySchemes: { BearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" } },
        schemas: {
            OnlinePaymentConfirmation: { type: "object", required: ["razorpayOrderId", "razorpayPaymentId", "razorpaySignature"], additionalProperties: false,
                description: "Customer-owned reservation only. The specific payment ID, provider order, INR amount and captured state are verified server-side. Authorization returns 202. Late captures are not fulfilled and return 409 with refund status; provider uncertainty returns 503 and can be retried.",
                properties: { razorpayOrderId: { type: "string", pattern: "^order_[a-zA-Z0-9]+$" }, razorpayPaymentId: { type: "string", pattern: "^pay_[a-zA-Z0-9]+$" }, razorpaySignature: { type: "string", pattern: "^[a-fA-F0-9]{64}$" } } },
            ApiSuccess: { type: "object", required: ["success"], properties: { success: { type: "boolean", enum: [true] }, message: { type: "string" }, data: { type: "object", additionalProperties: true } }, additionalProperties: true },
            AdminDashboardResponse: { type: "object", required: ["success", "data"], additionalProperties: false, properties: {
                success: { type: "boolean", enum: [true] },
                data: { type: "object", required: ["summary", "revenueTrend", "recentOrders", "lowStockVariants", "attentionOrders", "generatedAt"], properties: {
                    summary: { type: "object", required: ["totalProducts", "activeCategories", "totalOrders", "totalNetOnlineRevenue", "lowStockVariantCount", "activeCoupons", "averageNetOnlineRevenuePerPaidOrder"], properties: {
                        totalCustomers: { type: "integer" }, newCustomers: { type: "integer" }, blockedCustomers: { type: "integer" }, inactiveProducts: { type: "integer" }, outOfStockVariantCount: { type: "integer" }, attentionOrderCount: { type: "integer" }, pendingFulfillmentCount: { type: "integer" }, heldOrderCount: { type: "integer" }, returnRequestCount: { type: "integer" }, totalProducts: { type: "integer" }, activeCategories: { type: "integer" }, totalOrders: { type: "integer" }, totalNetOnlineRevenue: { type: "number", description: "INR online captures less provider-observed gateway refunds. Manual bank-transfer refunds are shown separately." }, lowStockVariantCount: { type: "integer" }, activeCoupons: { type: "integer" }, scheduledCoupons: { type: "integer" }, expiredCoupons: { type: "integer" }, averageNetOnlineRevenuePerPaidOrder: { type: "number", description: "Average across orders with positive net online captures after provider-observed gateway refunds." }, openOfflineCaseCount: { type: "integer" }, pendingManualRefundCount: { type: "integer" }, completedManualRefundCount: { type: "integer" }, shipmentIssueCount: { type: "integer" }, activeBanners: { type: "integer" }, publishedBlogs: { type: "integer" }, draftBlogs: { type: "integer" }, pendingReviews: { type: "integer" }, hasPublishedStorefront: { type: "boolean" }, hasDraftStorefront: { type: "boolean" },
                        allTimeTotalOrders: { type: "integer" }, allTimeCompletedOrders: { type: "integer" }, allTimeProcessingOrders: { type: "integer" }, allTimeTotalRevenue: { type: "number", description: "INR net online captures after provider-observed gateway refunds; excludes COD and manual bank-transfer refunds." }
                    } },
                    revenueTrend: { type: "array", minItems: 1, maxItems: 366, items: { type: "object", required: ["date", "amount", "orders"], properties: { date: { type: "string", format: "date" }, amount: { type: "number" }, orders: { type: "integer" } } } },
                    recentOrders: { type: "array", maxItems: 10, items: { type: "object", required: ["orderId", "orderNumber", "status", "customerName", "itemCount", "totalAmount", "createdAt"], properties: { orderId: { type: "string" }, orderNumber: { type: "string" }, status: { type: "string" }, customerName: { type: "string" }, customerPhone: { type: "string" }, paymentStatus: { type: "string" }, paymentType: { type: "string" }, fulfillmentStatuses: { type: "array", items: { type: "string" } }, itemCount: { type: "integer" }, totalAmount: { type: "number" }, createdAt: { type: "string", format: "date-time" } } } },
                    lowStockVariants: { type: "array", maxItems: 10, items: { type: "object", required: ["productId", "title", "variantId", "sku", "variantLabel", "stock"], properties: { productId: { type: "string" }, title: { type: "string" }, variantId: { type: "string" }, sku: { type: "string" }, variantLabel: { type: "string" }, stock: { type: "integer" } } } },
                    attentionOrders: { type: "array", maxItems: 10, items: { type: "object", required: ["orderId", "orderNumber", "status", "customerName", "attentionReason", "pendingReturnItems", "updatedAt"], properties: { orderId: { type: "string" }, orderNumber: { type: "string" }, status: { type: "string" }, customerName: { type: "string" }, customerPhone: { type: "string" }, paymentStatus: { type: "string" }, paymentType: { type: "string" }, fulfillmentStatuses: { type: "array", items: { type: "string" } }, attentionReason: { type: "string", enum: ["HOLD", "PENDING_FULFILLMENT", "RETURN_REQUESTED"] }, pendingReturnItems: { type: "integer" }, updatedAt: { type: "string", format: "date-time" } } } },
                    period: { type: "object", properties: { key: { type: "string" }, from: { type: "string", format: "date" }, to: { type: "string", format: "date" }, timezone: { type: "string", enum: ["Asia/Kolkata"] } } },
                    payments: { type: "object", properties: { onlineCaptured: { type: "number" }, onlineRefunded: { type: "number", description: "Provider-observed Razorpay refunds, not manual bank-transfer refunds." }, codDue: { type: "number", description: "COD amount recorded at checkout/order placement; recorded collections are separate." }, codCollected: { type: "number" }, pendingManualRefunds: { type: "number", description: "All-time unsettled approved, pending, or failed bank transfers." }, completedManualRefunds: { type: "number", description: "Manual bank transfers completed during the selected IST period." } } },
                    readiness: { type: "object", description: "mongodb and redis reflect current connection state; GCS and payment/shipping booleans indicate configuration only and do not prove live provider access.", properties: { mongodb: { type: "boolean" }, redis: { type: "boolean" }, gcsConfigured: { type: "boolean" }, reviewGcsConfigured: { type: "boolean" }, razorpayConfigured: { type: "boolean" }, shippingQuoteConfigured: { type: "boolean" }, shippingOperationsConfigured: { type: "boolean" } } },
                    operations: { type: "object", properties: { page: { type: "integer" }, pageSize: { type: "integer", enum: [10] }, recentCount: { type: "integer" }, attentionCount: { type: "integer" }, stockCount: { type: "integer" } } },
                    orderStatuses: { type: "array", items: { type: "object", properties: { status: { type: "string" }, count: { type: "integer" } } } },
                    topProducts: { type: "array", maxItems: 5, items: { type: "object", properties: { productId: { type: "string" }, title: { type: "string" }, units: { type: "integer" }, merchandiseValue: { type: "number" }, imageUrl: { type: "string" }, categoryName: { type: "string" }, brandName: { type: "string" }, price: { type: "number" }, mrp: { type: "number" }, variantCount: { type: "integer" }, variantSummary: { type: "string" }, availableStock: { type: "integer" } } } },
                    generatedAt: { type: "string", format: "date-time" }
                } }
            } },
            AdminFeaturedLayoutWrite: { type: "object", required: ["ids", "revision"], properties: {
                ids: { type: "array", maxItems: 500, uniqueItems: true, items: { type: "string", pattern: "^[a-f0-9]{24}$" } },
                revision: { type: "string", maxLength: 36 },
            } },
            AdminFeaturedLayoutSaved: { type: "object", required: ["success", "revision"], properties: {
                success: { type: "boolean", enum: [true] }, revision: { type: "string", maxLength: 36 },
            } },
            AdminFeaturedLayoutResponse: { allOf: [{ $ref: "#/components/schemas/AdminFeaturedLayoutSaved" }, {
                type: "object", required: ["products"], properties: { products: { type: "array", maxItems: 500, items: { $ref: "#/components/schemas/AdminProduct" } } },
            }] },
            AdminProduct: { type: "object", additionalProperties: true, description: "MongoDB product record including inactive variants and admin-only lifecycle fields.", properties: {
                _id: { type: "string" }, slug: { type: "string" }, title: { type: "string" }, technicalName: { type: "string", maxLength: 200 },
                status: { type: "string", enum: ["ACTIVE", "INACTIVE", "DRAFT"] }, isDeleted: { type: "boolean" },
                isFeatured: { type: "boolean" }, version: { type: "integer", minimum: 0 }, variants: { type: "array", items: { type: "object", additionalProperties: true } },
                productImages: { type: "array", maxItems: 8, items: { type: "object", additionalProperties: true } }
            } },
            AdminProductResponse: { type: "object", required: ["success", "product"], properties: { success: { type: "boolean", enum: [true] }, product: { $ref: "#/components/schemas/AdminProduct" }, data: { $ref: "#/components/schemas/AdminProduct" } } },
            AdminProductPageResponse: { type: "object", required: ["success", "total", "page", "limit", "pages", "products"], properties: { success: { type: "boolean", enum: [true] }, total: { type: "integer" }, page: { type: "integer" }, limit: { type: "integer", maximum: 500 }, pages: { type: "integer" }, products: { type: "array", items: { $ref: "#/components/schemas/AdminProduct" } }, data: { type: "array", items: { $ref: "#/components/schemas/AdminProduct" } } } },
            AdminProductWriteRequest: { type: "object", required: ["title", "categoryId", "variants"], additionalProperties: false, properties: {
                version: { type: "integer", minimum: 0, description: "Optional on update; send the version from the Admin product response. A stale version returns 409." },
                slug: { type: "string", description: "Optional; backend generated if omitted." },
                title: { type: "string", minLength: 1, maxLength: 200 }, description: { type: "string", maxLength: 20000 }, brandName: { type: "string", maxLength: 120 },
                technicalName: { type: "string", maxLength: 200 }, hsnCode: { type: "string", maxLength: 32 }, tags: { type: "array", maxItems: 100, items: { type: "string", maxLength: 256 } },
                status: { type: "string", enum: ["ACTIVE", "INACTIVE", "DRAFT"] }, categoryId: { type: "string", pattern: "^[a-fA-F0-9]{24}$" },
                assignedCollections: { type: "array", maxItems: 50, items: { type: "string", pattern: "^[a-fA-F0-9]{24}$" } },
                isFeatured: { type: "boolean" },
                productImages: { type: "array", maxItems: 8, items: { type: "object", required: ["originalObjectName"], additionalProperties: false, properties: { _id: { type: "string", pattern: "^[a-fA-F0-9]{24}$" }, originalObjectName: { type: "string", maxLength: 2048 }, midObjectName: { type: "string", maxLength: 2048 }, lowObjectName: { type: "string", maxLength: 2048 }, displayOrder: { type: "integer", minimum: 0 }, altText: { type: "string", maxLength: 300 } } } },
                variants: { type: "array", minItems: 1, maxItems: 50, items: { type: "object", required: ["label", "packSize", "packSizeUnit", "productWeight", "displayRate", "printedMrp", "pricePerBaseUnit"], additionalProperties: false, properties: {
                    _id: { type: "string", pattern: "^[a-fA-F0-9]{24}$", description: "Existing variant ID on update only; IDs are assigned by the server on create." }, sku: { type: "string", description: "Server-managed; new variant SKUs are assigned by the backend." }, label: { type: "string", minLength: 1 },
                    displayOrder: { type: "integer", minimum: 0 }, isDefault: { type: "boolean" }, packSize: { type: "number", minimum: 0 }, packSizeUnit: { type: "string" }, packQuantity: { type: "integer", minimum: 1 },
                    productWeight: { type: "number", minimum: 0 }, productWeightUnit: { type: "string", enum: ["kg", "g"] }, dimensions: { type: ["object", "null"], required: ["length", "width", "height"], properties: { length: { type: "number", minimum: 0 }, width: { type: "number", minimum: 0 }, height: { type: "number", minimum: 0 }, unit: { type: "string", enum: ["cm"] } } },
                    displayRate: { type: "number", minimum: 0 }, printedMrp: { type: "number", minimum: 0 }, gstPercentage: { type: "number", minimum: 0, maximum: 100 }, stock: { type: "integer", minimum: 0 },
                    paymentMethod: { type: "string", enum: ["ONLINE", "COD", "BOTH"] }, isPrepaidAllowed: { type: "boolean" }, isPartialPaymentAllowed: { type: "boolean" }, minimumPartialPaymentPercentage: { type: "number", minimum: 10, maximum: 99 }, codCharge: { type: "number", minimum: 0 }, freeShipping: { type: "boolean" }, shippingChargeOverride: { type: ["number", "null"], minimum: 0 }, codChargeOverride: { type: ["number", "null"], minimum: 0 }, pricePerBaseUnit: { type: "number", minimum: 0 }, isActive: { type: "boolean" }
                } } }
            } },
            ProductFeaturedRequest: { type: "object", required: ["isFeatured"], additionalProperties: false, properties: { isFeatured: { type: "boolean" } } },
            InventoryAdjustmentRequest: { type: "object", required: ["adjustmentId", "delta", "reason"], additionalProperties: false, properties: { adjustmentId: { type: "string", format: "uuid" }, delta: { type: "integer", minimum: -1000000, maximum: 1000000, not: { const: 0 } }, reason: { type: "string", minLength: 3, maxLength: 300 } } },
            InventoryAdjustment: { type: "object", required: ["_id", "productId", "variantId", "delta", "previousStock", "newStock", "reason", "adminId", "createdAt"], properties: { _id: { type: "string", format: "uuid" }, productId: { type: "string" }, variantId: { type: "string" }, productTitle: { type: "string" }, variantSku: { type: "string" }, variantLabel: { type: "string" }, delta: { type: "integer" }, previousStock: { type: "integer" }, newStock: { type: "integer" }, reason: { type: "string" }, adminId: { type: "string" }, createdAt: { type: "string", format: "date-time" } } },
            InventoryAdjustmentPageResponse: { type: "object", required: ["success", "total", "page", "limit", "pages", "adjustments"], properties: { success: { type: "boolean", enum: [true] }, total: { type: "integer" }, page: { type: "integer" }, limit: { type: "integer", maximum: 100 }, pages: { type: "integer" }, adjustments: { type: "array", items: { $ref: "#/components/schemas/InventoryAdjustment" } }, data: { type: "array", items: { $ref: "#/components/schemas/InventoryAdjustment" } } } },
            WishlistResponse: { type: "object", required: ["success", "items"], properties: { success: { type: "boolean", enum: [true] }, items: { type: "array", maxItems: 500, items: { $ref: "#/components/schemas/WishlistItem" } }, productIds: { type: "array", maxItems: 500, readOnly: true, description: "Deprecated response-only compatibility projection; never stored.", items: { type: "string", pattern: "^[a-fA-F0-9]{24}$" } } }, additionalProperties: false },
            WishlistItem: { type: "object", required: ["productId", "variantId"], properties: { productId: { type: "string", pattern: "^[a-fA-F0-9]{24}$" }, variantId: { type: "string" }, product: { type: "object", readOnly: true, additionalProperties: true }, variant: { type: "object", readOnly: true, additionalProperties: true } } },
            WishlistAddRequest: { type: "object", required: ["productId"], additionalProperties: false, properties: { productId: { type: "string", pattern: "^[a-fA-F0-9]{24}$" } } },
            WishlistItemRequest: { type: "object", required: ["productId"], anyOf: [{ required: ["variantId"] }, { required: ["variantSku"] }], additionalProperties: false, properties: { productId: { type: "string", pattern: "^[a-fA-F0-9]{24}$" }, variantId: { type: "string", maxLength: 128 }, variantSku: { type: "string", maxLength: 128 } } },
            BlogListResponse: { type: "object", required: ["success", "blogs", "page", "size", "total", "pages"], properties: { success: { type: "boolean", enum: [true] }, blogs: { type: "array", items: { type: "object", additionalProperties: true } }, page: { type: "integer" }, size: { type: "integer" }, total: { type: "integer" }, pages: { type: "integer" } } },
            BlogDetailResponse: { type: "object", required: ["success", "blog", "relatedBlogs"], properties: { success: { type: "boolean", enum: [true] }, blog: { type: "object", additionalProperties: true }, relatedBlogs: { type: "array", items: { type: "object", additionalProperties: true } } } },
            BlogUpdateRequest: { type: "object", additionalProperties: false, properties: {
                version: { type: "integer", minimum: 0, description: "Optional optimistic-concurrency version from the Admin blog response; stale versions return 409." },
                slug: { type: "string", maxLength: 180 }, title: { type: "string", maxLength: 240 }, shortTitle: { type: "string", maxLength: 160 }, englishTitle: { type: "string", maxLength: 240 },
                summary: { type: "string", maxLength: 1200 }, category: { type: "string", maxLength: 120 }, tags: { type: "array", maxItems: 30, items: { type: "string", maxLength: 80 } },
                readTime: { type: "string", maxLength: 40 }, isFeatured: { type: "boolean" }, author: { type: "string", maxLength: 160 }, crop: { type: "string", maxLength: 120 },
                keyPoints: { type: "array", maxItems: 50, items: { type: "string", maxLength: 1000 } }, symptoms: { type: "array", maxItems: 50, items: { type: "string", maxLength: 1000 } },
                precautions: { type: "array", maxItems: 50, items: { type: "string", maxLength: 1000 } },
                causes: { type: "array", maxItems: 50, items: { type: "object", required: ["title", "desc"], additionalProperties: false, properties: { title: { type: "string", maxLength: 240 }, desc: { type: "string", maxLength: 3000 } } } },
                faqs: { type: "array", maxItems: 50, items: { type: "object", required: ["q", "a"], additionalProperties: false, properties: { q: { type: "string", maxLength: 500 }, a: { type: "string", maxLength: 3000 } } } },
                deficiencyTable: { oneOf: [{ type: "null" }, { $ref: "#/components/schemas/BlogTable" }] },
                treatmentTable: { oneOf: [{ type: "null" }, { $ref: "#/components/schemas/BlogTable" }] },
                recommendedProductIds: { type: "array", maxItems: 30, items: { type: "string", pattern: "^[a-fA-F0-9]{24}$" } }, relatedPostIds: { type: "array", maxItems: 10, items: { type: "string", maxLength: 180 } },
                metaTitle: { type: "string", maxLength: 240 }, metaDescription: { type: "string", maxLength: 320 },
                featuredImage: { type: "object", additionalProperties: false, properties: { url: { type: "string", format: "uri", maxLength: 2048 }, altText: { type: "string", maxLength: 240 } } },
                content: { type: "object", required: ["format", "version", "body"], properties: {
                    format: { const: "TIPTAP_JSON" }, version: { const: 1 },
                    body: { type: "object", required: ["type"], properties: { type: { const: "doc" }, content: { type: "array", items: { type: "object" } } } }
                } }
            } },
            BlogTable: { type: "object", required: ["title", "headers", "rows"], additionalProperties: false, properties: { title: { type: "string", maxLength: 240 }, headers: { type: "array", minItems: 2, maxItems: 8, items: { type: "string", maxLength: 120 } }, rows: { type: "array", maxItems: 100, items: { type: "array", minItems: 2, maxItems: 8, items: { type: "string", maxLength: 2000 } } } } },
            BlogWriteRequest: { allOf: [{ $ref: "#/components/schemas/BlogUpdateRequest" }, { required: ["slug", "title", "summary", "category"] }] },
            BlogPublishRequest: { type: "object", additionalProperties: false, properties: { status: { type: "string", enum: ["DRAFT", "PUBLISHED", "ARCHIVED"] }, publishedAt: { type: "string", format: "date-time" } } },
            BannerUpdateRequest: { type: "object", additionalProperties: false, properties: {
                type: { type: "string", pattern: "^[A-Z0-9_]{2,40}$" }, title: { type: "string" }, imageUrl: { type: "string", format: "uri" },
                imageUrlMedium: { type: "string" }, linkType: { type: "string", enum: ["PRODUCT", "CATEGORY", "COLLECTION", "URL", "NONE"] },
                linkValue: { type: "string", description: "Canonical product slug or parent/embedded category or collection slug selected from the catalogue; absolute HTTPS URL for legacy URL linkType; empty for NONE. Active catalog targets must be active." },
                externalUrl: { type: "string", format: "uri", maxLength: 4096, description: "Optional HTTPS click-through override for any placement. When supplied it takes precedence over linkValue. Must not include embedded credentials." },
                displayOrder: { type: "integer", minimum: 0 }, isActive: { type: "boolean" }
            } },
            BannerRequest: { allOf: [{ $ref: "#/components/schemas/BannerUpdateRequest" }, { required: ["type", "imageUrl"] }] },
            ApiError: { type: "object", required: ["success", "message"], properties: { success: { type: "boolean", enum: [false] }, code: { type: "string", description: "Machine-readable error code, including GUEST_CART_MIGRATION_REJECTED for known pre-commit migration failures." }, message: { type: "string" }, requestId: { type: "string" }, details: { type: "array", items: { type: "string" } } }, additionalProperties: true },
            ListResponse: { allOf: [{ $ref: "#/components/schemas/ApiSuccess" }], description: "Current controllers return named arrays such as categories, collections, or banners." },
            SubCategory: { type: "object", additionalProperties: false, required: ["_id", "name", "slug", "displayOrder", "isActive"], properties: { _id: { type: "string", pattern: "^[a-fA-F0-9]{24}$" }, name: { type: "string", maxLength: 120 }, slug: { type: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$", maxLength: 120 }, displayOrder: { type: "integer", minimum: 0 }, isActive: { type: "boolean" }, productsCount: { type: "integer", minimum: 0, readOnly: true } } },
            Category: { type: "object", additionalProperties: false, required: ["_id", "name", "slug", "description", "displayOrder", "isActive", "bannerTitle", "bannerImage", "mainImage", "subCategories", "createdAt", "updatedAt", "version"], properties: { _id: { type: "string", pattern: "^[a-fA-F0-9]{24}$" }, name: { type: "string", maxLength: 120 }, slug: { type: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$", maxLength: 120 }, description: { type: "string", maxLength: 5000 }, displayOrder: { type: "integer", minimum: 0 }, isActive: { type: "boolean" }, bannerTitle: { type: "string", maxLength: 160 }, bannerImage: { type: "string", maxLength: 2048 }, mainImage: { type: "string", maxLength: 2048 }, cataloguePdf: { type: "string", maxLength: 2048 }, subCategories: { type: "array", items: { $ref: "#/components/schemas/SubCategory" } }, productsCount: { type: "integer", minimum: 0, readOnly: true }, createdAt: { type: "string", format: "date-time" }, updatedAt: { type: "string", format: "date-time" }, version: { type: "integer", minimum: 0 } } },
            CategoryWriteRequest: { type: "object", additionalProperties: false, required: ["name"], properties: { version: { type: "integer", minimum: 0, description: "Optional on update. Send the version from the admin detail response. A stale version returns 409." }, name: { type: "string", minLength: 1, maxLength: 120 }, slug: { type: "string", maxLength: 120 }, description: { type: "string", maxLength: 5000 }, displayOrder: { type: "integer", minimum: 0 }, isActive: { type: "boolean" }, bannerTitle: { type: "string", maxLength: 160 }, bannerImage: { type: "string", maxLength: 2048 }, mainImage: { type: "string", maxLength: 2048 }, cataloguePdf: { type: "string", maxLength: 2048 }, subCategories: { type: "array", maxItems: 100, items: { type: "object", required: ["name"], additionalProperties: false, properties: { _id: { type: "string", pattern: "^[a-fA-F0-9]{24}$" }, name: { type: "string", minLength: 1, maxLength: 120 }, slug: { type: "string", maxLength: 120 }, displayOrder: { type: "integer", minimum: 0 }, isActive: { type: "boolean" } } } } } },
            AdminCategoryPageResponse: { type: "object", required: ["success", "total", "page", "limit", "pages", "categories", "data"], properties: { success: { type: "boolean", const: true }, count: { type: "integer", minimum: 0 }, total: { type: "integer", minimum: 0 }, page: { type: "integer", minimum: 1 }, limit: { type: "integer", maximum: 500 }, pages: { type: "integer", minimum: 0 }, categories: { type: "array", items: { $ref: "#/components/schemas/Category" } }, data: { type: "array", items: { $ref: "#/components/schemas/Category" } } } },
            CategoryListResponse: { type: "object", additionalProperties: false, required: ["success", "count", "categories", "data"], properties: { success: { type: "boolean", enum: [true] }, count: { type: "integer", minimum: 0 }, categories: { type: "array", items: { $ref: "#/components/schemas/Category" } }, data: { type: "array", items: { $ref: "#/components/schemas/Category" } } } },
            CategoryDetailResponse: { type: "object", additionalProperties: false, required: ["success", "category", "data"], properties: { success: { type: "boolean", enum: [true] }, category: { $ref: "#/components/schemas/Category" }, data: { $ref: "#/components/schemas/Category" }, subCategory: { $ref: "#/components/schemas/SubCategory" } } },
            SubCollection: { type: "object", additionalProperties: false, required: ["_id", "name", "slug", "image", "isActive", "productsCount", "count"], properties: { _id: { type: "string", pattern: "^[a-fA-F0-9]{24}$" }, name: { type: "string", maxLength: 120 }, slug: { type: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$", maxLength: 120 }, image: { type: "string", nullable: true, maxLength: 2048 }, isActive: { type: "boolean" }, productsCount: { type: "integer", minimum: 0, readOnly: true }, count: { type: "string", readOnly: true } } },
            Collection: { type: "object", additionalProperties: false, required: ["_id", "name", "slug", "description", "priority", "isActive", "showInCollections", "bannerTitle", "bannerImage", "stripBanner", "headingType", "subCollections", "createdAt", "updatedAt", "version", "productsCount", "count"], properties: { _id: { type: "string", pattern: "^[a-fA-F0-9]{24}$" }, name: { type: "string", maxLength: 120 }, slug: { type: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$", maxLength: 120 }, description: { type: "string", maxLength: 5000 }, priority: { type: "integer", minimum: 0 }, isActive: { type: "boolean" }, showInCollections: { type: "boolean" }, bannerTitle: { type: "string", maxLength: 160 }, bannerImage: { type: "string", maxLength: 2048 }, stripBanner: { type: "string", maxLength: 2048 }, headingType: { type: "string", enum: ["strip_banner", "text", "both"] }, subCollections: { type: "array", items: { $ref: "#/components/schemas/SubCollection" } }, createdAt: { type: "string", format: "date-time" }, updatedAt: { type: "string", format: "date-time" }, version: { type: "integer", minimum: 0 }, productsCount: { type: "integer", minimum: 0, readOnly: true }, count: { type: "string", readOnly: true } } },
            CollectionWriteRequest: { type: "object", additionalProperties: false, required: ["name"], properties: { version: { type: "integer", minimum: 0, description: "Optional on update. Send the version from the admin detail response. A stale version returns 409." }, name: { type: "string", minLength: 1, maxLength: 120 }, slug: { type: "string", maxLength: 120 }, description: { type: "string", maxLength: 5000 }, priority: { type: "integer", minimum: 0 }, isActive: { type: "boolean" }, showInCollections: { type: "boolean" }, bannerTitle: { type: "string", maxLength: 160 }, bannerImage: { type: "string", maxLength: 2048 }, stripBanner: { type: "string", maxLength: 2048 }, headingType: { type: "string", enum: ["strip_banner", "text", "both"] }, subCollections: { type: "array", maxItems: 100, items: { type: "object", required: ["name"], additionalProperties: false, properties: { _id: { type: "string", pattern: "^[a-fA-F0-9]{24}$" }, name: { type: "string", minLength: 1, maxLength: 120 }, slug: { type: "string", maxLength: 120 }, image: { type: ["string", "null"], maxLength: 2048 }, isActive: { type: "boolean" } } } } } },
            CollectionProductsRequest: { type: "object", additionalProperties: false, required: ["productIds"], properties: { productIds: { type: "array", maxItems: 3000, items: { type: "string", pattern: "^[a-fA-F0-9]{24}$" } } } },
            AdminCollectionPageResponse: { type: "object", required: ["success", "total", "page", "limit", "pages", "collections", "data"], properties: { success: { type: "boolean", const: true }, count: { type: "integer", minimum: 0 }, total: { type: "integer", minimum: 0 }, page: { type: "integer", minimum: 1 }, limit: { type: "integer", maximum: 500 }, pages: { type: "integer", minimum: 0 }, collections: { type: "array", items: { $ref: "#/components/schemas/Collection" } }, data: { type: "array", items: { $ref: "#/components/schemas/Collection" } } } },
            CollectionListResponse: { type: "object", additionalProperties: false, required: ["success", "count", "collections", "data"], properties: { success: { type: "boolean", enum: [true] }, count: { type: "integer", minimum: 0 }, collections: { type: "array", items: { $ref: "#/components/schemas/Collection" } }, data: { type: "array", items: { $ref: "#/components/schemas/Collection" } } } },
            CollectionDetailResponse: { type: "object", additionalProperties: false, required: ["success", "collection", "data"], properties: { success: { type: "boolean", enum: [true] }, collection: { $ref: "#/components/schemas/Collection" }, data: { $ref: "#/components/schemas/Collection" }, subCollection: { $ref: "#/components/schemas/SubCollection" } } },
            ProductDimensions: { type: "object", required: ["length", "width", "height", "unit"], additionalProperties: false, properties: { length: { type: "number", minimum: 0 }, width: { type: "number", minimum: 0 }, height: { type: "number", minimum: 0 }, unit: { type: "string", enum: ["cm"] } } },
            ProductImage: { type: "object", required: ["displayOrder"], additionalProperties: false, description: "Public product lists return a single signed thumbnail in url. Product detail responses return the original, mid, and low signed image URLs.", properties: { _id: { type: "string" }, url: { type: "string", format: "uri" }, originalObjectName: { type: "string", format: "uri" }, midObjectName: { type: "string", format: "uri" }, lowObjectName: { type: "string", format: "uri" }, displayOrder: { type: "integer", minimum: 0 }, altText: { type: "string" } } },
            ProductVariant: { type: "object", required: ["sku", "label", "packSize", "packSizeUnit", "packQuantity", "productWeight", "productWeightUnit", "displayRate", "printedMrp", "stock", "pricePerBaseUnit", "isDefault", "paymentMethod", "isActive"], additionalProperties: false, properties: { _id: { type: "string" }, sku: { type: "string" }, label: { type: "string" }, displayOrder: { type: "integer", minimum: 0 }, isDefault: { type: "boolean" }, packSize: { type: "number", minimum: 0 }, packSizeUnit: { type: "string" }, packQuantity: { type: "integer", minimum: 1 }, productWeight: { type: "number", minimum: 0 }, productWeightUnit: { type: "string", enum: ["kg", "g"] }, dimensions: { anyOf: [{ $ref: "#/components/schemas/ProductDimensions" }, { type: "null" }] }, displayRate: { type: "number", minimum: 0 }, printedMrp: { type: "number", minimum: 0 }, gstPercentage: { type: "number", minimum: 0, maximum: 100 }, discountOnMrpRs: { type: "number", minimum: 0 }, discountPercentage: { type: "number", minimum: 0, maximum: 100 }, stock: { type: "integer", minimum: 0 }, paymentMethod: { type: "string", enum: ["ONLINE", "COD", "BOTH"] }, isPrepaidAllowed: { type: "boolean" }, isPartialPaymentAllowed: { type: "boolean" }, minimumPartialPaymentPercentage: { type: "number", minimum: 10, maximum: 99 }, codCharge: { type: "number", minimum: 0 }, pricePerBaseUnit: { type: "number", minimum: 0 }, isActive: { type: "boolean" } } },
            Product: { type: "object", required: ["title", "slug", "categoryId", "productImages", "variants", "status", "isDeleted"], additionalProperties: false, properties: { _id: { type: "string" }, hsnCode: { type: "string" }, title: { type: "string" }, slug: { type: "string" }, brandName: { type: "string" }, technicalName: { type: "string" }, description: { type: "string" }, productImages: { type: "array", items: { $ref: "#/components/schemas/ProductImage" } }, categoryId: { type: "string" }, assignedCollections: { type: "array", items: { type: "string" } }, isFeatured: { type: "boolean" }, variants: { type: "array", items: { $ref: "#/components/schemas/ProductVariant" } }, averageRating: { type: "number", minimum: 0, maximum: 5 }, totalReviews: { type: "integer", minimum: 0 }, refundPolicy: { type: "object", properties: { isApplicable: { type: "boolean" }, returnWindowDays: { type: "integer", minimum: 0 } } }, status: { type: "string", enum: ["ACTIVE", "INACTIVE", "DRAFT"] }, isDeleted: { type: "boolean" }, deletedAt: { type: ["string", "null"], format: "date-time" }, createdAt: { type: "string", format: "date-time" }, updatedAt: { type: "string", format: "date-time" }, version: { type: "integer", minimum: 0 } } },
            ProductListResponse: { allOf: [{ $ref: "#/components/schemas/ApiSuccess" }], properties: { total: { type: "integer" }, page: { type: "integer" }, pages: { type: "integer" }, products: { type: "array", items: { $ref: "#/components/schemas/Product" } }, data: { type: "array", items: { $ref: "#/components/schemas/Product" } } } },
            Coupon: { type: "object", required: ["code", "valueType", "value", "minimumPurchase", "status", "startDate", "endDate", "timesUsed", "createdAt", "updatedAt", "version"], properties: { _id: { type: "string" }, code: { type: "string" }, valueType: { type: "string", enum: ["PERCENTAGE", "FIXED_AMOUNT"] }, value: { type: "number", minimum: 0 }, minimumPurchase: { type: "number", minimum: 0 }, status: { type: "string", enum: ["ACTIVE", "INACTIVE", "EXPIRED"] }, startDate: { type: "string", format: "date-time" }, endDate: { type: ["string", "null"], format: "date-time" }, timesUsed: { type: "integer", minimum: 0 }, createdAt: { type: "string", format: "date-time" }, updatedAt: { type: "string", format: "date-time" }, version: { type: "integer", minimum: 0 } } },
            CouponListResponse: { allOf: [{ $ref: "#/components/schemas/ApiSuccess" }], properties: { total: { type: "integer" }, page: { type: "integer" }, pages: { type: "integer" }, data: { type: "array", items: { $ref: "#/components/schemas/Coupon" } } } },
            AdminCouponPage: { type: "object", required: ["success", "data", "page", "limit", "pages", "total"], properties: {
                success: { type: "boolean" }, page: { type: "integer" }, limit: { type: "integer" },
                pages: { type: "integer" }, total: { type: "integer" }, data: { type: "array", items: {
                    allOf: [{ $ref: "#/components/schemas/CouponFields" }],
                    properties: { effectiveStatus: { type: "string", enum: ["ACTIVE", "INACTIVE", "SCHEDULED", "EXPIRED"] },
                        timesUsed: { type: "integer" }, _id: { type: "string" }, createdAt: { type: "string", format: "date-time" },
                        updatedAt: { type: "string", format: "date-time" } }
                } }
            } },
            CouponFields: { type: "object", properties: {
                code: { type: "string", minLength: 1, maxLength: 64 },
                valueType: { type: "string", enum: ["PERCENTAGE", "FIXED_AMOUNT"] },
                value: { type: "number", minimum: 0 }, minimumPurchase: { type: "number", minimum: 0 },
                status: { type: "string", enum: ["ACTIVE", "INACTIVE", "EXPIRED"] },
                startDate: { type: "string", description: "ISO date or timestamp. Defaults to now on creation." },
                endDate: { type: ["string", "null"], description: "ISO date or timestamp. Null clears the end date." },
            } },
            CouponWriteResponse: { type: "object", properties: { success: { type: "boolean" }, data: { $ref: "#/components/schemas/Coupon" } } },
            CouponWrite: { type: "object", minProperties: 1, allOf: [{ $ref: "#/components/schemas/CouponFields" }] },
            CouponCreate: { type: "object", required: ["code", "valueType", "value"], allOf: [{ $ref: "#/components/schemas/CouponFields" }] },
            CustomerResponse: { allOf: [{ $ref: "#/components/schemas/ApiSuccess" }], properties: {
                customer: { type: "object", additionalProperties: true, properties: { note: { type: "string", description: "Internal note included only in the admin profile read." } } },
                data: { type: "object", additionalProperties: true, properties: { note: { type: "string", description: "Internal note included only in the admin profile read." } } },
            } },
            CustomerStatusUpdateRequest: {
                type: "object", additionalProperties: false, required: ["accountStatus"],
                properties: { accountStatus: { type: "string", enum: ["ACTIVE", "BLOCKED", "SUSPENDED"] } }
            },
            CustomerPermanentDeleteRequest: { type: "object", additionalProperties: false, required: ["confirmation"], properties: { confirmation: { type: "string", enum: ["DELETE"] } } },
            CustomerNoteUpdateRequest: {
                type: "object", additionalProperties: false, required: ["note"],
                properties: { note: { type: "string", maxLength: 2000 } }
            },
            CustomerDirectoryPage: {
                allOf: [{ $ref: "#/components/schemas/CustomerPage" }],
                properties: {
                    data: { type: "array", items: { $ref: "#/components/schemas/CustomerDirectoryEntry" } },
                    customers: { type: "array", items: { $ref: "#/components/schemas/CustomerDirectoryEntry" } },
                    summary: { type: "object", properties: {
                        totalCustomers: { type: "integer" }, activeCount: { type: "integer" },
                        blockedCount: { type: "integer" }, suspendedCount: { type: "integer" },
                        verifiedPhoneCount: { type: "integer" }
                    } }
                }
            },
            CustomerOrderHistoryPage: {
                allOf: [{ $ref: "#/components/schemas/CustomerPage" }],
                properties: { data: { type: "array", items: { type: "object", properties: {
                    _id: { type: "string" }, orderNumber: { type: "string" }, overallStatus: { type: "string" },
                    createdAt: { type: "string", format: "date-time" },
                    payment: { type: "object", properties: { status: { type: "string" } } },
                    financialSummary: { type: "object", properties: { currentOrderTotal: { type: "number" } } }
                } } } }
            },
            CustomerPage: { type: "object", required: ["success", "total", "page", "limit", "pages", "data"], properties: {
                success: { type: "boolean" }, total: { type: "integer" }, page: { type: "integer" },
                limit: { type: "integer" }, pages: { type: "integer" }
            } },
            CustomerDirectoryEntry: { type: "object", properties: {
                _id: { type: "string" }, firstName: { type: "string" }, lastName: { type: "string" },
                email: { type: "string" }, phoneNumber: { type: "string" }, accountStatus: { type: "string" },
                createdAt: { type: "string", format: "date-time" }
            } },
            CartResponse: { allOf: [{ $ref: "#/components/schemas/ApiSuccess" }], description: "Cart persistence stores customerId, productId, variantId, quantity and couponCode, plus private retry receipts. Prices, availability, totals and payment choices are calculated. Unavailable carts return null totals, checkoutAllowed=false and an availabilityMessage; unavailable lines remain visible for removal.", properties: { data: { type: "object", additionalProperties: true, properties: { subtotal: { type: "number", nullable: true }, discountAmount: { type: "number", nullable: true }, total: { type: "number", nullable: true }, checkoutAllowed: { type: "boolean" }, paymentOptions: { type: "array", items: { type: "string", enum: ["PREPAID", "PARTIAL", "COD"] } }, minimumPartialPaymentPercentage: { type: "number", nullable: true, minimum: 10, maximum: 99 }, availabilityMessage: { type: "string" } } }, operation: { type: "object", properties: { replayed: { type: "boolean" } } }, migration: { type: "object", properties: { replayed: { type: "boolean" } } } } },
            AuthResponse: { allOf: [{ $ref: "#/components/schemas/ApiSuccess" }], properties: { token: { type: "string" }, csrfToken: { type: "string" }, customer: { type: "object", additionalProperties: true } }, description: "Also sets the HttpOnly refresh cookie." },
            RefreshResponse: { allOf: [{ $ref: "#/components/schemas/ApiSuccess" }], properties: { token: { type: "string" }, csrfToken: { type: "string" }, customer: { type: "object", additionalProperties: true } }, description: "Also rotates the HttpOnly refresh cookie." },
            ReviewListResponse: { allOf: [{ $ref: "#/components/schemas/ApiSuccess" }], properties: { total: { type: "integer" }, page: { type: "integer" }, limit: { type: "integer", maximum: 10 }, pages: { type: "integer" }, stats: { type: "object" }, reviews: { type: "array", items: { type: "object", additionalProperties: true } } } },
            CustomerReviewListResponse: { allOf: [{ $ref: "#/components/schemas/ApiSuccess" }], properties: { total: { type: "integer" }, page: { type: "integer" }, limit: { type: "integer", maximum: 50 }, pages: { type: "integer" }, reviews: { type: "array", items: { type: "object", additionalProperties: true, properties: { id: { type: "string" }, status: { type: "string", enum: ["PENDING", "APPROVED", "REJECTED"] }, productId: { type: "string" }, title: { type: "string" }, comment: { type: "string" } } } } } },
            ReviewEligibilityResponse: { allOf: [{ $ref: "#/components/schemas/ApiSuccess" }], properties: { eligibility: { type: "object", required: ["canSubmit", "isVerifiedBuyer", "reason"], properties: { canSubmit: { type: "boolean" }, isVerifiedBuyer: { type: "boolean" }, reason: { type: "string", enum: ["ELIGIBLE", "REVIEW_ALREADY_EXISTS"] }, existingReview: { type: "object", nullable: true } } } } },
            AdminReviewListResponse: { allOf: [{ $ref: "#/components/schemas/ApiSuccess" }], properties: { total: { type: "integer" }, page: { type: "integer" }, limit: { type: "integer", maximum: 50 }, pages: { type: "integer" }, reviews: { type: "array", items: { type: "object", additionalProperties: true, properties: { id: { type: "string" }, status: { type: "string", enum: ["PENDING", "APPROVED", "REJECTED"] }, customerId: { type: "string" }, product: { type: "object", nullable: true } } } } } },
            ReviewResponse: { allOf: [{ $ref: "#/components/schemas/ApiSuccess" }], properties: { review: { type: "object", additionalProperties: true } } },
            ReviewStatusRequest: { type: "object", required: ["status"], additionalProperties: false, properties: { status: { type: "string", enum: ["APPROVED", "PENDING", "REJECTED"] } } },
            UploadResponse: { allOf: [{ $ref: "#/components/schemas/ApiSuccess" }], properties: {
                url: { type: "string", format: "uri" },
                images: { type: "array", items: { type: "string", format: "uri" } }, video: { type: "string", format: "uri" },
                productImage: { $ref: "#/components/schemas/ProductImageUrls" }, previews: { $ref: "#/components/schemas/ProductImageUrls" },
            } },
            OrderResponse: { allOf: [{ $ref: "#/components/schemas/ApiSuccess" }], description: "Canonical Order v3 response. It contains orderNumber, customer and address snapshots, items, fulfillments, financialSummary, coupon, payment, overallStatus and statusHistory. Each item snapshots productId and variantSku.", properties: { data: { type: "object", additionalProperties: true }, order: { type: "object", additionalProperties: true }, orderNumber: { type: "string" } } },
            OrderListResponse: { allOf: [{ $ref: "#/components/schemas/ApiSuccess" }], properties: { total: { type: "integer" }, count: { type: "integer" }, page: { type: "integer" }, limit: { type: "integer", maximum: 50 }, pages: { type: "integer" }, data: { type: "array", items: { type: "object", additionalProperties: true } }, orders: { type: "array", items: { type: "object", additionalProperties: true } } } },
            AdminOrderListResponse: { type: "object", required: ["success", "total", "page", "limit", "pages", "data"], properties: { success: { type: "boolean" }, total: { type: "integer", minimum: 0 }, page: { type: "integer", minimum: 1, maximum: 1000 }, limit: { type: "integer", minimum: 1, maximum: 500 }, pages: { type: "integer", minimum: 0 }, data: { type: "array", items: { type: "object", additionalProperties: true } } } },
            SendOtpRequest: { type: "object", anyOf: [{ required: ["phone"] }, { required: ["phoneNumber"] }], additionalProperties: false, properties: { phone: { type: "string", maxLength: 32 }, phoneNumber: { type: "string", maxLength: 32 } } },
            VerifyOtpRequest: { type: "object", required: ["otp"], anyOf: [{ required: ["phone"] }, { required: ["phoneNumber"] }], additionalProperties: false, properties: { phone: { type: "string", maxLength: 32 }, phoneNumber: { type: "string", maxLength: 32 }, otp: { type: "string", pattern: "^\\d{6}$" } } },
            NewAdminPassword: { type: "string", format: "password", minLength: 4, maxLength: 8, description: "At exactly 8 characters, the password cannot consist entirely of letters or entirely of digits. Symbols are optional." },
            AdminChangePasswordRequest: { type: "object", required: ["currentPassword", "password"], properties: { currentPassword: { type: "string", format: "password", minLength: 1, maxLength: 72 }, password: { $ref: "#/components/schemas/NewAdminPassword" } } },
            AdminLoginRequest: { type: "object", required: ["email", "password"], properties: { email: { type: "string", format: "email", maxLength: 254 }, password: { type: "string", format: "password", minLength: 1, maxLength: 72 }, rememberMe: { type: "boolean", default: false } } },
            AdminLoginResponse: { type: "object", properties: { success: { type: "boolean" }, message: { type: "string" }, token: { type: "string" }, rememberMe: { type: "boolean" }, user: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, email: { type: "string", format: "email" }, phone: { type: "string" }, role: { type: "string", enum: ["admin"] }, userType: { type: "string", enum: ["admin"] } } } } },
            AdminIdentityResponse: { type: "object", required: ["success", "user"], properties: { success: { type: "boolean" }, user: { type: "object", required: ["id", "name", "email", "role", "userType"], properties: { id: { type: "string" }, name: { type: "string" }, email: { type: "string", format: "email" }, phone: { type: "string" }, role: { type: "string", enum: ["admin"] }, userType: { type: "string", enum: ["admin"] } } } } },
            AdminResetPasswordRequest: { type: "object", required: ["email", "token", "password"], properties: { email: { type: "string", format: "email", maxLength: 254 }, token: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" }, password: { $ref: "#/components/schemas/NewAdminPassword" } } },
            CustomerPasswordLoginRequest: { type: "object", required: ["email", "password"], additionalProperties: false, properties: { email: { type: "string", format: "email" }, password: { type: "string", minLength: 1, maxLength: 200 } } },
            PasswordResetRequest: { type: "object", required: ["email"], additionalProperties: false, properties: { email: { type: "string", format: "email" } } },
            PasswordResetConfirmRequest: { type: "object", required: ["email", "token", "password"], additionalProperties: false, properties: { email: { type: "string", format: "email" }, token: { type: "string" }, password: { type: "string", minLength: 8, maxLength: 200 } } },
            ProfileUpdateRequest: { type: "object", minProperties: 1, additionalProperties: false, properties: { firstName: { type: "string", maxLength: 255 }, lastName: { type: "string", maxLength: 255 }, email: { type: "string", maxLength: 254, description: "Email address, or an empty string to clear it." }, preferredLanguage: { type: "string", enum: ["en", "hi"] }, addresses: { type: "array", maxItems: 20, items: { type: "object", required: ["addressLine1", "city", "state", "pincode"], additionalProperties: false, properties: { ...customerAddressProperties, _id: addressIdParam.schema } } } } },
            AddressRequest: { type: "object", required: ["addressLine1", "city", "state", "pincode", "country"], additionalProperties: false, properties: customerAddressProperties },
            AddressPatchRequest: { type: "object", minProperties: 1, additionalProperties: false, properties: customerAddressProperties },
            CartItemRequest: { type: "object", required: ["productId"], anyOf: [{ required: ["variantId"] }, { required: ["variantSku"] }], properties: { productId: { type: "string" }, variantId: { type: "string" }, variantSku: { type: "string" }, quantity: { type: "integer", minimum: 1, maximum: 1000, default: 1 } } },
            GuestCartMigrationRequest: { type: "object", required: ["items"], additionalProperties: false, properties: { items: { type: "array", minItems: 1, maxItems: 100, items: { type: "object", required: ["productId", "quantity"], anyOf: [{ required: ["variantId"] }, { required: ["variantSku"] }], additionalProperties: false, properties: { productId: { type: "string", pattern: "^[a-fA-F0-9]{24}$" }, variantId: { type: "string", pattern: "^[a-fA-F0-9]{24}$" }, variantSku: { type: "string", maxLength: 128 }, quantity: { type: "integer", minimum: 1, maximum: 1000 } } } } } },
            BulkCartItemsRequest: { type: "object", required: ["items"], additionalProperties: false, properties: { items: { type: "array", minItems: 1, maxItems: 100, items: { type: "object", required: ["productId", "quantity"], anyOf: [{ required: ["variantId"] }, { required: ["variantSku"] }], additionalProperties: false, properties: { productId: { type: "string", pattern: "^[a-fA-F0-9]{24}$" }, variantId: { type: "string", pattern: "^[a-fA-F0-9]{24}$" }, variantSku: { type: "string", maxLength: 128 }, quantity: { type: "integer", minimum: 1, maximum: 1000 } } } } } },
            CartQuantityRequest: { type: "object", required: ["quantity"], properties: { quantity: { type: "integer", minimum: 0, maximum: 1000 } } },
            ApplyCouponRequest: { type: "object", required: ["couponCode"], properties: { couponCode: { type: "string", maxLength: 64 } }, description: "Implementation uses couponCode; Postman example currently says code." },
            ReviewRequest: { type: "object", required: ["productId", "title", "comment"], properties: { productId: { type: "string", pattern: "^[a-fA-F0-9]{24}$" }, isAnonymous: { type: "boolean", default: false }, rating: { type: "integer", minimum: 1, maximum: 5, default: 5 }, title: { type: "string", minLength: 1, maxLength: 120 }, comment: { type: "string", minLength: 10, maxLength: 2000 }, images: { type: "array", maxItems: 5, items: { type: "string", format: "uri" } }, video: { type: "string", format: "uri" } }, additionalProperties: false },
            ProductImageUrls: { type: "object", required: ["originalObjectName", "midObjectName", "lowObjectName"], properties: {
                originalObjectName: { type: "string", format: "uri" }, midObjectName: { type: "string", format: "uri" }, lowObjectName: { type: "string", format: "uri" },
            } },
            BannerMediaUploadResponse: { type: "object", required: ["success", "imageUrl", "imageUrlMedium", "objectUrl", "mediumObjectUrl"], properties: {
                success: { type: "boolean" }, imageUrl: { type: "string", format: "uri" },
                imageUrlMedium: { type: "string", format: "uri" }, objectUrl: { type: "string", format: "uri" },
                mediumObjectUrl: { type: "string", format: "uri" },
            } },
            CategoryCatalogueUploadResponse: { type: "object", required: ["success", "url", "objectUrl"], properties: {
                success: { type: "boolean", const: true }, url: { type: "string", format: "uri" }, objectUrl: { type: "string", format: "uri" },
            } },
            UploadRequest: { type: "object", description: "Multipart request. Review attachments and review data are capped at 110 MB per review. Review uploads require a customer bearer token. Images: JPEG/PNG/WebP, at most 5 files and 5 MB each. Review video: MP4/WebM/MOV, at most 1 file and 40 MB. Review files are staged in the private review bucket. Saved media is grouped by product and review ID. Responses include signed URLs that expire after 24 hours. Each generic image is limited to 8 MiB. Blog cover images use folder blogs_main_image and are written to the existing krishi-bhandar-blogs-media-us bucket; unreferenced uploads are cleaned after 24 hours.", properties: { folder: { type: "string", description: "Use blogs_main_image for blog media, reviews for customer review media, or an allowed catalog folder for Admin image uploads." }, file: { type: "string", format: "binary", description: "One generic image, or a single review image when the folder is reviews." }, image: { type: "string", format: "binary", description: "One generic image, or a single review image when the folder is reviews." }, reviewImage: { type: "array", maxItems: 5, items: { type: "string", format: "binary" } }, video: { type: "string", format: "binary", description: "One MP4, WebM, or QuickTime/MOV review video, up to 40 MB." } } },
            DeleteReviewMediaRequest: { type: "object", required: ["images"], additionalProperties: false, properties: { images: { type: "array", maxItems: 5, items: { type: "string", format: "uri" } }, video: { type: "string", format: "uri" } } },
            CheckoutItem: { type: "object", required: ["productId", "variantId", "quantity"], additionalProperties: false, properties: { productId: { type: "string" }, variantId: { type: "string" }, quantity: { type: "integer", minimum: 1, maximum: 1000 } } },
            CheckoutAddress: { type: "object", required: ["addressLine1", "city", "state", "pincode"], description: "Names and phone default to the authenticated customer. Country defaults to IN.", additionalProperties: false, properties: { firstName: { type: "string", maxLength: 80 }, lastName: { type: "string", maxLength: 80 }, phoneNumber: { type: "string", maxLength: 32 }, addressLine1: { type: "string", maxLength: 255 }, addressLine2: { type: "string", maxLength: 255 }, villageArea: { type: "string", maxLength: 120 }, city: { type: "string", maxLength: 120 }, state: { type: "string", maxLength: 120 }, country: { type: "string", description: "Two-letter country code. India is accepted as an alias for IN." }, pincode: { type: "string", pattern: "^[0-9]{6}$" }, isDefault: { type: "boolean", description: "Accepted from a saved address and omitted from the order snapshot." } } },
            OnlineOrderRequest: { type: "object", required: ["shippingAddress"], additionalProperties: false, properties: {
                idempotencyKey: { type: "string", format: "uuid" },
                checkoutMode: { type: "string", enum: ["CART", "BUY_NOW"], default: "CART", description: "BUY_NOW requires exactly one explicit item and a quoteId; it does not read or mutate the cart." },
                quoteId: { type: "string", maxLength: 64, description: "Quote from POST /api/checkout/quote. BUY_NOW requires it; validated and consumed atomically inside the order transaction." },
                paymentType: { type: "string", enum: ["PREPAID", "PARTIAL"], default: "PREPAID" },
                advancePercentage: { type: "number", minimum: 10, maximum: 100, description: "PARTIAL accepts the highest cart minimum through 99. PREPAID accepts only 100 or omission." },
                items: { type: "array", minItems: 1, maxItems: 100, description: "Omit to reserve the current cart. Product prices and totals are always read from the current catalog.", items: { $ref: "#/components/schemas/CheckoutItem" } },
                shippingAddress: { $ref: "#/components/schemas/CheckoutAddress" }, billingAddress: { $ref: "#/components/schemas/CheckoutAddress" }, couponCode: { type: "string", maxLength: 64 }, note: { type: "string", maxLength: 500 }
            } },
            OnlineOrderResponse: { type: "object", required: ["success", "orderNumber", "razorpayOrderId", "amount", "currency"], properties: {
                success: { type: "boolean" }, keyId: { type: "string", description: "Public Razorpay key; never the key secret." },
                orderNumber: { type: "string" }, razorpayOrderId: { type: "string" }, amount: { type: "integer", minimum: 100, description: "Online advance in paise, not the full total for PARTIAL." },
                currency: { type: "string", enum: ["INR"] }, order: { type: "object", additionalProperties: true }, reservationExpiresAt: { type: "string", format: "date-time" },
                paymentAlreadyConfirmed: { type: "boolean" }, operation: { type: "object", properties: { replayed: { type: "boolean" } } }
            } },
            PaymentInitializationPending: { type: "object", properties: { success: { type: "boolean" }, code: { type: "string", enum: ["PAYMENT_INITIALIZATION_PENDING"] }, orderNumber: { type: "string" }, retryAfterSeconds: { type: "integer", minimum: 1 }, operation: { type: "object" } } },

            CheckoutQuoteRequest: { type: "object", required: ["shippingAddress"], additionalProperties: false, properties: {
                checkoutMode: { type: "string", enum: ["CART", "BUY_NOW"], default: "CART", description: "BUY_NOW requires exactly one explicit product pack and never reads or mutates the cart." },
                paymentType: { type: "string", enum: ["COD", "PREPAID", "PARTIAL"], description: "Optional for an initial eligibility quote; the backend chooses an allowed default and returns all allowedPaymentTypes. Supply a value to quote a specific method." },
                advancePercentage: { type: "number", minimum: 10, maximum: 100 },
                items: { type: "array", minItems: 1, maxItems: 100, items: { $ref: "#/components/schemas/CheckoutItem" } },
                shippingAddress: { $ref: "#/components/schemas/CheckoutAddress" },
                couponCode: { type: "string", maxLength: 64 },
            } },
            CheckoutQuoteResponse: { type: "object", required: ["success", "data"], properties: {
                success: { type: "boolean" },
                data: {
                    type: "object",
                    required: ["quoteId", "expiresAt", "paymentType", "pricing", "shipping", "packageSummary"],
                    properties: {
                        quoteId: { type: "string" },
                        expiresAt: { type: "string", format: "date-time" },
                        paymentType: { type: "string", enum: ["COD", "PREPAID", "PARTIAL"] },
                        advancePercentage: { type: "number" },
                        minimumPartialPaymentPercentage: { type: "number", minimum: 10, maximum: 99 },
                        allowedPaymentTypes: { type: "array", items: { type: "string", enum: ["COD", "PREPAID", "PARTIAL"] } },
                        couponCode: { type: "string" },
                        pricing: {
                            type: "object",
                            properties: {
                                currency: { type: "string", enum: ["INR"] },
                                subtotal: { type: "number" },
                                discountAmount: { type: "number" },
                                deliveryCharges: { type: "number" },
                                codCharges: { type: "number" },
                                taxTotal: { type: "number" },
                                total: { type: "number" },
                                amountDue: { type: "number" },
                                codDue: { type: "number" },
                            },
                        },
                        shipping: {
                            type: "object",
                            properties: {
                                serviceable: { type: "boolean" },
                                estimatedDays: { type: "number", nullable: true },
                            },
                        },
                        packageSummary: {
                            type: "object",
                            properties: {
                                totalWeightGrams: { type: "number" },
                                hasCompleteMeasurements: { type: "boolean" },
                                totalUnits: { type: "integer" },
                                packageHash: { type: "string" },
                            },
                        },
                    },
                    additionalProperties: true,
                },
            } },
            CodOrderRequest: { type: "object", required: ["shippingAddress", "paymentType"], additionalProperties: false, description: "Omit items to check out the current cart. BUY_NOW must include exactly one explicit item and a valid quoteId; it leaves the cart unchanged. Include a UUID Idempotency-Key header (preferred) or idempotencyKey body field.", properties: { idempotencyKey: { type: "string", format: "uuid" }, checkoutMode: { type: "string", enum: ["CART", "BUY_NOW"], default: "CART" }, quoteId: { type: "string", maxLength: 64 }, items: { type: "array", minItems: 1, maxItems: 100, items: { $ref: "#/components/schemas/CheckoutItem" } }, shippingAddress: { $ref: "#/components/schemas/CheckoutAddress" }, billingAddress: { $ref: "#/components/schemas/CheckoutAddress" }, couponCode: { type: "string", maxLength: 64 }, paymentType: { type: "string", enum: ["COD"] }, note: { type: "string", maxLength: 500 } } },
            OrderItemActionRequest: { type: "object", required: ["itemOrderIds"], additionalProperties: false, properties: { itemOrderIds: { type: "array", minItems: 1, maxItems: 100, uniqueItems: true, items: { type: "string" } }, reason: { type: "string", maxLength: 1000 } } },
            OrderReturnRequest: { type: "object", required: ["action", "itemOrderIds"], additionalProperties: false, properties: { action: { type: "string", enum: ["REQUEST", "RECEIVE", "REJECT"] }, itemOrderIds: { type: "array", minItems: 1, maxItems: 100, uniqueItems: true, items: { type: "string" } }, reason: { type: "string", maxLength: 1000 } } },
            OrderFulfillmentRequest: { type: "object", required: ["action", "itemOrderIds"], additionalProperties: false, properties: { action: { type: "string", enum: ["CONFIRM", "DISPATCH", "DELIVER"] }, itemOrderIds: { type: "array", minItems: 1, maxItems: 100, uniqueItems: true, items: { type: "string" } }, shipment: { type: "object", additionalProperties: false, properties: { bookingReference: { type: "string" }, packageWeightKg: { type: "number", minimum: 0 }, lengthCm: { type: "number", minimum: 0 }, breadthCm: { type: "number", minimum: 0 }, heightCm: { type: "number", minimum: 0 }, carrier: { type: "string" }, trackingNumber: { type: "string" }, labelReference: { type: "string" }, lastTrackingDescription: { type: "string" } } } } },
            OrderNotesRequest: { type: "object", required: ["notes"], additionalProperties: false, properties: { notes: { type: "string", maxLength: 2000 } } },
            PricingPolicyUpdateRequest: { type: "object", additionalProperties: false, properties: {
                version: { type: "integer", minimum: 0 },
                discountBadgeRoundingMode: { type: "string", enum: ["FLOOR", "ROUND", "CEIL"] },
                defaultPartialPaymentPercentage: { type: "number", minimum: 10, maximum: 99 },
                partialAdvanceRoundingMode: { type: "string", enum: ["NEAREST_RUPEE", "FLOOR_RUPEE", "CEIL_RUPEE", "PAISE"] },
                taxMode: { type: "string", enum: ["INCLUSIVE"] },
                shippingChargeMode: { type: "string", enum: ["PROVIDER_RATE", "FLAT", "FREE", "FREE_ABOVE_THRESHOLD"] },
                defaultShippingCharge: { type: "number", minimum: 0, maximum: 50000 },
                freeShippingThreshold: { type: "number", minimum: 0, maximum: 1000000 },
                mixedCartShippingStrategy: { type: "string", enum: ["FREE_IF_ANY_QUALIFIES", "FREE_ONLY_IF_ALL_QUALIFY", "ALLOCATE_AND_WAIVE_QUALIFYING"] },
                codChargeMode: { type: "string", enum: ["PROVIDER_RATE", "FLAT", "FREE"] },
                defaultCodCharge: { type: "number", minimum: 0, maximum: 10000 },
                mixedCartCodStrategy: { type: "string", enum: ["FREE_IF_ANY_QUALIFIES", "FREE_ONLY_IF_ALL_QUALIFY", "ALLOCATE_AND_WAIVE_QUALIFYING"] },
                cancellationGatewayFeePercentage: { type: "number", minimum: 0, maximum: 100, description: "Gateway cancellation fee percentage; default 3." },
                cancellationGatewayFeeGstPercentage: { type: ["number", "null"], minimum: 0, maximum: 100, description: "GST percentage applied to the gateway fee. Null disables cancellation deductions." },
                cancellationFeeEligibleReasonCodes: { type: "array", maxItems: 50, uniqueItems: true, items: { type: "string", pattern: "^[A-Z0-9_]{2,48}$" }, description: "Only these Admin-approved reason codes may incur the configured fee." },
                reason: { type: "string", maxLength: 500 },
            } },
            PricingPolicyResponse: { type: "object", required: ["success", "data"], properties: {
                success: { type: "boolean" },
                data: { type: "object", additionalProperties: true },
                audits: { type: "array", items: { type: "object", additionalProperties: true } },
                audit: { type: "object", additionalProperties: true },
            } },
        },
    },
};

openapi.components.schemas.ServiceabilityResponse = {
    type: "object", required: ["success", "data"],
    properties: {
        success: { type: "boolean", enum: [true] },
        data: { type: "object", required: ["pincode", "cod", "serviceable", "indicative"], properties: {
            pincode: { type: "string" }, cod: { type: "boolean" }, serviceable: { type: "boolean" },
            indicative: { type: "boolean", enum: [true] },
        } },
    },
};

const storefrontVersion = { type: "integer", minimum: 0 };
openapi.components.schemas.StorefrontVersion = {
    type: "object", required: ["version"], properties: { version: storefrontVersion },
};
openapi.components.schemas.StorefrontContent = {
    type: "object", additionalProperties: false, properties: {
        branding: { type: "object" },
        ...Object.fromEntries(["navigation", "footerLinks", "sections", "pages"].map(field =>
            [field, { type: "array", items: { type: "object" } }])),
    },
};
openapi.components.schemas.StorefrontDraftUpdate = {
    ...openapi.components.schemas.StorefrontContent, required: ["version"], minProperties: 2,
    properties: { ...openapi.components.schemas.StorefrontContent.properties, version: storefrontVersion },
};
openapi.components.schemas.StorefrontPublication = {
    type: "object", required: ["version"], additionalProperties: false, properties: {
        version: storefrontVersion,
        publishedAt: { type: "string", format: "date-time" },
        endsAt: { type: "string", format: "date-time", nullable: true },
    },
};

module.exports = openapi;
