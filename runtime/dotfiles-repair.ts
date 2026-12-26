import { createStatus } from "./lib/status1.ts";
import { safeRuntime } from "./lib/runtime-v1.ts";
// Run manually when a repair is needed. Only check and repair the local installation.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { t3home } from "./lib/worker-v1.ts";
import { promisify } from "node:util";

const { workflow, step, store, Tick, skip, title } = safeRuntime(T3);
// Trusted interpreter locations only, never one found through a caller's PATH.
const PYTHON = ["/opt/homebrew/opt/python@3.15/bin/python3.15", "/usr/bin/python3"]
  .find(path => existsSync(path)) ?? "/opt/homebrew/opt/python@3.15/bin/python3.15";
const enabled = store.entry("dotfiles-repair/enabled", Schema.Boolean);
const last = store.entry("dotfiles-repair/last", Schema.String);

workflow("dotfiles-repair", {
  version: 13, concurrency: 1, payload: Tick,
}, Effect.fn(function* () {
  const status = createStatus("Dotfiles");
  yield* status("working", "Checking the local installation");
  const result = yield* step("reconcile", { returns: Schema.String }, Effect.gen(function* () {
    if (!Option.getOrElse(yield* enabled.get, () => false)) return "disabled";
    return yield* Effect.promise(async () => {
      try {
        const home = homedir();
        const { stdout } = await promisify(execFile)(
          PYTHON,
          ["-I", t3home() + "/workflows/support/dotfiles-repair.py"],
          { env: { ...process.env,
            PATH: home + "/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" } },
        );
        return stdout.trim() || "blocked: repair helper returned no status";
      } catch (error) {
        const cause = error.signal ?? error.code ?? "unknown error";
        return "blocked: repair helper failed (" + cause + ")";
      }
    });
  }));
  const blocked = result.startsWith("blocked:");
  const text = result === "disabled" ? "Local repairs are disabled"
    : result.startsWith("deferred:") ? "Repair deferred"
    : blocked ? "Installation needs attention"
    : result.startsWith("repaired") ? "Installation repaired"
    : result.startsWith("healthy") ? "Installation is healthy" : "Installation check finished";
  yield* status(blocked ? "blocked" : "done", text);
  if (result === "disabled" || result === "deferred: sync in progress") return yield* skip(result);
  const state = result.replace(/ \((Claude|all) usage unavailable\)$/, "");
  const changed = yield* step("record", { returns: Schema.Boolean }, store.transaction(Effect.gen(function* () {
    const previous = yield* last.get;
    if (Option.isSome(previous) && previous.value === state) return false;
    yield* last.set(state);
    return true;
  })));
  if (!changed && !result.startsWith("repaired")) return yield* skip(result);
  yield* title("Dotfiles · " + result);
  if (blocked) return yield* T3.stop(result);
  return result;
}));
