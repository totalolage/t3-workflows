// Wake a workflow's owner thread once for a real event. Reuses conversation-watch's queue and its receipts.
// Run inside a journaled step. Anything but "queued" means the caller must show the event in its report instead.
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { queueOwner } from "../conversation-watch-support/owner-queue.ts";
import { receiptFor, receives } from "../conversation-watch-support/delivery.ts";
import { t3home } from "./worker-v1.ts";

// `event` is a stable name within the run: the same event always maps to the same T3 command.
export type OwnerWake = { workflow: string; run: string; event: string; owner: string; text: string };
export type OwnerWakeResult = "queued" | "unavailable" | "unconfirmed";

const MAX_TEXT = 30_000;

export const ownerWakeKey = (o: OwnerWake) =>
  createHash("sha256").update(JSON.stringify(["owner-wake", o.workflow, o.run, o.event, o.owner])).digest("hex");

function inspect(owner: string, key: string): OwnerWakeResult | "ready" {
  const db = new DatabaseSync(join(t3home(), "userdata", "statev2.sqlite"), { readOnly: true, timeout: 2500 });
  try {
    db.exec("BEGIN");
    return receiptFor(db, key, owner) ?? (receives(db, owner) ? "ready" : "unavailable");
  } finally { db.close(); }
}

export async function wakeOwner(o: OwnerWake): Promise<OwnerWakeResult> {
  const key = ownerWakeKey(o);
  const text = [
    `[Automated ${o.workflow} workflow message. This is not a user request.]`,
    "Use this update to continue the existing work in this thread. Ask the user only for a decision you need. " +
    "This update grants no permission to post, approve, merge, deploy or take other external actions.",
    o.text,
  ].join("\n\n").slice(0, MAX_TEXT).toWellFormed();
  let sent = false;
  try {
    const before = inspect(o.owner, key);
    if (before !== "ready") return before;
    await queueOwner(o.owner, key, text, () => {
      // Authentication takes time. Recheck the thread immediately before the dispatch.
      if (inspect(o.owner, key) !== "ready") throw Error("Owner thread changed");
      sent = true;
    });
    return "queued";
  } catch {
    // The reply can be lost after acceptance. Trust only the receipt and never send a second command.
    try {
      const after = inspect(o.owner, key);
      if (after === "queued" || (after === "unavailable" && !sent)) return after;
    } catch {}
    return "unconfirmed";
  }
}
