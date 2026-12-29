// The switch that says whether agents may start: `armed` in workflow-safety/budget.json, format 2.
// The other fields were the ledger of a second T3 server that no longer exists. Installed earlier releases still read the whole
// file, so they stay in it as they are. Nothing here uses them.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type Switch = { version: 2; armed: boolean; active: unknown[]; blocked: unknown[]; calls: unknown[]; failedAt: Record<string, unknown> };
export const switchFile = (root: string) => join(root, "workflow-safety/budget.json");

// A missing file means off. One that cannot be read or has another format throws, so it never counts as on.
export function readSwitch(root: string): Switch {
  const file = switchFile(root);
  let value: any;
  try { value = JSON.parse(readFileSync(file, "utf8")); } catch (error: any) {
    if (error.code === "ENOENT") return { version: 2, armed: false, active: [], blocked: [], calls: [], failedAt: {} };
    throw Error(`The switch for agents cannot be read. Nothing was changed. Look at ${file}: ${error.message}`);
  }
  if (value?.version !== 2 || typeof value.armed !== "boolean" || ![value.active, value.blocked, value.calls].every(Array.isArray) ||
      !value.failedAt || typeof value.failedAt !== "object" || Array.isArray(value.failedAt))
    throw Error(`The switch for agents has an unknown format. Nothing was changed. Look at ${file}. Without that file agents are held back until \`arm\`.`);
  return value;
}
