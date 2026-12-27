// Which workflows operation-watch treats in a special way. The library names only its own. An overlay adds its workflows in
// lib/operation-rules.json. Both keys are optional:
//   { "commands": { "<workflow>": ["<step prefix>"] }, "intervals": [{ "workflow": "", "step": "<step prefix>", "minutes": 5 }] }
import { existsSync, readFileSync } from "node:fs";

export type Rules = {
  commands: Record<string, string[]>; // long shell steps, by name prefix
  intervals: { workflow: string; step: string; minutes: number }[]; // steps that are checked more or less often than others
};
const COMMANDS = { "dotfiles-repair": ["reconcile"] };
const named = (v: unknown): v is string => typeof v === "string" && v !== "";
const table = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// A wrong file fails when the workflow loads, so an installation refuses it.
export function readRules(file: URL): Rules {
  const own: unknown = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  if (!table(own) || Object.keys(own).some(k => k !== "commands" && k !== "intervals")) throw Error("Unknown operation rules");
  const { commands = {}, intervals = [] } = own;
  if (!table(commands) || Object.entries(commands).some(([k, v]) => !k || Object.hasOwn(COMMANDS, k) || !Array.isArray(v) || !v.length || !v.every(named)))
    throw Error("Invalid operation commands");
  if (!Array.isArray(intervals) || !intervals.every(r => table(r) && named(r.workflow) && named(r.step) && Number.isSafeInteger(r.minutes) && Number(r.minutes) > 0))
    throw Error("Invalid operation intervals");
  return { commands: { ...COMMANDS, ...commands as Rules["commands"] }, intervals };
}
export const rules = readRules(new URL("./operation-rules.json", import.meta.url));
