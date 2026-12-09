require('dotenv').config({quiet: true});
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const { buildDashboard } = require('../src/services/dashboardService');
const { getDashboardStats } = require('../src/controllers/dashboardController');
const Product = require('../src/models/Product');
const Order = require('../src/models/Order');
const Customer = require('../src/models/Customer');
const Category = require('../src/models/Category');
const Coupon = require('../src/models/Coupon');
const OfflineCase = require('../src/models/OfflineCase');
const ManualRefundLedger = require('../src/models/ManualRefundLedger');
const ShipmentOperation = require('../src/models/ShipmentOperation');
const Banner = require('../src/models/Banner');
const Blog = require('../src/models/Blog');
const Review = require('../src/models/Review');
const StorefrontRevision = require('../src/models/StorefrontRevision');

test('real MongoDB aggregations: boundaries, totals, filters, pagination and empty periods', {timeout: 90000}, async t => {
  const { database, connectTestDatabase, releaseTestDatabase } = require("./test-database");
  await connectTestDatabase();
  assert.equal(mongoose.connection.name, database);
  t.after(async () => {
    await releaseTestDatabase();
  });
  const now = new Date('2026-11-30T10:00:00Z');
  const id = new mongoose.Types.ObjectId();
  const item = (status='CONFIRMED') => ({productId: String(id), productSnapshot: {title: 'Neem Oil'}, quantity: 2, lineTotal: 200, itemStatus: status, return: {status: status === 'RETURN_REQUESTED' ? 'REQUESTED' : 'NOT_REQUESTED'}});
  const order = (number, createdAt, status='CONFIRMED', items=[item()]) => ({orderNumber: number, createdAt: new Date(createdAt), updatedAt: new Date(createdAt), overallStatus: status, customerSnapshot: {firstName: 'Asha', lastName: 'Patel', phoneNumber: '9876543210'}, financialSummary: {currentOrderTotal: 200, onlineAmountCaptured: 120, netOnlineAmountRetained: 100, refundedTotal: 20, codDue: 80}, payment: {status: 'captured', paymentType: 'PARTIAL', providerRefundObservedPaise: 2000}, items});
  await Promise.all([
    Product.collection.insertMany([
      {_id: id, title: 'Neem Oil', status: 'ACTIVE', isDeleted: false, variants: [{_id: new mongoose.Types.ObjectId(), label: '1L', sku: 'NO-1', isActive: true, stock: 0}, {_id: new mongoose.Types.ObjectId(), label: '2L', sku: 'NO-2', isActive: true, stock: 9}, {_id: new mongoose.Types.ObjectId(), sku: 'NO-3', isActive: true, stock: 10}, {_id: new mongoose.Types.ObjectId(), sku: 'NO-4', isActive: false, stock: 0}]},
      {title: 'Inactive', status: 'INACTIVE', isDeleted: false, variants: [{stock: 0, isActive: true}]},
    ]),
    Category.collection.insertMany([{isActive:true}, {isActive:false}]),
    Customer.collection.insertMany([{role:'CUSTOMER', accountStatus:'ACTIVE', createdAt:new Date('2026-11-29T18:30:00Z')}, {role:'ADMIN', accountStatus:'ACTIVE', createdAt:now}]),
    Coupon.collection.insertMany([{status:'ACTIVE',startDate:new Date('2026-11-01'),endDate:null}, {status:'ACTIVE',startDate:new Date('2026-12-01')}, {status:'ACTIVE',startDate:new Date('2026-01-01'),endDate:new Date('2026-11-01')}]),
    Order.collection.insertMany([
      order('before', '2026-11-29T18:29:59Z'), order('boundary', '2026-11-29T18:30:00Z'),
      order('held-old', '2026-10-01', 'HOLD'), order('returned', '2026-11-30T01:00:00Z', 'DELIVERED', [item('RETURN_REQUESTED')]),
      order('partially-shipped', '2026-10-02', 'SHIPPED', [item('DISPATCHED'), item('CONFIRMED')]),
      order('fully-shipped', '2026-10-03', 'SHIPPED', [item('DISPATCHED')]),
      order('cancelled', '2026-11-30T02:00:00Z', 'CANCELLED', [item('CANCELLED')]),
      ...Array.from({length: 8}, (_, i) => order(`page-${i}`, '2026-11-30T03:00:00Z')),
      order('after', '2026-11-30T18:30:00Z'),
    ]),
    OfflineCase.collection.insertMany([{status: 'SUPPORT_CONTACTED'}, {status: 'CLOSED'}]),
    ManualRefundLedger.collection.insertMany([
      {status: 'APPROVED', netRefundPaise: 12000},
      {status: 'BANK_TRANSFER_FAILED', netRefundPaise: 3000},
      {status: 'BANK_TRANSFER_COMPLETED', netRefundPaise: 9000, transferCompletedAt: new Date('2026-11-30T05:00:00Z')},
      {status: 'BANK_TRANSFER_COMPLETED', netRefundPaise: 5000, transferCompletedAt: new Date('2026-11-29T10:00:00Z')},
    ]),
    ShipmentOperation.collection.insertMany([
      {bookingState: 'UNCERTAIN', pickupStatus: 'NOT_REQUESTED'},
      {bookingState: 'BOOKED', pickupStatus: 'PICKUP_EXCEPTION'},
      {bookingState: 'BOOKED', pickupStatus: 'PICKED_UP', trackingStatusCanonical: 'DELIVERY_EXCEPTION'},
    ]),
    Banner.collection.insertMany([{isActive: true}, {isActive: false}]),
    Blog.collection.insertMany([{status: 'PUBLISHED'}, {status: 'DRAFT'}]),
    Review.collection.insertMany([{status: 'PENDING', isDeleted: false}, {status: 'APPROVED', isDeleted: false}, {status: 'PENDING', isDeleted: true}]),
    StorefrontRevision.collection.insertMany([{status: 'PUBLISHED'}, {status: 'DRAFT'}]),
  ]);
  const data = await buildDashboard({period:'today'}, now);
  assert.equal(data.summary.totalOrders, 11);
  assert.equal(data.summary.totalNetOnlineRevenue, 1100);
  assert.equal(data.payments.onlineCaptured, 1320);
  assert.equal(data.payments.onlineRefunded, 220); // provider-observed gateway refunds, not manual bank payouts
  assert.equal(data.payments.codDue, 800); // cancelled excluded; delivered liability remains recorded
  assert.equal(data.summary.totalProducts, 1);
  assert.equal(data.summary.inactiveProducts, 1);
  assert.equal(data.summary.totalCustomers, 1);
  assert.equal(data.summary.blockedCustomers, 0);
  assert.equal(data.summary.newCustomers, 1);
  assert.equal(data.summary.activeCoupons, 1);
  assert.equal(data.summary.scheduledCoupons, 1);
  assert.equal(data.summary.expiredCoupons, 1);
  assert.equal(data.summary.openOfflineCaseCount, 1);
  assert.equal(data.summary.pendingManualRefundCount, 2);
  assert.equal(data.summary.completedManualRefundCount, 1);
  assert.equal(data.payments.pendingManualRefunds, 150);
  assert.equal(data.payments.completedManualRefunds, 90); // only completed transfers inside the selected period
  assert.equal(data.summary.shipmentIssueCount, 3);
  assert.equal(data.summary.activeBanners, 1);
  assert.equal(data.summary.publishedBlogs, 1);
  assert.equal(data.summary.draftBlogs, 1);
  assert.equal(data.summary.pendingReviews, 1);
  assert.equal(data.summary.hasPublishedStorefront, true);
  assert.equal(data.summary.hasDraftStorefront, true);
  assert.equal(data.payments.codCollected, 0);
  assert.equal(data.readiness.mongodb, true);
  assert.equal(typeof data.readiness.razorpayConfigured, 'boolean');
  assert.equal(data.summary.lowStockVariantCount, 2);
  assert.equal(data.summary.outOfStockVariantCount, 1);
  assert.equal(data.summary.attentionOrderCount, 14); // All dates, including a partially shipped order.
  assert.equal(data.summary.pendingFulfillmentCount, 12);
  assert.equal(data.summary.heldOrderCount, 1);
  assert.equal(data.summary.returnRequestCount, 1);
  assert.equal(data.revenueTrend[0].orders, 11);
  assert.equal(data.topProducts[0].units, 18); // excludes returned/cancelled units
  assert.equal(data.topProducts[0].merchandiseValue, 1800);
  assert.equal(data.orderStatuses.reduce((sum,s)=>sum+s.count,0),11);
  assert.equal(data.operations.pageSize, 10);
  assert.equal(data.recentOrders.length, data.operations.pageSize);
  const second = await buildDashboard({period:'today',page:'2'}, now);
  assert.equal(second.recentOrders.length,1);
  assert.equal(new Set([...data.recentOrders,...second.recentOrders].map(o=>o.orderId)).size,11);
  const filtered = await buildDashboard({period:'today',search:'boundary',status:'CONFIRMED'},now);
  assert.equal(filtered.operations.recentCount,1);
  assert.equal(filtered.recentOrders[0].orderNumber,'boundary');
  assert.equal((await buildDashboard({period:'today',search:'Asha Patel'},now)).operations.recentCount,11);
  assert.equal(filtered.summary.totalOrders,11); // search does not change metrics
  assert.equal((await buildDashboard({period:'today',search:'.*'},now)).operations.recentCount,0);
  assert.equal((await buildDashboard({period:'today',stock:'out'},now)).operations.stockCount,1);
  assert.equal((await buildDashboard({period:'today',attention:'HOLD'},now)).attentionOrders[0].orderNumber,'held-old');
  const fulfillment = await buildDashboard({period:'today',attention:'PENDING_FULFILLMENT',search:'shipped'},now);
  assert.equal(fulfillment.operations.attentionCount,1);
  assert.equal(fulfillment.attentionOrders[0].orderNumber,'partially-shipped');
  assert.equal(fulfillment.attentionOrders[0].attentionReason,'PENDING_FULFILLMENT');
  const empty = await buildDashboard({period:'custom',from:'2020-01-01',to:'2020-01-02'},now);
  assert.equal(empty.summary.totalOrders,0); assert.equal(empty.summary.totalNetOnlineRevenue,0);
  assert.deepEqual(empty.revenueTrend.map(p=>p.orders),[0,0]); assert.equal(empty.topProducts.length,0);
  const original = Product.countDocuments;
  const failure = new Error('test database failure');
  Product.countDocuments = async () => {throw failure;};
  let forwarded;
  try { await getDashboardStats({query:{}},{set(){},json(){assert.fail('must not succeed');}},e=>{forwarded=e;}); }
  finally {Product.countDocuments=original;}
  assert.equal(forwarded,failure);
});
