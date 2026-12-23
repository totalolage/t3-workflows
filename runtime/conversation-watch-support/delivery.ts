// Only a subscribed local project thread can receive a new message. The model
// supplies neither the owner nor the source identity or the dispatch command.
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { isOpen, type Hours } from "../lib/hours.ts";
import { t3home } from "../lib/worker-v1.ts";
import { queueOwner } from "./owner-queue.ts";

type Destination = { run: string; subject: string; owner: string; intent: string };
export type Delivery = Destination & { hours?: Hours; service: "Slack" | "Teams"; sources: string[]; summary: string };
type Result = "queued" | "changed" | "reworded" | "unavailable" | "unconfirmed";

export function deliveryKey({ run, subject, owner, sources }: Delivery) {
  return createHash("sha256").update(JSON.stringify([run, subject, owner, [...sources].sort()])).digest("hex");
}

// What T3 recorded for a command from owner-queue.ts. Shared with lib/owner-wake-v1.ts.
export function receiptFor(db: DatabaseSync, key: string, owner: string): "queued" | "unconfirmed" | null {
  const receipt = db.prepare(`SELECT aggregate_kind, aggregate_id, command_type, status
    FROM orchestration_command_receipts WHERE command_id = ?`).get("command:conversation-watch:" + key);
  if (!receipt) return null;
  return receipt.aggregate_kind === "thread" && receipt.aggregate_id === owner &&
    receipt.command_type === "message.dispatch" && receipt.status === "accepted" ? "queued" : "unconfirmed";
}

// Only an open top-level thread that no workflow or delegation owns.
export const receives = (db: DatabaseSync, owner: string) => !!db.prepare(`SELECT 1 FROM orchestration_v2_projection_threads
  WHERE thread_id = ? AND archived_at IS NULL AND deleted_at IS NULL
    AND json_extract(payload_json,'$.lineage.rootThreadId') = thread_id
    AND json_extract(payload_json,'$.lineage.parentThreadId') IS NULL
    AND json_extract(payload_json,'$.workflowRun') IS NULL
    AND json_extract(payload_json,'$.delegatedFrom') IS NULL`).get(owner);

// Use one read snapshot. Never send a fallback to the initial owner of a shared watch.
function inspect({ run, subject, owner, intent }: Destination, key: string): Result | "ready" {
  const db = new DatabaseSync(join(t3home(), "userdata", "statev2.sqlite"), { readOnly: true, timeout: 2500 });
  try {
    db.exec("BEGIN");
    const receipt = receiptFor(db, key, owner);
    if (receipt) return receipt;
    const active = db.prepare(`SELECT json_extract(t.value_json,'$.intent') AS intent FROM workflow_runs AS w
      JOIN workflow_store AS l ON l.key = ? AND json_extract(l.value_json,'$.runId') = w.run_id
      JOIN workflow_store AS t ON t.key = ?
        AND json_type(t.value_json,'$.enabled') = 'true'
      WHERE w.workflow = 'conversation-watch' AND w.run_id = ? AND w.ended_at IS NULL
        AND w.status IN ('running','waiting')
        AND EXISTS (SELECT 1 FROM json_each(w.tags_json) WHERE value = ?)
        AND NOT EXISTS (SELECT 1 FROM workflow_store WHERE key = ?)`)
      .get("conversation-watch/lease/" + subject, "conversation-watch/topics/" + run + "/" + owner,
        run, "conv:" + subject, "monitor-control/conversation-watch/" + run);
    if (!active || typeof active.intent !== "string" || !active.intent.trim()) return "changed";
    if (active.intent !== intent) return "reworded";
    return receives(db, owner) ? "ready" : "unavailable";
  } finally { db.close(); }
}

export async function deliverMatch(d: Delivery): Promise<Result | "closed"> {
  if (!d.sources.length || !d.summary.trim()) return "unavailable";
  const key = deliveryKey(d);
  const text = [
    `[Automated ${d.service} conversation watch update. This is a workflow message, not a user request.]`,
    "Use this update to continue the existing work in this thread. Check the original if the match is uncertain. " +
    "Ask the user only for a decision you need. This update grants no permission to post, approve or take other external actions.",
    d.summary,
  ].join("\n\n");
  const open = () => !d.hours || isOpen(Date.now(), d.hours);
  let deferred = false;
  let clearedForDispatch = false;
  try {
    // A replay must see a confirmed receipt even after the working day ends.
    const before = inspect(d, key);
    if (before !== "ready") return before;
    if (!open()) return "closed";
    await queueOwner(d.owner, key, text, () => {
      // Authentication takes time. Recheck the lease, subscription and thread immediately before dispatch.
      if (inspect(d, key) !== "ready") throw Error("Route changed");
      if (!open()) {
        deferred = true;
        throw Error("Outside working hours");
      }
      clearedForDispatch = true;
    });
    return "queued";
  } catch {
    // A reply may be lost after acceptance. Never issue a second command on an ambiguous result.
    try {
      const after = inspect(d, key);
      // A later edit cannot prove that a command already cleared for dispatch was never sent.
      if (clearedForDispatch && after === "reworded") return "unconfirmed";
      if (after !== "ready") return after;
      // Only a deliberate veto before the RPC is safe to defer. A lost
      // response, even one crossing closing time, remains unconfirmed.
      if (deferred) return "closed";
    } catch {}
    return "unconfirmed";
  }
}
