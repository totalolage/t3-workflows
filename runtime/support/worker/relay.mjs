// Local, one-way capability filter for the stock T3 "environment link"
// transport. It never authenticates on behalf of a client or stores request
// bodies, headers or responses. A second launch cannot reuse the first permit.
import { createServer, request } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { verifyWorker, t3home } from "../../lib/worker-v1.ts";
import { budget } from "../../lib/model-budget-v1.ts";

const lifecycle = new Set(["initialize", "notifications/initialized"]);
const monitor = new Set(["t3_project_list","t3_thread_read","t3_thread_wait","t3_thread_interrupt"]);
const auth = new Set(["/oauth/mcp/register", "/oauth/mcp/decision", "/oauth/mcp/token", "/oauth/mcp/revoke"]);
const maxBody = 8 * 1024 * 1024;

export function authorize(packet, gate) {
  if (packet?.jsonrpc !== "2.0") throw Error("Invalid request");
  if (lifecycle.has(packet.method)) return;
  if (packet.method !== "tools/call") throw Error("Unknown request");
  const { name, arguments: args } = packet.params;
  if (monitor.has(name)) return;
  if (!["t3_thread_launch", "t3_thread_send"].includes(name)) throw Error("Unauthorized method");
  gate.consume(name, args);
}

export function relay(root, pairing = false, gate = budget(root)) {
  const { port, workerPort, environment } = verifyWorker(root, !pairing);
  const server = createServer({ maxHeaderSize: 16384, requestTimeout: 15000 }, async (req, res) => {
    const reject = () => { if (!res.headersSent) res.writeHead(403); res.end(); };
    if (req.headers.host !== "127.0.0.1:" + port || req.headers.origin || req.headers["content-encoding"] ||
        req.headers["x-forwarded-host"] || req.headers.forwarded || req.socket.remoteAddress !== "127.0.0.1") return reject();
    const descriptor = req.url === "/.well-known/t3/environment" && req.method === "GET";
    const pairingStep = pairing && auth.has(req.url) && req.method === "POST";
    const call = req.url === "/mcp" && req.method === "POST";
    if (!(descriptor || pairingStep || call)) return reject();
    try {
      const current = verifyWorker(root, !pairing);
      if (current.environment !== environment || current.port !== port || current.workerPort !== workerPort) return reject();
      const buffers = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > maxBody) return reject();
        buffers.push(chunk);
      }
      const payload = Buffer.concat(buffers);
      if (call) {
        if (!req.headers.authorization?.startsWith("Bearer ")) return reject();
        const packet = JSON.parse(payload.toString("utf8"));
        try {
          if (pairing) throw Error("Pairing only");
          authorize(packet, gate);
        } catch {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc:"2.0", id: packet?.id ?? null,
            error: { code: -32600, message: "No eligible workflow permit. Inspect the worker and previous turn." } }));
          return;
        }
      }
      const headers = { host: req.headers.host, "content-length": payload.length };
      for (const [k,v] of Object.entries(req.headers)) {
        if (["accept", "content-type", "authorization", "mcp-session-id", "mcp-protocol-version"].includes(k) ||
            k.startsWith("t3-")) headers[k] = v;
      }
      const remote = request({ host: "127.0.0.1", port: workerPort, path: req.url, method: req.method,
        headers, timeout: 85000 }, reply => {
          res.writeHead(reply.statusCode, reply.headers);
          reply.on("error", () => res.destroy());
          reply.pipe(res);
        });
      remote.on("timeout", () => remote.destroy());
      remote.on("error", () => { if (res.headersSent) res.destroy(); else res.writeHead(502).end(); });
      res.on("close", () => remote.destroy());
      remote.end(payload);
    } catch { reject(); }
  });
  return server.listen(port, "127.0.0.1");
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const pairing = process.argv[2] === "--pair";
  const server = relay(t3home(), pairing);
  server.on("listening", () => console.log(pairing ? "ready to pair" : "ready for guarded workflow steps"));
  if (pairing) setTimeout(() => server.close(), 60000).unref();
}
