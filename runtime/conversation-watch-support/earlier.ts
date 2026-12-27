import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { openNotes } from "../lib/report-end1.ts";
import { conversationTag } from "../lib/v2h-pure.ts";
import { t3home } from "../lib/worker-v1.ts";

// The inbox reports of earlier watches of this conversation that ask for a restart. Call it once the caller is seen to watch it: then they are over.
// `about`: what this run last named with subject(), or undefined. For a selection that is not a link that is the owner thread, which
// can watch several conversations. So only runs with this conversation's own tag count. Read-only. Call it inside a journaled step.
export const openRestarts = (o: { workflow: string; runId: string; subject: string; about?: string }) => Effect.gen(function* () {
  const q = { workflow: o.workflow, about: o.about, except: o.runId };
  const found = [...(yield* openNotes({ ...q, slug: "failure-*" })), ...(yield* openNotes({ ...q, slug: "wake-limit*" }))];
  if (!found.length) return found;
  const same = yield* Effect.try({
    try: () => {
      const db = new DatabaseSync(join(t3home(), "userdata", "statev2.sqlite"), { readOnly: true, timeout: 2500 });
      try {
        return new Set(db.prepare("SELECT run_id AS id FROM workflow_runs WHERE workflow = ? AND EXISTS (SELECT 1 FROM json_each(tags_json) WHERE value = ?)")
          .all(o.workflow, conversationTag(o.subject)).map((row) => row.id as string));
      } finally { db.close(); }
    },
    catch: (e) => e as Error,
  });
  return found.filter((x) => same.has(x.run));
});
