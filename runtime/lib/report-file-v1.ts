// T3 displays step JSON of at most 8,000 characters. Retain the full report
// outside the source tree, even when Markdown is mostly escaped characters.
import { createHash, randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { NoteRecord } from "./report1.ts";

export function fitReport(record: NoteRecord, runId: string, root = process.env.T3CODE_HOME || join(homedir(), ".t3")) {
  const fits = (value: NoteRecord) => JSON.stringify(value).length <= 7900;
  if (fits(record)) return record;
  const dir = join(root, "workflow-reports");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid()))
    throw Error("Workflow report storage must be a private directory owned by the current user.");
  const digest = createHash("sha256").update(JSON.stringify([runId, record.slug, record.owner, record.text])).digest("hex");
  const file = join(dir, digest + ".md");
  const title = Array.from(record.text.split(/\r?\n/, 1)[0]).slice(0, 160).join("");
  const ref = "\n\nFull report on the workflow host\n\n" + file;
  const short = { ...record, text: title + ref };
  if (!fits(short)) throw Error("Workflow report metadata is too large to journal.");
  const temp = join(dir, randomUUID());
  writeFileSync(temp, record.text, { flag: "wx", mode: 0o600, flush: true });
  try {
    try { linkSync(temp, file); }
    catch (error: any) {
      if (error.code !== "EEXIST") throw error;
      const prior = lstatSync(file);
      if (!prior.isFile() || (prior.mode & 0o077) || prior.uid !== stat.uid || readFileSync(file, "utf8") !== record.text)
        throw Error("Could not verify the saved workflow report.");
    }
  } finally { unlinkSync(temp); }
  return short;
}
