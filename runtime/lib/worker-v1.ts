// Reads of the local T3 installation. The name comes from a second T3 server that earlier releases ran their agents on.
import { execFile, execFileSync } from "node:child_process";
import { join, isAbsolute } from "node:path";
import { homedir } from "node:os";

export const t3home = () => process.env.T3CODE_HOME || join(homedir(), ".t3");
const sqlLiteral = (s: string) => "'" + s.replaceAll("'", "''") + "'";

// Why T3's records could not be read. busy: the machine or the database had no time for it, so the same read can work in a moment.
// unreadable: anything else. Neither says anything about the network, or about whether somebody is still at work.
export type FailedRead = "busy" | "unreadable";
// A step keeps only the text of an error, so each kind has its own words. `failedRead` is their only reader.
const WORDS = { busy: "T3's records were too busy to be read (sqlite3)", unreadable: "T3's records could not be read (sqlite3)" } as const;
export class RecordsError extends Error {
  readonly kind: FailedRead;
  constructor(kind: FailedRead, detail = "") {
    super(WORDS[kind] + (detail && `: ${detail}`));
    this.name = "RecordsError";
    this.kind = kind;
  }
}
/** The kind of a failed read: from the error, one that it wraps, or the reason that a step kept of it. null: it was no such read. */
export function failedRead(error: unknown): FailedRead | null {
  for (let e = error as any, depth = 0; e && depth < 8; depth++, e = e.cause) {
    if (e instanceof RecordsError) return e.kind;
    const text = String(e.message ?? e);
    for (const kind of ["busy", "unreadable"] as const) if (text.includes(WORDS[kind])) return kind;
  }
  return null;
}
const failure = (error: any, stderr: unknown) => {
  const said = String(stderr ?? "").trim();
  // The command names the query, and with it the names in it. Only what sqlite3 itself said is passed on.
  if (["ETIMEDOUT", "EAGAIN"].includes(error?.code) || /\bdatabase (?:table )?is locked\b/.test(said)) return new RecordsError("busy");
  return new RecordsError("unreadable", (said || String(error?.code ?? error?.name ?? "")).replace(/\s+/g, " ").slice(0, 300));
};
const command = (root: string, sql: string) => ["-readonly", "-json", "-cmd", ".timeout 2500", join(root, "userdata", "statev2.sqlite"), sql];
const parsed = (out: string): any[] => {
  try { return JSON.parse(out.trim() || "[]"); } catch { throw new RecordsError("unreadable", "the answer is incomplete"); }
};

/** Holds up the whole server while it reads, for at most five seconds. */
export function rows(root: string, sql: string): any[] {
  let out: string;
  try { out = execFileSync("/usr/bin/sqlite3", command(root, sql), { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] }); }
  catch (error: any) { throw failure(error, error?.stderr); }
  return parsed(out);
}

const SOON = [2_000, 5_000, 15_000];
/** The effect again after seconds when it met busy records. It is run as a whole, so it must be safe to repeat. */
export const soonAgain = (effect: any): any => Effect.gen(function* () {
  for (let i = 0; ; i++) {
    const seen: { value: any } | null = yield* Effect.catch(Effect.map(effect, (value: any) => ({ value })),
      (e: unknown) => i < SOON.length && failedRead(e) === "busy" ? Effect.succeed(null) : Effect.fail(e as Error));
    if (seen) return seen.value;
    yield* Effect.sleep(Duration.millis(SOON[i]));
  }
});
/** A read made of `rows`. */
export const reading = <T>(read: () => T): any => soonAgain(Effect.try({ try: read, catch: (e) => e as Error }));
/** Like `rows`, but the server goes on meanwhile. Nothing limits how long the query itself takes. */
export const rowsLater = (root: string, sql: string): any => soonAgain(Effect.tryPromise({
  try: () => new Promise<any[]>((resolve, reject) => {
    execFile("/usr/bin/sqlite3", command(root, sql), { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) return reject(failure(error, stderr));
      try { resolve(parsed(stdout)); } catch (e) { reject(e); }
    });
  }),
  catch: (e) => e as Error,
}));

// A workflow names its project by its ID in this T3 or by its absolute path.
export function projectPath(root: string, project: string) {
  if (typeof project !== "string" || !project.trim() || project.includes("\0")) throw Error("Missing workflow project.");
  if (isAbsolute(project)) return project;
  const [row] = rows(root,
    "SELECT workspace_root FROM projection_projects WHERE deleted_at IS NULL AND archived_at IS NULL AND project_id=" +
    sqlLiteral(project));
  if (!row?.workspace_root || !isAbsolute(row.workspace_root)) throw Error("Workflow project is not registered.");
  return row.workspace_root as string;
}
