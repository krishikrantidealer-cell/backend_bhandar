const { STATUS_CODES } = require("node:http");
const { WebSocket, WebSocketServer } = require("ws");
const corsOptions = require("../config/corsOptions");
const { authenticate } = require("../middleware/auth");
const { getAdminRefreshRevisions } = require("./dashboardUpdates");

const PATH = "/api/auth/admin/session/ws";
const PROTOCOL = "kb-admin.v1";
const CREDENTIAL_PREFIX = "bearer.";
const MAX_CONNECTIONS = 32;
const AUTH_TIMEOUT_MS = 5000;

function rejectUpgrade(socket, status) {
    if (!socket.destroyed) {
        socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    }
}

function readAuthorization(headers) {
    const protocols = (headers["sec-websocket-protocol"] || "").split(",").map(value => value.trim());
    if (!protocols.includes(PROTOCOL)) return null;
    const credentials = protocols.filter(value => value.startsWith(CREDENTIAL_PREFIX));
    if (credentials.length > 1 || (credentials.length && headers.authorization)) return null;
    if (credentials.length) return `Bearer ${credentials[0].slice(CREDENTIAL_PREFIX.length)}`;
    return headers.authorization;
}

async function checkSession(authorization) {
    const request = { headers: { authorization } };
    await authenticate(request);
    if (request.user.role !== "admin") {
        throw Object.assign(new Error("Admin privileges required"), { status: 403 });
    }
}

function publishStatus(client, type) {
    if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ type }));
}

function monitorSession(client, authorization, intervalMs, previousRevisions) {
    let responsive = true;
    let checking = false;
    let checkTimeout;
    client.on("error", () => client.terminate());
    client.on("pong", () => { responsive = true; });
    client.on("message", () => client.close(1008, "Read-only session channel"));
    const heartbeat = setInterval(async () => {
        if (client.readyState !== WebSocket.OPEN) return;
        if (!responsive) return client.terminate();
        responsive = false;
        client.ping();
        if (checking) return;
        checking = true;
        checkTimeout = setTimeout(() => client.close(1013, "Session check unavailable"), AUTH_TIMEOUT_MS);
        try {
            await checkSession(authorization);
            const revisions = await getAdminRefreshRevisions();
            for (const [resource, revision] of Object.entries(revisions)) {
                if (!revision || revision === previousRevisions[resource]) continue;
                previousRevisions[resource] = revision;
                publishStatus(client, `${resource}.changed`);
            }
        } catch (error) {
            if (client.readyState !== WebSocket.OPEN) return;
            if (error.status === 503) client.close(1013, "Session check unavailable");
            else {
                publishStatus(client, "session.revoked");
                client.close(4401, "Session revoked");
            }
        } finally {
            clearTimeout(checkTimeout);
            checking = false;
        }
    }, intervalMs);
    heartbeat.unref();
    client.once("close", () => {
        clearInterval(heartbeat);
        clearTimeout(checkTimeout);
    });
    publishStatus(client, "session.ready");
}

function attachAdminSessionSocket(server, { intervalMs = 15000, publicPath } = {}) {
    const wss = new WebSocketServer({
        noServer: true,
        maxPayload: 1024,
        perMessageDeflate: false,
        handleProtocols: () => PROTOCOL,
    });
    let pending = 0;

    async function upgrade(request, socket, head) {
        if (publicPath && request.url === publicPath) return;
        const onError = () => socket.destroy();
        socket.on("error", onError);
        if (request.url !== PATH) return rejectUpgrade(socket, 404);
        const originAllowed = await new Promise(resolve => {
            corsOptions.origin(request.headers.origin, (error, allowed) => resolve(!error && allowed));
        });
        if (!originAllowed) return rejectUpgrade(socket, 403);
        const authorization = readAuthorization(request.headers);
        if (!authorization) return rejectUpgrade(socket, 401);
        if (pending + wss.clients.size >= MAX_CONNECTIONS) return rejectUpgrade(socket, 429);

        pending += 1;
        const timeout = setTimeout(() => rejectUpgrade(socket, 503), AUTH_TIMEOUT_MS);
        try {
            await checkSession(authorization);
            const revisions = await getAdminRefreshRevisions();
            if (socket.destroyed || socket.writableEnded) return;
            wss.handleUpgrade(request, socket, head, client => {
                socket.off("error", onError);
                monitorSession(client, authorization, intervalMs, revisions);
            });
        } catch (error) {
            const status = [403, 503].includes(error.status) ? error.status : 401;
            rejectUpgrade(socket, status);
        } finally {
            clearTimeout(timeout);
            pending -= 1;
        }
    }

    server.on("upgrade", upgrade);
    return () => {
        server.off("upgrade", upgrade);
        for (const client of wss.clients) client.terminate();
        wss.close();
    };
}

module.exports = { attachAdminSessionSocket };
