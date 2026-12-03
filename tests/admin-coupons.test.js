const test = require("node:test");
const assert = require("node:assert/strict");
const Coupon = require("../src/models/Coupon");
const { getAdminCoupons } = require("../src/controllers/couponController");

test("getAdminCoupons returns status counts in summary and computes effectiveStatus", async () => {
    const origCount = Coupon.countDocuments;
    const origAgg = Coupon.aggregate;
    const origFind = Coupon.find;

    let countCalls = 0;
    Coupon.countDocuments = async () => {
        countCalls += 1;
        return [3, 2, 1, 1, 2][countCalls - 1] ?? 0;
    };
    Coupon.aggregate = async () => [{ _id: null, totalRedemptions: 42 }];
    Coupon.find = () => ({
        select() { return this; },
        sort() { return this; },
        skip() { return this; },
        limit() { return this; },
        async lean() {
            const future = new Date(Date.now() + 86400000);
            const past = new Date(Date.now() - 86400000);
            return [
                { _id: "c1", code: "UPCOMING", status: "ACTIVE", startDate: future, endDate: null, timesUsed: 0 },
                { _id: "c2", code: "OLD", status: "ACTIVE", startDate: past, endDate: past, timesUsed: 5 },
            ];
        }
    });

    try {
        const res = {
            body: null,
            json(payload) { this.body = payload; return this; }
        };
        await getAdminCoupons({ query: { page: 1, limit: 20 } }, res, (err) => { throw err; });
        assert.equal(res.body.success, true);
        assert.deepEqual(res.body.summary, {
            totalCoupons: 6,
            activeCount: 2,
            scheduledCount: 1,
            inactiveCount: 1,
            expiredCount: 2,
            totalRedemptions: 42,
        });
        assert.equal(res.body.data[0].effectiveStatus, "SCHEDULED");
        assert.equal(res.body.data[1].effectiveStatus, "EXPIRED");
    } finally {
        Coupon.countDocuments = origCount;
        Coupon.aggregate = origAgg;
        Coupon.find = origFind;
    }
});
