// Report records have no model side effects. Slugs must be unique within the workflow run.
// The frontend uses the first line as the title and reads older v1 wake flags.
import { fitReport } from "./report-file-v1.ts";

export type ReportLevel = "info" | "warn" | "done" | "failed";
export const NOTE_SCHEMA = "t3wf/note";

export interface NoteRecord {
  schema: "t3wf/note";
  v: 1;
  slug: string;
  text: string;
  level: ReportLevel;
  wake: boolean;
  owner: string | null;
  at: string;
}

const noteSchema = () => Schema.Struct({
  schema: Schema.Literals([NOTE_SCHEMA]),
  v: Schema.Literals([1]),
  slug: Schema.String,
  text: Schema.String,
  level: Schema.Literals(["info", "warn", "done", "failed"]),
  wake: Schema.Boolean,
  owner: Schema.NullOr(Schema.String),
  at: Schema.String,
});

type NoteOwner = { workflow: string; runId: string; step: string; thread?: string };

const record = (o: Pick<NoteOwner, "step" | "thread">, text: string, level: ReportLevel): NoteRecord => ({
  schema: NOTE_SCHEMA,
  v: 1,
  slug: o.step,
  text,
  level,
  wake: false,
  owner: o.thread ?? null,
  at: new Date(Date.now()).toISOString(),
});

const journal = (o: NoteOwner, text: string, level: ReportLevel) =>
  T3.step(`note/${o.step}`, { returns: noteSchema() }, Effect.try(() => fitReport(record(o, text, level), o.runId)));

// Journals `note/<slug>`. Sends nothing. `o.thread`, when given, is recorded as the owner.
export const note = (o: NoteOwner, text: string, level: ReportLevel = "info") => journal(o, text, level);

// Admission may have no owner. Keep its bounded, identifier-only diagnostic
// in the caller's journal, with the same passive schema as any other report.
export function admissionNote(host: typeof T3, slug: string, text: string, level: "failed" | "warn") {
  return host.step("note/" + slug, { returns: noteSchema() }, Effect.sync(() =>
    record({ step: slug }, text, level)));
}
