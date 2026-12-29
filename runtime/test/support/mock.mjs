// Minimal stand-ins for the T3 workflow runtime (T3, Effect, Schema, ...) and for the CLIs the helpers call
// (exangelos, t3, gh, git). Effects are { run: async () => value }; `yield*` on one yields it to a driver.
// Time is simulated: sleep and wait move the clock, Date.now() reads it. Built on the reviewer's probe harness.
import cp from "node:child_process";
import { isOpen } from "../../lib/hours.ts";
import { checkNotes } from "./notes.mjs";
import { registerHooks, syncBuiltinESMExports } from "node:module";

export class Stop extends Error {
  constructor(kind, reason) {
    super(reason);
    this.kind = kind;
    this.reason = reason;
  }
}
const mk = (run) => ({ run, [Symbol.iterator]: function* () { return yield this; } });
const runE = async (e) => (typeof e?.run === "function" ? e.run() : e);
// The same Effect may be executed again after a durable wait.
const driveGen = (make) =>
  mk(async () => {
    const gen = make();
    let r = gen.next();
    while (!r.done) {
      let v;
      try {
        v = await runE(r.value);
      } catch (err) {
        r = gen.throw(err);
        continue;
      }
      r = gen.next(v);
    }
    return r.value;
  });
export const Effect = {
  gen: (f) => driveGen(f),
  fn: (f) => (...a) => driveGen(() => f(...a)),
  sync: (f) => mk(async () => f()),
  succeed: (v) => mk(async () => v),
  suspend: (f) => mk(async () => runE(f())),
  // As in the server's Effect: without `catch` the thrown text is hidden.
  try: (f) => mk(async () => {
    try { return typeof f === "function" ? f() : f.try(); }
    catch (cause) { throw typeof f === "function" ? new Error("An error occurred in Effect.try", { cause }) : f.catch(cause); }
  }),
  promise: (f) => mk(async () => f()),
  tryPromise: ({ try: t, catch: c }) => mk(async () => { try { return await t(); } catch (e) { throw c(e); } }),
  map: (e, f) => mk(async () => f(await runE(e))),
  asVoid: (e) => mk(async () => { await runE(e); }),
  fail: (err) => mk(async () => { throw err; }),
  sleep: (d) => mk(async () => { toMs(d); }),
  forEach: (xs, f) => mk(async () => { const o = []; for (const x of xs) o.push(await runE(f(x))); return o; }),
  catch: (e, f) => mk(async () => { try { return await runE(e); } catch (error) { return runE(f(error)); } }),
  orElseSucceed: (e, f) => mk(async () => { try { return await runE(e); } catch { return f(); } }),
};
const S = (n) => ({ _s: n, Type: undefined });
export const Schema = { Union: () => S("Union"), Struct: () => S("Struct"), Literals: () => S("Lit"), String: S("String"), Number: S("Number"), Boolean: S("Boolean"), Void: S("Void"), Unknown: S("Unknown"), optional: S, Array: S, NullOr: S };
const none = { _tag: "None" };
const some = (value) => ({ _tag: "Some", value });
export const Option = { isNone: (o) => o._tag === "None", isSome: (o) => o._tag === "Some" };
export const Duration = { millis: (n) => ({ ms: n }) };
export const Schedule = { exponential: () => ({}) };
const UNITS = { second: 1e3, seconds: 1e3, minute: 60e3, minutes: 60e3, hour: 3600e3, hours: 3600e3, day: 86400e3, days: 86400e3 };
const toMs = (d) => {
  if (typeof d === "number") return d;
  if (d && typeof d.ms === "number") return d.ms;
  const m = /^(\d+)\s+(\w+)$/.exec(String(d));
  if (m && UNITS[m[2]]) return Number(m[1]) * UNITS[m[2]];
  throw new Error("unparsed duration " + JSON.stringify(d));
};

// A scenario is { now, wakes: [{ at, wake }], runs?, askChoice?(name, opts), agentValue?(name, opts, n) }.
// agentValue may return { __fail: "reason" } to make agent.try fail, and with { __fail, receipt } name what became of the turn.
// Scenario tests exercise the underlying workflows with unlimited simulated quota.
// The agent-limits suite exercises the real adapter with isolated files and a fake clock.
let hooks;
export function install({ liveRegistry = false } = {}) {
  globalThis.__deliverConversation = async d => {
    // Like deliverMatch, it checks the subscription itself. The caller does not.
    const topic = [...sc().store ?? []].find(([key]) => key === `conversation-watch/topics/${d.run}/${d.owner}`)?.[1];
    if (!topic?.enabled) return "changed";
    if (topic.intent !== d.intent) return "reworded";
    if (d.hours && !isOpen(Date.now(),d.hours)) return "closed";
    (activeWorld.deliveries ??= []).push(d);
    return activeWorld.delivery?.(d) ?? "queued";
  };
  // Owner wake-ups a scenario caused. `world.ownerWake` can answer "unavailable" or "unconfirmed".
  globalThis.__wakeOwner = o => {
    (activeWorld.wakes ??= []).push(o);
    return activeWorld.ownerWake?.(o) ?? "queued";
  };
  hooks ??= registerHooks({ resolve(specifier, context, next) {
    if (specifier === "./conversation-watch-support/delivery.ts") return {
      shortCircuit: true,
      url: "data:text/javascript,export const deliverMatch=d=>globalThis.__deliverConversation(d)",
    };
    if (specifier.endsWith("/owner-wake-v1.ts")) return {
      shortCircuit: true,
      url: "data:text/javascript,export const wakeOwner=async o=>globalThis.__wakeOwner(o)",
    };
    if (!liveRegistry && specifier.endsWith("/retirement-registry.ts")) return {
      shortCircuit: true,
      url: "data:text/javascript,export const registry=()=>new Set()",
    };
    if (specifier.endsWith("/agent-limits-v1.ts")) return {
      shortCircuit: true,
      url: "data:text/javascript,export const limitedAgent=host=>host.agent,providerOf=()=>'',quotaLow=()=>false",
    };
    return next(specifier, context);
  }});
  globalThis.__LOG = [];
  const sc = () => globalThis.__SC;
  const ev = (kind, name, data) => globalThis.__LOG.push({ t: new Date(sc().now).toISOString(), kind, name, ...data });
  Date.now = () => sc().now;
  let agentN = 0;
  const T3 = {
    workflow: (name, opts, body) => ({ name, opts, body }),
    step: (name, opts, eff) => mk(async () => { const v = await runE(eff); ev("step", name, { value: v }); return v; }),
    // One run at a time here, so a place in a pool is always free. The log tells what ran inside.
    within: (pool, opts, body) => mk(async () => { ev("within", pool, opts); try { return await runE(body); } finally { ev("within.end", pool, {}); } }),
    subject: (s) => mk(async () => { ev("subject", JSON.stringify(s), { subject: s }); }),
    title: (t) => mk(async () => { ev("title", t, {}); }),
    tags: (t) => mk(async () => { ev("tags", JSON.stringify(t), { tags: t }); }),
    stop: (reason) => mk(async () => { throw new Stop("stop", reason); }),
    skip: (reason) => mk(async () => { throw new Stop("skip", reason); }),
    runs: (q) => mk(async () => { ev("runs", JSON.stringify(q), {}); return sc().runs ? sc().runs(q) : []; }),
    store: {
      entry: (key) => ({
        get: mk(async () => { const m = (sc().store ??= new Map()); return m.has(key) ? some(m.get(key)) : none; }),
        set: (v) => mk(async () => { (sc().store ??= new Map()).set(key, v); ev("store.set", key, { v }); }),
        delete: mk(async () => { (sc().store ??= new Map()).delete(key); ev("store.delete", key, {}); }),
        // Atomic read-modify-write (the mock runs one step at a time, so a plain read then write is atomic here).
        update: (f) => mk(async () => {
          const m = (sc().store ??= new Map());
          const next = f(m.has(key) ? some(m.get(key)) : none);
          if (next === undefined) { m.delete(key); ev("store.delete", key, {}); return none; }
          m.set(key, next);
          ev("store.set", key, { v: next });
          return some(next);
        }),
      }),
      entries: (prefix) => mk(async () => [...(sc().store ??= new Map()).entries()].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => ({ key, value }))),
    },
    sleep: (name, d) => mk(async () => { const ms = toMs(d); ev("sleep", name, { ms }); sc().now += ms; }),
    ask: (name, o) => mk(async () => { const c = sc().askChoice?.(name, o) ?? null; ev("ask", name, { title: o.title, choices: o.choices, answer: c }); return c ? some(typeof c === "string" ? { choice: c } : c) : none; }),
    wait: (name, { channel, timeout }) => mk(async () => {
      const ms = toMs(timeout);
      const s = sc();
      const next = s.wakes.filter((w) => !w.taken).sort((a, b) => a.at - b.at)[0];
      if (next && next.at <= s.now + ms) {
        next.taken = true;
        if (next.at > s.now) s.now = next.at;
        ev("wait", name, { got: next.wake.events.map((e) => e.number), timeoutMs: ms });
        return some(next.wake);
      }
      s.now += ms;
      ev("wait", name, { got: null, timeoutMs: ms });
      return none;
    }),
  };
  T3.step.try = (name, opts, body) => mk(async () => {
    try { return { outcome: "done", value: await runE(T3.step(name, opts, body)) }; }
    catch (e) { return { outcome: "failed", reason: e.message }; }
  });
  const doAgent = (name, o) => mk(async () => {
    agentN++;
    const m = o.brief.match(/```json\n([\s\S]*?)\n```/);
    const evNums = m ? JSON.parse(m[1]).map((e) => e.number) : null;
    ev("agent", name, { ...(o.notAfter != null ? {notAfter:o.notAfter} : {}), model: o.model, fallback: o.fallback ?? null, timeout: o.timeout, reuseThread: o.thread ?? null, project: o.project ?? null, workspace: o.workspace ?? null, title: o.title ?? null, eventNumbersInBrief: evNums, brief: o.brief });
    const value = name.startsWith("route-events-") && activeWorld?.classify
      ? activeWorld.classify(o.brief, o) : sc().agentValue?.(name, o, agentN) ?? { report: true, summary: `summary#${agentN}`, questions: [], verified: true, detail: "" };
    return { thread: o.thread ?? { threadId: "thr-" + agentN }, value };
  });
  T3.agent = Object.assign((n, o) => mk(async () => {
    const d = await runE(doAgent(n, o));
    if (d.value?.__fail) throw new Error(d.value.__fail);
    return d;
  }), {
    try: (n, o) => mk(async () => {
      const d = await runE(doAgent(n, o));
      return d.value?.__fail ? { outcome: "failed", reason: d.value.__fail, receipt: { state: "finished", end: "cut", error: d.value.__fail, ...d.value.receipt } } : { outcome: "done", value: d.value, thread: d.thread };
    }),
  });
  Object.assign(globalThis, { T3, Effect, Schema, Option, Duration, Schedule });
}

// A failing command as Node's execFile reports it: separate streams, an exit code or a signal, and a message that
// echoes the command line. Thrown from world.exec; routeExec turns it into the callback's error.
export class ExecFailure extends Error {
  constructor(message, { stdout = "", stderr = message, exit = 1, signal = null, killed = false } = {}) {
    super(message);
    Object.assign(this, { stdout, stderr, exit, signal, killed });
  }
}
// What a mock option may return to make a command fail: a string (stderr, exit 1) or ExecFailure options.
const failure = (spec) => new ExecFailure(typeof spec === "string" ? spec : spec.stderr ?? "", typeof spec === "string" ? {} : spec);
// The daemon's --json refusal of a near-duplicate subscription: one JSON document on stdout, exit 1, nothing on stderr.
export const similarRefusal = (...ids) => ({
  stdout: JSON.stringify({ error: { _tag: "SimilarSubscriptions", similar: ids.map((id) => ({ id, parameters: {} })), message: `Nothing was created: ${ids.join(", ")}` } }),
  stderr: "",
});

// The CLIs: a small world with Exangelos subscriptions and T3 threads. `world.exec(cmd, args)` answers like the real ones.
export function makeWorld(opts = {}) {
  const w = {
    subs: [], // { id, connector, subject, wakeTarget, state }
    nextSub: 1, // subscriptions this world creates are sub_1, sub_2, ... whatever else is already listed
    threads: opts.threads ?? {}, // id -> [{ role, text }]
    calls: [],
    sendCount: 0,
    subscribeOutputHasSubject: opts.subscribeOutputHasSubject ?? true,
    subjectOf: opts.subjectOf ?? ((connector, args) => `${connector}:${String(args[0]).replace(/\W+/g, "").slice(-12)}`),
    gh: opts.gh ?? (() => ""),
    git: opts.git ?? (() => ""),
    refuseSubscribe: opts.refuseSubscribe ?? null, // (connector, args) => message | null
    runStatus: opts.runStatus ?? {}, // run id -> status, as `t3 workflow show` prints it; an id not listed does not exist
    runShowError: opts.runShowError ?? null, // string | ExecFailure options | (id) => either: makes `t3 workflow show` fail some other way
    runShowRaw: opts.runShowRaw ?? null, // (id, status) => stdout of a successful `t3 workflow show`
    threadMeta: {}, // id -> { busy: boolean }
    onShow: opts.onShow ?? null, // (world, id, shows) before each `t3 thread show`
    shows: 0,
  };
  const state = (id) => w.subs.find((s) => s.id === id);
  w.exec = (cmd, args) => {
    w.calls.push([cmd, ...args].join(" "));
    if (cmd === "exangelos") {
      const [c, ...rest] = args;
      if (c === "list") return JSON.stringify(w.subs);
      if (c === "subscribe") {
        const refusal = w.refuseSubscribe?.(rest[0], rest.slice(1));
        if (refusal) throw failure(refusal);
        const connector = rest[0];
        const targetAt = rest.indexOf("--target");
        const intentAt = rest.indexOf("--intent");
        const id = `sub_${w.nextSub++}`;
        const subject = w.subjectOf(connector, rest.slice(1));
        let wakeTarget = null;
        if (targetAt >= 0) {
          const [harness, sessionId] = rest[targetAt + 1].split(":");
          wakeTarget = { harness, sessionId: sessionId.replace(/^\/+/, "") };
        }
        w.subs.push({ id, connector, subject, wakeTarget, intent: intentAt >= 0 ? rest[intentAt + 1] : "", state: { _tag: "Active" }, args: rest.slice(1) });
        return JSON.stringify(w.subscribeOutputHasSubject ? { id, subject } : { id });
      }
      if (c === "show") {
        const s = state(rest[0]);
        if (!s) throw new Error("no such subscription " + rest[0]);
        return JSON.stringify({ subscription: { id: s.id, state: s.state, wakeTarget: s.wakeTarget,
          // the baseline the Jira connector reads on its first poll
          ...(s.connector === "jira" ? { cursor: s.cursor ?? JSON.stringify({ v: 2, values: { fixVersions: JSON.stringify(opts.fixVersions ?? []) } }) } : {}) } });
      }
      if (c === "retarget") {
        const s = state(rest[0]);
        if (!s) throw new Error("no such subscription " + rest[0]);
        if (rest.includes("--pull-only")) { delete s.wakeTarget; return JSON.stringify(s); }
        const [harness, sessionId] = rest[rest.indexOf("--target") + 1].split(":");
        s.wakeTarget = { harness, sessionId: sessionId.replace(/^\/+/, "") };
        return "";
      }
      if (c === "cancel") {
        const s = state(rest[0]);
        if (!s) throw new Error("no such subscription " + rest[0]);
        s.state = { _tag: "Cancelled" };
        return "";
      }
      return ""; // ack, renew, resume
    }
    if (cmd === "t3") {
      const [group, sub, id, ...more] = args;
      if (group === "thread" && sub === "show") {
        if (!(id in w.threads)) throw new Error("no thread " + id);
        w.shows++;
        w.onShow?.(w, id, w.shows);
        const busy = !!w.threadMeta[id]?.busy;
        return JSON.stringify({ thread: { threadId: id, status: busy ? "running" : "completed", activeRunId: busy ? "run:x" : null }, messages: w.threads[id] });
      }
      if (group === "thread" && sub === "send") {
        (w.threads[id] ??= []).push({ role: "user", text: more[0] });
        w.sendCount++;
        return "Sent.";
      }
      if (group === "thread" && sub === "list") return "[]";
      if (group === "workflow" && sub === "show") {
        const broken = typeof w.runShowError === "function" ? w.runShowError(id) : w.runShowError;
        if (broken) throw failure(broken);
        if (!(id in w.runStatus)) throw failure({ stdout: "", stderr: `Workflow run ${id} was not found.`, exit: 1 });
        if (w.runShowRaw) return w.runShowRaw(id, w.runStatus[id]);
        return JSON.stringify({ run: { runId: id, status: w.runStatus[id] }, steps: [] });
      }
      throw new Error("unexpected t3 " + args.join(" "));
    }
    if (cmd === "gh") return w.gh(args);
    if (cmd === "git") return w.git(args);
    throw new Error("unexpected command " + cmd);
  };
  return w;
}

// Route node:child_process.execFile to the world. Imported helpers read the binding at call time, so syncing is enough.
let activeWorld;
export function routeExec(world) {
  activeWorld = world;
  cp.execFile = (cmd, args, _opts, cb) => {
    if (!world.inspectReplay && cmd === "/usr/bin/sqlite3" && args[0] === "-readonly" &&
        args.at(-1)?.startsWith("SELECT EXISTS(SELECT 1 FROM workflow_steps ")) {
      return queueMicrotask(() => cb(null, "0", ""));
    }
    if (cmd === "/usr/bin/sqlite3" && world.calls && args.at(-1)?.startsWith("SELECT 1 FROM workflow_runs")) return queueMicrotask(() => cb(null, "1", ""));
    world.onExec?.(cmd, args, _opts);
    world.env = _opts?.env ?? {};
    let out;
    try {
      out = world.exec(cmd.split("/").pop(), args);
    } catch (e) {
      const stderr = e.stderr ?? String(e.message);
      // like Node: the error carries the exit code, the signal, the killed flag and a message that echoes the command line
      const err = Object.assign(new Error(`Command failed: ${cmd} ${args.join(" ")}\n${stderr}`), { code: "exit" in e ? e.exit : (e.code ?? 1), signal: e.signal ?? null, killed: e.killed ?? false });
      return queueMicrotask(() => cb(err, e.stdout ?? "", stderr));
    }
    queueMicrotask(() => cb(null, out, ""));
  };
  syncBuiltinESMExports();
}

export function workflowOf(mod, name) {
  const found = Object.keys(mod).filter((key) => key.replace(/V\d+$/, "") === name);
  if (found.length !== 1) throw new Error(`Expected one export for ${name}, found ${found.join(", ") || "none"}`);
  const workflow = mod[found[0]], number = /V(\d+)$/.exec(found[0])?.[1];
  if (number && Number(number) !== workflow.opts.version) throw new Error(`${found[0]} is registered as version ${workflow.opts.version}`);
  return workflow;
}

export async function runWorkflow(modPath, exportName, payload, scenario, runId = "run-A") {
  globalThis.__SC = scenario;
  globalThis.__LOG = [];
  const mod = await import(modPath);
  const wf = workflowOf(mod, exportName);
  let result, stopped = null, error = null;
  try {
    result = await runE(wf.body(payload, { id: runId }));
  } catch (e) {
    if (e instanceof Stop) stopped = { kind: e.kind, reason: e.reason };
    else error = String(e.stack ?? e.message ?? e);
  }
  if (wf.opts.onEnd) {
    try { await runE(wf.opts.onEnd(payload, { id: runId })); globalThis.__LOG.push({ kind: "onEnd", name: "ran" }); }
    catch (e) { globalThis.__LOG.push({ kind: "onEnd", name: "threw " + e.message }); }
  }
  checkNotes(globalThis.__LOG);
  return { result, stopped, error, log: globalThis.__LOG, opts: wf.opts };
}

export const wake = (n, type, extra = {}, sub = "sub_1") => ({ subscription: sub, source: "exangelos", reason: "Events", events: [{ number: n, type, summary: type + n, ...extra }], through: n });
export const manual = (n, type, extra = {}, sub = "sub_1") => ({ ...wake(n, type, extra, sub), source: "manual" });
export const names = (r, kind) => r.log.filter((l) => l.kind === kind).map((l) => l.name);
