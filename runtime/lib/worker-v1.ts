// The stock T3 peer runs in a separate data directory on the same host.
// Treat the peer and its single loopback route as part of model admission.
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { createConnection } from "node:net";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, isAbsolute } from "node:path";
import { homedir } from "node:os";

export const t3home = () => process.env.T3CODE_HOME || join(homedir(), ".t3");
export const workerHome = (root: string) => join(root, "workflow-worker");
export const address = (port: number) => "http://127.0.0.1:" + port;
const read = (file: string) => readFileSync(file, "utf8").trim();
const data = (root: string, name: string) => read(join(root, "userdata", name));
const json = (root: string, name: string) => JSON.parse(data(root, name));
const validPort = (port: number) => Number.isInteger(port) && port > 1023 && port < 65536;
const sqlLiteral = (s: string) => "'" + s.replaceAll("'", "''") + "'";
export function rows(root: string, sql: string): any[] {
  return JSON.parse(execFileSync("/usr/bin/sqlite3", ["-readonly", "-json", "-cmd", ".timeout 2500",
    join(root, "userdata", "statev2.sqlite"), sql], { encoding: "utf8", timeout: 5000 }).trim() || "[]");
}

function binding(root: string, linked: boolean) {
  const local = workerHome(root);
  const { port, workerPort, environment } = JSON.parse(read(join(root, "workflow-safety", "worker.json")));
  const config = json(local, "settings.json");
  if (!validPort(port) || !validPort(workerPort) || port === workerPort ||
    typeof environment !== "string" || !/^[0-9a-f-]{36}$/i.test(environment) ||
    data(local, "environment-id") !== environment || data(root, "environment-id") === environment)
    throw Error("Workflow worker identity, routing or recovery settings are unsafe.");
  assertProfile(config);
  if (linked) {
    const [link] = rows(root, "SELECT urls_json,access,fenced,expires_at FROM peer_environment_links WHERE environment_id=" +
      sqlLiteral(environment));
    if (!link || link.fenced !== 1 || link.access !== "auto" ||
      !(Date.parse(link.expires_at) > Date.now()) ||
      JSON.stringify(JSON.parse(link.urls_json)) !== JSON.stringify([address(port)]))
      throw Error("The T3 worker must use a single, current, guarded local link.");
  }
  return { environment, port, workerPort };
}

// This local worker must belong to this user. After a reboot the PID in the
// runtime file can refer to an unrelated process owned by a different user.
export function workerProcessExists(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH" || code === "EPERM") return false;
    throw error;
  }
}
function running(local: string, workerPort: number) {
  const runtime = json(local, "server-runtime.json");
  if (runtime.serverVersion !== "0.1.16" || !Number.isSafeInteger(runtime.pid) || runtime.pid < 2)
    throw Error("Workflow worker must be running the tested T3 version.");
  if (runtime.origin !== address(workerPort) || runtime.host !== "127.0.0.1" || runtime.port !== workerPort)
    throw Error("Workflow worker identity, routing or recovery settings are unsafe.");
  if (!workerProcessExists(runtime.pid)) throw Object.assign(Error("Worker process is absent"), { code: "ESRCH" });
}
export function verifyWorker(root: string, linked = true) {
  const route = binding(root, linked);
  running(workerHome(root), route.workerPort);
  return route;
}

// No credentials, MCP request or provider traffic. The loopback relay starts
// after the stock server publishes its runtime file.
export function listening(port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const finish = (ready: boolean) => { socket.destroy(); resolve(ready); };
    socket.once("connect", () => finish(true));
    socket.once("error", (e: NodeJS.ErrnoException) => {
      if (e.code === "ECONNREFUSED" || e.code === "ETIMEDOUT") finish(false);
      else { socket.destroy(); reject(e); }
    });
    socket.setTimeout(1500, () => finish(false));
  });
}

export async function workerStarting(root: string, ready = listening) {
  const local = workerHome(root);
  const route = binding(root, true);
  try { running(local, route.workerPort); }
  catch (error) {
    const e = error as NodeJS.ErrnoException;
    if (e.code === "ESRCH" || (e.code === "ENOENT" && e.path === join(local, "userdata", "server-runtime.json"))) return true;
    throw error;
  }
  return !(await ready(route.port));
}

// Project ids are local to the orchestrating T3 environment. A linked launch
// resolves an existing project on the worker. Pairing never grants project creation.
export function projectPath(root: string, project: string) {
  if (typeof project !== "string" || !project.trim() || project.includes("\0")) throw Error("Missing workflow project.");
  if (isAbsolute(project)) return project;
  const [row] = rows(root,
    "SELECT workspace_root FROM projection_projects WHERE deleted_at IS NULL AND archived_at IS NULL AND project_id=" +
    sqlLiteral(project));
  if (!row?.workspace_root || !isAbsolute(row.workspace_root)) throw Error("Workflow project is not registered.");
  return row.workspace_root as string;
}

export function assertProfile(config: any) {
  if (config.autoResumeLimitedThreads !== false || (config.workflowsEnabled ?? false) !== false ||
      (config.snoozeLimitedThreads ?? false) !== false || config.fallbackModelSelection != null ||
      config.idleCompaction !== "off" || (config.compactIdleThreads ?? false) !== false ||
      Object.values(config.providerInstances ?? {}).some((p: any) => !["off", "default", undefined].includes(p.config?.idleCompaction)))
    throw Error("Unsafe worker settings. No automatic changes were made.");
}
export function registeredProject(root: string, project: string) {
  const path = projectPath(root, project);
  const projects = rows(workerHome(root), "SELECT project_id FROM projection_projects WHERE deleted_at IS NULL AND archived_at IS NULL AND workspace_root=" + sqlLiteral(path));
  if (projects.length !== 1) throw Error("Register one matching project on the worker before dispatch.");
  return path;
}

type ActiveTurn = {
  run?: string; step: string; thread?: string; spent: boolean; provider: string; digest: string;
};

// A peer is shared, but every unfinished provider effect must belong to one
// spent permit. Read one snapshot, including the handoff before the primary
// journal has learned the new worker thread ID. Never return private messages.
export function workerReady(root: string, permits: ActiveTurn[]) {
  const local = workerHome(root);
  const db = new DatabaseSync(join(local,"userdata/statev2.sqlite"), {readOnly: true});
  const refuse = () => { throw Error("Worker has unconfirmed work or automatic recovery. Inspect it before changing admission."); };
  try {
    db.exec("PRAGMA busy_timeout=2500; BEGIN");
    if (db.prepare(`SELECT 1 FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL AND archived_at IS NULL AND json_extract(payload_json,'$.limitRecovery.autoResume') = 1
        UNION ALL SELECT 1 FROM scheduled_tasks WHERE enabled=1 LIMIT 1`).get()) refuse();
    const unfinished = db.prepare(`WITH busy(turn,thread) AS (
        SELECT run_id,thread_id FROM orchestration_v2_projection_runs
          WHERE completed_at IS NULL OR status NOT IN ('completed','failed','cancelled','interrupted','rolled_back')
        UNION SELECT run_id,thread_id FROM orchestration_v2_projection_run_attempts
          WHERE status NOT IN ('completed','failed','cancelled','interrupted','rolled_back')
        UNION SELECT CASE WHEN effect_type='provider-turn.start' THEN json_extract(payload_json,'$.runId') END,thread_id
          FROM orchestration_v2_effect_outbox WHERE effect_type IN ('provider-turn.start','thread-title.generate')
          AND status NOT IN ('succeeded','failed','cancelled'))
      SELECT b.thread, m.payload_json AS message, t.payload_json AS metadata
      FROM busy b LEFT JOIN orchestration_v2_projection_runs r ON r.run_id=b.turn AND r.thread_id=b.thread
      LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id=r.thread_id
        AND t.archived_at IS NULL AND t.deleted_at IS NULL
      LEFT JOIN orchestration_v2_projection_turn_items m ON m.run_id=r.run_id AND m.type='user_message'`).all();
    const available = new Set(permits.filter(p => p.spent && p.run));
    const origin = data(root,"environment-id");
    for (const row of unfinished) {
      const t = JSON.parse(String(row.metadata)), text = JSON.parse(String(row.message))?.text;
      if (typeof text !== "string" || t?.workflowRun?.environmentId !== origin || t.runtimeMode !== "auto") refuse();
      const hash = createHash("sha256").update(text).digest("hex");
      const match = [...available].find(p => p.digest === hash && p.run === t.workflowRun.runId &&
        p.provider === t.modelSelection?.instanceId && (p.thread ? p.thread === row.thread : p.step === t.workflowRun.step));
      if (!match) return refuse();
      available.delete(match);
    }
    return unfinished.length;
  } finally { db.close(); }
}

export function workerIdle(root: string) {
  workerReady(root, []);
}
