// Static tripwires complement the event, replay and zero-turn scenarios.
// The audited manifest remains necessary for indirect and dynamically built calls.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, join } from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { inventory } from "../audit/check.mjs";
const cwd = fileURLToPath(new URL("../", import.meta.url));
const run = (...args) => execFileSync(process.execPath, args, {cwd, encoding:"utf8"});
test("the sealed sources and the generated registration map agree", () => {
  run("audit/check.mjs");
  assert.equal(run("audit/inventory.mjs"), readFileSync(join(cwd,"audit/WORKFLOWS.md"),"utf8"));
});
test("all workflow entry points go through the shared runtime and retirement path", () => {
  const entries = JSON.parse(run("audit/inventory.mjs", "--json"));
  for (const [file, { dependencies, direct }] of Object.entries(entries)) {
    assert.ok(direct.includes("lib/runtime-v1.ts"), file);
    assert.ok(direct.includes("lib/status1.ts"), file + " has no workflow status");
    assert.ok(direct.every(path => dependencies.includes(path)), file);
    for (const library of ["runtime-v1","retire-v1"]) {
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
    assert.doesNotMatch(code, /\bt3_thread_(?:send|launch)\b/,path);
  }
});

// T3's own agent step is a property of its host. Only the component reads it, so no step starts past the switch and the limits.
const takesAgent = /\.\s*agent\b|\[\s*["'`]agent["'`]\s*\]|\{[^{}]*\bagent\b[^{}]*\}\s*=(?![=>])/;
test("a workflow gets an agent only through limitedAgent", () => {
  const files = Object.keys(inventory(cwd)).filter(path => /\.(?:ts|mjs)$/.test(path));
  // Without the lines that are only a comment: the full stop of a sentence is no property access.
  const code = file => stripTypeScriptTypes(readFileSync(join(cwd, file), "utf8")).replace(/^\s*\/\/.*$/gm, "");
  assert.deepEqual(files.filter(file => takesAgent.test(code(file))), ["lib/agent-limits-v1.ts"]);
  for (const bad of ["yield* host.agent.try(a, b)", "host?.agent(a, b)", 'T3["agent"]', "const { step, agent } = safeRuntime(T3);", "const { agent: start } = tracking(status);"])
    assert.match(bad, takesAgent);
  for (const good of ["const agent = limitedAgent(T3, run, status);", "agent.try(name, { brief })", "const { step } = tracking(status);", "({ agent }) => agent.try(a, b)", "request({ agent: false })"])
    assert.doesNotMatch(good, takesAgent);
});

test("only the two reviewed gates can wake an owner and only an approved offer can open its thread", () => {
  const sources = Object.keys(inventory(cwd)).map(path => [path, readFileSync(join(cwd, path), "utf8")]);
  const consumers = pattern => sources.filter(([, text]) => pattern.test(text)).map(([file])=>file).sort();
  const sender = "conversation-watch-support/owner-queue.ts";
  const gate = "conversation-watch-support/delivery.ts";
  assert.deepEqual(consumers(/orchestration\.dispatchCommand|type:\s*"message\.dispatch"/), [sender, "support/worker/control.mjs"]);
  // The full stop sends commands too. It can only end work, and only a person at a terminal runs it.
  const control = readFileSync(join(cwd, "support/worker/control.mjs"), "utf8");
  assert.deepEqual([...control.matchAll(/\btype:\s*"([^"]+)"/g)].map(m => m[1]), ["thread.stop", "run.interrupt", "queued-run.cancel", "thread.metadata.update"]);
  assert.deepEqual(consumers(/(from|import\()\s*["'][^"']*\/control\.mjs/), []);
  const ownerWake = "lib/owner-wake-v1.ts";
  // What an overlay adds of its own, in test/overlay-policy.json. Each key is optional, and each list names files of the overlay:
  //   ownerWakes    workflows that wake an owner's thread through lib/owner-wake-v1.ts
  //   limitedAgents workflows that use limitedAgent
  //   limitedHelpers other files that import lib/agent-limits-v1.ts
  //   ticketThreads { file, users }: the one file that opens the thread of a ticket whose offer was approved, and what imports it
  //   sidebar       { file, users }: the one file that links pull requests to an owner's thread, names it, brings it back and
  //                 settles it, without a message, and what imports it
  const extra = new URL("./overlay-policy.json", import.meta.url);
  const own = existsSync(extra) ? JSON.parse(readFileSync(extra, "utf8")) : {};
  const { ownerWakes = [], limitedAgents = [], limitedHelpers = [], ticketThreads, sidebar: updates, ...unknown } = own;
  assert.deepEqual(unknown, {}, "test/overlay-policy.json has an unknown key");
  for (const one of [ticketThreads, updates]) if (one) assert.deepEqual(Object.keys(one).sort(), ["file", "users"]);
  for (const file of [...ownerWakes, ...limitedAgents, ...limitedHelpers, ...[ticketThreads, updates].flatMap(one => one ? [one.file, ...one.users] : [])])
    assert.ok(existsSync(join(cwd, file)), "test/overlay-policy.json must list existing files: " + file);
  const ticketOwner = ticketThreads ? [ticketThreads.file] : [];
  const offers = ticketThreads?.users ?? [];
  assert.deepEqual(consumers(/orchestration\.launchThread|\blaunchThread\b/), [sender]);
  assert.deepEqual(consumers(/\bopenTicketThread\b/), [sender, ...ticketOwner]);
  assert.deepEqual(consumers(/\bsettleTicketThread\b/), [sender, ...ticketOwner]);
  const importers = file => sources.filter(([, text]) => [...text.matchAll(/from ["']([^"']*)["']/g)].some(m => m[1].endsWith(basename(file)))).map(([path]) => path).sort();
  for (const file of ticketOwner) assert.deepEqual(importers(file), [...offers].sort());
  const sidebar = updates ? [updates.file] : [];
  for (const file of sidebar) {
    const text = readFileSync(join(cwd, file), "utf8");
    assert.match(text, /^import \{ linkPullRequest, renameThread, settleThread, unsettleThread \} from "[^"]*owner-queue\.ts";$/m);
    assert.match(text, /^import \{ receives \} from "[^"]*delivery\.ts";$/m); // reads whether the thread can take a message
  }
  for (const file of sidebar) assert.deepEqual(importers(file), [...updates.users].sort());
  const wakers = ["await-release-v2.ts", "operation-watch.ts", "validate-at-sha.ts", ...ownerWakes].sort();
  assert.deepEqual(consumers(/from ["'][^"']*owner-queue\.ts["']/), [gate, "lib/agent-limits-v1.ts", ...sidebar, ...ticketOwner, ownerWake]);
  assert.deepEqual(consumers(/from ["'][^"']*conversation-watch-support\/delivery\.ts["']/), ["conversation-watch-v2.ts", ...sidebar, ownerWake]);
  assert.deepEqual(consumers(/from ["'][^"']*owner-wake-v1\.ts["']/), wakers);
  // Their agents run on this server without a permit. Each step must be safe to start twice.
  const entries = JSON.parse(run("audit/inventory.mjs","--json"));
  assert.ok(limitedAgents.every(file => Object.hasOwn(entries, file)), "limitedAgents must list workflows");
  const limited = ["conversation-watch-v2.ts", "validate-at-sha.ts", ...limitedAgents];
  const helpers = ["lib/drone1.ts", ...limitedHelpers];
  const known = new Set([...wakers, ...offers, ...limited]);
  assert.deepEqual(Object.keys(entries).filter(k=>entries[k].dependencies.includes(sender) && !known.has(k)), []);
  assert.deepEqual(consumers(/from ["'][^"']*agent-limits-v1\.ts["']/).filter(k => !limited.includes(k) && !helpers.includes(k)), []);
  const watch = readFileSync(join(cwd, "conversation-watch-v2.ts"), "utf8");
  assert.doesNotMatch(watch,/\bask\s*\(|T3\.start\s*\(|\bagent\s*\(/);
  assert.equal(watch.match(/\blimitedAgent\(/g)?.length, 1);
  assert.match(watch,/yield\* limitedAgent\(T3, run, status\)\.try\(/);
});
