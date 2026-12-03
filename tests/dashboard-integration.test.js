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

test('real MongoDB aggregations: boundaries, totals, filters, pagination and empty periods', {timeout: 90000}, async t => {
  const database = `kb_dashboard_verify_${crypto.randomBytes(16).toString('hex')}`;
  await mongoose.connect(process.env.MONGODB_URI || process.env.MONGO_URI, {dbName: database, autoIndex: false, serverSelectionTimeoutMS: 15000});
  assert.equal(mongoose.connection.name, database);
  t.after(async () => {
    if (mongoose.connection.name === database && /^kb_dashboard_verify_[a-f0-9]{32}$/.test(database)) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  const now = new Date('2026-11-30T10:00:00Z');
  const id = new mongoose.Types.ObjectId();
  const item = (status='CONFIRMED') => ({productId: String(id), productSnapshot: {title: 'Neem Oil'}, quantity: 2, lineTotal: 200, itemStatus: status, return: {status: status === 'RETURN_REQUESTED' ? 'REQUESTED' : 'NOT_REQUESTED'}});
  const order = (number, createdAt, status='CONFIRMED', items=[item()]) => ({orderNumber: number, createdAt: new Date(createdAt), updatedAt: new Date(createdAt), overallStatus: status, customerSnapshot: {firstName: 'Asha', lastName: 'Patel', phoneNumber: '9876543210'}, financialSummary: {currentOrderTotal: 200, onlineAmountCaptured: 120, netOnlineAmountRetained: 100, refundedTotal: 20, codDue: 80}, payment: {status: 'captured', paymentType: 'PARTIAL'}, items});
  await Promise.all([
    Product.collection.insertMany([
      {_id: id, title: 'Neem Oil', status: 'ACTIVE', isDeleted: false, variants: [{_id: new mongoose.Types.ObjectId(), label: '1L', sku: 'NO-1', isActive: true, stock: 0}, {_id: new mongoose.Types.ObjectId(), label: '2L', sku: 'NO-2', isActive: true, stock: 9}, {_id: new mongoose.Types.ObjectId(), sku: 'NO-3', isActive: true, stock: 10}, {_id: new mongoose.Types.ObjectId(), sku: 'NO-4', isActive: false, stock: 0}]},
      {title: 'Inactive', status: 'INACTIVE', isDeleted: false, variants: [{stock: 0, isActive: true}]},
    ]),
    Category.collection.insertMany([{isActive:true}, {isActive:false}]),
    Customer.collection.insertMany([{role:'CUSTOMER', accountStatus:'ACTIVE', createdAt:new Date('2026-11-29T18:30:00Z')}, {role:'ADMIN', accountStatus:'ACTIVE', createdAt:now}, {role:'CUSTOMER',accountStatus:'DELETED',createdAt:now}]),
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
  ]);
  const data = await buildDashboard({period:'today'}, now);
  assert.equal(data.summary.totalOrders, 11);
  assert.equal(data.summary.totalNetOnlineRevenue, 1100);
  assert.equal(data.payments.onlineCaptured, 1320);
  assert.equal(data.payments.onlineRefunded, 220);
  assert.equal(data.payments.codDue, 800); // cancelled excluded; delivered liability remains recorded
  assert.equal(data.summary.totalProducts, 1);
  assert.equal(data.summary.totalCustomers, 1);
  assert.equal(data.summary.newCustomers, 1);
  assert.equal(data.summary.activeCoupons, 1);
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
