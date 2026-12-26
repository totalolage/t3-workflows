// Static tripwires complement the event, replay, worker and zero-turn scenarios.
// The audited manifest remains necessary for indirect and dynamically built calls.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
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
  // The private overlay's one launch: the thread that owns a ticket whose offer was approved.
  const ticketOwner = ["lib/ja7-owner.ts"].filter(file => existsSync(join(cwd, file)));
  const offers = ["jira-assigned.ts"].filter(() => ticketOwner.length);
  assert.deepEqual(consumers(/orchestration\.launchThread|\blaunchThread\b/), [sender]);
  assert.deepEqual(consumers(/\bopenTicketThread\b/), [sender, ...ticketOwner]);
  assert.deepEqual(consumers(/\bsettleTicketThread\b/), [sender, ...ticketOwner]);
  assert.deepEqual(consumers(/from ["'][^"']*ja7-owner\.ts["']/), offers);
  // The private overlay's sidebar updates: they link pull requests to an owner's thread, name it, bring it back and settle it, without a message.
  const sidebar = ["lib/dt17-owner.ts"].filter(file => existsSync(join(cwd, file)));
  for (const file of sidebar) {
    const text = readFileSync(join(cwd, file), "utf8");
    assert.match(text, /^import \{ linkPullRequest, renameThread, settleThread, unsettleThread \} from "[^"]*owner-queue\.ts";$/m);
    assert.match(text, /^import \{ receives \} from "[^"]*delivery\.ts";$/m); // reads whether the thread can take a message
  }
  assert.deepEqual(consumers(/from ["'][^"']*dt17-owner\.ts["']/), sidebar.length ? ["deliver-ticket.ts"] : []);
  const wakers = ["await-release-v2.ts", "deliver-ticket.ts", "jira-assigned.ts", "jira-dependency.ts", "ticket-verify.ts", "validate-at-sha.ts"]
    .filter(file => existsSync(join(cwd, file))); // four belong to the private overlay
  assert.deepEqual(consumers(/from ["'][^"']*owner-queue\.ts["']/), [gate, "lib/agent-limits-v1.ts", ...sidebar, ...ticketOwner, ownerWake]);
  assert.deepEqual(consumers(/from ["'][^"']*conversation-watch-support\/delivery\.ts["']/), ["conversation-watch-v2.ts", ...sidebar, ownerWake]);
  assert.deepEqual(consumers(/from ["'][^"']*owner-wake-v1\.ts["']/), wakers);
  // Their agents run on this server without a permit. Each step must be safe to start twice.
  const limited = ["conversation-watch-v2.ts", "deliver-ticket.ts", "meeting-prep.ts", "validate-at-sha.ts"]
    .filter(file => existsSync(join(cwd, file))); // two belong to the private overlay
  const entries = JSON.parse(run("audit/inventory.mjs","--json"));
  assert.deepEqual(Object.keys(entries).filter(k=>entries[k].dependencies.includes(sender)).sort(), [...new Set([...wakers, ...offers, ...limited])].sort());
  assert.deepEqual(consumers(/from ["'][^"']*agent-limits-v1\.ts["']/), limited);
  const watch = readFileSync(join(cwd, "conversation-watch-v2.ts"), "utf8");
  assert.doesNotMatch(watch,/\bask\s*\(|T3\.start\s*\(|\bagent\s*\(/);
  assert.equal(watch.match(/\blimitedAgent\(/g)?.length, 1);
  assert.match(watch,/yield\* limitedAgent\(T3, run, status\)\.try\(/);
});
