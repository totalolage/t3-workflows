import test from "node:test";
import assert from "node:assert/strict";
import { ExecFailure, install, routeExec, Stop } from "./support/mock.mjs";
import { cleanupWhenOnline, disconnected, waitsOut, validationDisconnected, recoverableConnector, retryDelay, reconnectingSteps } from "../lib/reconnect-v1.ts";
import { failedRead, RecordsError } from "../lib/worker-v1.ts";
install();

const minute = 60_000;
const day = 1440 * minute;
const friday = Date.parse("2026-12-18T16:00:00Z");
function clock() {
  globalThis.__SC = { now: friday, wakes: [] };
  globalThis.__LOG = [];
}
const sleeps = () => __LOG.filter(s => s.kind === "sleep").map(s => s.ms);
const options = { returns: Schema.String, reconnect: true };

test("transport detection distinguishes outages from permanent refusals and quota", () => {
  for (const reason of [
    "gh api repos/example/project failed: error connecting to api.github.com",
    "Could not resolve hostname github.com: nodename nor servname provided, or not known",
    "dial tcp: lookup example.invalid: no such host", "network is unreachable", "connect ECONNREFUSED 127.0.0.1",
    "No Exangelos daemon is running, and starting it failed: service unavailable",
    "git fetch failed: remote end hung up unexpectedly", "HTTP 502 Bad Gateway", "connection reset by peer",
    "TypeError: fetch failed", "connection timed out", "offline", "exangelos list --json failed: daemon unavailable",
    Object.assign(Error("read"), {code:"ENETDOWN"}), new Error("read failed", {cause:Error("EAI_AGAIN")}),
  ]) assert.deepEqual([disconnected(reason), waitsOut(reason)], [true, true], String(reason));
  for (const reason of [
    "subscription cancelled", "Authorization required", "HTTP 403 service unavailable", "HTTP 429", "Usage limit", "rate limit reached for this model",
    "gh api x -f body=line\nAPI rate limit exceeded failed: gh: Resource not accessible (HTTP 403)",
    "ENOENT: missing file", "EACCES", "invalid payload", "source mismatch", "quota exceeded, try again after timeout",
    "subscription offline-team failed: owner changed", "missing or changed subscription", "watch deadline passed",
    Error("fetch failed", {cause:Error("certificate expired")}),
    Error("fetch failed", {cause:Object.assign(Error("issuer"),{code:"CERT_HAS_EXPIRED"})}),
    Error("fetch failed", {cause:Object.assign(Error("read"),{code:"EACCES"})}),
    "authentication failed: connection reset", "HTTP 403 service unavailable",
    "could not verify receipt", "command timed out waiting for tests", "authentication failed", "lease lost", null,
  ]) assert.deepEqual([disconnected(reason), waitsOut(reason)], [false, false], String(reason));
  // GitHub's limit lifts by itself. As gh says it for GraphQL, for REST and for requests that came too fast. Steps wait it
  // out, although it is a refusal and not a lost connection.
  for (const reason of [
    "gh pr view 7 failed: GraphQL: API rate limit already exceeded for user ID 1.", "gh run list failed: failed to get runs: HTTP 403: API rate limit exceeded for user ID 1.", "gh: API rate limit exceeded for user ID 1. (HTTP 403)",
    "gh api graphql failed: You have exceeded a secondary rate limit. Please wait a few minutes before you try again.",
    "gh api graphql -f query=query {\n  viewer { login }\n} failed: gh: API rate limit already exceeded for user ID 1.",
    Error("read failed", {cause:Error("gh: API rate limit exceeded for user ID 1. (HTTP 403)")}),
  ]) assert.deepEqual([disconnected(reason), waitsOut(reason)], [false, true], String(reason));
  assert.equal(waitsOut(Error("permission denied", {cause:Error("API rate limit exceeded")})), false);
  for (const reason of [
    'gh api x failed: HTTP 403 Permission denied for "API rate limit exceeded"', "gh: Not Found: secondary rate limit (HTTP 404)",
    "gh pr view 7 failed: GraphQL: Could not resolve to a ref with the name 'fix-secondary rate limit'.", "authentication failed: API rate limit exceeded",
    "gh: Resource not accessible: API rate limit exceeded (HTTP 403)",
  ]) assert.equal(waitsOut(reason), false, reason);
});

// Keeps the thrown error, as the connector commands do.
const thrown = f => Effect.try({ try: f, catch: e => e });
test("retries are opt-in, bounded in frequency and reset per operation", async () => {
  clock();
  const step = reconnectingSteps(T3);
  assert.deepEqual([1,2,3,4,5,6,1026].map(n=>retryDelay(n) / minute), [1,2,4,8,15,15,15]);
  let reads = 0;
  const read = thrown(() => { if (++reads < 8) throw Error("ECONNRESET"); return "ok"; });
  assert.equal(await step("read",options,read).run(), "ok");
  assert.deepEqual(sleeps().map(t=>t/minute),[1,2,4,8,15,15,15]);
  let next = 0;
  assert.deepEqual(await step.try("other",options,thrown(() => {
    if (!next++) throw Error("connection refused");
    return "new";
  })).run(),{outcome:"done",value:"new"});
  assert.equal(sleeps().at(-1),minute);
  assert.equal(__LOG.some(x=>x.kind==="agent"||x.kind==="ask"), false);
  assert.equal(new Set(__LOG.map(x=>x.name)).size,__LOG.length);
});

test("a missed weekend retries the same safe read once when the machine returns", async () => {
  clock();
  const journal = new Map(), writes = [], slept = [];
  let reads = 0;
  const raw = (key, opts, body) => Effect.promise(async () => {
    assert.equal("reconnect" in opts,false);
    if (!journal.has(key)) journal.set(key,await body.run());
    return journal.get(key);
  });
  const host = { ...T3, step:raw, sleep:(key,d) => Effect.sync(() => {
    if (!slept.includes(key)) {
      slept.push(key);
      throw new Stop("shutdown","power down");
    }
  }) };
  const flow = () => Effect.gen(function* () {
    const step = reconnectingSteps(host);
    const item = yield* step("source",options,Effect.try(() => {
      reads++;
      if (Date.now() < friday + 2 * day) throw Error("ENOTFOUND");
      return "same-item";
    }));
    return yield* step("commit", {returns:Schema.String}, Effect.sync(() => { writes.push(item);return item; }));
  });
  await assert.rejects(flow().run(),/power down/);
  assert.equal(reads,1);
  assert.deepEqual(writes,[]);
  __SC.now += 3 * day;
  assert.equal(await flow().run(),"same-item");
  assert.equal(await flow().run(),"same-item");
  assert.deepEqual(writes,["same-item"]);
  assert.equal(slept.length,1);
  assert.equal(reads,2);
});

test("neither writes nor permanent failures are retried by the connection adapter", async () => {
  clock();
  const step = reconnectingSteps(T3);
  for(const [opts,reason] of [[{returns:Schema.String},"ECONNRESET"],[options,"permission denied"]]) {
    let count=0;
    const action=thrown(()=>{count++;throw Error(reason)});
    await assert.rejects(step("failure",opts,action).run(),{message:reason});
    const result=await step.try("optional",opts,action).run();
    assert.deepEqual(result,{outcome:"failed",reason});
    assert.equal(count,2);
  }
  assert.deepEqual(sleeps(),[]);
});

test("a missed deadline ends a deferred read before it can touch the connector again", async () => {
  clock();
  const host={...T3,sleep:(n,d)=>Effect.sync(()=>{__SC.now += 3 * day})};
  const step=reconnectingSteps(host);
  let count=0;
  await assert.rejects(step("deadline",{...options,reconnect:{until:friday+5*minute}},Effect.try(()=>{
    count++;
    throw Error("socket hang up");
  })).run(),e=>e.kind==="stop" && /deadline/i.test(e.message));
  assert.equal(count,1);
});

test("cleanup rechecks a lost receipt and propagates an explicit refusal", async () => {
  clock();
  const { cleanupWhenOnline } = await import("../lib/reconnect-v1.ts");
  let active = true;
  const actions = [];
  await cleanupWhenOnline(() => Effect.try(() => {
    actions.push("check");
    if (active) {
      actions.push("cancel");
      active = false;
      throw new Error("ECONNRESET");
    }
  }), ms => Effect.sync(() => actions.push(ms))).run();
  assert.deepEqual(actions, ["check", "cancel", minute, "check"]);
  await assert.rejects(cleanupWhenOnline(() => Effect.fail(new Error("Permission denied")),
    () => assert.fail("unexpected retry")).run(), /Permission denied/);
});

test("connector recovery retains explicit pauses and permission failures",()=>{
  for (const reason of ["EAI_AGAIN","ECONNRESET","socket hang up","network unreachable","timeout"])
    assert.equal(recoverableConnector(reason,/timeout/),true,reason);
  for (const reason of ["user cancelled after timeout","HTTP 403 on timeout","disabled: timeout","quota limit, connection reset","not found"])
    assert.equal(recoverableConnector(reason,/timeout/),false,reason);
});

test("reject a malformed cutoff before a connector operation",async()=>{
  clock();
  const step = reconnectingSteps(T3);
  await assert.rejects(step("bad-until",{...options,reconnect:{until:"not a date"}},
    Effect.sync(()=>assert.fail("should not read"))).run(),e=>e.kind==="stop" && /invalid.*deadline/i.test(e.message));
  assert.deepEqual(sleeps(),[]);
});

test("command arguments cannot disguise an outage as a refusal or a refusal as an outage", async () => {
  for (const prefix of ["gh api repos/demo/example-service/releases/tags/v42.401.0",
    "gh api repos/example/service/releases/tags/v42.401.0","exangelos subscribe slack --intent authentication review"]) {
    clock();
    let calls=0;
    const step=reconnectingSteps(T3);
    const result=await step("read",options,Effect.try(()=>{
      if (!calls++) throw Error(prefix+" failed: error connecting to api.github.com");
      return "recovered";
    })).run();
    assert.equal(result,"recovered");
    assert.deepEqual(sleeps(),[minute]);
    assert.equal(disconnected(prefix+" failed: authentication failed: connection reset"),false);
    assert.equal(disconnected(prefix+" failed: HTTP 429 service unavailable"),false);
  }
});

test("validation only recognizes final transport diagnostics", () => {
  for (const log of ["Remote caching disabled\nError: getaddrinfo ENOTFOUND example.invalid",
    "npm ERR! request to https://example.invalid failed, reason: getaddrinfo EAI_AGAIN example.invalid",
    "fatal: unable to access 'https://example.invalid': Could not resolve host: example.invalid",
    "download failed: ENOTFOUND example.invalid"])
    assert.equal(validationDisconnected(log),true,log);
  for (const log of ["AssertionError:ENOTFOUND", "AssertionError: connection refused",
    "test failed: ENOTFOUND", "getaddrinfo ENOTFOUND example.invalid\nFAILED (errors=1)",
    "error: authentication failed: connection reset"])
    assert.equal(validationDisconnected(log),false,log);
});

test("npm's terminal download block includes help text, stack frames and a log path", () => {
  for (const prefix of ["npm ERR!", "npm error"]) {
    const terminal = lines => lines.map(line => prefix + " " + line).join("\n");
    const footer = "A complete log of this run can be found in: /tmp/example-debug-0.log";
    const block = terminal(["code ECONNREFUSED","syscall connect","errno ECONNREFUSED",
      "FetchError: request to http://127.0.0.1:1/pkg failed, reason: connect ECONNREFUSED 127.0.0.1:1",
      "    at ClientRequest.<anonymous> (/npm/minipass-fetch/lib/index.js:130:14)",
      "  code: 'ECONNREFUSED',","  type: 'system'","}","",
      "If you are behind a proxy, please make sure that the 'proxy' config is set properly.",footer]);
    assert.ok(validationDisconnected("Remote caching disabled\n"+block));
    assert.ok(validationDisconnected(terminal(["code ENOTFOUND","syscall getaddrinfo","network request to https://example.invalid/pkg failed, reason: getaddrinfo ENOTFOUND example.invalid","network This is a problem related to network connectivity.",footer])));
    assert.ok(!validationDisconnected(block+"\nFAILED (errors=1)"));
    assert.ok(!validationDisconnected(block+"\n"+terminal(["code EACCES","permission denied",footer])));
    assert.ok(!validationDisconnected(terminal(["code ELIFECYCLE","command failed","AssertionError: connection refused",footer])));
    assert.ok(!validationDisconnected("test said "+prefix+" code ENOTFOUND\n"+terminal([footer])));
  }
});

test("a nonessential read can return control to the drain on either side of a durable wait", async () => {
  for (const late of [false,true]) {
    clock();
    let attempts=0, waits=0;
    const host={...T3,sleep:()=>Effect.sync(()=>{waits++;__SC.now += 3*day})};
    const step=reconnectingSteps(host);
    const policy={until:friday+5*minute,returnNullOnDeadline:true};
    const value=await step("lookup",{...options,reconnect:policy},Effect.try(()=>{
      attempts++;
      if (late) __SC.now+=3*day;
      throw Error("socket hang up");
    })).run();
    assert.equal(value,null);
    assert.equal(attempts,1);
    assert.equal(waits,late?0:1);
  }
});

const { exec, EXANGELOS, GH } = await import("../lib/exangelos.ts");
const timeout = { exit: null, signal: "SIGTERM", killed: true, stderr: "" };

test("a silent Exangelos read timeout defers only an opted-in read and preserves the cursor", async () => {
  for (const op of ["list", "show", "events"]) {
    clock();
    const seen = [];
    const args = op === "list" ? [op, "--all", "--json"] : [op, "sub_private", ...(op === "events" ? ["--after", "23"] : []), "--json"];
    routeExec({ exec(cmd, args) {
      seen.push([...args]);
      if (seen.length === 1) throw new ExecFailure("", timeout);
      return "recovered";
    }});
    const result = await reconnectingSteps(T3)("source", options, exec(EXANGELOS, args)).run();
    assert.equal(result, "recovered");
    assert.deepEqual(seen, [args, args]);
    assert.deepEqual(sleeps(), [minute]);
    assert.equal(__LOG.some(x => x.kind === "agent" || x.kind === "ask"), false);
  }
});

test("Exangelos timeout detection never makes commands retry by itself", async () => {
  for (const [cmd, op, failure, offline] of [
    [EXANGELOS, "show", timeout, true],
    [EXANGELOS, "show", { ...timeout, killed: false }, false],
    [EXANGELOS, "show", { ...timeout, signal: "SIGKILL" }, false],
    [EXANGELOS, "show", { ...timeout, exit: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }, false],
    [EXANGELOS, "show", { ...timeout, stderr: "permission denied" }, false],
    [EXANGELOS, "show", { ...timeout, stdout: "Forbidden" }, false],
    [EXANGELOS, "show", { exit: 1, stderr: "" }, false],
    [GH, "show", timeout, false],
    ...["subscribe","ack","retarget","resume","cancel","renew","other"].map(op => [EXANGELOS, op, timeout, false]),
  ]) {
    clock();
    let calls = 0;
    routeExec({ exec() { calls++; throw new ExecFailure("", failure); } });
    await assert.rejects(exec(cmd, [op, "sub_private"]).run(), e => {
      assert.equal(disconnected(e), offline);
      if (offline) {
        assert.match(e.message, /ETIMEDOUT/);
        assert.doesNotMatch(e.message, /sub_private/);
      }
      return true;
    });
    assert.equal(calls, 1);
    assert.deepEqual(sleeps(), []);
  }
});

test("no command starts a T3 thread or sends to one", async () => {
  const { beforeThreadCommand, operationExec, T3_CLI } = await import("../lib/operation-exec-v2.ts");
  const { run } = await import("../lib/v2g-xng.ts");
  for (const action of ["start", "send"]) {
    assert.throws(() => beforeThreadCommand(["thread", action]), /disabled/);
    await assert.rejects(operationExec(T3_CLI, ["--json", "thread", action, "t1"]).run(), /disabled/);
  }
  beforeThreadCommand(["thread", "show"]);
});

test("a link-local or loopback address is no network", async () => {
  const { hasNetwork } = await import("../lib/network-v1.ts");
  const nic = (address, internal = false) => ({ address, internal });
  assert.equal(hasNetwork({ lo: [nic("127.0.0.1", true)], en0: [nic("169.254.0.8"), nic("fe80::a")] }), false);
  assert.equal(hasNetwork({ en0: [nic("192.0.2.1")] }), true);
  assert.equal(hasNetwork({ en0: [nic("2001:db8::1")] }), true);
});

test("configured connector reads keep their home and defer only trusted silent timeouts", async () => {
  const { connectorExec, operationExec } = await import("../lib/operation-exec-v2.ts");
  for (const [file, op, failure, temporary] of [
    [EXANGELOS, "list", timeout, true],
    [EXANGELOS, "show", timeout, true],
    [EXANGELOS, "events", timeout, true],
    [EXANGELOS, "list", { ...timeout, stdout: "partial" }, false],
    [EXANGELOS, "list", { ...timeout, stderr: "denied" }, false],
    [EXANGELOS, "list", { ...timeout, killed: false }, false],
    ["/other/bin/exangelos", "list", timeout, false],
    [EXANGELOS, "cancel", timeout, false],
    [EXANGELOS, "ack", timeout, false],
    [EXANGELOS, "subscribe", timeout, false],
  ]) {
    clock();
    const calls = [];
    routeExec({
      onExec(cmd, args, opts) { calls.push([cmd, ...args, opts.env.EXANGELOS_HOME, opts.timeout]); },
      exec() { throw new ExecFailure("", failure); },
    });
    const args = [op, "--json"];
    await assert.rejects(connectorExec(file, args, "/fixture").run(), err => disconnected(err) === temporary);
    assert.deepEqual(calls, [[file, ...args, "/fixture", 120_000]]);
    await assert.rejects(operationExec(file, args).run(), err => !disconnected(err));
    assert.deepEqual(calls[1], [file, ...args, process.env.EXANGELOS_HOME, undefined]);
    assert.equal(calls.length, 2);
    assert.deepEqual(sleeps(), []);
  }
});

test("busy records are no lost connection, are read again soon and fail as what they are after about an hour", async () => {
  const busy = new RecordsError("busy"), wrapped = "The owner is not known: Error: " + busy.message;
  for (const error of [busy, busy.message, wrapped, Error("lookup", { cause: busy }), new RecordsError("unreadable", "disk i/o timeout, network is down")])
    assert.deepEqual([disconnected(error), waitsOut(error)], [false, false], String(error));
  assert.deepEqual([busy, wrapped, Error("lookup", { cause: busy })].map(failedRead), ["busy", "busy", "busy"]);

  const second = 1000, held = [];
  const status = { hold: (text, details) => Effect.sync(() => { assert.deepEqual(details, { waitsFor: "machine" }); held.push(text); }), restore: () => Effect.sync(() => held.push("restored")) };
  for (const optional of [false, true]) {
    clock(); held.length = 0;
    const step = reconnectingSteps(T3, status), run = optional ? step.try : step;
    const errors = [busy, Error("ECONNRESET"), busy, busy];
    const seen = await run("read", options, thrown(() => { if (errors.length) throw errors.shift(); return "ok"; })).run();
    assert.deepEqual(seen, optional ? { outcome: "done", value: "ok" } : "ok");
    assert.deepEqual(sleeps(), [15 * second, minute, 30 * second, minute], "each kind has its own pace");
    assert.deepEqual(held.filter(x => x !== "restored"), ["Waiting until T3's records can be read", "Waiting for the connection to recover",
      "Waiting until T3's records can be read", "Waiting until T3's records can be read"]);
    assert.equal(held.at(-1), "restored");

    clock();
    const always = run("stuck", options, thrown(() => { throw busy; })).run();
    if (optional) assert.deepEqual(await always, { outcome: "failed", reason: busy.message });
    else await assert.rejects(always, busy);
    const waited = sleeps().reduce((a, b) => a + b, 0);
    assert.ok(waited > 50 * minute && waited < 70 * minute, String(waited / minute));
    assert.equal(Math.max(...sleeps()), 2 * minute);

    clock();
    const broken = new RecordsError("unreadable", "no such column: x");
    const once = run("broken", options, thrown(() => { throw broken; })).run();
    if (optional) assert.equal((await once).outcome, "failed"); else await assert.rejects(once, broken);
    assert.deepEqual(sleeps(), [], "what cannot be read at all is not read again");
  }

  const waits = [], left = [busy, busy, Error("ECONNRESET")];
  await cleanupWhenOnline(() => thrown(() => { if (left.length) throw left.shift(); }), ms => Effect.sync(() => waits.push(ms))).run();
  assert.deepEqual(waits, [15 * second, 30 * second, minute]);
  await assert.rejects(cleanupWhenOnline(() => thrown(() => { throw busy; }), () => Effect.sync(() => {})).run(), busy);
});
