// Reads of the local T3 installation. The name comes from a second T3 server that earlier releases ran their agents on.
import { execFileSync } from "node:child_process";
import { join, isAbsolute } from "node:path";
import { homedir } from "node:os";

export const t3home = () => process.env.T3CODE_HOME || join(homedir(), ".t3");
const sqlLiteral = (s: string) => "'" + s.replaceAll("'", "''") + "'";
export function rows(root: string, sql: string): any[] {
  return JSON.parse(execFileSync("/usr/bin/sqlite3", ["-readonly", "-json", "-cmd", ".timeout 2500",
    join(root, "userdata", "statev2.sqlite"), sql], { encoding: "utf8", timeout: 5000 }).trim() || "[]");
}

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
