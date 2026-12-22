// Monitor lifecycle, version 2: the only way a monitoring run resumes its own subscription by itself. It reads the row
// from the Exangelos local API (exact wake target), decides from that row, and resumes through the daemon's checked
// control route with the row's revision and target. The daemon re-checks both inside the subscription's lock, so a
// pause or resume by anyone after the read refuses the resume (409) instead of undoing it. On a conflict the run reads
// again and decides again; a person's or session's pause is then reported, never resumed.
// There is no fallback: with the control route unavailable (control off, no token, an older daemon, daemon down, a lost
// answer) the run holds and reports "stalled:<code>". It never calls `exangelos resume`.
//
// Credentials: the read token (`exangelos settings local-api --json`) and the control token (`... --control --json`)
// are read from the fixed local CLI at action time, kept in local variables of one step and dropped. They are never
// returned from a step, put in an error, logged or stored. Errors carry codes only.
// The T3 server caches imported helpers: a changed helper needs a new file name or a server restart.
// Run inside a step only.
import cp from "node:child_process";
import http from "node:http";
import { xng, EXANGELOS } from "./exangelos.ts";
import { resumeVerdict } from "./ml2-pure.ts";

export const CONTROL_CLI = EXANGELOS;
export const CONTROL_ORIGIN = "t3code://app";
const CLI_TIMEOUT_MS = 10_000;
const HTTP_TIMEOUT_MS = 10_000;
const MAX_RESPONSE = 1024 * 1024;
const LOOPBACK_URL = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/;
const TOKEN = /^[A-Za-z0-9_-]{32,512}$/;
const SUBSCRIPTION_ID = /^sub_[a-z0-9]{1,64}$/;
const REVISION = /^r1-[0-9a-f]{16}$/;

type Access = { port: number; read: string; control: string };
type Target = { harness: string; sessionId: string };
const plain = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

// One CLI read, parsed. Never throws and never reports what it printed.
const cliJson = (args: string[]) => new Promise<Record<string, any> | undefined>((resolve) => {
  try {
    cp.execFile(CONTROL_CLI, args, { timeout: CLI_TIMEOUT_MS, maxBuffer: 64 * 1024, windowsHide: true, shell: false } as any, (error: unknown, stdout: unknown) => {
      if (error) return resolve(undefined);
      try {
        const value = JSON.parse(String(stdout));
        resolve(plain(value) ? value : undefined);
      } catch {
        resolve(undefined);
      }
    });
  } catch {
    resolve(undefined);
  }
});

const readAccess = async (): Promise<Access | undefined> => {
  const read = await cliJson(["settings", "local-api", "--json"]);
  const control = await cliJson(["settings", "local-api", "--control", "--json"]);
  if (!read || !control || read.enabled !== true || control.enabled !== true || control.controlEnabled !== true) return undefined;
  const a = typeof read.url === "string" ? LOOPBACK_URL.exec(read.url) : null;
  const b = typeof control.url === "string" ? LOOPBACK_URL.exec(control.url) : null;
  const port = a && b && a[1] === b[1] ? Number(a[1]) : 0;
  if (!(port >= 1 && port <= 65535)) return undefined;
  if (typeof read.token !== "string" || !TOKEN.test(read.token)) return undefined;
  if (typeof control.controlToken !== "string" || !TOKEN.test(control.controlToken)) return undefined;
  return { port, read: read.token, control: control.controlToken };
};

type Answer = { status: number; body: any } | { error: "daemon_unreachable" | "outcome_unknown" | "unexpected_response" };
// One request to the loopback daemon: no redirects, no proxy, IPv4 loopback only, bounded answer.
const request = (port: number, method: "GET" | "POST", path: string, token: string, body?: string) => new Promise<Answer>((resolve) => {
  let settled = false;
  let sent = false;
  const finish = (a: Answer) => { if (!settled) { settled = true; resolve(a); } };
  let out: any;
  try {
    out = http.request({
      host: "127.0.0.1", port, family: 4, method, path, agent: false, timeout: HTTP_TIMEOUT_MS,
      headers: {
        host: `127.0.0.1:${port}`,
        authorization: `Bearer ${token}`,
        accept: "application/json",
        ...(method === "POST" ? { origin: CONTROL_ORIGIN, "content-type": "application/json", "content-length": Buffer.byteLength(body ?? "") } : {}),
      },
    });
  } catch {
    return finish({ error: "daemon_unreachable" });
  }
  out.on("socket", (socket: any) => {
    const check = () => { if (socket.remoteAddress !== "127.0.0.1") { out.destroy(); finish({ error: "daemon_unreachable" }); } };
    if (socket.connecting) socket.once("connect", check);
    else check();
  });
  out.on("timeout", () => { out.destroy(); finish({ error: sent && method === "POST" ? "outcome_unknown" : "daemon_unreachable" }); });
  out.on("error", (e: any) => {
    const refused = e?.code === "ECONNREFUSED" || e?.code === "EADDRNOTAVAIL";
    finish({ error: refused || !sent || method === "GET" ? "daemon_unreachable" : "outcome_unknown" });
  });
  out.on("response", (res: any) => {
    const chunks: Buffer[] = [];
    let size = 0;
    res.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_RESPONSE) { res.destroy(); finish({ error: "unexpected_response" }); } else chunks.push(c);
    });
    res.on("error", () => finish({ error: method === "POST" ? "outcome_unknown" : "daemon_unreachable" }));
    res.on("aborted", () => finish({ error: method === "POST" ? "outcome_unknown" : "daemon_unreachable" }));
    res.on("end", () => {
      try {
        finish({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      } catch {
        finish({ error: res.statusCode === 200 && method === "POST" ? "outcome_unknown" : "unexpected_response" });
      }
    });
  });
  out.on("finish", () => { sent = true; });
  out.end(body);
});

// The row as the local API serves it for the exact target, or an error code.
const getRow = async (access: Access, id: string, target: Target): Promise<{ row: any } | { error: string }> => {
  const answer = await request(access.port, "GET", `/v1/subscriptions?target=${encodeURIComponent(`${target.harness}:${target.sessionId}`)}`, access.read);
  if ("error" in answer) return { error: answer.error };
  if (answer.status !== 200 || !plain(answer.body) || !Array.isArray(answer.body.subscriptions)) {
    return { error: answer.status === 401 || answer.status === 403 ? "control_unavailable" : "unexpected_response" };
  }
  const row = answer.body.subscriptions.find((s: any) => s?.id === id);
  if (!row) return { error: "not_listed" };
  if (typeof row.revision !== "string" || !REVISION.test(row.revision)) return { error: "no_revision" };
  return { row };
};

const CONFLICTS = ["revision_mismatch", "target_mismatch", "not_allowed", "backlog_over_limit"];

// Resumes `id` only if the row read now is one the run may resume (ml2-pure resumeVerdict). Returns:
//   "resumed"                         the daemon applied the resume, or the row is already Active
//   held:/cancelled:/backlog:<range>  the row read says so (for example a pause that landed before the resume)
//   "stalled:<code>"                  the checked resume is unavailable or kept conflicting: hold, try again later
//   any other string                  the row is not this run's to resume (as the legacy upkeep reported it)
export const resumeChecked = (id: string, target: Target,
  guard: { until: number; expired: string; holdsLease?: () => any }) =>
  Effect.gen(function* () {
    if (!SUBSCRIPTION_ID.test(id)) return "stalled:invalid_id";
    const access = yield* Effect.promise(() => readAccess());
    if (!access) return "stalled:control_unavailable";
    let row: any = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (!row) {
        const got = yield* Effect.promise(() => getRow(access, id, target));
        if ("error" in got) return `stalled:${got.error}`;
        row = got.row;
      }
      // An Expired row is resumed only when its change log, read after the row, shows no pause as the last control and
      // describes the same state (same stateSince): a later change would also have changed the revision.
      let changes: unknown = undefined;
      if (row.state?._tag === "Expired") {
        const shown = JSON.parse(yield* xng(["show", id, "--json"]));
        if (shown?.subscription?.id !== id || shown.subscription.state?._tag !== "Expired" || shown.subscription.stateSince !== row.stateSince) {
          row = null;
          continue;
        }
        changes = shown.changes;
      }
      const verdict = resumeVerdict(row, target, changes);
      if (verdict !== "resume") return verdict;
      // The row and history reads can span a disconnect. Check caller-owned
      // state after those reads and again before every conditional write.
      if (guard.holdsLease && !(yield* guard.holdsLease())) return "lease lost";
      if (!(Date.now() < guard.until)) return guard.expired;
      const answer = yield* Effect.promise(() => request(access.port, "POST", `/v1/subscriptions/${id}/resume`, access.control,
        JSON.stringify({ expectedRevision: row.revision, expectedTarget: { harness: target.harness, sessionId: target.sessionId } })));
      if ("error" in answer) return `stalled:${answer.error}`;
      if (answer.status === 200 && plain(answer.body) && plain(answer.body.subscription)) {
        if (answer.body.subscription.state?._tag === "Active") return "resumed";
        row = typeof answer.body.subscription.revision === "string" ? answer.body.subscription : null;
        continue;
      }
      const code = plain(answer.body) ? answer.body.error : undefined;
      if (answer.status === 409 && CONFLICTS.includes(code)) {
        // Decide again from the row the daemon returned with its refusal (or a fresh read).
        const next = plain(answer.body.subscription) ? answer.body.subscription : null;
        row = next && next.id === id && typeof next.revision === "string" && REVISION.test(next.revision) ? next : null;
        continue;
      }
      if (answer.status === 405 || answer.status === 401 || answer.status === 403) return "stalled:control_unavailable";
      return `stalled:${typeof code === "string" && /^[a-z_]{1,40}$/.test(code) ? code : "unexpected_response"}`;
    }
    return "stalled:conflict";
  });
