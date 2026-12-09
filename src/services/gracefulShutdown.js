function createGracefulShutdown({ timeoutMs, logger, cleanup, onStart, onTimeout }) {
    let shutdownTask;

    return (reason, exitCode = 0) => {
        if (shutdownTask) return shutdownTask;
        process.exitCode = exitCode;
        onStart?.(reason);

        let timedOut = false;
        const timeout = setTimeout(() => {
            timedOut = true;
            logger.error("shutdown.timeout", { timeoutMs });
            onTimeout?.();
        }, timeoutMs);

        shutdownTask = Promise.resolve()
            .then(() => cleanup())
            .then(() => logger.info("shutdown.completed", { timedOut }))
            .catch(error => {
                process.exitCode = 1;
                logger.error("shutdown.failed", { errorName: error?.name });
            })
            .finally(() => clearTimeout(timeout));

        logger.info("shutdown.started", { reason });
        return shutdownTask;
    };
}

module.exports = { createGracefulShutdown };
