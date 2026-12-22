// Effect helpers for conversation-watch and await-release. Run inside a step or onEnd.
import { execFile } from "node:child_process";
import { beforeThreadCommand } from "./model-budget-v1.ts";
import { exec, listSubs, ownSubs, targetOf, LIVE_STATES, T3_CLI, GH, EXANGELOS } from "./exangelos.ts";
import { claimNext, runEnded, leaseKey, leasePrefix, releaseNext, takeoverNext, type Lease } from "./v2h-pure.ts";
import { carriesFix, matchingTag } from "./v2g-release.ts";

// Like exec, but a failing command is data. Nothing is merged or shortened here, so a caller can classify the result:
// `out` and `err` are the two streams exactly as the process wrote them, `exit` is the exit code (or Node's error code
// such as ERR_CHILD_PROCESS_STDIO_MAXBUFFER), `signal`/`killed` say the process was stopped (timeout, kill, output cap),
// and `message` is Node's own error text, which echoes the command line and so is for diagnostics only.
export type Ran = { ok: boolean; out: string; err: string; exit: number | string | null; signal: string | null; killed: boolean; message: string };
const run = (cmd: string, args: string[], timeoutMs = 120_000) =>
  new Promise<Ran>((resolve) => {
    if (cmd === T3_CLI) beforeThreadCommand(args);
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: "1" } }, (err: any, stdout, stderr) =>
      resolve({
        ok: !err,
        out: String(stdout ?? ""),
        err: String(stderr ?? ""),
        exit: err ? (err.code ?? null) : 0,
        signal: err?.signal ?? null,
        killed: !!err?.killed,
        message: err ? String(err.message ?? "") : "",
      }),
    );
  });
export const execResult = (cmd: string, args: string[]) => Effect.promise(() => run(cmd, args));

// A failed command as one line for an error or a note: how it ended, then what it printed (the tail, the part that
// names the failure). Display only; never classify on this.
export const failureText = (r: Ran, max = 400) => {
  const how = r.signal || r.killed ? `stopped${r.signal ? ` by ${r.signal}` : ""}${r.killed ? " (killed)" : ""}` : `exit ${r.exit}`;
  const said = [r.err.trim(), r.out.trim()].filter(Boolean).join(" | ") || r.message.trim();
  return `${how}: ${said.slice(-max)}`;
};

export const Sub2 = Schema.Struct({ id: Schema.String, created: Schema.Boolean, subject: Schema.String, duplicateOf: Schema.NullOr(Schema.String) });

const subjectOf = (row: any): string | null => (typeof row?.subject === "string" && row.subject !== "" ? row.subject : null);

// With --json the daemon prints a refusal as one JSON document on stdout and exits non-zero:
// {"error":{"_tag":"SimilarSubscriptions","similar":[{"id":"sub_…","parameters":{…}}],"message":"…"}}.
// The ids of that array are the only ones read. A process that was stopped (timeout, kill, output cap) may have printed
// half a document and is not a refusal.
export const similarIds = (r: Ran): string[] => {
  if (r.ok || r.killed || r.signal !== null || typeof r.exit !== "number") return [];
  try {
    const error = JSON.parse(r.out)?.error;
    if (error?._tag !== "SimilarSubscriptions" || !Array.isArray(error.similar)) return [];
    return error.similar.map((s: any) => (typeof s?.id === "string" ? s.id : "")).filter((id: string) => id !== "");
  } catch {
    return [];
  }
};

// Idempotent like v1's subscribe (a retried step finds the subscription it already made), and it resolves the
// connector's canonical subject (e.g. slack:<hash>), the identity of the conversation.
// Exangelos refuses a near-duplicate of an open subscription and names it. When the named subscription belongs to
// another live run of the same workflow, the result carries that run's id in `duplicateOf` (the caller skips);
// any other refusal is an error.
export const subscribeV2 = (opts: {
  runId: string;
  workflow: string;
  channel: string;
  connector: string;
  args: string[];
  intent: string;
  until?: string;
  similarOk?: string[];
}) =>
  Effect.gen(function* () {
    const live = (yield* ownSubs(opts.runId)).find((s) => s.connector === opts.connector && LIVE_STATES.includes(s.state?._tag));
    if (live) {
      const subject = subjectOf(live);
      if (!subject) return yield* Effect.fail(new Error(`subscription ${live.id} lists no subject`));
      return { id: String(live.id), created: false, subject, duplicateOf: null };
    }
    const args = ["subscribe", opts.connector, ...opts.args, "--target", targetOf(opts.runId, opts.workflow, opts.channel), "--intent", opts.intent, "--json"];
    if (opts.until) args.push("--until", opts.until);
    if (opts.similarOk?.length) args.push("--similar-ok", opts.similarOk.join(","));
    const r = yield* execResult(EXANGELOS, args);
    if (!r.ok) {
      // Only the daemon's structured refusal names similar subscriptions. Ids that merely appear somewhere in the text
      // (an echoed command line, another message) never count.
      const named = similarIds(r);
      if (named.length) {
        for (const s of yield* listSubs) {
          const target = s.wakeTarget;
          const [otherRun, otherWorkflow] = String(target?.sessionId ?? "").split("/");
          if (named.includes(String(s.id)) && target?.harness === "t3-workflow" && otherWorkflow === opts.workflow && otherRun !== opts.runId && LIVE_STATES.includes(s.state?._tag)) {
            return { id: "", created: false, subject: "", duplicateOf: otherRun };
          }
        }
      }
      return yield* Effect.fail(new Error(`exangelos ${args.slice(0, 3).join(" ")} failed: ${failureText(r, 600)}`));
    }
    const parsed = JSON.parse(r.out);
    const id = parsed.id ?? parsed.subscription?.id ?? parsed.subscriptionId;
    if (!id) return yield* Effect.fail(new Error(`subscribe printed no id: ${r.out.slice(0, 300)}`));
    const subject = subjectOf(parsed) ?? subjectOf(parsed.subscription) ?? subjectOf((yield* listSubs).find((s) => String(s.id) === String(id)));
    if (!subject) return yield* Effect.fail(new Error(`subscription ${id} has no canonical subject`));
    return { id: String(id), created: true, subject, duplicateOf: null };
  });

// One watcher per conversation. The lease is a workflow-store entry keyed by the conversation's canonical Exangelos
// subject. `update` is an atomic read-modify-write, so of two runs that claim together exactly one holds it; the other
// finds a live holder and skips. A holder that is not live any more (finished, cancelled, deleted) loses the lease to the
// next claimant, and `releaseLease` (onEnd) frees it as soon as the holder ends. The holder's state is read with
// `t3 workflow show <id>` (an authoritative lookup by id, not a list that is capped at 500 runs): a lookup that fails
// for any reason other than "not found" fails the step, which is retried, so a live holder is never displaced on a guess.
export const Admission = Schema.Struct({ admitted: Schema.Boolean, holder: Schema.String });
const LeaseSchema = Schema.Struct({ runId: Schema.String });
// The status of run `id`, or null when it does not exist. Any other failure is an error.
export const runStatus = (id: string) =>
  Effect.gen(function* () {
    const r = yield* execResult(T3_CLI, ["workflow", "show", id, "--json"]);
    if (!r.ok) {
      // How the CLI reports an absent run: it ends by itself with exit 1, prints nothing on stdout and, on stderr,
      // exactly this sentence naming this run. Anything else is a failure and must not be read as "absent": a process
      // that was killed or timed out or hit the output cap, a sentence that shares the output with other text or is
      // split across the two streams, another exit code, or another run's id.
      if (r.exit === 1 && r.signal === null && !r.killed && r.out.trim() === "" && r.err.trim() === `Workflow run ${id} was not found.`) return null;
      return yield* Effect.fail(new Error(`cannot read run ${id}: ${failureText(r, 300)}`));
    }
    let shown: any;
    try {
      shown = JSON.parse(r.out);
    } catch {
      return yield* Effect.fail(new Error(`cannot read run ${id}: output is not JSON: ${r.out.slice(0, 200)}`));
    }
    // The answer must be about this run: a lookup that returns another run's record says nothing about this one.
    if (shown?.run?.runId !== id) return yield* Effect.fail(new Error(`cannot read run ${id}: the answer is about run ${String(shown?.run?.runId)}`));
    const status = shown.run.status;
    if (typeof status !== "string") return yield* Effect.fail(new Error(`run ${id} has no status: ${r.out.slice(0, 200)}`));
    return status as string;
  });

export const claimLease = (o: { workflow: string; subject: string; runId: string }) =>
  Effect.gen(function* () {
    const entry = T3.store.entry(leaseKey(o.workflow, o.subject), LeaseSchema);
    for (let n = 0; n < 5; n++) {
      yield* entry.update((c: any) => claimNext(Option.isSome(c) ? c.value : null, o.runId));
      const now = yield* entry.get;
      const holder = Option.isSome(now) ? now.value.runId : o.runId;
      if (holder === o.runId) return { admitted: true, holder };
      if (!runEnded(yield* runStatus(holder))) return { admitted: false, holder };
      yield* entry.update((c: any) => takeoverNext(Option.isSome(c) ? c.value : null, holder, o.runId));
    }
    return yield* Effect.fail(new Error(`could not settle the watch lease for ${o.subject}`));
  });

// onEnd: frees every lease this run holds (a skipped or cancelled run that never claimed one holds none).
export const releaseLease = (workflow: string, runId: string) =>
  Effect.gen(function* () {
    const rows = yield* T3.store.entries(leasePrefix(workflow), LeaseSchema);
    for (const row of rows as ReadonlyArray<{ key: string; value: Lease }>) {
      if (row.value.runId === runId) yield* T3.store.entry(row.key, LeaseSchema).update((c: any) => releaseNext(Option.isSome(c) ? c.value : null, runId) ?? undefined);
    }
  });

export const Retired = Schema.Struct({ id: Schema.String, state: Schema.String, cancelled: Schema.Boolean, note: Schema.String });

const showState = (id: string) =>
  Effect.map(execResult(EXANGELOS, ["show", id, "--json"]), (r) => {
    if (!r.ok) return { state: "unknown", note: `exangelos show failed: ${failureText(r)}` };
    try {
      const d = JSON.parse(r.out);
      const row = d?.subscription ?? d;
      if (row?.id !== id) return { state:"unknown", note:"Subscription mismatch" };
      return { state: String(row.state?._tag ?? "unknown"), note: "", target: row.wakeTarget };
    } catch {
      return { state: "unknown", note: "exangelos show printed no state" };
    }
  });

// Cancels legacy subscriptions that a version-2 run replaces, then reads each one back with `exangelos show`.
// Call it only after a delivery caused by a real connector event.
export const retireLegacy = (ids: ReadonlyArray<string>) =>
  Effect.forEach(ids, (id) =>
    Effect.gen(function* () {
      const before = yield* showState(id);
      let note = before.note;
      if (before.state === "unknown") return { id, state:before.state, cancelled:false, note };
      if (before.state !== "Cancelled") {
        // Cancelling a thread-targeted watch can itself wake its owner.
        // Confirm pull-only state first, including on retries after a lost response.
        if (before.target != null) {
          const detach = yield* execResult(EXANGELOS, ["retarget", id, "--pull-only", "--json"]);
          const confirmed = yield* showState(id);
          if (!detach.ok || confirmed.state === "unknown" || confirmed.target != null)
            return { id, state:confirmed.state, cancelled:false, note:"Could not confirm a silent handoff." };
        }
        const c = yield* execResult(EXANGELOS, ["cancel", id]);
        if (!c.ok) note = `cancel failed: ${failureText(c)}`;
      }
      const after = yield* showState(id);
      return { id, state: after.state, cancelled: after.state === "Cancelled", note: note || after.note };
    }),
  );

// Like retireLegacy, but a subscription that is still not cancelled afterwards fails the step: the caller retries it (the
// step is idempotent) and, when it keeps failing, the run pauses with the readback in the error instead of completing
// with a legacy watcher still delivering.
export const retireLegacyOrFail = (ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const done = yield* retireLegacy(ids);
    const left = done.filter((r) => !r.cancelled);
    if (left.length) return yield* Effect.fail(new Error(`legacy subscription not cancelled: ${left.map((r) => `${r.id} is ${r.state}${r.note ? ` (${r.note})` : ""}`).join("; ")}`));
    return done;
  });

// Does `repo` have this tag or branch? A hand-sent event is believed only when GitHub agrees.
export const refExists = (repo: string, kind: "tag" | "branch", name: string) =>
  Effect.gen(function* () {
    const path = name.split("/").map(encodeURIComponent).join("/");
    const out = yield* exec(GH, ["api", `repos/${repo}/git/matching-refs/${kind === "tag" ? "tags" : "heads"}/${path}`, "--jq", ".[].ref"]);
    const full = `refs/${kind === "tag" ? "tags" : "heads"}/${name}`;
    const exists = out.split("\n").map((l) => l.trim()).includes(full);
    return { carries: exists, detail: `${kind} ${name} ${exists ? "exists" : "not found"} in ${repo}` };
  });

// Is the fix `sha` an ancestor of (or equal to) the head of tag or branch `ref`?
export const containsFix = (repo: string, ref: string, sha: string) =>
  Effect.map(exec(GH, ["api", `repos/${repo}/compare/${encodeURIComponent(ref)}...${sha}`, "--jq", ".status"]), (out) => ({
    carries: carriesFix(out),
    detail: `compare ${ref}...${sha.slice(0, 10)}: ${out.trim()}`,
  }));

export const Published = Schema.Struct({ published: Schema.Boolean, tag: Schema.NullOr(Schema.String), via: Schema.String });

// Has `repo` published a release, or has it a tag, that stands for `version`? Looks at the newest 100 published
// releases, then at tags named v<version> or <version>.
export const publishedFor = (repo: string, version: string) =>
  Effect.gen(function* () {
    const releases = yield* exec(GH, ["api", `repos/${repo}/releases?per_page=100`, "--jq", ".[] | select(.draft | not) | .tag_name"]);
    const release = matchingTag(version, releases.split("\n").filter(Boolean));
    if (release) return { published: true, tag: release, via: "release" };
    const bare = version.trim().replace(/^[vV]/, "");
    const names: string[] = [];
    for (const prefix of [`v${bare}`, bare]) {
      const refs = yield* exec(GH, ["api", `repos/${repo}/git/matching-refs/tags/${prefix}`, "--jq", ".[].ref"]);
      names.push(...refs.split("\n").filter(Boolean).map((r) => r.replace(/^refs\/tags\//, "")));
    }
    const tag = matchingTag(version, names);
    return tag ? { published: true, tag, via: "tag" } : { published: false, tag: null, via: "none" };
  });
