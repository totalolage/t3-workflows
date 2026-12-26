// Self-contained: temporary roots, a stub CLI and fake transports. No server is contacted.
import assert from "node:assert/strict";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, mock, test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { linkPullRequest, openTicketThread, queueOwner, renameThread, settleThread, settleTicketThread, unsettleThread } from "../conversation-watch-support/owner-queue.ts";
import { ownerWakeKey, wakeOwner } from "../lib/owner-wake-v1.ts";

const PORT = 41999;
const OWNER = "00000000-0000-4000-8000-000000000001";
const ID = "ab".repeat(32);
const TEXT = "Automated watch notice: SYNTHETIC-TEXT";
const SCOPE = "orchestration:operate";
const session = (extra = {}) =>
  JSON.stringify({ token: "TOKEN-SECRET", sessionId: "SESSION-SECRET", scopes: [SCOPE], ...extra });

// Nothing may fall back to the real home or network, whatever a test forgets.
beforeEach(() => {
  process.env.T3CODE_HOME = "/nonexistent-owner-queue-test";
  globalThis.fetch = () => assert.fail("Unexpected fetch");
  globalThis.WebSocket = class { constructor() { assert.fail("Unexpected socket"); } };
});

function fixture(t, { issue = `echo '${session()}'`, revoke = "exit 0", runtime = {} } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "owner-queue-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stock = join(root, "workflow-safety", "stock-0.1.16");
  mkdirSync(join(root, "userdata"), { mode: 0o700 });
  mkdirSync(stock, { recursive: true, mode: 0o700 });
  const log = join(root, "cli.log");
  const cli = join(stock, "t3");
  writeFileSync(cli, `#!/bin/sh
echo "$*" >> '${log}'
[ "$T3CODE_HOME" = '${root}' ] && [ -z "$OWNER_QUEUE_CANARY" ] || exit 9
case "$3" in
issue) ${issue} ;;
revoke) ${revoke} ;;
esac
`, { mode: 0o700 });
  const runtimeFile = join(root, "userdata", "server-runtime.json");
  const server = {
    serverVersion: "0.1.16", host: "127.0.0.1", port: PORT, pid: process.pid,
    origin: `http://127.0.0.1:${PORT}`, ...runtime,
  };
  writeFileSync(runtimeFile, JSON.stringify(server), { mode: 0o600 });
  process.env.T3CODE_HOME = root;
  return {
    root, cli, stock, runtimeFile,
    replaceServer: () => writeFileSync(runtimeFile, JSON.stringify({ ...server, startedAt: "later" })),
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
  };
}

const success = value => ({ _tag: "Exit", exit: { _tag: "Success", value } });

// `reply` returns the frame for the request, or undefined to stay silent.
function transport({ reply = () => success({ sequence: 7 }), fetched, opening = "open", onOpen } = {}) {
  const seen = { requests: [], fetches: [], urls: [], closed: 0 };
  globalThis.fetch = async (url, init) => {
    seen.fetches.push({ url, init });
    return fetched ? fetched() : { ok: true, json: async () => ({ ticket: "TICKET/SECRET" }) };
  };
  globalThis.WebSocket = class extends EventTarget {
    constructor(url) {
      super();
      seen.urls.push(url);
      queueMicrotask(() => {
        onOpen?.();
        if (opening) this.dispatchEvent(new Event(opening));
      });
    }
    send(text) {
      const request = JSON.parse(text);
      seen.requests.push(request);
      const frame = reply(request);
      if (frame === undefined) return;
      queueMicrotask(() => {
        if (frame === "close") return this.dispatchEvent(new Event("close"));
        const data = typeof frame === "string" ? frame : JSON.stringify([{ requestId: request.id, ...frame }]);
        this.dispatchEvent(Object.assign(new Event("message"), { data }));
      });
    }
    close() { seen.closed++; }
  };
  return seen;
}

const failed = promise => assert.rejects(promise, error => {
  assert.equal(error.message, "Owner notification failed");
  assert.equal(error.cause, undefined);
  assert.deepEqual(Object.keys(error), []);
  assert.doesNotMatch(error.stack, /SECRET|SYNTHETIC/);
  return true;
});
const revoked = f => assert.equal(f.calls().at(-1), "auth session revoke SESSION-SECRET");

test("queues exactly one fixed command and revokes the session", async t => {
  process.env.OWNER_QUEUE_CANARY = "1";
  t.after(() => delete process.env.OWNER_QUEUE_CANARY);
  for (const owner of [OWNER, `mcp:launch:${"0f".repeat(32)}`]) {
    const f = fixture(t);
    const seen = transport();
    assert.equal(await queueOwner(owner, ID, TEXT), undefined);
    assert.deepEqual(seen.requests, [{
      _tag: "Request", id: "1", tag: "orchestration.dispatchCommand", headers: [],
      payload: {
        type: "message.dispatch",
        commandId: `command:conversation-watch:${ID}`,
        messageId: `message:conversation-watch:${ID}`,
        threadId: owner, text: TEXT, attachments: [], createdBy: "agent", creationSource: "server",
        dispatchMode: { type: "queue_after_active" }, explicitQueue: true,
      },
    }]);
    assert.deepEqual(f.calls(), [
      `auth session issue --ttl 60s --label Conversation watch notice --scope ${SCOPE} --json`,
      "auth session revoke SESSION-SECRET",
    ]);
    assert.equal(seen.fetches.length, 1);
    const [{ url, init }] = seen.fetches;
    assert.equal(url, `http://127.0.0.1:${PORT}/api/auth/websocket-ticket/rpc`);
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.deepEqual(seen.urls, [`ws://127.0.0.1:${PORT}/ws?orchestrationProtocol=2&wsTicket=TICKET%2FSECRET`]);
    assert.equal(seen.closed, 1);
  }
});

test("settles one thread as it stood and revokes the session", async t => {
  const f = fixture(t);
  const seen = transport();
  assert.equal(await settleThread(OWNER, "run:1"), undefined);
  const { commandId, ...payload } = seen.requests[0].payload;
  assert.deepEqual([seen.requests.length, payload], [1, { type: "thread.settle", threadId: OWNER, expectedLatestRunId: "run:1" }]);
  assert.match(commandId, /^command:agent-limits:[0-9a-f-]{36}$/);
  revoked(f);
  const silent = error => error.message === "Thread could not be settled" && error.cause === undefined;
  transport({ reply: () => ({ _tag: "Exit", exit: { _tag: "Failure", cause: "SYNTHETIC" } }) });
  await assert.rejects(settleThread(OWNER, "run:1"), silent);
  for (const args of [["-x", "run:1"], [OWNER, ""], [OWNER, undefined]]) await assert.rejects(settleThread(...args), silent);
  // `confirm` runs once the connection is up, and a throw keeps the request from leaving.
  const order = [], quiet = transport();
  await assert.rejects(settleThread(OWNER, "run:1", () => { order.push(quiet.urls.length, quiet.requests.length); throw Error("changed"); }), silent);
  assert.deepEqual([order, quiet.requests.length], [[1, 0], 0]);
  // A thread without a turn: T3 has nothing to compare, so only a caller that checks it itself may settle it.
  const bare = transport();
  await assert.rejects(settleThread(OWNER, null), silent);
  await settleThread(OWNER, null, () => {});
  assert.deepEqual(bare.requests.map(({ payload: { commandId: _, ...rest } }) => rest), [{ type: "thread.settle", threadId: OWNER }]);
});

test("renames a thread without a message", async t => {
  const f = fixture(t), seen = transport();
  await renameThread(OWNER, "ABC-12: Mark #7 ready · Synthetic"); await renameThread(OWNER, "ABC-12: Synthetic");
  assert.deepEqual(seen.requests.map(({ payload: { commandId: _, ...rest } }) => rest),
    ["ABC-12: Mark #7 ready · Synthetic", "ABC-12: Synthetic"].map(title => ({ type: "thread.metadata.update", threadId: OWNER, title })));
  const ids = seen.requests.map(r => r.payload.commandId);
  assert.ok(ids.every(id => /^command:thread-title:[0-9a-f-]{36}$/.test(id)) && ids[0] !== ids[1], "a title can return to an earlier one");
  revoked(f);
  const silent = error => error.message === "Thread could not be renamed" && error.cause === undefined;
  for (const args of [["-x", "T"], [OWNER, ""], [OWNER, " T"], [OWNER, "a\nb"], [OWNER, "x".repeat(1001)], [OWNER, undefined], [OWNER, "T", () => { throw Error("SYNTHETIC"); }]])
    await assert.rejects(renameThread(...args), silent);
  assert.equal(seen.requests.length, 2);
});

test("brings a thread back and links a pull request without a message, the same request each time", async t => {
  const f = fixture(t);
  const PR = { repository: "o/r.js", number: 7 };
  for (const [call, payload, message] of [
    [(thread, key) => unsettleThread(thread, key),
      { type: "thread.unsettle", commandId: `command:thread-return:${ID}`, threadId: OWNER, reason: "user" }, "Thread could not be brought back"],
    [(thread, key) => linkPullRequest(thread, PR, key),
      { type: "thread.pull-request.link", commandId: `command:thread-pull-request:${ID}`, threadId: OWNER, host: "github.com", ...PR,
        url: "https://github.com/o/r.js/pull/7", source: "agent" }, "Pull request could not be linked"],
  ]) {
    const silent = error => error.message === message && error.cause === undefined;
    const seen = transport();
    await call(OWNER, ID); await call(OWNER, ID);
    assert.deepEqual(seen.requests.map(r => [r.tag, r.payload]), Array(2).fill(["orchestration.dispatchCommand", payload]));
    revoked(f);
    for (const args of [["-x", ID], [OWNER, "short"], [OWNER, undefined]]) await assert.rejects(call(...args), silent);
    assert.equal(seen.requests.length, 2);
    transport({ reply: () => ({ _tag: "Exit", exit: { _tag: "Failure", cause: "SYNTHETIC" } }) });
    await assert.rejects(call(OWNER, ID), silent);
  }
  const seen = transport();
  await assert.rejects(unsettleThread(OWNER, ID, () => { throw Error("SYNTHETIC"); }), /brought back/);
  for (const pr of [{ ...PR, number: 0 }, { ...PR, number: "7" }, { ...PR, repository: "o/r/x" }, { ...PR, repository: "o" }]) await assert.rejects(linkPullRequest(OWNER, pr, ID), /linked/);
  assert.equal(seen.requests.length, 0);
});

const TICKET = { ticket: "ABC-12", project: OWNER, title: "ABC-12: Synthetic", model: { instanceId: "provider", model: "model", options: [{ id: "effort", value: "medium" }] } };
const launched = request => success(request.tag === "orchestration.launchThread" ? { threadId: request.payload.threadId, projection: {}, resumed: false } : { sequence: 7 });
const unopened = promise => assert.rejects(promise, error => error.message === "The ticket's thread was not confirmed" && error.cause === undefined);

test("opens a ticket's thread without a message, settles it on the same connection, and repeats the same launch", async t => {
  const f = fixture(t);
  const seen = transport({ reply: launched });
  let checks = 0;
  // Whatever else a caller adds, such as a group or another server, is not sent.
  await openTicketThread({ ...TICKET, group: "Workflows", environment: "other", threadId: "x" }, () => { checks++; });
  const [launch, { payload: { commandId, ...settle }, ...second }] = seen.requests;
  assert.deepEqual([seen.requests.length, seen.urls.length, second, settle], [2, 1,
    { _tag: "Request", id: "2", tag: "orchestration.dispatchCommand", headers: [] }, { type: "thread.settle", threadId: "workflow-ticket:ABC-12" }]);
  assert.match(commandId, /^command:ticket-settle:[0-9a-f-]{36}$/);
  assert.deepEqual(launch, {
    _tag: "Request", id: "1", tag: "orchestration.launchThread", headers: [],
    payload: {
      commandId: "command:workflow-ticket:ABC-12", threadId: "workflow-ticket:ABC-12", projectId: OWNER, title: "ABC-12: Synthetic", generateTitle: false,
      modelSelection: TICKET.model, runtimeMode: "full-access", interactionMode: "default", workspaceStrategy: { type: "root" }, creationSource: "server",
    },
  });
  revoked(f);
  await openTicketThread(TICKET, () => { checks++; });
  assert.deepEqual(seen.requests[2], launch);
  assert.notEqual(seen.requests[3].payload.commandId, commandId, "T3 never accepts a refused ID again");
  // Another title still names the same thread.
  await openTicketThread({ ...TICKET, title: "ABC-12: Renamed" }, () => { checks++; });
  const ids = ({ payload }) => [payload.commandId, payload.threadId];
  assert.deepEqual(ids(seen.requests[4]), ids(launch));
  assert.equal(checks, 3);
});

test("a ticket's thread counts as opened only when T3 names that thread", async t => {
  fixture(t);
  for (const reply of [
    () => success({ sequence: 7 }), () => success({ threadId: "another" }), () => success(null),
    () => ({ _tag: "Exit", exit: { _tag: "Failure", cause: "SYNTHETIC" } }), () => ({ _tag: "Defect" }), () => "close",
  ]) {
    const seen = transport({ reply });
    await unopened(openTicketThread(TICKET, () => {}));
    assert.equal(seen.requests.length, 1, "nothing is settled that was not opened");
  }
  // And a launch reply does not confirm a queued message.
  transport({ reply: () => success({ threadId: OWNER }) });
  await failed(queueOwner(OWNER, ID, TEXT));
});

test("a ticket's thread stays opened when only its settling fails", async t => {
  for (const second of [() => ({ _tag: "Exit", exit: { _tag: "Failure", cause: "SYNTHETIC" } }), () => ({ _tag: "Defect" }), () => "close"]) {
    const f = fixture(t), seen = transport({ reply: request => request.id === "1" ? launched(request) : second() });
    assert.equal(await openTicketThread(TICKET, () => {}), undefined);
    assert.equal(seen.requests.length, 2);
    revoked(f);
  }
});

test("a ticket's thread can be settled later, only while the caller confirms it", async t => {
  fixture(t);
  const seen = transport(), silent = error => error.message === "The ticket's thread could not be settled" && error.cause === undefined;
  await settleTicketThread("ABC-12", "", () => {});
  await settleTicketThread("ABC-12", "run:1", () => {});
  const [none, one] = seen.requests.map(r => r.payload);
  assert.deepEqual([{ ...none, commandId: "" }, { ...one, commandId: "" }], [
    { type: "thread.settle", commandId: "", threadId: "workflow-ticket:ABC-12" }, { type: "thread.settle", commandId: "", threadId: "workflow-ticket:ABC-12", expectedLatestRunId: "run:1" }]);
  assert.notEqual(none.commandId, one.commandId);
  await assert.rejects(settleTicketThread("ABC-12", "", () => { throw Error("SYNTHETIC"); }), silent);
  for (const args of [["abc", ""], [OWNER, ""], ["ABC-12", undefined]]) await assert.rejects(settleTicketThread(...args, () => {}), silent);
  assert.equal(seen.requests.length, 2);
});

test("no ticket thread is opened once it is not needed, or for unsafe input", async t => {
  const f = fixture(t);
  const seen = transport({ reply: launched });
  await unopened(openTicketThread(TICKET, () => { throw Error("SYNTHETIC"); }));
  assert.equal(seen.requests.length, 0);
  revoked(f);
  const calls = f.calls().length;
  for (const wrong of [
    ...["", "abc-12", "ABC-0", "ABC-12\n", "ABC-12'", "ABC", null].map(ticket => ({ ticket, title: `${ticket}: Synthetic` })),
    ...["", "project", `${OWNER} `, null].map(project => ({ project })),
    ...["Synthetic", "ABC-123: Synthetic", "ABC-12: a\nb", "ABC-12: " + "a".repeat(200), null].map(title => ({ title })),
    ...[undefined, {}, { ...TICKET.model, model: "" }, { ...TICKET.model, options: undefined }].map(model => ({ model })),
  ]) await unopened(openTicketThread({ ...TICKET, ...wrong }, () => {}));
  assert.equal(f.calls().length, calls);
});

test("a replay sends identical identifiers", async t => {
  fixture(t);
  const seen = transport();
  await queueOwner(OWNER, ID, TEXT);
  await queueOwner(OWNER, ID, TEXT);
  assert.deepEqual(seen.requests[0], seen.requests[1]);
});

test("rejects unsafe input before running the CLI", async t => {
  const f = fixture(t);
  const cases = [
    ...["", "-x", "a b", "a/b", "a\n", "a'b", "a".repeat(257), null, { id: OWNER }].map(v => [v, ID, TEXT]),
    ...["", "ab", ID.toUpperCase(), `${ID}0`, `${ID}\n`, null].map(v => [OWNER, v, TEXT]),
    ...["", " \n", "a".repeat(32_001), "a\0b", "\ud800", null, ["x"],
      "/logout", " \n/compact", "/goal SYNTHETIC", "$skill SYNTHETIC"].map(v => [OWNER, ID, v]),
  ];
  for (const args of cases) await failed(queueOwner(...args));
  assert.deepEqual(f.calls(), []);
});

test("accepts text at the limit and commands later in the text", async t => {
  fixture(t);
  const seen = transport();
  for (const text of ["a".repeat(32_000), "Notice\n/logout"]) await queueOwner(OWNER, ID, text);
  assert.equal(seen.requests.length, 2);
});

test("rejects the wrong server or an untrusted path before running the CLI", async t => {
  const linked = key => f => {
    renameSync(f[key], f[key] + ".real");
    symlinkSync(f[key] + ".real", f[key]);
  };
  const cases = {
    host: { runtime: { host: "192.168.0.10" } },
    "any interface, remote origin": { runtime: { host: "0.0.0.0", origin: `http://192.168.0.10:${PORT}` } },
    "any interface, other port": { runtime: { host: "0.0.0.0", origin: `http://127.0.0.1:${PORT + 1}` } },
    origin: { runtime: { origin: `http://example.invalid:${PORT}` } },
    port: { runtime: { port: PORT + 1 } },
    "missing port": { runtime: { port: undefined } },
    pid: { runtime: { pid: process.ppid } },
    "writable CLI": { mutate: f => chmodSync(f.cli, 0o722) },
    "not executable": { mutate: f => chmodSync(f.cli, 0o600) },
    "open safety directory": { mutate: f => chmodSync(join(f.root, "workflow-safety"), 0o755) },
    "writable runtime": { mutate: f => chmodSync(f.runtimeFile, 0o666) },
    "group-writable runtime in a directory that others may enter": { mutate: f => { chmodSync(f.runtimeFile, 0o664); chmodSync(join(f.root, "userdata"), 0o710); } },
    "malformed runtime": { mutate: f => writeFileSync(f.runtimeFile, "PATH-SECRET{") },
    "linked CLI": { mutate: linked("cli") },
    "linked stock": { mutate: linked("stock") },
    "linked runtime": { mutate: linked("runtimeFile") },
    "relative root": { mutate: () => { process.env.T3CODE_HOME = "relative"; } },
    "linked root": {
      mutate: (f, t) => {
        const link = f.root + "-link";
        symlinkSync(f.root, link);
        t.after(() => rmSync(link));
        process.env.T3CODE_HOME = link;
      },
    },
  };
  for (const [label, { runtime, mutate }] of Object.entries(cases)) {
    await t.test(label, async t => {
      const f = fixture(t, { runtime });
      mutate?.(f, t);
      await failed(queueOwner(OWNER, ID, TEXT));
      assert.deepEqual(f.calls(), []);
    });
  }
});

test("accepts a Linux service primary on every interface with its own loopback origin", async t => {
  const f = fixture(t, { runtime: { host: "0.0.0.0" } });
  const seen = transport();
  await queueOwner(OWNER, ID, TEXT);
  assert.equal(seen.requests.length, 1);
  revoked(f);
});

test("accepts a runtime file that the group may write in a directory only the owner may enter", async t => {
  const f = fixture(t);
  chmodSync(f.runtimeFile, 0o664);
  const seen = transport();
  await queueOwner(OWNER, ID, TEXT);
  assert.equal(seen.requests.length, 1);
  revoked(f);
});

test("fails and revokes after every transport failure, without a retry", async t => {
  const cases = {
    "fetch error": { fetched: () => { throw Error("TOKEN-SECRET"); } },
    "ticket refused": { fetched: () => ({ ok: false }) },
    "ticket missing": { fetched: () => ({ ok: true, json: async () => ({}) }) },
    "socket error": { opening: "error" },
    "socket closed while opening": { opening: "close" },
    "socket closed after send": { reply: () => "close" },
    "refused": { reply: () => ({ _tag: "Exit", exit: { _tag: "Failure", cause: "SERVER-SECRET" } }) },
    "defect": { reply: () => ({ _tag: "Defect", defect: "SERVER-SECRET" }) },
    "bad frame": { reply: () => "SERVER-SECRET{" },
    "no sequence": { reply: () => success({}) },
    "empty success": { reply: () => success(undefined) },
    "bad sequence": { reply: () => success({ sequence: "7" }) },
  };
  for (const [label, options] of Object.entries(cases)) {
    await t.test(label, async t => {
      const f = fixture(t);
      const seen = transport(options);
      await failed(queueOwner(OWNER, ID, TEXT));
      assert.equal(f.calls().length, 2);
      revoked(f);
      assert.equal(seen.fetches.length, 1);
      assert.ok(seen.requests.length <= 1);
      assert.equal(seen.closed, seen.urls.length);
    });
  }
});

test("ignores frames for other requests and stream chunks", async t => {
  fixture(t);
  transport({
    reply: () => JSON.stringify([
      { _tag: "Exit", requestId: "2", exit: { _tag: "Failure" } },
      { _tag: "Chunk", requestId: "1", values: [{ sequence: 1 }] },
      { _tag: "Exit", requestId: "1", exit: { _tag: "Success", value: { sequence: 0 } } },
    ]),
  });
  await queueOwner(OWNER, ID, TEXT);
});

test("times out silent transports and revokes", async t => {
  const cases = {
    ticket: [{ fetched: () => new Promise(() => {}) }, seen => seen.fetches.length],
    open: [{ opening: null }, seen => seen.urls.length],
    reply: [{ reply: () => undefined }, seen => seen.requests.length],
  };
  for (const [label, [options, reached]] of Object.entries(cases)) {
    await t.test(label, async t => {
      const f = fixture(t);
      const seen = transport(options);
      mock.timers.enable({ apis: ["setTimeout"] });
      t.after(() => mock.timers.reset());
      const result = failed(queueOwner(OWNER, ID, TEXT));
      while (!reached(seen)) await turn();
      await turn();
      mock.timers.tick(10_000);
      await result;
      revoked(f);
    });
  }
});

test("a hung CLI is stopped", async t => {
  const f = fixture(t, { issue: "sleep 60" });
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const result = failed(queueOwner(OWNER, ID, TEXT));
  while (!f.calls().length) await turn();
  mock.timers.tick(10_000);
  await result;
  assert.equal(f.calls().length, 1);
});

test("bad session output sends nothing", async t => {
  const cases = [
    ["echo TOKEN-SECRET", 1],
    ["exit 3", 1],
    ["head -c 70000 /dev/zero", 1],
    [`echo '${session({ sessionId: "-x" })}'`, 1],
    [`echo '${session({ scopes: [SCOPE, "settings:write"] })}'`, 2],
    [`echo '${session({ scopes: undefined })}'`, 2],
    [`echo '${session({ token: "" })}'`, 2],
  ];
  for (const [issue, calls] of cases) {
    const f = fixture(t, { issue });
    const seen = transport();
    await failed(queueOwner(OWNER, ID, TEXT));
    assert.equal(f.calls().length, calls, issue);
    assert.equal(seen.fetches.length, 0);
  }
});

test("sends nothing if the server changes before the dispatch", async t => {
  const f = fixture(t, {
    issue: `echo ' ' >> "$T3CODE_HOME/userdata/server-runtime.json"; echo '${session()}'`,
  });
  let seen = transport();
  await failed(queueOwner(OWNER, ID, TEXT));
  revoked(f);
  assert.equal(seen.fetches.length, 0);

  const g = fixture(t);
  seen = transport({ onOpen: g.replaceServer });
  await failed(queueOwner(OWNER, ID, TEXT));
  revoked(g);
  assert.equal(seen.urls.length, 1);
  assert.equal(seen.requests.length, 0);
});

test("a failed revoke does not hide a verified dispatch", async t => {
  const f = fixture(t, { revoke: "echo TOKEN-SECRET >&2; exit 1" });
  transport();
  await queueOwner(OWNER, ID, TEXT);
  revoked(f);
});

test("the updated primary still checks the route after opening the connection", async t => {
  const f = fixture(t, { runtime: { serverVersion: "0.1.17" } });
  const seen = transport();
  let called = false;
  await failed(queueOwner(OWNER, ID, TEXT, () => { called = true; throw Error("changed topic"); }));
  assert.equal(called, true);
  assert.equal(seen.urls.length, 1);
  assert.equal(seen.requests.length, 0);
  revoked(f);
});

for (const serverVersion of ["0.1.18","1.2.3-beta.1",undefined]) {
  test("a matching local server can queue an event regardless of Desktop release: "+serverVersion, async t => {
    const f = fixture(t, { runtime: { serverVersion } });
    const seen = transport();
    await queueOwner(OWNER, ID, TEXT);
    assert.equal(seen.requests.length, 1);
    revoked(f);
  });
}

// ---------- lib/owner-wake-v1.ts: the real module, receipts and transport checks above, on a synthetic database ----------

const WAKE = { workflow: "await-release", run: "run-1", event: "release", owner: OWNER, text: "ABC-1 shipped in v1.2.3" };
function wakeFixture(t, options) {
  const f = fixture(t, options);
  const db = new DatabaseSync(join(f.root, "userdata", "statev2.sqlite"));
  t.after(() => db.close());
  db.exec(`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT,archived_at TEXT,deleted_at TEXT,payload_json TEXT);
    INSERT INTO orchestration_v2_projection_threads VALUES ('${OWNER}',NULL,NULL,'{"lineage":{"rootThreadId":"${OWNER}"}}');
    CREATE TABLE orchestration_command_receipts (command_id TEXT PRIMARY KEY, aggregate_kind TEXT, aggregate_id TEXT, command_type TEXT, status TEXT);`);
  const accept = request => db.prepare("INSERT INTO orchestration_command_receipts VALUES (?,'thread',?,'message.dispatch','accepted')")
    .run(request.payload.commandId, request.payload.threadId);
  return { ...f, db, accept };
}

test("an owner wake is sent once, however often the event is replayed or reworded", async t => {
  const f = wakeFixture(t);
  const seen = transport({ reply: request => { f.accept(request); return success({ sequence: 7 }); } });
  assert.equal(await wakeOwner(WAKE), "queued");
  assert.equal(await wakeOwner(WAKE), "queued");
  assert.equal(await wakeOwner({ ...WAKE, text: "reworded" }), "queued");
  assert.equal(seen.requests.length, 1);
  const { text, threadId, commandId } = seen.requests[0].payload;
  assert.equal(threadId, OWNER);
  assert.equal(commandId, `command:conversation-watch:${ownerWakeKey(WAKE)}`);
  assert.match(text, /^\[Automated await-release workflow message\. This is not a user request\.\]/);
  assert.match(text, /continue the existing work/);
  assert.match(text, /grants no permission to post, approve, merge, deploy or take other external actions/);
  assert.match(text, /In every other case settle this thread with T3 Code's `t3_thread_organize`/);
  assert.match(text, /claim nothing lasting/);
  assert.ok(text.endsWith(WAKE.text));
  for (const change of [{ workflow: "ticket-verify" }, { run: "run-2" }, { event: "gave-up" }, { owner: "other" }])
    assert.notEqual(ownerWakeKey(WAKE), ownerWakeKey({ ...WAKE, ...change }));
});

for (const [label, statement] of [
  ["archived", "UPDATE orchestration_v2_projection_threads SET archived_at='now'"],
  ["deleted", "UPDATE orchestration_v2_projection_threads SET deleted_at='now'"],
  ["missing", "DELETE FROM orchestration_v2_projection_threads"],
  ["a child", "UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.lineage.parentThreadId','p')"],
  ["delegated", "UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.delegatedFrom','p')"],
  ["owned by a workflow", "UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.workflowRun','w')"],
]) {
  test(`an owner thread that is ${label} gets nothing and the caller learns it`, async t => {
    const f = wakeFixture(t);
    f.db.exec(statement);
    assert.equal(await wakeOwner(WAKE), "unavailable");
    assert.deepEqual(f.calls(), []);
  });
  test(`an owner thread that becomes ${label} during authentication gets nothing`, async t => {
    const f = wakeFixture(t);
    const seen = transport({ onOpen: () => f.db.exec(statement) });
    assert.equal(await wakeOwner(WAKE), "unavailable");
    assert.equal(seen.requests.length, 0);
  });
}

test("a lost reply is settled by the receipt and never by a second command", async t => {
  for (const [accepted, expected] of [[true, "queued"], [false, "unconfirmed"]]) {
    const f = wakeFixture(t);
    const seen = transport({ reply: request => { if (accepted) f.accept(request); return "close"; } });
    assert.equal(await wakeOwner(WAKE), expected);
    assert.equal(seen.requests.length, 1);
  }
});

test("a dispatch whose reply was lost stays unconfirmed even if the thread is archived meanwhile", async t => {
  const f = wakeFixture(t);
  transport({ reply: () => { f.db.exec("UPDATE orchestration_v2_projection_threads SET archived_at='now'"); return "close"; } });
  assert.equal(await wakeOwner(WAKE), "unconfirmed");
});

test("an unreadable database sends nothing", async t => {
  const f = fixture(t);
  assert.equal(await wakeOwner(WAKE), "unconfirmed");
  assert.deepEqual(f.calls(), []);
});

test("the first message to a ticket's thread says what it owns, from whichever workflow, and later ones do not", async t => {
  const f = wakeFixture(t), owner = "workflow-ticket:ABC-12";
  f.db.exec(`INSERT INTO orchestration_v2_projection_threads VALUES ('${owner}',NULL,NULL,'{"lineage":{"rootThreadId":"${owner}"}}');
    CREATE TABLE orchestration_v2_projection_messages (message_id TEXT, thread_id TEXT, role TEXT, payload_json TEXT);`);
  const put = (text, role = "user", thread = owner, id = "message:typed") => f.db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?,?,?,?)").run(id, thread, role, JSON.stringify({ text }));
  const seen = transport({ reply: request => { f.accept(request); return success({ sequence: 1 }); } });
  const last = () => seen.requests.at(-1).payload.text;
  const told = "About this thread: You own the delivery of Jira ticket ABC-12, and only this ticket.", queued = "message:conversation-watch:1";
  // Neither a person's message, also one that quotes the words, the agent's own words, another workflow message nor another
  // ticket's thread counts as having been told.
  put(told); put(told, "assistant", owner, queued); put("Released", "user", owner, queued); put(told.replace("-12", "-123"), "user", owner, queued); put(told, "user", "other", queued);
  assert.equal(await wakeOwner({ ...WAKE, owner }), "queued");
  assert.match(last(), /^\[Automated await-release[\s\S]*ABC-1 shipped in v1\.2\.3\n\nAbout this thread: You own the delivery of Jira ticket ABC-12, and only this ticket\./);
  assert.match(last(), /is not an approval: replies to people, merging and moving the ticket keep the approvals/);
  assert.match(last(), /add no watch or poll of your own/);
  await queueOwner(owner, ID, TEXT);
  assert.match(last(), /About this thread/, "also for a message that is no owner wake");
  put(last(), "user", owner, seen.requests.at(-1).payload.messageId);
  assert.equal(await wakeOwner({ ...WAKE, owner, event: "next" }), "queued");
  assert.doesNotMatch(last(), /About this thread/);
  // Earlier versions said it in the opening message.
  f.db.exec("DELETE FROM orchestration_v2_projection_messages");
  put("[Automated]\n\nYou own the delivery of Jira ticket ABC-12 (https://example.invalid/ABC-12), and only this ticket.", "user", owner, "message:" + owner);
  assert.equal(await wakeOwner({ ...WAKE, owner, event: "third" }), "queued");
  assert.doesNotMatch(last(), /About this thread/);
  assert.equal(await wakeOwner({ ...WAKE, event: "other" }), "queued");
  assert.doesNotMatch(last(), /About this thread/, "only a ticket's thread");
});

test("of two first messages at the same moment only one says what the thread owns", async t => {
  const f = wakeFixture(t), owner = "workflow-ticket:ABC-12";
  f.db.exec(`INSERT INTO orchestration_v2_projection_threads VALUES ('${owner}',NULL,NULL,'{"lineage":{"rootThreadId":"${owner}"}}');
    CREATE TABLE orchestration_v2_projection_messages (message_id TEXT, thread_id TEXT, role TEXT, payload_json TEXT);`);
  const seen = transport({ reply: request => {
    const { messageId, text } = request.payload;
    if (/event-0/.test(text)) return "close"; // T3 never got the very first one, so the next one has to say it
    f.accept(request);
    f.db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?,?,'user',?)").run(messageId, owner, JSON.stringify({ text }));
    return success({ sequence: 1 });
  } });
  const sent = await Promise.all([0, 1, 2].map(n => wakeOwner({ ...WAKE, owner, event: "e" + n, text: "event-" + n })));
  assert.deepEqual(sent, ["unconfirmed", "queued", "queued"]);
  assert.deepEqual(seen.requests.map(r => /About this thread/.test(r.payload.text)), [true, true, false]);
});

test("an oversized wake is cut to what the queue accepts", async t => {
  const f = wakeFixture(t);
  const seen = transport({ reply: request => { f.accept(request); return success({ sequence: 1 }); } });
  assert.equal(await wakeOwner({ ...WAKE, text: "\u{1f680}".repeat(20_000) }), "queued");
  assert.ok(seen.requests[0].payload.text.length <= 32_000);
});
