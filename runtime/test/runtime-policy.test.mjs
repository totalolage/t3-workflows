// Static tripwires complement the event, replay, worker and zero-turn scenarios.
// The audited manifest remains necessary for indirect and dynamically built calls.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { inventory } from "../audit/check.mjs";
const cwd = fileURLToPath(new URL("../", import.meta.url));
const run = (...args) => execFileSync(process.execPath, args, {cwd, encoding:"utf8"});
test("the sealed sources and the generated registration map agree", () => {
  run("audit/check.mjs");
  assert.equal(run("audit/inventory.mjs"), readFileSync(join(cwd,"audit/WORKFLOWS.md"),"utf8"));
});
test("all workflow entry points go through the shared admission and retirement path", () => {
  const entries = JSON.parse(run("audit/inventory.mjs", "--json"));
  for (const [file, { dependencies, direct }] of Object.entries(entries)) {
    assert.ok(direct.includes("lib/runtime-v1.ts"), file);
    assert.ok(direct.includes("lib/status1.ts"), file + " has no workflow status");
    assert.ok(direct.every(path => dependencies.includes(path)), file);
    for (const library of ["runtime-v1","model-budget-v1","retire-v1"]) {
      assert.ok(dependencies.includes("lib/"+library+".ts"), file+" is missing "+library);
    }
    const source=stripTypeScriptTypes(readFileSync(join(cwd,file),"utf8"));
    assert.match(source, /\bsafeRuntime\s*\(\s*(?:T3|\{\s*\.\.\.host,\s*__proto__:\s*host,\s*ask:\s*denyDecision\s*\})\s*\)/, file);
  }
  for(const path of Object.keys(inventory(cwd))) {
    assert.doesNotMatch(path, /\.plist$/i);
    const raw=readFileSync(join(cwd,path),"utf8");
    const code=path.endsWith(".ts") ? stripTypeScriptTypes(raw) : raw;
    assert.doesNotMatch(code, /\bT3\s*(?:\.\s*(?:agent|workflow)\b|\[\s*["'](?:agent|workflow)["']\s*\])/,path);
    assert.doesNotMatch(code, /["']thread["']\s*,\s*["'](?:send|start)["']|\bt3\s+thread\s+(?:start|send)\b/,path);
    assert.doesNotMatch(code, /["'](?:[^"'\n]*\/)?(?:claude|codex)["']\s*,\s*\[|\bclaude\s+(?:-p|--print)\b|\bcodex\s+exec\b/,path);
    if (!path.startsWith("support/worker/") && path !== "lib/worker-evidence-v1.ts")
      assert.doesNotMatch(code, /\bt3_thread_(?:send|launch)\b/,path);
  }
});
