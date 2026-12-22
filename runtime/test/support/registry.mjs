import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

export const ids = Array.from({length: 65}, (_,i) => i.toString(16).padStart(32, "0"));
export function setRegistry() {
  const root = mkdtempSync(join(tmpdir(), "workflow-history-"));
  const file = join(root, "workflow-safety/cutover.json");
  mkdirSync(join(root, "workflow-safety"));
  mkdirSync(join(root, "userdata"));
  const environment = "fixture";
  writeFileSync(join(root, "userdata/environment-id"), environment);
  writeFileSync(file, JSON.stringify({environment, ids,
    digest:createHash("sha256").update(JSON.stringify([environment, ids])).digest("hex")}), {mode:0o600});
  process.env.T3CODE_HOME = root;
  process.on("exit", () => rmSync(root, {recursive:true,force:true}));
  const accepted = join(root, "workflow-safety/retirement-verified.json");
  const release = () => writeFileSync(accepted, JSON.stringify({environment,
    digest:createHash("sha256").update(JSON.stringify([environment, ids])).digest("hex")}), {mode:0o600});
  return {root, file, accepted, release};
}
