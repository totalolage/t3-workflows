import { createStatus } from "./lib/status1.ts";
import { safeRuntime } from "./lib/runtime-v1.ts";
// Trusted local bridge from the T3 desktop panel to the Exangelos daemon's subscription controls
// (pause, resume, cancel). Packaged T3 strips Origin from renderer requests,
// so the panel posts here and this workflow, running in the T3 server on the same Mac, sends the control.
//
// Webhook "apply" body (JSON, at most 4 KiB, exactly these keys):
//   { requestId: UUID, id: "sub_…", action: "pause" | "resume" | "cancel",
//     expectedTarget: { harness: "t3" | "t3-workflow", sessionId }, expectedRevision: "r1-<16 hex>",
//     issuedAt: epoch milliseconds }
// The run key is requestId, so a repeated delivery starts no second run.
// Result: { requestId, ok: true } or { requestId, ok: false, error: <code> }. The request is journaled, but
// the control token, the daemon address and the daemon's row stay out of the run.
//
// The port and control token come from the fixed local CLI at action time. The payload supplies no URL,
// command, header or token. The request goes only to http://127.0.0.1:<port>, is never redirected and is
// sent at most once: a lost response is reported as outcome_unknown, and the panel re-reads the list.
import cp from "node:child_process";
import { EXANGELOS } from "./lib/exangelos.ts";
import { createHash } from "node:crypto";
import http from "node:http";

const { workflow, step, stop, WebhookRequest } = safeRuntime(T3);

export const CLI = EXANGELOS;
export const CLI_ARGS = ["settings", "local-api", "--control", "--json"];
export const ORIGIN = "t3code://app";
export const MAX_BODY = 4096;
export const MAX_AGE_MS = 60_000;
export const MAX_SKEW_MS = 5_000;
const CLI_TIMEOUT_MS = 10_000;
const HTTP_TIMEOUT_MS = 10_000;
const MAX_RESPONSE = 64 * 1024;

const KEYS = ["action", "expectedRevision", "expectedTarget", "id", "issuedAt", "requestId"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUBSCRIPTION_ID = /^sub_[a-z0-9]{1,64}$/; // domain Ids.SubscriptionId
const REVISION = /^r1-[0-9a-f]{16}$/; // domain Subscription.revision
const T3_SESSION = /^[A-Za-z0-9._:@][A-Za-z0-9._:@-]{0,199}$/; // domain Session.HarnessSessionId
const WORKFLOW_SESSION = /^[A-Za-z0-9._:@][A-Za-z0-9._:@-]{0,199}\/[A-Za-z0-9._-]{1,200}\/[A-Za-z0-9._:@-]{1,200}$/; // Session.WorkflowRun
const LOOPBACK_URL = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/;
const CONTROL_TOKEN = /^[A-Za-z0-9_-]{32,512}$/; // base64url, as adapters/local-api Token.generate

// Daemon error codes passed through, each only with the status the contract gives it.
const DAEMON_ERRORS = {
  invalid_request: 400,
  unauthorized: 401,
  origin_required: 403,
  origin_not_allowed: 403,
  host_not_allowed: 403,
  not_found: 404,
  method_not_allowed: 405,
  target_mismatch: 409,
  revision_mismatch: 409,
  not_allowed: 409,
  backlog_over_limit: 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
};
// Bridge codes: invalid_request (payload), stale_request, future_request, control_unavailable (CLI, control
// off or no control token), daemon_unreachable (nothing was sent), outcome_unknown (sent, answer lost),
// unexpected_response (an answer outside the contract).

export const Result = Schema.Struct({
  requestId: Schema.String,
  ok: Schema.Boolean,
  error: Schema.optional(Schema.String),
});

const isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value)
  && Object.getPrototypeOf(value) === Object.prototype;
const sameKeys = (value, keys) => {
  const own = Object.keys(value).sort();
  return own.length === keys.length && own.every((key, index) => key === keys[index]);
};

/** The request, or { requestId?, invalid: true }. Pure, so it runs in the body. */
export function parseRequest(request) {
  if (String(request?.method ?? "").toUpperCase() !== "POST" || typeof request.body !== "string" || Buffer.byteLength(request.body) > MAX_BODY) {
    return { invalid: true };
  }
  let value;
  try {
    value = JSON.parse(request.body);
  } catch {
    return { invalid: true };
  }
  if (!isPlainObject(value)) return { invalid: true };
  const requestId = typeof value.requestId === "string" && UUID.test(value.requestId) ? value.requestId.toLowerCase() : undefined;
  if (requestId === undefined) return { invalid: true };
  const invalid = { requestId, invalid: true };
  if (!sameKeys(value, KEYS)) return invalid;
  const { id, action, expectedTarget: target, expectedRevision, issuedAt } = value;
  if (typeof id !== "string" || !SUBSCRIPTION_ID.test(id)) return invalid;
  if (action !== "pause" && action !== "resume" && action !== "cancel") return invalid;
  if (typeof expectedRevision !== "string" || !REVISION.test(expectedRevision)) return invalid;
  if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0) return invalid;
  if (!isPlainObject(target) || !sameKeys(target, ["harness", "sessionId"]) || typeof target.sessionId !== "string") return invalid;
  if (target.harness === "t3" ? !T3_SESSION.test(target.sessionId)
    : target.harness === "t3-workflow" ? !WORKFLOW_SESSION.test(target.sessionId) : true) return invalid;
  return {
    requestId,
    id,
    action,
    expectedTarget: { harness: target.harness, sessionId: target.sessionId },
    expectedRevision,
    issuedAt,
  };
}

/** Webhook run key: the requestId, or a digest of the body for a request that is refused anyway. */
export function keyOf(request) {
  try {
    const value = JSON.parse(request.body);
    if (isPlainObject(value) && typeof value.requestId === "string" && UUID.test(value.requestId)) {
      return value.requestId.toLowerCase();
    }
  } catch {}
  return `invalid/${createHash("sha256").update(String(request?.body ?? "")).digest("hex")}`;
}

export function freshness(issuedAt, now) {
  if (issuedAt > now + MAX_SKEW_MS) return "future_request";
  if (now - issuedAt > MAX_AGE_MS) return "stale_request";
  return undefined;
}

/** { port, token } from the fixed CLI, or undefined. Never throws, never logs. */
export function readControlAccess() {
  return new Promise((resolve) => {
    let child;
    try {
      child = cp.execFile(CLI, CLI_ARGS, {
        timeout: CLI_TIMEOUT_MS,
        maxBuffer: MAX_RESPONSE,
        windowsHide: true,
        shell: false,
      }, (error, stdout) => {
        if (error) return resolve(undefined);
        let value;
        try {
          value = JSON.parse(String(stdout));
        } catch {
          return resolve(undefined);
        }
        if (!isPlainObject(value) || value.enabled !== true || value.controlEnabled !== true) return resolve(undefined);
        const match = typeof value.url === "string" ? LOOPBACK_URL.exec(value.url) : null;
        const port = match ? Number(match[1]) : 0;
        if (!(port >= 1 && port <= 65535)) return resolve(undefined);
        const token = value.controlToken;
        if (typeof token !== "string" || !CONTROL_TOKEN.test(token)) return resolve(undefined);
        resolve({ port, token });
      });
    } catch {
      return resolve(undefined);
    }
    child?.stdin?.end();
  });
}

/** One POST to the loopback daemon. Resolves to a result error code, or undefined on success. */
export function postControl({ port, token }, request) {
  const body = JSON.stringify({ expectedRevision: request.expectedRevision, expectedTarget: request.expectedTarget });
  return new Promise((resolve) => {
    let settled = false;
    let sent = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
    let outgoing;
    try {
      outgoing = http.request({
        host: "127.0.0.1",
        port,
        family: 4,
        method: "POST",
        path: `/v1/subscriptions/${request.id}/${request.action}`,
        agent: false,
        timeout: HTTP_TIMEOUT_MS,
        headers: {
          host: `127.0.0.1:${port}`,
          authorization: `Bearer ${token}`,
          origin: ORIGIN,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          accept: "application/json",
        },
      });
    } catch {
      return finish("daemon_unreachable");
    }
    outgoing.on("socket", (socket) => {
      const check = () => {
        if (socket.remoteAddress !== "127.0.0.1") {
          outgoing.destroy();
          finish("daemon_unreachable");
        }
      };
      if (socket.connecting) socket.once("connect", check);
      else check();
    });
    outgoing.on("timeout", () => {
      outgoing.destroy();
      finish(sent ? "outcome_unknown" : "daemon_unreachable");
    });
    outgoing.on("error", (error) => {
      const refused = error?.code === "ECONNREFUSED" || error?.code === "EADDRNOTAVAIL";
      finish(refused || !sent ? "daemon_unreachable" : "outcome_unknown");
    });
    outgoing.on("response", (response) => {
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_RESPONSE) {
          response.destroy();
          finish("unexpected_response");
        } else chunks.push(chunk);
      });
      response.on("error", () => finish("outcome_unknown"));
      response.on("aborted", () => finish("outcome_unknown"));
      response.on("end", () => {
        let value;
        try {
          value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return finish(response.statusCode === 200 ? "outcome_unknown" : "unexpected_response");
        }
        if (response.statusCode === 200) {
          return finish(isPlainObject(value) && typeof value.applied === "boolean" && isPlainObject(value.subscription)
            ? undefined
            : "outcome_unknown");
        }
        const code = isPlainObject(value) ? value.error : undefined;
        finish(typeof code === "string" && Object.hasOwn(DAEMON_ERRORS, code) && DAEMON_ERRORS[code] === response.statusCode
          ? code
          : "unexpected_response");
      });
    });
    outgoing.on("finish", () => {
      sent = true;
    });
    outgoing.end(body);
  });
}

/** The action-time half: freshness, credential, one POST. Never throws. */
export async function apply(request, now = () => Date.now()) {
  const done = (error) => error === undefined
    ? { requestId: request.requestId, ok: true }
    : { requestId: request.requestId, ok: false, error };
  try {
    const early = freshness(request.issuedAt, now());
    if (early) return done(early);
    const access = await readControlAccess();
    if (!access) return done("control_unavailable");
    const late = freshness(request.issuedAt, now());
    if (late) return done(late);
    return done(await postControl(access, request));
  } catch {
    return done("unexpected_response");
  }
}

export const subscriptionControl = workflow(
  "subscription-control",
  {
    version: 10,
    payload: WebhookRequest,
    returns: Result,
    triggers: [T3.webhook("apply", { key: keyOf })],
  },
  Effect.fn(function* (request) {
    const parsed = parseRequest(request);
    if (parsed.invalid) {
      if (parsed.requestId === undefined) return yield* stop("Invalid request");
      return { requestId: parsed.requestId, ok: false, error: "invalid_request" };
    }
    // One step, no retry. If the server dies mid-step the step runs again on resume, and the freshness
    // check refuses it once the request is over a minute old; a repeat inside the minute carries the same
    // expectedRevision, which the daemon answers with applied: false or revision_mismatch.
    const result = yield* step("apply", { returns: Result }, Effect.promise(() => apply(parsed)));
    // Keep the command first. Its short freshness window and idempotency key belong to the daemon.
    const status = createStatus("Subscription control");
    const action = parsed.action === "pause" ? "Pause" : parsed.action === "cancel" ? "Cancel" : "Resume";
    const text = result.ok ? action + " request confirmed"
      : result.error === "stale_request" ? "Request expired"
      : result.error === "revision_mismatch" ? "Subscription changed before the request"
      : "Could not confirm the change";
    yield* status(result.ok ? "done" : "blocked", text);
    return result;
  }),
);
