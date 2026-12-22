// Shared by the clock and its independent checks. No target workflow needs to race a timer
// against its agent or insert steps in an existing journal.
import { createHash } from "node:crypto";
import type { Operation } from "./operation-progress-v2.ts";

export const minute = 60_000;
export function interval(op: Operation) {
  if (op.workflow === "meeting-prep-occurrence" && op.step.startsWith("report-")) return 5 * minute;
  if (op.workflow === "meeting-prep" && op.step.startsWith("calendar")) return 10 * minute;
  return 30 * minute;
}
export function identity(op: Operation) {
  return createHash("sha256").update(JSON.stringify([
    op.workflow, op.run, op.step, op.attempt, op.thread, op.turn, op.startedAt,
  ])).digest("hex");
}
export function eligible(op: Operation, now: number) {
  return !["operation-watch", "operation-check"].includes(op.workflow) &&
    now - Date.parse(op.startedAt) >= interval(op);
}
export function due(op: Operation, now: number, previous: readonly { status: string; startedAt: string }[]) {
  return eligible(op, now) && !previous.some(r =>
    ["running", "waiting", "paused"].includes(r.status) || now - Date.parse(r.startedAt) < interval(op));
}

// Missing telemetry cannot establish a stall.
export function sample(op: Operation, now: number) {
  const age = (at: string) => Math.max(0, Math.floor((now - Date.parse(at)) / minute));
  return {
    kind: op.kind, elapsedMinutes: age(op.startedAt),
    quietMinutes: op.quietMinutes ?? (op.lastActivityAt ? age(op.lastActivityAt) : null),
    items: op.items, failed: op.failed, running: op.running,
  };
}
