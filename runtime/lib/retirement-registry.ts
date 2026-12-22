// The journal IDs belong to one installation. No production IDs in source or tests.
import { readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { t3home } from "./worker-v1.ts";

export function registry(root = t3home()) {
  const path = join(root, "workflow-safety", "cutover.json");
  const file = lstatSync(path);
  if (!file.isFile() || (file.mode & 0o077) !== 0 || file.uid !== process.getuid?.())
    throw Error("The workflow retirement registry must be private.");
  const env = readFileSync(join(root, "userdata", "environment-id"), "utf8").trim();
  const { environment, ids, digest } = JSON.parse(readFileSync(path, "utf8"));
  if (!env || env !== environment || !Array.isArray(ids) ||
      ids.some((id, i) => typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id) || (i && id <= ids[i-1])) ||
      digest !== createHash("sha256").update(JSON.stringify([environment, ids])).digest("hex"))
    throw Error("Workflow registry is invalid or belongs to another installation.");
  // An installation with in-flight history opens for retirement only. Its
  // explicit acceptance is specific to this environment and exact ID set.
  let held = ids.length > 0;
  if (held) {
    const path = join(root, "workflow-safety", "retirement-verified.json");
    try {
      const file = lstatSync(path);
      if (file.isFile() && file.uid === process.getuid?.() && !(file.mode & 0o077)) {
        const accepted = JSON.parse(readFileSync(path, "utf8"));
        held = accepted.digest !== digest || accepted.environment !== environment;
      }
    } catch { /* A missing or unreadable receipt leaves new work on hold. */ }
  }
  return Object.assign(new Set<string>(ids), {held, digest, environment});
}
