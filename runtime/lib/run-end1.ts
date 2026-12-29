// How a run ends early. T3 shows "stopped" for a run that failed and for one that a person ended, and only the sentence beside it
// says which. So the run records one of these words first. Others go by the word, never by the sentence:
//   finished   nothing was left to do
//   declined   a person said no, or chose to stop
//   expired    an answer or an event did not come in time
//   replaced   another run has the work, also when this one lost its ownership or lease to that run
//   failed     it could not go on, and trying again would not help, such as an invalid request
// A run that a later try can help does not end: let its step fail. T3 pauses it, and it waits until it is
// resumed: safeRuntime switches T3's own retries off. A replaced run never pauses.
// A run that pauses must not keep others out for good, so give back or limit in time whatever it holds.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { t3home } from "./worker-v1.ts";

export const ENDS = ["finished", "declined", "expired", "replaced", "failed"] as const;
export const END_SCHEMA = "t3wf/run-end";
const RunEnd = Schema.Struct({ schema: Schema.Literals([END_SCHEMA]), v: Schema.Literals([1]), end: Schema.Literals(ENDS), reason: Schema.String });
export type RunEnd = { end: typeof ENDS[number]; reason: string };

// Call it in the workflow's body, and return its result: `return yield* endRun("declined", "you stopped the delivery")`. The word is
// journaled as `run-end` before the run ends. `how`: T3's own word. "skip" is for a run that never had work, and lists leave it out.
export const endRun = (end: RunEnd["end"], reason: string, how: "stop" | "skip" = "stop") => Effect.gen(function* () {
  const said = yield* T3.step("run-end", { returns: RunEnd }, Effect.sync(() => ({ schema: END_SCHEMA, v: 1, end, reason })));
  return yield* T3[how](said.reason);
});

// What an ended run recorded. Null when it said nothing: it has not ended, it completed, it was cancelled, or its version is older than
// this file. That is never "finished". Read-only. Call it inside a step.
export const endOf = (run: string) => Effect.try({
  try: (): RunEnd | null => {
    const db = new DatabaseSync(join(t3home(), "userdata", "statev2.sqlite"), { readOnly: true, timeout: 2500 });
    try {
      const text = db.prepare(`SELECT s.result_json AS text FROM workflow_steps AS s JOIN workflow_runs AS r ON r.run_id = s.run_id
        WHERE s.run_id = ? AND s.name = 'run-end' AND s.status = 'completed' AND r.status IN ('stopped', 'skipped')`).get(run)?.text;
      const x = typeof text === "string" ? JSON.parse(text) : null;
      return x?.schema === END_SCHEMA && x.v === 1 && ENDS.includes(x.end) && typeof x.reason === "string" ? { end: x.end, reason: x.reason } : null;
    } finally { db.close(); }
  },
  catch: (e) => e as Error,
});
