// Explain a refusal from workerReady. This is a read-only diagnosis: it never
// grants a permit, and "ready" is only ever workerReady's own answer.
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { workerHome, workerReady } from "./worker-v1.ts";

type Permits = Readonly<Parameters<typeof workerReady>[1]>;
type Where = { thread?: string; run?: string; step?: string; turn?: string };
export type WorkerActivity = { kind: "ready" } | ({ kind: "wait" | "stop"; reason: string } & Where);
type Identity = { run: string; step: string; root: string };

const identifier = /^(?:[A-Za-z0-9:_.-]|%[0-9A-Fa-f]{2}){1,1024}$/;
const stepName = /^[A-Za-z0-9](?:[A-Za-z0-9:_.\/-]|%[0-9A-Fa-f]{2}){0,299}$/;
const workerThread = /^mcp:launch:[0-9a-f]{64}$/;
const subagentThread = "thread:delegated-task:command%3Amcp%3A";
const valid = (pattern: RegExp, value: unknown): value is string => typeof value === "string" && pattern.test(value);

function report(kind: "wait" | "stop", reason: string, thread?: unknown, turn?: unknown, owner?: Identity): WorkerActivity {
  return { kind, reason,
    ...(valid(identifier, thread) && { thread }), ...(valid(identifier, turn) && { turn }),
    // Run and step come from free-form metadata. Return them only once verified.
    ...(owner && { run: owner.run }), ...(owner && valid(stepName, owner.step) && { step: owner.step }) };
}

// SQLITE_BUSY and SQLITE_LOCKED, including their extended codes.
const contended = (error: any) => error?.code === "ERR_SQLITE_ERROR" && [5, 6].includes(error.errcode & 0xff);

function snapshot<T>(home: string, inspect: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(home, "userdata", "statev2.sqlite"), { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=2500; BEGIN");
    return inspect(db);
  } finally { db.close(); }
}
const environment = (home: string) => readFileSync(join(home, "userdata", "environment-id"), "utf8").trim();

function classify(root: string, permits: Permits, db: DatabaseSync, primary: DatabaseSync): WorkerActivity | undefined {
  const origin = environment(root), peer = environment(workerHome(root));
  const recovery = db.prepare(`SELECT thread_id FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL AND archived_at IS NULL AND json_extract(payload_json,'$.limitRecovery.autoResume') = 1 LIMIT 1`).get();
  if (recovery) return report("stop", "Automatic limit recovery is enabled on a worker thread.", recovery.thread_id);
  if (db.prepare("SELECT 1 FROM scheduled_tasks WHERE enabled=1 LIMIT 1").get())
    return report("stop", "A scheduled task is enabled on the worker.");

  const threads = db.prepare(`SELECT payload_json FROM orchestration_v2_projection_threads
    WHERE thread_id=? AND deleted_at IS NULL AND archived_at IS NULL`);
  const journal = primary.prepare(`SELECT thread_id, environment_id FROM workflow_steps
    WHERE run_id=? AND name=? AND kind='agent' AND thread_id IS NOT NULL`);
  const spent = permits.filter(p => p.spent && p.run);

  // Follow a subagent to the worker thread that started it. Every hop must
  // carry the same workflow identity. A thread name alone proves nothing.
  function owner(start: string): Identity | undefined {
    const seen = new Set<string>();
    let id = start, first: any;
    for (;;) {
      const found = threads.all(id);
      if (seen.has(id) || found.length !== 1) return;
      seen.add(id);
      const t = JSON.parse(String(found[0].payload_json)), flow = t?.workflowRun, lineage = t?.lineage;
      if (t?.runtimeMode !== "auto" || flow?.environmentId !== origin || !valid(identifier, flow.runId) ||
          typeof flow.step !== "string" || !flow.step) return;
      first ??= { run: flow.runId, step: flow.step, root: lineage?.rootThreadId };
      if (flow.runId !== first.run || flow.step !== first.step) return;
      if (lineage?.relationshipToParent === "subagent") {
        if (!id.startsWith(subagentThread) || lineage.rootThreadId !== first.root ||
            !valid(identifier, lineage.parentThreadId)) return;
        id = lineage.parentThreadId;
        continue;
      }
      if (!workerThread.test(id) || lineage?.parentThreadId != null || (id !== start && id !== first.root)) return;
      // Once journaled, the journal decides. Before that, only a spent permit
      // can link the new thread to its workflow step.
      const steps = journal.all(first.run, first.step);
      const linked = steps.length
        ? steps.every(s => s.thread_id === id && s.environment_id === peer)
        : spent.some(p => p.run === first.run && p.provider === t.modelSelection?.instanceId &&
            (p.thread ? p.thread === id : p.step === first.step));
      return linked ? { ...first, root: id } : undefined;
    }
  }

  // The same unfinished effects as workerReady, keeping the thread when its
  // run is not projected and marking title generation, which has no run.
  const unfinished = db.prepare(`WITH busy(turn,thread,title) AS (
      SELECT run_id,thread_id,0 FROM orchestration_v2_projection_runs
        WHERE completed_at IS NULL OR status NOT IN ('completed','failed','cancelled','interrupted','rolled_back')
      UNION SELECT run_id,thread_id,0 FROM orchestration_v2_projection_run_attempts
        WHERE status NOT IN ('completed','failed','cancelled','interrupted','rolled_back')
      UNION SELECT CASE WHEN effect_type='provider-turn.start' THEN json_extract(payload_json,'$.runId') END,thread_id,
          effect_type='thread-title.generate'
        FROM orchestration_v2_effect_outbox WHERE effect_type IN ('provider-turn.start','thread-title.generate')
        AND status NOT IN ('succeeded','failed','cancelled'))
    SELECT b.turn, b.thread, b.title, r.run_id AS known, m.type AS input, m.payload_json AS message, t.payload_json AS metadata
    FROM busy b LEFT JOIN orchestration_v2_projection_runs r ON r.run_id=b.turn AND r.thread_id=b.thread
    LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id=b.thread
      AND t.archived_at IS NULL AND t.deleted_at IS NULL
    LEFT JOIN orchestration_v2_projection_turn_items m ON m.run_id=r.run_id AND m.type='user_message'
    ORDER BY b.thread, b.turn`).all();

  const available = new Set(spent);
  let wait: WorkerActivity | undefined;
  for (const { turn, thread, title, known, input, message, metadata } of unfinished) {
    const t = JSON.parse(String(metadata)), text = JSON.parse(String(message))?.text;
    if (!title && (!known || (input && typeof text !== "string")))
      return report("stop", "Unfinished worker activity has missing or malformed records.", thread, turn);
    if (input && t?.runtimeMode === "auto" && t.workflowRun?.environmentId === origin) {
      const hash = createHash("sha256").update(text).digest("hex");
      const match = [...available].find(p => p.digest === hash && p.run === t.workflowRun.runId &&
        p.provider === t.modelSelection?.instanceId && (p.thread ? p.thread === thread : p.step === t.workflowRun.step));
      if (match) { available.delete(match); continue; }
    }
    const from = valid(identifier, thread) ? owner(thread) : undefined;
    if (!from) return report("stop", "Unfinished worker activity is not linked to a verified workflow step.", thread, turn);
    if (title) wait ??= report("wait", "A verified workflow thread is generating its title.", thread, turn, from);
    else if (from.root !== thread) wait ??= report("wait", "A subagent of a verified workflow step is still running.", thread, turn, from);
    // Provider notifications start a turn without user input. The same gap
    // exists briefly before the first message of a new turn is projected.
    else if (!input) wait ??= report("wait", "A verified workflow thread is running a turn without user input.", thread, turn, from);
    else return report("stop", "A workflow thread is running a message without a matching spent permit.", thread, turn, from);
  }
  return wait;
}

// Call this under the ledger lock, or permits can be older than the worker's
// state. SQLite contention is thrown unchanged so the caller can retry it.
export function workerActivity(root: string, permits: Permits): WorkerActivity {
  // Work can finish between the refusal and its diagnosis. Look again, but
  // never turn an unexplained refusal into an endless wait.
  for (let i = 0; i < 3; i++) {
    try {
      workerReady(root, [...permits]);
      return { kind: "ready" };
    } catch (error) { if (contended(error)) throw error; }
    try {
      const activity = snapshot(workerHome(root), db => snapshot(root, primary => classify(root, permits, db, primary)));
      if (activity) return activity;
    } catch (error) {
      if (contended(error)) throw error;
      return report("stop", "Worker activity could not be read safely.");
    }
  }
  return report("stop", "The worker refused admission for an unexplained reason.");
}
