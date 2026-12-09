const mongoose = require('mongoose');
const Product = require('../models/Product');
const Category = require('../models/Category');
const Order = require('../models/Order');
const Coupon = require('../models/Coupon');
const Customer = require('../models/Customer');
const Banner = require('../models/Banner');
const Blog = require('../models/Blog');
const Review = require('../models/Review');
const StorefrontRevision = require('../models/StorefrontRevision');
const OfflineCase = require('../models/OfflineCase');
const ManualRefundLedger = require('../models/ManualRefundLedger');
const ShipmentOperation = require('../models/ShipmentOperation');
const { isRedisReady } = require('../config/redis');
const { bucket, reviewBucket } = require('../config/gcs');
const { getShippingQuoteStatus, getShippingOperationsStatus, getRazorpayStatus } = require('../config/runtimeConfig');
const catalogImageDelivery = require('./catalogImageDelivery');
const LOW_STOCK_THRESHOLD = 10;
const DASHBOARD_LIST_LIMIT = 10;
const DAY = 86400000;
const IST_OFFSET = 19800000;
const STATUSES = ['PENDING', 'CONFIRMED', 'SHIPPED', 'DELIVERED', 'CANCELLED', 'REFUNDED', 'HOLD', 'FAILED'];
const fulfillmentOrderStatuses = ['CONFIRMED', 'SHIPPED'];
const pending = { overallStatus: { $in: fulfillmentOrderStatuses }, items: { $elemMatch: { itemStatus: 'CONFIRMED' } } };
const held = { overallStatus: 'HOLD' };
const returns = { items: { $elemMatch: { itemStatus: 'RETURN_REQUESTED', 'return.status': 'REQUESTED' } } };
const attention = { $or: [held, pending, returns] };
const money = value => Math.round(Number(value || 0) * 100) / 100;
// Dashboard online receipts must not deduct a manual bank transfer refund as
// though Razorpay had returned it. The gateway-observed refund field is stored
// in paise; financialSummary amounts are stored in rupees.
const onlineCapturedExpr = { $ifNull: ['$financialSummary.onlineAmountCaptured', 0] };
const onlineRefundedExpr = { $divide: [{ $ifNull: ['$payment.providerRefundObservedPaise', 0] }, 100] };
const onlineRetainedExpr = { $max: [0, { $subtract: [onlineCapturedExpr, onlineRefundedExpr] }] };
const dayKey = date => new Date(date.getTime() + IST_OFFSET).toISOString().slice(0, 10);

function invalid(message) {
    const error = new Error(message);
    error.code = 'REQUEST_VALIDATION';
    error.validationIssues = [{ field: 'dashboard', message }];
    throw error;
}
function parseDashboardQuery(query = {}, now = new Date()) {
    for (const key of Object.keys(query)) {
        if (!['period', 'from', 'to', 'search', 'status', 'page', 'stock', 'attention'].includes(key) || typeof query[key] !== 'string') invalid(`Invalid dashboard parameter: ${key}`);
    }
    const period = query.period || '7d';
    if (!['today', '7d', '30d', 'custom'].includes(period)) invalid('Unsupported period');
    const today = dayKey(now);
    const parseDay = value => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) invalid('Dates must use YYYY-MM-DD');
        const date = new Date(`${value}T00:00:00.000+05:30`);
        if (!Number.isFinite(date.getTime()) || dayKey(date) !== value) invalid('Invalid calendar date');
        return date;
    };
    let start;
    let last;
    if (period === 'custom') {
        start = parseDay(query.from); last = parseDay(query.to);
        if (start > last || query.to > today || (last - start) / DAY >= 366) invalid('Choose an ordered range of up to 366 days ending no later than today');
    } else {
        if (query.from || query.to) invalid('from and to require a custom period');
        last = parseDay(today);
        start = new Date(last.getTime() - (period === 'today' ? 0 : period === '7d' ? 6 : 29) * DAY);
    }
    const status = query.status || '';
    if (status && !STATUSES.includes(status)) invalid('Invalid order status');
    const search = (query.search || '').trim();
    if (search.length > 100) invalid('Search must not exceed 100 characters');
    if (query.page && !/^[1-9]\d{0,4}$/.test(query.page)) invalid('Invalid page');
    const stock = query.stock || 'all';
    if (!['all', 'out'].includes(stock)) invalid('Invalid stock filter');
    const reason = query.attention || '';
    if (!['', 'HOLD', 'PENDING_FULFILLMENT', 'RETURN_REQUESTED'].includes(reason)) invalid('Invalid attention filter');
    return { period, from: dayKey(start), to: dayKey(last), start, end: new Date(last.getTime() + DAY), search, status, page: Number(query.page || 1), stock, reason };
}
function orderRow(order, selectedReason = '') {
    const customer = order.customerSnapshot || {};
    const pendingReturnItems = (order.items || []).filter(item => item.itemStatus === 'RETURN_REQUESTED' && item.return?.status === 'REQUESTED').length;
    const awaitingFulfillment = fulfillmentOrderStatuses.includes(order.overallStatus)
        && (order.items || []).some(item => item.itemStatus === 'CONFIRMED');
    const attentionReason = selectedReason || (order.overallStatus === 'HOLD' ? 'HOLD'
        : pendingReturnItems ? 'RETURN_REQUESTED' : awaitingFulfillment ? 'PENDING_FULFILLMENT' : '');
    return { orderId: String(order._id), orderNumber: order.orderNumber, status: order.overallStatus,
        customerName: [customer.firstName, customer.lastName].filter(Boolean).join(' '), customerPhone: customer.phoneNumber || '',
        itemCount: (order.items || []).length, totalAmount: money(order.financialSummary?.currentOrderTotal),
        paymentStatus: order.payment?.status || '', paymentType: order.payment?.paymentType || '', fulfillmentStatuses: [...new Set((order.fulfillments || []).map(f => f.status).filter(Boolean))], createdAt: order.createdAt, updatedAt: order.updatedAt,
        attentionReason, pendingReturnItems };
}
async function buildDashboard(query, now = new Date()) {
    const options = parseDashboardQuery(query, now);
    const dateFilter = { createdAt: { $gte: options.start, $lt: options.end } };
    const activeProducts = { status: 'ACTIVE', isDeleted: false };
    const expression = options.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const textFilter = fields => expression ? { $or: fields.map(field => ({ [field]: { $regex: expression, $options: 'i' } })) } : {};
    const orderSearch = textFilter(['orderNumber', 'customerSnapshot.firstName', 'customerSnapshot.lastName', 'customerSnapshot.phoneNumber']);
    if (expression) orderSearch.$or.push({ $expr: { $regexMatch: { input: { $concat: [{ $ifNull: ['$customerSnapshot.firstName', ''] }, ' ', { $ifNull: ['$customerSnapshot.lastName', ''] }] }, regex: expression, options: 'i' } } });
    const statusFilter = options.status ? { overallStatus: options.status } : {};
    const recentFilter = { $and: [dateFilter, orderSearch, statusFilter] };
    const reasonFilter = options.reason === 'HOLD' ? held : options.reason === 'PENDING_FULFILLMENT' ? pending : options.reason === 'RETURN_REQUESTED' ? returns : attention;
    const attentionFilter = { $and: [reasonFilter, orderSearch, statusFilter] };
    const skip = (options.page - 1) * DASHBOARD_LIST_LIMIT;
    const projection = 'orderNumber overallStatus customerSnapshot.firstName customerSnapshot.lastName customerSnapshot.phoneNumber items.itemStatus items.return.status financialSummary.currentOrderTotal payment.status payment.paymentType fulfillments.status createdAt updatedAt';
    const [totalProducts, inactiveProducts, activeCategories, totalCustomers, blockedCustomers, newCustomers, activeCoupons, scheduledCoupons, expiredCoupons, analyticsRows, allTimeRows, stockRows, recentOrders, attentionOrders, recentCount, attentionCount, attentionTotal, pendingCount, heldCount, returnCount, openOfflineCaseCount, manualRefundRows, completedManualRefundRows, shipmentIssueCount, activeBanners, publishedBlogs, draftBlogs, pendingReviews, hasPublishedStorefront, hasDraftStorefront] = await Promise.all([
        Product.countDocuments(activeProducts),
        Product.countDocuments({ status: { $in: ['INACTIVE', 'DRAFT'] }, isDeleted: false }),
        Category.countDocuments({ isActive: true }),
        Customer.countDocuments({ role: 'CUSTOMER' }),
        Customer.countDocuments({ role: 'CUSTOMER', accountStatus: { $in: ['BLOCKED', 'SUSPENDED'] } }),
        Customer.countDocuments({ role: 'CUSTOMER', ...dateFilter }),
        Coupon.countDocuments({ status: 'ACTIVE', startDate: { $lte: now }, $or: [{ endDate: null }, { endDate: { $gte: now } }] }),
        Coupon.countDocuments({ status: 'ACTIVE', startDate: { $gt: now } }),
        Coupon.countDocuments({ $or: [{ status: 'EXPIRED' }, { status: 'ACTIVE', endDate: { $lt: now } }] }),
        Order.aggregate([{ $match: dateFilter }, { $facet: {
            summary: [{ $group: { _id: null, totalOrders: { $sum: 1 },
                totalNetOnlineRevenue: { $sum: onlineRetainedExpr }, onlineCaptured: { $sum: onlineCapturedExpr }, onlineRefunded: { $sum: onlineRefundedExpr },
                codDue: { $sum: { $cond: [{ $in: ['$overallStatus', ['CONFIRMED', 'SHIPPED', 'DELIVERED', 'HOLD']] }, '$financialSummary.codDue', 0] } },
                codCollected: { $sum: { $ifNull: ['$payment.codCollected', 0] } },
                revenueOrders: { $sum: { $cond: [{ $gt: [onlineRetainedExpr, 0] }, 1, 0] } } } }],
            trend: [{ $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Kolkata' } }, amount: { $sum: onlineRetainedExpr }, orders: { $sum: 1 } } }, { $sort: { _id: 1 } }],
            statuses: [{ $group: { _id: '$overallStatus', count: { $sum: 1 } } }],
            topProducts: [{ $match: { overallStatus: { $in: ['CONFIRMED', 'SHIPPED', 'DELIVERED'] } } }, { $unwind: '$items' },
                { $match: { 'items.itemStatus': { $in: ['CONFIRMED', 'DISPATCHED', 'DELIVERED'] } } }, { $sort: { createdAt: -1, _id: -1 } },
                { $group: { _id: '$items.productId', title: { $first: '$items.productSnapshot.title' }, units: { $sum: '$items.quantity' }, merchandiseValue: { $sum: '$items.lineTotal' } } },
                { $sort: { units: -1, _id: 1 } }, { $limit: 5 }]
        } }]),
        Order.aggregate([{
            $group: {
                _id: null,
                totalOrders: { $sum: 1 },
                completedOrders: { $sum: { $cond: [{ $eq: ['$overallStatus', 'DELIVERED'] }, 1, 0] } },
                processingOrders: { $sum: { $cond: [{ $in: ['$overallStatus', ['PENDING', 'CONFIRMED', 'SHIPPED', 'HOLD']] }, 1, 0] } },
                totalRevenue: { $sum: onlineRetainedExpr }
            }
        }]),
        Product.aggregate([{ $match: activeProducts }, { $unwind: '$variants' }, { $match: { 'variants.isActive': true, 'variants.stock': { $lt: LOW_STOCK_THRESHOLD } } },
            { $facet: {
                total: [{ $count: 'count' }], outOfStock: [{ $match: { 'variants.stock': { $lte: 0 } } }, { $count: 'count' }],
                listing: [{ $match: { $and: [textFilter(['title', 'variants.sku', 'variants.label']), options.stock === 'out' ? { 'variants.stock': { $lte: 0 } } : {}] } },
                    { $sort: { 'variants.stock': 1, title: 1, 'variants.sku': 1, _id: 1 } }, { $skip: skip }, { $limit: DASHBOARD_LIST_LIMIT },
                    { $project: { _id: 0, productId: { $toString: '$_id' }, title: 1, variantId: { $toString: '$variants._id' }, sku: '$variants.sku', variantLabel: '$variants.label', stock: '$variants.stock', firstImage: { $arrayElemAt: ['$productImages', 0] } } }],
                filteredCount: [{ $match: { $and: [textFilter(['title', 'variants.sku', 'variants.label']), options.stock === 'out' ? { 'variants.stock': { $lte: 0 } } : {}] } }, { $count: 'count' }]
            } }]),
        Order.find(recentFilter).select(projection).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(DASHBOARD_LIST_LIMIT).lean(),
        Order.find(attentionFilter).select(projection).sort({ updatedAt: 1, _id: 1 }).skip(skip).limit(DASHBOARD_LIST_LIMIT).lean(),
        Order.countDocuments(recentFilter), Order.countDocuments(attentionFilter), Order.countDocuments(attention), Order.countDocuments(pending), Order.countDocuments(held), Order.countDocuments(returns),
        OfflineCase.countDocuments({ status: { $ne: 'CLOSED' } }),
        ManualRefundLedger.aggregate([{ $match: { status: { $in: ['APPROVED', 'BANK_TRANSFER_PENDING', 'BANK_TRANSFER_FAILED'] } } }, { $group: { _id: null, count: { $sum: 1 }, amountPaise: { $sum: '$netRefundPaise' } } }]),
        ManualRefundLedger.aggregate([{ $match: { status: 'BANK_TRANSFER_COMPLETED', transferCompletedAt: { $gte: options.start, $lt: options.end } } }, { $group: { _id: null, count: { $sum: 1 }, amountPaise: { $sum: '$netRefundPaise' } } }]),
        ShipmentOperation.countDocuments({ $or: [{ bookingState: { $in: ['FAILED', 'UNCERTAIN'] } }, { pickupStatus: { $in: ['PICKUP_EXCEPTION', 'FAILED'] } }, { trackingStatusCanonical: 'DELIVERY_EXCEPTION' }] }),
        Banner.countDocuments({ isActive: true }),
        Blog.countDocuments({ status: 'PUBLISHED' }),
        Blog.countDocuments({ status: 'DRAFT' }),
        Review.countDocuments({ status: 'PENDING', isDeleted: false }),
        StorefrontRevision.exists({ status: 'PUBLISHED' }).then(Boolean),
        StorefrontRevision.exists({ status: 'DRAFT' }).then(Boolean)
    ]);
    const analytics = analyticsRows[0] || {};
    const financial = analytics.summary?.[0] || {};
    const allTime = allTimeRows[0] || {};
    const stock = stockRows[0] || {};
    const manualRefundSummary = manualRefundRows[0] || {};
    const completedManualRefundSummary = completedManualRefundRows[0] || {};
    const trendMap = new Map((analytics.trend || []).map(row => [row._id, row]));
    const revenueTrend = [];
    for (let time = options.start.getTime(); time < options.end.getTime(); time += DAY) {
        const date = dayKey(new Date(time)); const row = trendMap.get(date);
        revenueTrend.push({ date, amount: money(row?.amount), orders: Number(row?.orders || 0) });
    }
    const rawTopProducts = analytics.topProducts || [];
    const topProductIds = rawTopProducts.map(row => row._id).filter(Boolean);
    const productDetailsMap = new Map();
    const rawLowStock = stock.listing || [];
    const { sign } = catalogImageDelivery({ optional: true });
    if (topProductIds.length) {
        const productDocs = await Product.find({ _id: { $in: topProductIds } })
            .select('title brandName categoryId variants productImages')
            .populate('categoryId', 'name')
            .lean();
        await Promise.all(productDocs.map(async doc => {
            const activeVariants = (doc.variants || []).filter(v => v.isActive !== false);
            const primaryVariant = activeVariants.find(v => v.isDefault) || activeVariants[0] || doc.variants?.[0];
            const firstImage = (doc.productImages || [])[0];
            const imageObj = firstImage?.lowObjectName || firstImage?.midObjectName || firstImage?.originalObjectName || '';
            const imageUrl = imageObj ? await sign(imageObj) : '';
            const availableStock = activeVariants.reduce((sum, v) => sum + Number(v.stock || 0), 0);
            productDetailsMap.set(String(doc._id), {
                imageUrl,
                categoryName: doc.categoryId?.name || '',
                brandName: doc.brandName || '',
                price: money(primaryVariant?.displayRate),
                mrp: money(primaryVariant?.printedMrp),
                variantCount: activeVariants.length,
                variantSummary: activeVariants.slice(0, 2).map(v => v.label).filter(Boolean).join(', '),
                availableStock
            });
        }));
    }
    const lowStockVariants = await Promise.all(rawLowStock.map(async row => {
        const { firstImage, ...rest } = row;
        const imageObj = firstImage?.lowObjectName || firstImage?.midObjectName || firstImage?.originalObjectName || '';
        const imageUrl = imageObj ? await sign(imageObj) : '';
        return { ...rest, imageUrl };
    }));
    return {
        period: { key: options.period, from: options.from, to: options.to, timezone: 'Asia/Kolkata' },
        summary: { totalProducts, inactiveProducts, activeCategories, totalCustomers, blockedCustomers, newCustomers, activeCoupons, scheduledCoupons, expiredCoupons, totalOrders: Number(financial.totalOrders || 0), totalNetOnlineRevenue: money(financial.totalNetOnlineRevenue),
            averageNetOnlineRevenuePerPaidOrder: financial.revenueOrders ? money(financial.totalNetOnlineRevenue / financial.revenueOrders) : 0,
            lowStockVariantCount: Number(stock.total?.[0]?.count || 0), outOfStockVariantCount: Number(stock.outOfStock?.[0]?.count || 0),
            attentionOrderCount: attentionTotal, pendingFulfillmentCount: pendingCount, heldOrderCount: heldCount, returnRequestCount: returnCount,
            openOfflineCaseCount, pendingManualRefundCount: Number(manualRefundSummary.count || 0), completedManualRefundCount: Number(completedManualRefundSummary.count || 0), shipmentIssueCount,
            activeBanners, publishedBlogs, draftBlogs, pendingReviews, hasPublishedStorefront, hasDraftStorefront,
            allTimeTotalOrders: Number(allTime.totalOrders || 0), allTimeCompletedOrders: Number(allTime.completedOrders || 0),
            allTimeProcessingOrders: Number(allTime.processingOrders || 0), allTimeTotalRevenue: money(allTime.totalRevenue) },
        payments: { onlineCaptured: money(financial.onlineCaptured), onlineRefunded: money(financial.onlineRefunded), codDue: money(financial.codDue), codCollected: money(financial.codCollected), pendingManualRefunds: money(Number(manualRefundSummary.amountPaise || 0) / 100), completedManualRefunds: money(Number(completedManualRefundSummary.amountPaise || 0) / 100) },
        readiness: {
            mongodb: mongoose.connection.readyState === 1,
            redis: isRedisReady(),
            gcsConfigured: Boolean(bucket),
            reviewGcsConfigured: Boolean(reviewBucket),
            razorpayConfigured: Boolean(getRazorpayStatus(process.env)?.configured),
            shippingQuoteConfigured: Boolean(getShippingQuoteStatus(process.env)?.configured),
            shippingOperationsConfigured: Boolean(getShippingOperationsStatus(process.env)?.configured),
        },
        orderStatuses: STATUSES.map(status => ({ status, count: Number((analytics.statuses || []).find(row => row._id === status)?.count || 0) })),
        topProducts: rawTopProducts.map(row => ({
            productId: row._id,
            title: row.title,
            units: row.units,
            merchandiseValue: money(row.merchandiseValue),
            ...(productDetailsMap.get(String(row._id)) || {})
        })),
        revenueTrend, recentOrders: recentOrders.map(order => orderRow(order)),
        attentionOrders: attentionOrders.map(order => orderRow(order, options.reason)), lowStockVariants,
        operations: { page: options.page, pageSize: DASHBOARD_LIST_LIMIT, recentCount, attentionCount, stockCount: Number(stock.filteredCount?.[0]?.count || 0) }, generatedAt: now.toISOString()
    };
}
module.exports = { buildDashboard, parseDashboardQuery, orderRow, LOW_STOCK_THRESHOLD, DASHBOARD_LIST_LIMIT };
