const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createGracefulShutdown } = require("../src/services/gracefulShutdown");

test("graceful shutdown runs cleanup once for repeated signals", async () => {
    const originalExitCode = process.exitCode;
    const events = [];
    let cleanupCalls = 0;
    const logger = {
        info: (event, context) => events.push({ event, context }),
        error: (event, context) => events.push({ event, context }),
    };
    const shutdown = createGracefulShutdown({
        timeoutMs: 100,
        logger,
        cleanup: async () => {
            cleanupCalls += 1;
            await new Promise(resolve => setTimeout(resolve, 5));
        },
    });

    try {
        const first = shutdown("SIGTERM");
        const second = shutdown("SIGINT", 1);
        assert.strictEqual(first, second);
        await first;
        assert.equal(cleanupCalls, 1);
        assert.deepEqual(events.map(event => event.event), ["shutdown.started", "shutdown.completed"]);
        assert.equal(events[1].context.timedOut, false);
        assert.equal(process.exitCode, 0);
    } finally {
        if (originalExitCode === undefined) delete process.exitCode;
        else process.exitCode = originalExitCode;
    }
});

test("graceful shutdown invokes the forced-close hook at its deadline", async () => {
    const originalExitCode = process.exitCode;
    const events = [];
    let forcedCloseCalls = 0;
    const shutdown = createGracefulShutdown({
        timeoutMs: 5,
        logger: {
            info: (event, context) => events.push({ event, context }),
            error: (event, context) => events.push({ event, context }),
        },
        onTimeout: () => { forcedCloseCalls += 1; },
        cleanup: () => new Promise(resolve => setTimeout(resolve, 20)),
    });

    try {
        await shutdown("SIGTERM");
        assert.equal(forcedCloseCalls, 1);
        assert.deepEqual(events.map(event => event.event), [
            "shutdown.started", "shutdown.timeout", "shutdown.completed",
        ]);
        assert.equal(events[2].context.timedOut, true);
        assert.equal(process.exitCode, 0);
    } finally {
        if (originalExitCode === undefined) delete process.exitCode;
        else process.exitCode = originalExitCode;
    }
});
