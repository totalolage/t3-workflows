// Read-only inventory of long-running workflow operations for operation-watch. It opens the T3 state database with
// `/usr/bin/sqlite3 -readonly` and reads validate-at-sha's job files; it never writes, signals or starts anything.
// Only counters and timestamps leave this module: no payloads, messages, logs or commands.
import { bootId } from "./boot-v1.ts";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Operation = {
  workflow: string;
  run: string;
  step: string;
  attempt: number;
  thread: string | null;
  turn: string | null;
  startedAt: string;
  kind: "agent" | "command" | "validation";
  lastActivityAt: string | null;
  items: number;
  failed: number;
  running: number;
  quietMinutes: number | null;
};

const SELF = ["operation-watch", "operation-check"];
// Long shell steps, as name prefixes per workflow.
const COMMANDS: Record<string, string[]> = {
  "pr-drive": ["post-push-", "restack-push-", "ci-push-", "merge-do-"],
  "conversation-watch": ["classify-"],
  "dotfiles-repair": ["reconcile"],
};
// The supervisor samples every 5 min past its threshold; an older sample says nothing about now.
const FRESH_MS = 11 * 60_000;

const home = () => process.env.T3CODE_HOME || join(homedir(), ".t3");

const lit = (s: string) => `'${s.replaceAll("'", "''")}'`;
const commandFilter = Object.entries(COMMANDS)
  .map(([wf, prefixes]) => `(r.workflow = ${lit(wf)} AND (${prefixes.map(p => `substr(s.name, 1, ${p.length}) = ${lit(p)}`).join(" OR ")}))`)
  .join(" OR ");

// T3 can continue a cancelled turn without updating the step's original turn ID.
// Anchor the range at that turn, excluding earlier work on a reused thread.
// Until the projection catches up, fall back to the exact original ID.
const SQL = `
SELECT r.workflow AS workflow, r.run_id AS run, s.name AS step, s.kind AS kind, s.attempts AS attempt,
       s.thread_id AS thread, s.turn_id AS turn, s.environment_id AS environment, s.started_at AS startedAt,
       COUNT(t.turn_item_id) AS items, COALESCE(SUM(t.status = 'failed'), 0) AS failed,
       COALESCE(SUM(t.status IN ('pending', 'running', 'waiting')), 0) AS running, MAX(t.updated_at) AS lastActivityAt
FROM workflow_steps s
JOIN workflow_runs r ON r.run_id = s.run_id
LEFT JOIN orchestration_v2_projection_runs anchor
  ON s.kind = 'agent' AND anchor.thread_id = s.thread_id AND anchor.run_id = s.turn_id
LEFT JOIN orchestration_v2_projection_runs turn
  ON turn.thread_id = anchor.thread_id AND turn.ordinal >= anchor.ordinal
LEFT JOIN orchestration_v2_projection_turn_items t
  ON s.kind = 'agent' AND t.thread_id = s.thread_id AND t.run_id = COALESCE(turn.run_id, s.turn_id)
WHERE s.status = 'running' AND s.ended_at IS NULL
  AND r.status IN ('running', 'waiting') AND r.ended_at IS NULL
  AND r.workflow NOT IN (${SELF.map(lit).join(", ")})
  AND (s.kind = 'agent' OR (s.kind = 'step' AND (${commandFilter})))
GROUP BY s.run_id, s.name
ORDER BY s.started_at, r.run_id, s.name;`;
const VALIDATIONS = `
SELECT run_id AS run FROM workflow_runs
WHERE workflow = 'validate-at-sha' AND status IN ('running', 'waiting') AND ended_at IS NULL
ORDER BY started_at, run_id;`;

// sqlite3 -json prints nothing for an empty result.
function query(db: string, sql: string): Promise<any[]> {
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/sqlite3", ["-readonly", "-json", "-cmd", ".timeout 5000", db, sql],
      { maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) return reject(new Error(`sqlite3 failed: ${String(stderr || err.message).trim().slice(0, 300)}`));
        const text = stdout.trim();
        try { resolve(text ? JSON.parse(text) : []); } catch (e) { reject(e); }
      });
  });
}

const readJson = (path: string): any => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; } };
const readPid = (path: string) => { try { return Number(readFileSync(path, "utf8").trim()); } catch { return NaN; } };
const alive = (pid: number) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; }
};
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const time = (v: unknown) => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? v : null);

// A validation counts only once its supervisor has passed preflight under the lock and published the check's
// process group, has not written exit.json, and is still alive. A run waiting for the pool or the lock has none.
function validation(root: string, run: string, now: number): Operation | null {
  const dir = join(root, run);
  if (!bootId() || readJson(join(dir, "job.json"))?.boot !== bootId()) return null;
  const pre = readJson(join(dir, "preflight.json"));
  const startedAt = time(pre?.startedAt);
  if (!startedAt || !Array.isArray(pre?.reasons) || pre.reasons.length > 0) return null;
  if (!Number.isFinite(readPid(join(dir, "pgid")))) return null;
  if (readJson(join(dir, "exit.json")) !== null) return null;
  if (!alive(readPid(join(dir, "pid")))) return null;
  const p = readJson(join(dir, "progress.json"));
  const sampledAt = time(p?.sampledAt);
  const fresh = sampledAt !== null && Date.parse(sampledAt) >= Date.parse(startedAt) && now - Date.parse(sampledAt) <= FRESH_MS;
  return {
    workflow: "validate-at-sha", run, step: "validation", attempt: 1, thread: null, turn: null, startedAt,
    kind: "validation",
    lastActivityAt: fresh ? time(p.lastActivityAt) : null,
    items: fresh ? num(p.samples) ?? 0 : 0,
    failed: 0,
    running: fresh ? num(p.processes) ?? 0 : 0,
    quietMinutes: fresh ? num(p.quietMinutes) : null,
  };
}

// The primary holds the workflow step. Its linked worker holds the exact
// agent turn. Never take activity from a similarly named local thread or from
// another turn on that worker. Missing peer telemetry stays unknown.
async function linkedActivity(base: string, steps: any[]) {
  const local = (path: string) => {
    try { return readFileSync(path, "utf8").trim(); } catch { return ""; }
  };
  const origin = local(join(base, "userdata", "environment-id"));
  const peer = readJson(join(base, "workflow-safety", "worker.json"))?.environment;
  const worker = join(base, "workflow-worker", "userdata");
  for (const step of steps) {
    if (step.kind !== "agent" || !step.environment || step.environment === origin) continue;
    Object.assign(step, { items: 0, failed: 0, running: 0, lastActivityAt: null });
    if (!step.thread || !step.turn || !origin || peer !== step.environment ||
        peer !== local(join(worker, "environment-id"))) continue;
    const [stats] = await query(join(worker, "statev2.sqlite"), `SELECT COUNT(*) AS items,
      COALESCE(SUM(i.status='failed'),0) AS failed, COALESCE(SUM(i.status IN ('pending','running','waiting')),0) AS running,
      MAX(i.updated_at) AS lastActivityAt FROM orchestration_v2_projection_turn_items i
      JOIN orchestration_v2_projection_threads t ON i.thread_id=t.thread_id
      WHERE i.thread_id=${lit(step.thread)} AND i.run_id=${lit(step.turn)}
      AND json_extract(t.payload_json,'$.workflowRun.runId')=${lit(step.run)}
      AND json_extract(t.payload_json,'$.workflowRun.environmentId')=${lit(origin)}`).catch(() => []);
    if (stats) Object.assign(step, stats);
  }
}

export async function activeOperations(): Promise<Operation[]> {
  const base = home();
  const db = join(base, "userdata", "statev2.sqlite");
  const [steps, validations] = await Promise.all([query(db, SQL), query(db, VALIDATIONS)]);
  await linkedActivity(base, steps);
  const ops: Operation[] = steps.map((r: any) => {
    const agent = r.kind === "agent";
    return {
      workflow: String(r.workflow), run: String(r.run), step: String(r.step), attempt: Number(r.attempt),
      thread: r.thread ?? null, turn: r.turn ?? null, startedAt: String(r.startedAt),
      kind: agent ? "agent" : "command",
      lastActivityAt: agent ? r.lastActivityAt ?? null : null,
      items: agent ? Number(r.items) : 0,
      failed: agent ? Number(r.failed) : 0,
      running: agent ? Number(r.running) : 0,
      quietMinutes: null,
    };
  });
  const now = Date.now();
  const root = join(base, "validate-at-sha");
  for (const { run } of validations) {
    const v = validation(root, String(run), now);
    if (v) ops.push(v);
  }
  return ops;
}
