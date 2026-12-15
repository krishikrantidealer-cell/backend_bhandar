const test = require('node:test');
const assert = require('node:assert/strict');
const { parseDashboardQuery, orderRow } = require('../src/services/dashboardService');
const { getDashboardStats } = require('../src/controllers/dashboardController');
const routes = require('../src/routes/dashboard');
const now = new Date('2026-11-29T19:00:00Z');
test('date ranges use IST midnight, include today and support leap days', () => {
  const today = parseDashboardQuery({period: 'today'}, now);
  assert.equal(today.from, '2026-11-30');
  assert.equal(today.start.toISOString(), '2026-11-29T18:30:00.000Z');
  assert.equal(today.end.toISOString(), '2026-11-30T18:30:00.000Z');
  assert.equal(parseDashboardQuery({}, now).from, '2026-11-24');
  assert.equal(parseDashboardQuery({period: '30d'}, now).from, '2026-11-01');
  assert.equal(parseDashboardQuery({period: 'custom', from: '2024-02-29', to: '2024-02-29'}, now).from, '2024-02-29');
});
test('invalid dates, ranges and injection-shaped inputs are rejected before querying', async () => {
  for (const query of [
    {period: 'year'}, {period: 'custom', from: '2025-02-29', to: '2025-03-01'},
    {period: 'custom', from: '2026-11-30', to: '2026-11-29'},
    {period: 'custom', from: '2020-01-01', to: '2026-11-29'},
    {period: 'custom', from: '2026-12-01', to: '2026-12-02'},
    {from: '2026-01-01'}, {search: {$ne: ''}}, {page: '-1'}, {page: '1.5'},
    {page: '100000'}, {status: 'madeup'}, {status: 'CONFIRMED'}, {stock: 'negative'}, {attention: 'RETURN_REQUESTED'}, {search: 'a'.repeat(101)}, {unknown: 'x'}
  ]) assert.throws(() => parseDashboardQuery(query, now), e => e.code === 'REQUEST_VALIDATION');
  assert.equal(parseDashboardQuery({status: 'PROCESSING'}, now).status, 'PROCESSING');
  let error;
  await getDashboardStats({query: {page: '0'}}, {set() {}, json() { assert.fail('must not succeed'); }}, e => {error = e;});
  assert.equal(error.code, 'REQUEST_VALIDATION');
});
test('order rows expose the canonical order status and exclude removed return workflows', () => {
  const row = orderRow({_id: '1', orderNumber: 'KB-1', overallStatus: 'CONFIRMED', trackingState: {canonicalStatus: 'SHIPPED'}, customerSnapshot: {firstName: 'Asha', lastName: 'Patel', phoneNumber: '123', email: 'private'}, financialSummary: {currentOrderTotal: 100}, payment: {status: 'captured', paymentType: 'PARTIAL', providerPaymentId: 'secret'}, items: [{itemStatus: 'CONFIRMED'}]});
  assert.equal(row.customerName, 'Asha Patel'); assert.equal(row.paymentType, 'PARTIAL');
  assert.equal(row.status, 'SHIPPED'); assert.equal(row.attentionReason, 'PENDING_FULFILLMENT');
  assert.equal(row.pendingReturnItems, undefined);
  assert.equal(row.providerPaymentId, undefined); assert.equal(row.email, undefined);
  assert.equal(orderRow({_id: '2', overallStatus: 'DELIVERED', items: [{itemStatus: 'DELIVERED'}]}).attentionReason, '');
});
test('dashboard remains admin-only', () => {
  const route = routes.stack.find(layer => layer.route?.path === '/stats');
  assert.deepEqual(route.route.stack.map(layer => layer.name), ['authMiddleware', 'adminMiddleware', 'getDashboardStats']);
});
