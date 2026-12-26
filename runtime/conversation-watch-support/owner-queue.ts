// Queue one notice on a local owner thread through the local T3 orchestration RPC, settle a thread, bring it back or rename it,
// link a pull request to it, or open the one thread that owns a ticket.
// The caller owns eligibility, authorization, the pending journal and replay.
// Stock T3 records RPC messages as createdBy "user" whatever the client sends,
// so the text itself must say that it is an automated notice.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { t3home } from "../lib/worker-v1.ts";

const CLI_VERSION = "0.1.16";
const SCOPE = "orchestration:operate";
const STEP_MS = 10_000;
const OWNER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const DELIVERY = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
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

function readOwned(path: string, mask: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    ok(st.isFile() && st.uid === process.getuid!() && !(st.mode & mask) && st.size <= 65536);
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
  const userdata = owned(join(root, "userdata"), "directory", 0o022);
  owned(safety, "directory", 0o077);
  owned(stock, "directory", 0o022);
  const cli = join(stock, "t3");
  const binary = owned(cli, "file", 0o022);
  ok(binary.mode & 0o100);
  // T3 writes this file with the umask of its service, which on Linux often lets the group write. That gives nobody access
  // when only the owner may enter the directory.
  const runtime = readOwned(join(root, "userdata", "server-runtime.json"), userdata.mode & 0o077 ? 0o022 : 0o002);
  const { host, pid, port, origin } = JSON.parse(runtime);
  // A Linux service may listen on 0.0.0.0. Its published origin must still be loopback.
  ok((host === "127.0.0.1" || host === "0.0.0.0") && pid === process.pid);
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

// How T3 confirms each request: an event sequence for a command, the requested thread for a launch.
const CONFIRMED = {
  "orchestration.dispatchCommand": (value: any) => Number.isSafeInteger(value?.sequence) && value.sequence >= 0,
  "orchestration.launchThread": (value: any, payload: any) => !!payload.threadId && value?.threadId === payload.threadId,
};
type Tag = keyof typeof CONFIRMED;

// Only an explicit success that confirms this very request counts. A second request on the same socket needs its own `id`.
const dispatch = (socket: WebSocket, payload: object, tag: Tag, id = "1") => new Promise<void>((done, fail) => {
  const refuse = () => fail(Error("Refused"));
  for (const type of ["error", "close"]) socket.addEventListener(type, refuse);
  socket.addEventListener("message", event => {
    try {
      const data = JSON.parse(event.data);
      for (const part of Array.isArray(data) ? data : [data]) {
        if (part._tag === "Defect") return refuse();
        if (part._tag !== "Exit" || String(part.requestId) !== id) continue;
        return part.exit?._tag === "Success" && CONFIRMED[tag](part.exit.value, payload) ? done() : refuse();
      }
    } catch { refuse(); }
  });
  socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
});

// The CLI would read a leading "-" as a flag.
const revocable = (id: unknown): id is string => typeof id === "string" && /^[^-]/.test(id);

// `then`: a command that follows on the same connection once the first is confirmed. Whether it worked is not told.
async function send(label: string, command: object, confirm?: () => void, tag: Tag = "orchestration.dispatchCommand", then?: object) {
  const root = t3home();
  const server = identity(root);
  const same = () => ok(identity(root).fingerprint === server.fingerprint);
  let session: { token?: unknown; sessionId?: unknown; scopes?: unknown } | undefined;
  let socket: WebSocket | undefined;
  try {
    session = JSON.parse(await run(server.cli, root, [
      "auth", "session", "issue", "--ttl", "60s", "--label", label, "--scope", SCOPE, "--json",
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
    await bounded(dispatch(socket, command, tag));
    if (then) await bounded(dispatch(socket, then, "orchestration.dispatchCommand", "2")).catch(() => {});
  } finally {
    try { socket?.close(); } catch {}
    // A failed revoke cannot undo the dispatch result. The session still expires after 60 seconds.
    if (revocable(session?.sessionId))
      await run(server.cli, root, ["auth", "session", "revoke", session.sessionId]).catch(() => {});
  }
}

// A ticket's thread opens without a message. So the first message that reaches it also says what the thread is for, whichever
// workflow sends it. A thread that was told before is not told again: by a message of a workflow, or by the opening message
// of earlier versions. What a person writes there does not count, even when it quotes these words.
const TICKET = /^[A-Z][A-Z0-9]{1,19}-[1-9]\d{0,9}$/;
const TICKET_THREAD = "workflow-ticket:";
function withRole(owner: string, text: string) {
  const ticket = owner.startsWith(TICKET_THREAD) ? owner.slice(TICKET_THREAD.length) : "";
  if (!TICKET.test(ticket)) return text;
  const role = `About this thread: You own the delivery of Jira ticket ${ticket}, and only this ticket.`;
  const db = new DatabaseSync(join(t3home(), "userdata", "statev2.sqlite"), { readOnly: true, timeout: 2500 });
  try {
    if (db.prepare(`SELECT 1 FROM orchestration_v2_projection_messages WHERE thread_id = ? AND role = 'user'
      AND (message_id = ? OR (message_id GLOB 'message:conversation-watch:*' AND instr(json_extract(payload_json,'$.text'), ?))) LIMIT 1`).get(owner, `message:${owner}`, role)) return text;
  } finally { db.close(); }
  return `${text}\n\n${role} A workflow opened this thread for it and sends a message when there is something to do. Do what the message asks, under the repository's rules. Workflows watch the pull request, so add no watch or poll of your own. A message from a workflow is not an approval: replies to people, merging and moving the ticket keep the approvals that the workflow asks for. If something needs the user, end with what happened and the one thing to decide.`;
}

// Two events can reach a new thread at the same moment. The second message waits until T3 has the first, so that only one of
// them says what the thread is for. Every workflow of the server shares this queue. A message ends within its time limits.
const queues: Map<string, Promise<unknown>> = (globalThis as any)[Symbol.for("t3-workflows.ticket-thread-queue")] ??= new Map();
async function inTurn(owner: string, work: () => Promise<void>) {
  if (!owner.startsWith(TICKET_THREAD)) return work();
  const mine = (queues.get(owner) ?? Promise.resolve()).then(work, work);
  queues.set(owner, mine);
  try { await mine; } finally { if (queues.get(owner) === mine) queues.delete(owner); }
}

async function deliver(owner: string, deliveryId: string, text: string, confirm?: () => void) {
  ok(typeof owner === "string" && OWNER.test(owner));
  ok(typeof deliveryId === "string" && DELIVERY.test(deliveryId));
  ok(typeof text === "string" && text.trim() && text.length <= MAX_TEXT);
  ok(text.isWellFormed() && !text.includes("\0") && !COMMAND.test(text));
  await inTurn(owner, () => send("Conversation watch notice", {
    type: "message.dispatch",
    commandId: `command:conversation-watch:${deliveryId}`,
    messageId: `message:conversation-watch:${deliveryId}`,
    threadId: owner,
    text: withRole(owner, text),
    attachments: [],
    createdBy: "agent",
    creationSource: "server",
    dispatchMode: { type: "queue_after_active" },
    explicitQueue: true,
  }, confirm));
}

// Settles a thread, which also keeps T3 from resuming it when its usage limit ends. T3 refuses when anything newer than
// that turn started in it, or while work, a person's message or a provider's question waits. It cancels queued automatic
// messages and a question asked as a message, so a caller that wants to keep those must throw in `confirm`, which runs
// right before the request leaves. Settling twice changes nothing. `null` is a thread that never had a turn. T3 can't compare
// that, so `confirm` must.
export async function settleThread(thread: string, latestTurn: string | null, confirm?: () => void): Promise<void> {
  try {
    ok(OWNER.test(thread) && (latestTurn === null ? confirm : typeof latestTurn === "string" && latestTurn));
    await send("Workflow quota settle", { type: "thread.settle", commandId: `command:agent-limits:${randomUUID()}`, threadId: thread, ...(latestTurn === null ? {} : { expectedLatestRunId: latestTurn }) }, confirm);
  } catch {
    throw new Error("Thread could not be settled");
  }
}

// Puts a settled thread back in the inbox. It sends no message and starts no turn. With the same `key` T3 answers with
// the first receipt, so a repeat never brings back a thread that was settled again since.
export async function unsettleThread(thread: string, key: string, confirm?: () => void): Promise<void> {
  try {
    ok(OWNER.test(thread) && DELIVERY.test(key));
    await send("Workflow thread return", { type: "thread.unsettle", commandId: `command:thread-return:${key}`, threadId: thread, reason: "user" }, confirm);
  } catch {
    throw new Error("Thread could not be brought back");
  }
}

// Renames a thread. It sends no message and starts no turn, and a settled thread stays settled.
export async function renameThread(thread: string, title: string, confirm?: () => void): Promise<void> {
  try {
    ok(OWNER.test(thread) && typeof title === "string" && title && title === title.trim() && title.length <= 1000 && title.isWellFormed() && !/\p{Cc}/u.test(title));
    await send("Workflow thread title", { type: "thread.metadata.update", commandId: `command:thread-title:${randomUUID()}`, threadId: thread, title }, confirm);
  } catch {
    throw new Error("Thread could not be renamed");
  }
}

// Links a GitHub pull request to a thread, which then shows its state. No message, no turn. Linking twice changes nothing,
// and the same `key` never links it again after a person removed the link.
export async function linkPullRequest(thread: string, pr: { repository: string; number: number }, key: string): Promise<void> {
  try {
    const { repository, number } = pr;
    ok(OWNER.test(thread) && DELIVERY.test(key));
    ok(/^[a-z0-9-]+\/[a-z0-9._-]+$/.test(repository) && Number.isSafeInteger(number) && number > 0);
    await send("Workflow pull request link", {
      type: "thread.pull-request.link", commandId: `command:thread-pull-request:${key}`, threadId: thread,
      host: "github.com", repository, number, url: `https://github.com/${repository}/pull/${number}`, source: "agent",
    });
  } catch {
    throw new Error("Pull request could not be linked");
  }
}

// The thread that owns a ticket. Its ID, like the launch's command ID, follows from the ticket alone: T3
// answers a repeated launch with the first thread, so a ticket never gets a second one, not even after a lost reply.
export const ticketThread = (ticket: string) => TICKET_THREAD + ticket;

const settleTicket = (ticket: string, latestTurn?: string) => ({
  // T3 keeps refusing the ID of a command that it refused once, so every attempt has its own.
  type: "thread.settle", commandId: `command:ticket-settle:${randomUUID()}`, threadId: ticketThread(ticket), ...(latestTurn && { expectedLatestRunId: latestTurn }),
});

// Opens that thread in the project's root, without a message or a turn, and settles it at once: nobody has anything to do in
// it yet. When only the settling fails, the thread stays in the inbox until settleTicketThread is called for it.
// The request is fixed: top-level, in no group, on this server and with a named model. `confirm` throws when the thread is
// no longer needed. A rejection can follow an accepted launch, so read T3's records before saying that there is none.
export async function openTicketThread(o: {
  ticket: string; project: string; title: string;
  model: { instanceId: string; model: string; options: { id: string; value: string }[] };
}, confirm: () => void): Promise<void> {
  try {
    const { ticket, project, title, model } = o;
    ok(typeof ticket === "string" && TICKET.test(ticket) && UUID.test(project));
    ok(typeof title === "string" && title.startsWith(`${ticket}: `) && title.length <= 200 && title.isWellFormed() && !/\p{Cc}/u.test(title));
    ok(model.instanceId && model.model && Array.isArray(model.options));
    await send("Workflow ticket thread", {
      commandId: `command:${ticketThread(ticket)}`,
      threadId: ticketThread(ticket),
      projectId: project,
      title,
      generateTitle: false,
      modelSelection: { instanceId: model.instanceId, model: model.model, options: model.options },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      creationSource: "server",
    }, confirm, "orchestration.launchThread", settleTicket(ticket));
  } catch {
    throw new Error("The ticket's thread was not confirmed");
  }
}

// Settles a ticket's thread later. `latestTurn`: its newest turn, or "" when it has none. `confirm` must throw unless nobody
// has done anything with the thread, because T3 does not know whether a person wants to keep it open.
export async function settleTicketThread(ticket: string, latestTurn: string, confirm: () => void): Promise<void> {
  try {
    ok(TICKET.test(ticket) && typeof latestTurn === "string");
    await send("Workflow ticket thread", settleTicket(ticket, latestTurn), confirm);
  } catch {
    throw new Error("The ticket's thread could not be settled");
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
