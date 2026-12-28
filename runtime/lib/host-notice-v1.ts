// Which T3 version runs here, when the workflow installer has not accepted it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { t3home } from "./worker-v1.ts";

const read = (path: string) => JSON.parse(readFileSync(join(t3home(), path), "utf8"));

// The installer writes the list. It is read as data, so accepting a version needs no new version of a workflow.
// Throws when either file is missing or wrong: that says nothing about the version.
export function unacceptedHost(): string | null {
  const accepted = read("workflow-safety/accepted-hosts.json");
  const { serverVersion } = read("userdata/server-runtime.json");
  if (!Array.isArray(accepted) || !accepted.length || !accepted.every(h => typeof h?.version === "string" && h.version))
    throw Error("Invalid list of accepted T3 versions");
  if (typeof serverVersion !== "string" || !/^\d[0-9A-Za-z.+-]{0,63}$/.test(serverVersion)) throw Error("Unknown T3 version");
  return accepted.some(h => h.version === serverVersion) ? null : serverVersion;
}

// What operation-watch hands to wakeOwner. `run` and `event` are the same for every run and tick, so one version and thread always give the same delivery ID.
export const hostNotice = (version: string, owner: string) => ({
  workflow: "operation-watch", run: "t3-version", event: version, owner,
  text: `T3 Code ${version} runs on this computer now. The workflow installer has not accepted this version, so installing and pruning workflows ` +
    "is blocked until it is checked. Workflows that are already installed go on running.\n\n" +
    `To prepare the check, run \`python3.15 -B prepare_host.py ${version} --out <new folder>\` in the t3-workflows package. It collects what changed ` +
    "since the last accepted version. Accepting the version is a separate, reviewed commit.",
});
