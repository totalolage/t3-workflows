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
    // T3 applies an agent's settle of its own thread when the turn ends, and keeps the thread open for a queued message.
    "Before you end your turn, decide whether this thread still needs the user. It does when your last message asks for a decision, an approval or a manual step, " +
    "when it reports a failure the user should know of, when a message of theirs is unanswered or a pull request waits for them to mark it ready, " +
    "and it also stays open while a delegate or a background job of yours is running. In every other case settle this thread with " +
    "T3 Code's `t3_thread_organize` (action \"settle\", no `threadId`), also when it was settled before. The workflow brings it back when there is more to do.",
    "Your last message stays the newest one in this thread while workflows go on without telling you. So write what you did and how things stand now, " +
    "and claim nothing lasting, such as \"there is nothing for the user to do\" or \"this thread stays settled until a message arrives\".",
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
