// Read-only snapshot of the workflow registry of a running stock T3 server of an accepted version (hosts.json).
// Sessions always come from the pinned stock 0.1.16 CLI.
// Usage: node registry.mjs <absolute-root> <expected-pid> <expected-port>
import { spawn } from "node:child_process"
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const HOSTS = new URL("./hosts.json", import.meta.url)
const CLI_VERSION = "0.1.16"
const SCOPE = "orchestration:read"
const LIMITS = { total: 30000, step: 10000, cli: 10000 }
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

const ok = condition => {
  if (!condition) throw Error("Rejected")
}

function owned(path, kind, mask) {
  const st = lstatSync(path)
  ok(kind === "directory" ? st.isDirectory() : st.isFile())
  ok(st.uid === process.getuid() && !(st.mode & mask))
  return st
}

function readOwned(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = fstatSync(fd)
    ok(st.isFile() && st.uid === process.getuid() && !(st.mode & 0o022) && st.size <= 65536)
    return readFileSync(fd, "utf8")
  } finally {
    closeSync(fd)
  }
}

// The checked T3 versions. A missing or wrong file accepts nothing.
function accepted() {
  const rows = JSON.parse(readFileSync(HOSTS, "utf8"))
  ok(Array.isArray(rows) && rows.length)
  for (const row of rows) {
    ok(typeof row?.version === "string" && /^\d+\.\d+\.\d+$/.test(row.version))
    ok(row.commit === null || (typeof row.commit === "string" && /^[0-9a-f]{40}$/.test(row.commit)))
  }
  return rows.map(row => row.version)
}

// Every path that the session token or the CLI depends on, checked together.
function identity(root, pid, port) {
  owned(root, "directory", 0o022)
  ok(realpathSync(root) === root)
  owned(join(root, "userdata"), "directory", 0o022)
  owned(join(root, "workflow-safety"), "directory", 0o077)
  owned(join(root, "workflow-safety", `stock-${CLI_VERSION}`), "directory", 0o022)
  const cli = join(root, "workflow-safety", `stock-${CLI_VERSION}`, "t3")
  const binary = owned(cli, "file", 0o022)
  ok(binary.mode & 0o100)
  const runtime = readOwned(join(root, "userdata", "server-runtime.json"))
  const server = JSON.parse(runtime)
  // A Linux service may listen on 0.0.0.0. Its published origin must still be loopback.
  ok(accepted().includes(server.serverVersion) && (server.host === "127.0.0.1" || server.host === "0.0.0.0"))
  ok(server.pid === pid && server.origin === `http://127.0.0.1:${port}`)
  ok(server.port === undefined || server.port === port)
  process.kill(pid, 0)
  return {
    cli,
    origin: server.origin,
    fingerprint: JSON.stringify([runtime, binary.dev, binary.ino, binary.size, binary.mtimeMs, binary.ctimeMs]),
  }
}

// The CLI gets its own process group, so a timeout also ends anything it started.
function run(cli, args, { cwd, env, timeout }) {
  return new Promise((done, fail) => {
    const child = spawn(cli, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "ignore"] })
    let out = ""
    let settled = false
    const finish = good => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (Number.isSafeInteger(child.pid) && child.pid > 1 && child.exitCode === null && child.signalCode === null) {
        try { process.kill(-child.pid, "SIGKILL") } catch {}
      }
      child.stdout.destroy()
      if (good) done(out)
      else fail(Error("CLI failed"))
    }
    const timer = setTimeout(() => finish(false), timeout)
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", chunk => {
      out += chunk
      if (out.length > 65536) finish(false)
    })
    child.on("error", () => finish(false))
    child.on("close", code => finish(code === 0))
  })
}

// Settles with the operation, or rejects on abort or after `ms`.
function bounded(operation, ms, signal) {
  operation.catch(() => {})
  return new Promise((done, fail) => {
    const stop = () => fail(Error("Timed out"))
    if (signal.aborted) return stop()
    const timer = setTimeout(stop, ms)
    signal.addEventListener("abort", stop, { once: true })
    operation.then(done, fail).finally(() => {
      clearTimeout(timer)
      signal.removeEventListener("abort", stop)
    })
  })
}

function connection(socket) {
  let serial = 0
  let dead = false
  let pending
  const drop = () => {
    dead = true
    pending?.fail(Error("Socket closed"))
  }
  socket.addEventListener("error", drop)
  socket.addEventListener("close", drop)
  socket.addEventListener("message", event => {
    try {
      const data = JSON.parse(event.data)
      for (const part of Array.isArray(data) ? data : [data]) {
        if (part._tag === "Defect") return pending?.fail(Error("Defect"))
        if (String(part.requestId) !== pending?.id) continue
        if (part._tag === "Chunk") pending.done(part.values[0])
        else if (part._tag === "Exit" && part.exit?._tag === "Success") pending.done(part.exit.value)
        else if (part._tag === "Exit") pending.fail(Error("Refused"))
      }
    } catch {
      pending?.fail(Error("Malformed"))
    }
  })
  return (tag, payload) =>
    new Promise((done, fail) => {
      ok(!dead)
      const id = String(++serial)
      pending = { id, done, fail }
      socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }))
    })
}

export function summarize(enabled, snapshot) {
  const { definition, workflows, problems } = snapshot
  ok(Number.isSafeInteger(definition?.revision) && definition.revision >= 0)
  ok(definition.problem === null || typeof definition.problem === "string")
  ok(problems === undefined || Array.isArray(problems))
  ok(Array.isArray(workflows))
  const names = []
  const triggered = []
  for (const { name, version, triggers } of workflows) {
    ok(typeof name === "string" && NAME.test(name) && Number.isSafeInteger(version) && version >= 0)
    ok(triggers === undefined || Array.isArray(triggers))
    names.push(`${name}@${version}`)
    if (triggers?.length) triggered.push(`${name}@${version}`)
  }
  ok(new Set(names).size === names.length)
  return {
    enabled,
    revision: definition.revision,
    problem: definition.problem !== null || Boolean(problems?.length),
    names: names.sort(),
    triggered: triggered.sort(),
  }
}

export async function registry({ root, pid, port }, options = {}) {
  const {
    env = process.env,
    fetch = globalThis.fetch,
    WebSocket = globalThis.WebSocket,
    signal: external,
    limits = LIMITS,
  } = options
  ok(typeof root === "string" && isAbsolute(root) && resolve(root) === root && env.T3CODE_HOME === root)
  ok(Number.isSafeInteger(pid) && pid > 1 && Number.isSafeInteger(port) && port > 0 && port < 65536)
  const signal = AbortSignal.any([AbortSignal.timeout(limits.total), ...(external ? [external] : [])])
  const server = identity(root, pid, port)
  const same = () => ok(identity(root, pid, port).fingerprint === server.fingerprint)
  const childEnv = { ...env }
  delete childEnv.VITE_DEV_SERVER_URL
  const cli = args => run(server.cli, args, { cwd: root, env: childEnv, timeout: limits.cli })
  const step = operation => bounded(operation, limits.step, signal)

  let session
  let socket
  let result
  try {
    signal.throwIfAborted()
    // Not raced against the signal: an issued session must be known so it can be revoked.
    session = JSON.parse(await cli([
      "auth", "session", "issue", "--ttl", "60s", "--label", "Workflow registry snapshot",
      "--scope", SCOPE, "--json",
    ]))
    ok(typeof session.token === "string" && session.token && typeof session.sessionId === "string")
    ok(Array.isArray(session.scopes) && session.scopes.length === 1 && session.scopes[0] === SCOPE)
    signal.throwIfAborted()
    same()
    const response = await step(fetch(`${server.origin}/api/auth/websocket-ticket/rpc`, {
      method: "POST",
      headers: { Authorization: `Bearer ${session.token}`, "x-t3-orchestration-protocol": "2" },
      signal,
      redirect: "error",
    }))
    ok(response.ok)
    const { ticket } = await step(response.json())
    ok(typeof ticket === "string" && ticket)
    socket = new WebSocket(
      `${server.origin.replace("http:", "ws:")}/ws?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket)}`,
    )
    const rpc = connection(socket)
    await step(new Promise((done, fail) => {
      socket.addEventListener("open", done)
      socket.addEventListener("error", fail)
      socket.addEventListener("close", fail)
    }))
    const enabled = async () => {
      const settings = await step(rpc("server.getSettings", {}))
      ok(typeof settings?.workflowsEnabled === "boolean")
      return settings.workflowsEnabled
    }
    const before = await enabled()
    const snapshot = await step(rpc("workflows.subscribe", {}))
    ok((await enabled()) === before)
    result = summarize(before, snapshot)
    same()
  } finally {
    try {
      socket?.close()
    } catch {}
    // A revoke failure replaces any result or earlier error.
    if (typeof session?.sessionId === "string" && /^[^-]/.test(session.sessionId))
      await cli(["auth", "session", "revoke", session.sessionId])
  }
  same()
  return result
}

export async function main(args, options = {}) {
  const { stdout = process.stdout, stderr = process.stderr, ...rest } = options
  try {
    ok(args.length === 3 && /^[1-9]\d*$/.test(args[1]) && /^[1-9]\d*$/.test(args[2]))
    const result = await registry({ root: args[0], pid: Number(args[1]), port: Number(args[2]) }, rest)
    stdout.write(JSON.stringify(result) + "\n")
    return 0
  } catch {
    // Fixed text: errors can carry paths, tickets or server data.
    stderr.write("Registry snapshot failed\n")
    return 1
  }
}

const invoked = () => {
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
}

if (invoked()) {
  const abort = new AbortController()
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, () => abort.abort())
  process.exitCode = await main(process.argv.slice(2), { signal: abort.signal })
  // A server that never answers the socket close must not keep the process alive.
  setTimeout(() => process.exit(), 1000).unref()
}
