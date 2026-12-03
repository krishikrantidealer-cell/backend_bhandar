const { STATUS_CODES } = require("node:http");
const { WebSocket, WebSocketServer } = require("ws");
const corsOptions = require("../config/corsOptions");
const { publicRevisions } = require("./publicCache");
const mongoose = require("mongoose");
const StorefrontRevision = require("../models/StorefrontRevision");

const PATH = "/api/storefront/ws";

function attachPublicStorefrontSocket(server, { intervalMs = 15000 } = {}) {
    const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
    let lastRevision = null;
    let polling = false;

    function upgrade(req, socket, head) {
        if (req.url !== PATH) return;
        corsOptions.origin(req.headers.origin, (error, allowed) => {
            const status = error || !allowed ? 403 : sockets.clients.size >= 128 ? 429 : 0;
            if (status) {
                socket.on("error", () => socket.destroy());
                socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
                return;
            }
            sockets.handleUpgrade(req, socket, head, client => {
                client.alive = true;
                client.on("pong", () => { client.alive = true; });
                client.on("error", () => client.terminate());
                client.on("message", () => client.close(1008, "Read-only channel"));
                client.send(JSON.stringify({ type: "storefront.ready" }));
            });
        });
    }

    const timer = setInterval(async () => {
        for (const client of sockets.clients) {
            if (client.readyState !== WebSocket.OPEN) continue;
            if (!client.alive || client.bufferedAmount > 16384) client.terminate();
            else { client.alive = false; client.ping(); }
        }
        if (!sockets.clients.size || polling) return;
        polling = true;
        try {
            const [redis, active] = await Promise.allSettled([
                publicRevisions(),
                mongoose.connection.readyState === 1
                    ? StorefrontRevision.findCurrent().select("_id").maxTimeMS(500).lean()
                    : Promise.reject(new Error("Database unavailable")),
            ]);
            const revisions = redis.status === "fulfilled" ? redis.value : null;
            if (!revisions && active.status !== "fulfilled") { lastRevision = null; return; }
            const activeRevision = active.status === "fulfilled" ? String(active.value?._id || "") : null;
            const current = JSON.stringify([revisions, activeRevision]);
            if (current !== lastRevision) {
                lastRevision = current;
                const event = JSON.stringify({ type: "storefront.changed", revisions, activeRevision });
                for (const client of sockets.clients) {
                    if (client.readyState === WebSocket.OPEN) client.send(event);
                }
            }
        } catch { lastRevision = null; }
        finally { polling = false; }
    }, intervalMs);
    timer.unref();
    server.on("upgrade", upgrade);
    return () => {
        clearInterval(timer);
        server.off("upgrade", upgrade);
        for (const client of sockets.clients) client.terminate();
        sockets.close();
    };
}

module.exports = { PATH, attachPublicStorefrontSocket };
