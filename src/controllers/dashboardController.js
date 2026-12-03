const { buildDashboard, LOW_STOCK_THRESHOLD, DASHBOARD_LIST_LIMIT } = require('../services/dashboardService');
async function getDashboardStats(req, res, next) {
    res.set('Cache-Control', 'no-store');
    try { return res.json({ success: true, data: await buildDashboard(req.query || {}) }); }
    catch (error) { return next(error); }
}
module.exports = { getDashboardStats, LOW_STOCK_THRESHOLD, DASHBOARD_LIST_LIMIT };
