// Queue one notice on a local owner thread through the local T3 orchestration RPC.
// The caller owns eligibility, authorization, the pending journal and replay.
// Stock T3 records RPC messages as createdBy "user" whatever the client sends,
// so the text itself must say that it is an automated notice.
import { spawn } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { t3home } from "../lib/worker-v1.ts";

const CLI_VERSION = "0.1.16";
const SCOPE = "orchestration:operate";
const STEP_MS = 10_000;
const OWNER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const DELIVERY = /^[0-9a-f]{64}$/;
const MAX_TEXT = 32_000;
// T3 and its providers treat a leading "/" or "$name" as a command, not a message.
const COMMAND = /^\s*[/\p{Sc}]/u;

function ok(condition: unknown): asserts condition {
  if (!condition) throw Error("Rejected");
}

function owned(path: string, kind: "directory" | "file", mask: number) {
  const st = lstatSync(path);
  ok(kind === "directory" ? st.isDirectory() : st.isFile());
  ok(st.uid === process.getuid!() && !(st.mode & mask));
  return st;
}

function readOwned(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    ok(st.isFile() && st.uid === process.getuid!() && !(st.mode & 0o022) && st.size <= 65536);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

// The server must be this very process, on loopback, beside the pinned CLI.
function identity(root: string) {
  ok(isAbsolute(root) && resolve(root) === root && realpathSync(root) === root);
  const safety = join(root, "workflow-safety");
  const stock = join(safety, `stock-${CLI_VERSION}`);
  owned(root, "directory", 0o022);
  owned(join(root, "userdata"), "directory", 0o022);
  owned(safety, "directory", 0o077);
  owned(stock, "directory", 0o022);
  const cli = join(stock, "t3");
  const binary = owned(cli, "file", 0o022);
  ok(binary.mode & 0o100);
  const runtime = readOwned(join(root, "userdata", "server-runtime.json"));
  const { host, pid, port, origin } = JSON.parse(runtime);
  ok(host === "127.0.0.1" && pid === process.pid);
  ok(Number.isSafeInteger(port) && port > 0 && port < 65536 && origin === `http://127.0.0.1:${port}`);
  return {
    cli, port: port as number,
    fingerprint: JSON.stringify([runtime, binary.dev, binary.ino, binary.size, binary.mtimeMs, binary.ctimeMs]),
  };
}

// The CLI gets its own process group, so a timeout also ends anything it started.
function run(cli: string, root: string, args: string[]) {
  return new Promise<string>((done, fail) => {
    const child = spawn(cli, args, {
      cwd: root, detached: true, stdio: ["ignore", "pipe", "ignore"],
      env: { HOME: homedir(), PATH: process.env.PATH, T3CODE_HOME: root },
    });
    let out = "";
    let settled = false;
    const finish = (good: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.pid && child.pid > 1 && child.exitCode === null && child.signalCode === null) {
        try { process.kill(-child.pid, "SIGKILL"); } catch {}
      }
      child.stdout.destroy();
      if (good) done(out);
      else fail(Error("CLI failed"));
    };
    const timer = setTimeout(() => finish(false), STEP_MS);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      out += chunk;
      if (out.length > 65536) finish(false);
    });
    child.on("error", () => finish(false));
    child.on("close", code => finish(code === 0));
  });
}

function bounded<A>(operation: Promise<A>) {
  return new Promise<A>((done, fail) => {
    const timer = setTimeout(() => fail(Error("Timed out")), STEP_MS);
    operation.then(done, fail).finally(() => clearTimeout(timer));
  });
}

const opened = (socket: WebSocket) => new Promise<void>((done, fail) => {
  socket.addEventListener("open", () => done());
  for (const type of ["error", "close"]) socket.addEventListener(type, () => fail(Error("Socket closed")));
});

// One request per socket. Only an explicit success carrying an event sequence counts.
const dispatch = (socket: WebSocket, payload: object) => new Promise<void>((done, fail) => {
  const refuse = () => fail(Error("Refused"));
  for (const type of ["error", "close"]) socket.addEventListener(type, refuse);
  socket.addEventListener("message", event => {
    try {
      const data = JSON.parse(event.data);
      for (const part of Array.isArray(data) ? data : [data]) {
        if (part._tag === "Defect") return refuse();
        if (part._tag !== "Exit" || String(part.requestId) !== "1") continue;
        const sequence = part.exit?._tag === "Success" ? part.exit.value?.sequence : undefined;
        return Number.isSafeInteger(sequence) && sequence >= 0 ? done() : refuse();
      }
    } catch { refuse(); }
  });
  socket.send(JSON.stringify({ _tag: "Request", id: "1", tag: "orchestration.dispatchCommand", payload, headers: [] }));
});

// The CLI would read a leading "-" as a flag.
const revocable = (id: unknown): id is string => typeof id === "string" && /^[^-]/.test(id);

async function deliver(owner: string, deliveryId: string, text: string, confirm?: () => void) {
  ok(typeof owner === "string" && OWNER.test(owner));
  ok(typeof deliveryId === "string" && DELIVERY.test(deliveryId));
  ok(typeof text === "string" && text.trim() && text.length <= MAX_TEXT);
  ok(text.isWellFormed() && !text.includes("\0") && !COMMAND.test(text));

  const root = t3home();
  const server = identity(root);
  const same = () => ok(identity(root).fingerprint === server.fingerprint);
  let session: { token?: unknown; sessionId?: unknown; scopes?: unknown } | undefined;
  let socket: WebSocket | undefined;
  try {
    session = JSON.parse(await run(server.cli, root, [
      "auth", "session", "issue", "--ttl", "60s", "--label", "Conversation watch notice", "--scope", SCOPE, "--json",
    ]));
    ok(typeof session?.token === "string" && session.token && revocable(session.sessionId));
    ok(Array.isArray(session.scopes) && session.scopes.length === 1 && session.scopes[0] === SCOPE);
    same();
    const response = await bounded(fetch(`http://127.0.0.1:${server.port}/api/auth/websocket-ticket/rpc`, {
      method: "POST",
      headers: { Authorization: `Bearer ${session.token}`, "x-t3-orchestration-protocol": "2" },
      signal: AbortSignal.timeout(STEP_MS),
      redirect: "error",
    }));
    ok(response.ok);
    const { ticket } = await bounded(response.json());
    ok(typeof ticket === "string" && ticket);
    same();
    socket = new WebSocket(
      `ws://127.0.0.1:${server.port}/ws?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket)}`,
    );
    await bounded(opened(socket));
    same();
    confirm?.();
    await bounded(dispatch(socket, {
      type: "message.dispatch",
      commandId: `command:conversation-watch:${deliveryId}`,
      messageId: `message:conversation-watch:${deliveryId}`,
      threadId: owner,
      text,
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
      dispatchMode: { type: "queue_after_active" },
      explicitQueue: true,
    }));
  } finally {
    try { socket?.close(); } catch {}
    // A failed revoke cannot undo the dispatch result. The session still expires after 60 seconds.
    if (revocable(session?.sessionId))
      await run(server.cli, root, ["auth", "session", "revoke", session.sessionId]).catch(() => {});
  }
}

// A rejection can follow an accepted dispatch, for example when the reply is lost.
// Replaying the same deliveryId and owner is safe because T3 keeps a receipt per commandId.
export async function queueOwner(owner: string, deliveryId: string, text: string, confirm?: () => void): Promise<void> {
  try {
    await deliver(owner, deliveryId, text, confirm);
  } catch {
    // Fixed text without a cause: errors can carry paths, tokens, tickets or server data.
    throw new Error("Owner notification failed");
  }
}
