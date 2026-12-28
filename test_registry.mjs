// Self-contained: temporary roots, a stub CLI and fake transports. No server is started.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { main, registry, summarize } from "./registry.mjs"

const SCRIPT = fileURLToPath(new URL("./registry.mjs", import.meta.url))
const PORT = 41999
const SECRETS = ["TOKEN-SECRET", "TICKET-SECRET", "SESSION-SECRET", "PROBLEM-SECRET", "PATH-SECRET"]
// Leave the CLI its stock startup allowance. Timeout probes set their own bounds.
const LIMITS = { total: 30000, step: 250, cli: 10000 }

const workflows = [
  { name: "zeta", version: 2, triggers: [{ kind: "every" }], path: "/PATH-SECRET" },
  { name: "alpha", version: 1, triggers: [] },
  { name: "alpha", version: 3 },
]
const goodSnapshot = { definition: { revision: 2, problem: null }, workflows, runs: ["PATH-SECRET"] }

function fixture(t, { issue, revoke = "exit 0", runtime = {} } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "registry-test-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const stock = join(root, "workflow-safety", "stock-0.1.16")
  mkdirSync(join(root, "userdata"), { mode: 0o700 })
  mkdirSync(stock, { recursive: true, mode: 0o700 })
  const log = join(root, "cli.log")
  const cli = join(stock, "t3")
  const session = JSON.stringify({ token: "TOKEN-SECRET", sessionId: "SESSION-SECRET", scopes: ["orchestration:read"] })
  writeFileSync(cli, `#!/bin/sh
echo "$*" >> '${log}'
case "$3" in
issue) ${issue ?? `echo '${session}'`} ;;
revoke) ${revoke} ;;
esac
`, { mode: 0o700 })
  const runtimeFile = join(root, "userdata", "server-runtime.json")
  const server = {
    serverVersion: "0.1.16", host: "127.0.0.1", port: PORT, pid: process.pid,
    origin: `http://127.0.0.1:${PORT}`, ...runtime,
  }
  writeFileSync(runtimeFile, JSON.stringify(server), { mode: 0o600 })
  return {
    root, cli, stock, runtimeFile, server,
    args: { root, pid: process.pid, port: PORT },
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
  }
}

// `reply` returns the frame for one request, or undefined to stay silent.
function transport({ snapshot = goodSnapshot, settings = [false, false], reply, status = true, fail } = {}) {
  const seen = { requests: [], fetches: [], urls: [], closed: 0 }
  const answers = [...settings]
  const defaultReply = request =>
    request.tag === "server.getSettings"
      ? { _tag: "Exit", exit: { _tag: "Success", value: { workflowsEnabled: answers.shift() } } }
      : { _tag: "Chunk", values: [snapshot] }
  class Socket extends EventTarget {
    constructor(url) {
      super()
      seen.urls.push(url)
      queueMicrotask(() => this.dispatchEvent(new Event(fail === "open" ? "error" : "open")))
    }
    send(text) {
      const request = JSON.parse(text)
      seen.requests.push(request.tag)
      const frame = (reply ?? defaultReply)(request, defaultReply)
      if (frame === undefined) return
      const data = typeof frame === "string" ? frame : JSON.stringify([{ requestId: request.id, ...frame }])
      queueMicrotask(() => this.dispatchEvent(Object.assign(new Event("message"), { data })))
    }
    close() {
      seen.closed++
    }
  }
  const fetch = async (url, init) => {
    seen.fetches.push({ url, init })
    if (fail === "fetch") throw Error("TOKEN-SECRET")
    if (fail === "hang") return new Promise(() => {})
    return { ok: status, json: async () => ({ ticket: "TICKET-SECRET" }) }
  }
  return { seen, options: { fetch, WebSocket: Socket, limits: LIMITS } }
}

async function invoke(f, t = transport(), extra = {}) {
  let out = ""
  let err = ""
  const code = await main([f.root, String(f.args.pid), String(f.args.port)], {
    env: { PATH: process.env.PATH, T3CODE_HOME: f.root },
    ...t.options,
    ...extra,
    stdout: { write: s => (out += s) },
    stderr: { write: s => (err += s) },
  })
  for (const secret of [...SECRETS, f.root]) assert.ok(!(out + err).includes(secret), "leak")
  return { code, out, err }
}

function failed(result) {
  assert.deepEqual(result, { code: 1, out: "", err: "Registry snapshot failed\n" })
}

const revoked = f => assert.equal(f.calls().at(-1), "auth session revoke SESSION-SECRET")

test("prints one compact object and revokes a read-only session", async t => {
  const f = fixture(t)
  const tr = transport({ settings: [true, true] })
  const result = await invoke(f, tr)
  assert.equal(result.code, 0)
  assert.equal(result.err, "")
  assert.equal(result.out,
    '{"enabled":true,"revision":2,"problem":false,"names":["alpha@1","alpha@3","zeta@2"],"triggered":["zeta@2"]}\n')
  assert.deepEqual(tr.seen.requests, ["server.getSettings", "workflows.subscribe", "server.getSettings"])
  assert.equal(f.calls().length, 2)
  assert.match(f.calls()[0], /^auth session issue --ttl 60s .* --scope orchestration:read --json$/)
  revoked(f)
  assert.equal(tr.seen.closed, 1)
  const [{ url, init }] = tr.seen.fetches
  assert.equal(url, `http://127.0.0.1:${PORT}/api/auth/websocket-ticket/rpc`)
  assert.equal(init.redirect, "error")
  assert.ok(tr.seen.urls[0].startsWith(`ws://127.0.0.1:${PORT}/ws?`))
})

test("a missing or wrong list of accepted versions accepts no server", async t => {
  const f = fixture(t)
  const copy = join(f.root, "registry.mjs")
  writeFileSync(copy, readFileSync(SCRIPT))
  const module = await import(pathToFileURL(copy).href)
  const list = join(f.root, "hosts.json")
  const row = { version: "0.1.16", commit: null }
  for (const text of [null, "", "{", "null", "[]", "{}", '"0.1.16"', '["0.1.16"]', ...[
    row, [{ version: "0.1.16" }], [{ ...row, commit: "64fe9a63" }], [row, { ...row, version: "*" }], [row, null],
  ].map(v => JSON.stringify(v))]) {
    if (text !== null) writeFileSync(list, text)
    const { options } = transport()
    await assert.rejects(module.registry(f.args, { env: { PATH: process.env.PATH, T3CODE_HOME: f.root }, ...options }), text ?? "missing")
  }
  assert.deepEqual(f.calls(), [])
  writeFileSync(list, JSON.stringify([row]))
  const { options } = transport()
  assert.equal((await module.registry(f.args, { env: { PATH: process.env.PATH, T3CODE_HOME: f.root }, ...options })).revision, 2)
})

test("reads every tested server with the pinned 0.1.16 CLI", async t => {
  for (const serverVersion of ["0.1.16", "0.1.17", "0.1.18"]) {
    const f = fixture(t, { runtime: { serverVersion } })
    assert.equal((await invoke(f, transport({ settings: [true, true] }))).code, 0)
    assert.equal(f.calls().length, 2)
    revoked(f)
  }
  const f = fixture(t, { runtime: { serverVersion: "0.1.17" } })
  renameSync(f.stock, join(f.root, "workflow-safety", "stock-0.1.17"))
  failed(await invoke(f))
  assert.deepEqual(f.calls(), [])
})

test("reports definition and legacy problems without their text", async t => {
  for (const snapshot of [
    { ...goodSnapshot, definition: { revision: 7, problem: "PROBLEM-SECRET" } },
    { ...goodSnapshot, definition: { revision: 7, problem: "" } },
    { ...goodSnapshot, problems: ["PROBLEM-SECRET"] },
  ]) {
    const result = await invoke(fixture(t), transport({ snapshot }))
    assert.equal(result.code, 0)
    assert.equal(JSON.parse(result.out).problem, true)
  }
})

test("rejects a malformed snapshot", () => {
  for (const change of [
    { definition: undefined },
    { definition: { revision: 2 } },
    { definition: { revision: "2", problem: null } },
    { definition: { revision: 2, problem: {} } },
    { problems: "x" },
    { workflows: undefined },
    { workflows: [{ name: "/PATH", version: 1 }] },
    { workflows: [{ name: "a", version: "1" }] },
    { workflows: [{ name: "a", version: 1, triggers: {} }] },
    { workflows: [workflows[0], workflows[0]] },
  ]) assert.throws(() => summarize(false, { ...goodSnapshot, ...change }), JSON.stringify(change))
})

test("revokes after every transport failure", async t => {
  const cases = {
    "ticket refused": { status: false },
    "fetch error": { fail: "fetch" },
    "fetch hang": { fail: "hang" },
    "socket error": { fail: "open" },
    "no reply": { reply: () => undefined },
    "failed exit": { reply: () => ({ _tag: "Exit", exit: { _tag: "Failure", cause: "PROBLEM-SECRET" } }) },
    "defect": { reply: () => ({ _tag: "Defect", defect: "PROBLEM-SECRET" }) },
    "bad frame": { reply: () => "PROBLEM-SECRET{" },
    "setting missing": { settings: [] },
    "setting changed": { settings: [false, true] },
    "stream ends empty": {
      reply: (request, normal) =>
        request.tag === "workflows.subscribe" ? { _tag: "Exit", exit: { _tag: "Success" } } : normal(request),
    },
  }
  for (const [label, options] of Object.entries(cases)) {
    await t.test(label, async t => {
      const f = fixture(t)
      failed(await invoke(f, transport(options)))
      revoked(f)
    })
  }
})

test("abort and total timeout still revoke", async t => {
  const f = fixture(t)
  const abort = new AbortController()
  setTimeout(() => abort.abort(), 50)
  failed(await invoke(f, transport({ fail: "hang" }), { signal: abort.signal, limits: { ...LIMITS, step: 4000 } }))
  revoked(f)
  const g = fixture(t)
  failed(await invoke(g, transport({ reply: () => undefined }), { limits: { total: 400, step: 4000, cli: 2000 } }))
  revoked(g)
})

test("fails closed when revoke fails", async t => {
  const f = fixture(t, { revoke: "echo TOKEN-SECRET >&2; exit 1" })
  failed(await invoke(f))
  revoked(f)
})

test("bad session output", async t => {
  const wide = JSON.stringify({ token: "TOKEN-SECRET", sessionId: "SESSION-SECRET", scopes: ["orchestration:read", "x"] })
  const f = fixture(t, { issue: `echo '${wide}'` })
  const tr = transport()
  failed(await invoke(f, tr))
  revoked(f)
  assert.equal(tr.seen.fetches.length, 0)
  for (const issue of ["echo TOKEN-SECRET", "exit 3", "sleep 20"]) {
    const g = fixture(t, { issue })
    const started = Date.now()
    // Wide enough for the first launch of a new script, which macOS delays.
    failed(await invoke(g, transport(), { limits: { ...LIMITS, cli: 2000 } }))
    assert.equal(g.calls().length, 1)
    assert.ok(Date.now() - started < 10000)
  }
})

test("rejects the wrong identity before running the CLI", async t => {
  const cases = {
    "newer version": { runtime: { serverVersion: "0.1.19" } },
    "older version": { runtime: { serverVersion: "0.1.15" } },
    "version suffix": { runtime: { serverVersion: "0.1.17-beta.1" } },
    "version list": { runtime: { serverVersion: ["0.1.17"] } },
    "missing version": { runtime: { serverVersion: undefined } },
    "0.1.17 on another host": { runtime: { serverVersion: "0.1.17", host: "192.168.0.10" } },
    host: { runtime: { host: "192.168.0.10" } },
    "any interface, remote origin": { runtime: { host: "0.0.0.0", origin: `http://192.168.0.10:${PORT}` } },
    "any interface, other port": { runtime: { host: "0.0.0.0", origin: `http://127.0.0.1:${PORT + 1}` } },
    origin: { runtime: { origin: `http://example.invalid:${PORT}` } },
    "file pid": { runtime: { pid: process.pid + 1 } },
    "file port": { runtime: { port: PORT + 1 } },
    "dead pid": { runtime: { pid: 2 ** 30 }, mutate: f => (f.args.pid = 2 ** 30) },
    "expected pid": { mutate: f => (f.args.pid += 1) },
    "expected port": { mutate: f => (f.args.port += 1) },
    "writable CLI": { mutate: f => chmodSync(f.cli, 0o722) },
    "not executable": { mutate: f => chmodSync(f.cli, 0o600) },
    "open safety directory": { mutate: f => chmodSync(join(f.root, "workflow-safety"), 0o755) },
    "linked CLI": {
      mutate: f => {
        renameSync(f.cli, f.cli + ".real")
        symlinkSync(f.cli + ".real", f.cli)
      },
    },
    "linked directory": {
      mutate: f => {
        renameSync(f.stock, f.stock + ".real")
        symlinkSync(f.stock + ".real", f.stock)
      },
    },
    "linked runtime": {
      mutate: f => {
        renameSync(f.runtimeFile, f.runtimeFile + ".real")
        symlinkSync(f.runtimeFile + ".real", f.runtimeFile)
      },
    },
    "writable runtime": { mutate: f => chmodSync(f.runtimeFile, 0o666) },
  }
  for (const [label, { runtime, mutate }] of Object.entries(cases)) {
    await t.test(label, async t => {
      const f = fixture(t, { runtime })
      mutate?.(f)
      failed(await invoke(f))
      assert.deepEqual(f.calls(), [])
    })
  }
})

test("accepts a Linux service primary on every interface with its own loopback origin", async t => {
  for (const serverVersion of ["0.1.16", "0.1.17"]) {
    const f = fixture(t, { runtime: { serverVersion, host: "0.0.0.0" } })
    const tr = transport()
    const result = await invoke(f, tr)
    assert.equal(result.code, 0)
    assert.equal(JSON.parse(result.out).revision, 2)
    assert.deepEqual(tr.seen.fetches.map(x => x.url), [`http://127.0.0.1:${PORT}/api/auth/websocket-ticket/rpc`])
    revoked(f)
  }
})

test("rejects a root other than T3CODE_HOME, and a linked root", async t => {
  const f = fixture(t)
  await assert.rejects(registry(f.args, { env: { T3CODE_HOME: join(f.root, "other") }, ...transport().options }))
  const link = f.root + "-link"
  symlinkSync(f.root, link)
  t.after(() => rmSync(link))
  await assert.rejects(registry({ ...f.args, root: link }, { env: { T3CODE_HOME: link }, ...transport().options }))
  assert.deepEqual(f.calls(), [])
})

test("rejects a server replaced during the read", async t => {
  const f = fixture(t)
  const tr = transport({
    reply: (request, normal) => {
      if (request.tag === "workflows.subscribe")
        writeFileSync(f.runtimeFile, JSON.stringify({ ...f.server, startedAt: "later" }))
      return normal(request)
    },
  })
  failed(await invoke(f, tr))
  revoked(f)
})

test("rejects a switch between tested versions during the read", async t => {
  const f = fixture(t)
  const tr = transport({
    reply: (request, normal) => {
      if (request.tag === "workflows.subscribe")
        writeFileSync(f.runtimeFile, JSON.stringify({ ...f.server, serverVersion: "0.1.17" }))
      return normal(request)
    },
  })
  failed(await invoke(f, tr))
  revoked(f)
})

test("sends no token if the server changed while the session was issued", async t => {
  const session = JSON.stringify({ token: "TOKEN-SECRET", sessionId: "SESSION-SECRET", scopes: ["orchestration:read"] })
  const f = fixture(t, { issue: `echo ' ' >> "$T3CODE_HOME/userdata/server-runtime.json"; echo '${session}'` })
  const tr = transport()
  failed(await invoke(f, tr))
  revoked(f)
  assert.equal(tr.seen.fetches.length, 0)
})

test("command line: fixed failure output and nothing else", t => {
  const f = fixture(t)
  for (const args of [[], [f.root], [f.root, "1e3", "1"], [f.root, String(process.pid), "70000"], ["relative", "2", "3"]]) {
    const result = spawnSync(process.execPath, [SCRIPT, ...args], {
      env: { T3CODE_HOME: f.root }, encoding: "utf8", timeout: 10000,
    })
    assert.equal(result.status, 1)
    assert.equal(result.stdout, "")
    assert.equal(result.stderr, "Registry snapshot failed\n")
  }
  assert.deepEqual(f.calls(), [])
})
