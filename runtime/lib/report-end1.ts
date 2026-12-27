// Closes inbox reports that are over. The frontend then leaves them out of the inbox; the history keeps them, with the reason.
// Close a report only for a change that was seen, never because time passed or the run ended. If the state can't be read, it stays.
// Closing is final: when the same thing goes wrong again, write a new report.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { t3home } from "./worker-v1.ts";

export const NOTE_CLOSED_SCHEMA = "t3wf/note-closed";
// The full id of the run that wrote the report, and the report's step name.
export const NoteRef = Schema.Struct({ run: Schema.String, step: Schema.String });
export type NoteRef = typeof NoteRef.Type;

const closedSchema = () => Schema.Struct({
  schema: Schema.Literals([NOTE_CLOSED_SCHEMA]),
  v: Schema.Literals([1]),
  closes: Schema.Array(NoteRef),
  reason: Schema.String,
  at: Schema.String,
});

// Journals `note-closed/<slug>`, which must be unique within the run. `reports`: slugs of this run's own reports, or what
// `openNotes` found in other runs. `reason`: what was seen, in a few words ("The pull request was marked ready").
// With no reports it journals nothing, so the caller needs no check of its own.
export const closeNotes = (o: { runId: string; slug: string }, reports: ReadonlyArray<string | NoteRef>, reason: string) =>
  reports.length === 0 ? Effect.succeed(undefined) : T3.step(`note-closed/${o.slug}`, { returns: closedSchema() }, Effect.try({
    try: () => {
      const closes = reports.map((x) => typeof x === "string" ? { run: o.runId, step: `note/${x}` } : { run: x.run, step: x.step });
      if (closes.some((x) => !x.run || !/^note\/./.test(x.step))) throw Error("Only a report (note/…) of a named run can be closed");
      if (!reason.trim()) throw Error("Closing a report needs a reason");
      return { schema: NOTE_CLOSED_SCHEMA, v: 1, closes, reason: reason.trim(), at: new Date(Date.now()).toISOString() };
    },
    catch: (e) => e as Error,
  }));

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/;
const closedBy = (text: string): NoteRef[] => {
  try {
    const x = JSON.parse(text);
    // The frontend ignores any other record, so its reports are still in the inbox.
    return x?.schema === NOTE_CLOSED_SCHEMA && x.v === 1 && typeof x.reason === "string" && Array.isArray(x.closes)
      && x.closes.every((c: any) => typeof c?.run === "string" && typeof c.step === "string")
      && typeof x.at === "string" && ISO.test(x.at) && Number.isFinite(Date.parse(x.at)) ? x.closes : [];
  } catch { return []; }
};

// The inbox reports of a workflow's runs that nothing has closed yet, oldest first. Read-only. Call it inside a journaled step
// that returns `Schema.Array(NoteRef)`, and pass the result to `closeNotes`.
// `slug`: the report's slug, or a GLOB pattern such as "watch-stop-*". `about`: exactly what the run last named with `subject()`,
// a web address or a thread id. Other pull requests that a run read say nothing about its reports. Without it, only
// runs that have no subject are looked at.
// The frontend sees a closing at once while the closing run is among the server's 500 newest. Later it finds that run only when its last
// `subject()` is exactly the one of the report's run, or when a tracker step of it names that address. So give both the same.
// `except`: a run whose reports stay, usually the caller's own.
export const openNotes = (q: { workflow: string; slug: string; about?: string; except?: string }) => Effect.try({
  try: (): NoteRef[] => {
    if (q.about === "") throw Error("An empty subject finds nothing"); // not the same as leaving it out
    const db = new DatabaseSync(join(t3home(), "userdata", "statev2.sqlite"), { readOnly: true, timeout: 2500 });
    try {
      db.exec("BEGIN"); // both reads see the same moment
      const found = db.prepare(`SELECT s.run_id AS run, s.name AS step FROM workflow_runs AS r JOIN workflow_steps AS s ON s.run_id = r.run_id
        WHERE r.workflow = :workflow AND r.run_id <> :except AND s.name GLOB 'note/' || :slug AND s.status = 'completed'
          AND json_extract(s.result_json, '$.inbox') = 1
          AND CASE WHEN :about IS NULL THEN coalesce(r.subject_url, r.subject_key) IS NULL ELSE :about IN (r.subject_url, r.subject_key) END
        ORDER BY s.started_at, s.run_id, s.name`).all({ workflow: q.workflow, slug: q.slug, about: q.about ?? null, except: q.except ?? "" }) as NoteRef[];
      if (!found.length) return [];
      const closed = new Set(db.prepare("SELECT result_json AS text FROM workflow_steps WHERE name GLOB 'note-closed/*' AND status = 'completed'").all()
        .flatMap((x) => closedBy(x.text as string)).map((x) => `${x.run} ${x.step}`));
      return found.filter((x) => !closed.has(`${x.run} ${x.step}`)).map(({ run, step }) => ({ run, step }));
    } finally { db.close(); }
  },
  catch: (e) => e as Error,
});
