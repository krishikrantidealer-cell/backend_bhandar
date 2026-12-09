const { getRedisClient } = require("../config/redis");

async function revokeCustomerFamily(redisClient, familyId, customerId) {
    // Delete the refresh family first so concurrent refresh requests cannot mint a token.
    await redisClient.del(`refresh_family:${familyId}`);
    const tokens = await redisClient.sMembers(`family_sessions:${familyId}`);
    if (tokens?.length) {
        await redisClient.del(tokens.map((token) => `session:${token}`));
        if (customerId) await redisClient.sRem(`user_sessions:${customerId}`, tokens);
    }
    await redisClient.del(`family_sessions:${familyId}`);
    if (customerId) await redisClient.sRem(`customer_refresh_families:${customerId}`, familyId);
}

async function revokeAllCustomerSessions(customerId) {
    return revokeAllCustomerSessionsBatch([customerId]);
}

async function revokeAllCustomerSessionsBatch(customerIds, suppliedRedisClient) {
    const ids = [...new Set(customerIds.map(String).filter(Boolean))];
    if (!ids.length) return;
    const redisClient = suppliedRedisClient || await getRedisClient();

    // Pipeline membership reads for all customers in one network round trip.
    const membershipRead = redisClient.multi();
    for (const id of ids) {
        membershipRead.sMembers(`customer_refresh_families:${id}`);
        membershipRead.sMembers(`user_sessions:${id}`);
    }
    const membershipResults = await membershipRead.execAsPipeline();
    const familyIdsByCustomer = new Map();
    const tokenIds = new Set();
    ids.forEach((id, index) => {
        familyIdsByCustomer.set(id, membershipResults[index * 2] || []);
        for (const token of membershipResults[index * 2 + 1] || []) tokenIds.add(token);
    });

    const familyEntries = [...familyIdsByCustomer.entries()].flatMap(([id, families]) =>
        (families || []).map((familyId) => ({ id, familyId })),
    );
    if (familyEntries.length) {
        const familyRead = redisClient.multi();
        for (const { familyId } of familyEntries) familyRead.sMembers(`family_sessions:${familyId}`);
        const familyResults = await familyRead.execAsPipeline();
        for (const tokens of familyResults) for (const token of tokens || []) tokenIds.add(token);
    }

    const keysToDelete = [
        ...[...tokenIds].map((token) => `session:${token}`),
        ...familyEntries.flatMap(({ familyId }) => [
            `refresh_family:${familyId}`,
            `family_sessions:${familyId}`,
        ]),
        ...ids.flatMap((id) => [
            `user_sessions:${id}`,
            `customer_refresh_families:${id}`,
        ]),
    ];
    if (keysToDelete.length) {
        await redisClient.multi().del(keysToDelete).execAsPipeline();
    }
}

module.exports = { revokeCustomerFamily, revokeAllCustomerSessions, revokeAllCustomerSessionsBatch };
