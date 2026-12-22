// Read-only correlation of a stock T3 launch with its exact workflow
// admission. A title, latest owner message, or reset timestamp alone cannot
// identify a turn or authorize another launch.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { rows, workerHome } from "./worker-v1.ts";

export const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const sql = (s: string) => "'" + s.replaceAll("'", "''") + "'";
export function admissionRun(root: string, step: string, token: string) {
  const match = rows(root, "SELECT run_id FROM workflow_steps WHERE name=" + sql("budget/admit/" + step) +
    " AND status='completed' AND instr(result_json," + sql(token) + ")>0 LIMIT 2");
  if (match.length !== 1 || !match[0].run_id) throw Error("No unique workflow admission");
  return match[0].run_id as string;
}
export function priorTurn(root: string, thread: string) {
  const [row] = rows(workerHome(root), "SELECT json_extract(t.payload_json,'$.modelSelection.instanceId') AS provider," +
    " json_extract(t.payload_json,'$.workflowRun.runId') AS run, json_extract(t.payload_json,'$.workflowRun.environmentId') AS origin," +
    " r.run_id AS turn, r.status FROM orchestration_v2_projection_threads t" +
    " JOIN orchestration_v2_projection_runs r ON r.thread_id=t.thread_id" +
    " WHERE t.thread_id=" + sql(thread) + " AND t.deleted_at IS NULL AND t.archived_at IS NULL" +
    " AND json_extract(t.payload_json,'$.runtimeMode')='auto' AND COALESCE(json_extract(t.payload_json,'$.limitRecovery.autoResume'),0)=0" +
    " ORDER BY r.ordinal DESC LIMIT 1");
  if (!row?.provider || !row.run || !row.turn || !["completed","failed"].includes(row.status) ||
      row.origin !== readFileSync(join(root, "userdata/environment-id"), "utf8").trim())
    throw Error("Not an idle local workflow thread");
  return row;
}
export function checkLaunch(root: string, permit: any, name: string, args: any) {
  const run = admissionRun(root, permit.step, permit.token);
  const request = "workflow:" + digest(run + "/" + permit.step + "/0");
  if (args.clientRequestId !== request || typeof args.message !== "string" || digest(args.message) !== permit.digest)
    throw Error("Unexpected request, correction or repeated attempt");
  if (permit.thread) {
    const previous = priorTurn(root, permit.thread);
    if (previous.run !== run || previous.provider !== permit.provider || previous.turn !== permit.prior ||
        !rows(root, "SELECT 1 FROM workflow_steps WHERE run_id=" + sql(run) + " AND kind='agent'" +
          " AND thread_id=" + sql(permit.thread) + " AND environment_id=" + sql(permit.peer) +
          " AND turn_id=" + sql(previous.turn) + " AND status IN ('completed','failed') LIMIT 1").length)
      throw Error("Worker does not belong to this workflow");
    if (name !== "t3_thread_send" || args.threadId !== permit.thread || args.mode !== "queue")
      throw Error("Unexpected continuation");
  } else {
    const origin = readFileSync(join(root, "userdata", "environment-id"), "utf8").trim();
    if (name !== "t3_thread_launch" || args.workflowRun?.runId !== run || args.workflowRun.step !== permit.step ||
        args.workflowRun.environmentId !== origin || args.modelSelection?.instanceId !== permit.model.instanceId ||
        args.modelSelection?.model !== permit.model.model || args.runtimeMode !== "auto" || !args.projectId)
      throw Error("Unexpected workflow launch");
    const [project] = rows(workerHome(root), "SELECT workspace_root FROM projection_projects WHERE project_id=" +
      sql(args.projectId) + " AND deleted_at IS NULL AND archived_at IS NULL");
    if (project?.workspace_root !== permit.project) throw Error("Unexpected workflow project");
  }
  return run;
}

export function quotaFailure(root: string, active: any) {
  if (active?.spent !== true || !active.run) return;
  const [step] = rows(root, "SELECT thread_id,turn_id,environment_id FROM workflow_steps WHERE run_id=" +
    sql(active.run) + " AND kind='agent' AND status='failed' AND name=" + sql(active.step));
  if (!step?.thread_id || !step.turn_id || step.environment_id !== active.peer) return;
  const [row] = rows(workerHome(root), "SELECT r.run_id, r.status, r.completed_at, " +
    "json_extract(e.payload_json,'$.failure.resetAt') AS reset_at, json_extract(m.payload_json,'$.text') AS message " +
    "FROM orchestration_v2_projection_runs r JOIN orchestration_v2_projection_turn_items e ON e.run_id=r.run_id " +
    "JOIN orchestration_v2_projection_turn_items m ON m.run_id=r.run_id " +
    "JOIN orchestration_v2_projection_threads t ON t.thread_id=r.thread_id " +
    "WHERE r.thread_id=" + sql(step.thread_id) + " AND r.run_id=" + sql(step.turn_id) +
    " AND r.status='failed' AND r.completed_at IS NOT NULL AND m.type='user_message' AND e.type='error'" +
    " AND json_extract(e.payload_json,'$.failure.class')='usage_limit'" +
    " AND (json_extract(t.payload_json,'$.limitRecovery.autoResume') IS NULL OR json_extract(t.payload_json,'$.limitRecovery.autoResume')=0)" +
    " AND t.deleted_at IS NULL AND t.archived_at IS NULL AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs x" +
    " WHERE x.thread_id=t.thread_id AND x.ordinal>r.ordinal) LIMIT 1");
  if (!row?.message || digest(row.message) !== active.digest || !Number.isFinite(Date.parse(row.completed_at))) return;
  return { failedAt: Date.parse(row.completed_at) / 1000, thread: step.thread_id as string, turn: step.turn_id as string, reset: row.reset_at as string | null };
}
