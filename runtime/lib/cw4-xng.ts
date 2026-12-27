// conversation-watch v4: subscribe pull-only, claim the lease, and only then retarget to the run.
// The T3 server caches imported helpers: a changed helper gets a new file name (v2g-xng.ts stays as it is; other
// workflows import it).
import { exec, listSubs, ownSubs, targetOf, LIVE_STATES, EXANGELOS } from "./exangelos.ts";
import { execResult, similarIds, failureText, runStatus } from "./v2g-xng.ts";
import { runEnded } from "./v2h-pure.ts";

const live = (s: any) => LIVE_STATES.includes(s?.state?._tag);
const subjectOf = (s: any): string | null => (s && typeof s.subject === "string" && s.subject ? s.subject : null);

// Intent marker of this run's subscription. A pull-only subscription has no wake target, so a retried step (or onEnd)
// finds it by this marker.
export const runMarker = (workflow: string, runId: string) => `[${workflow} ${runId}]`;

// The run whose t3-workflow target a subscription wakes, if any.
const workflowRunOf = (s: any) => {
  const t = s?.wakeTarget;
  if (t?.harness !== "t3-workflow") return null;
  const [run, wf] = String(t.sessionId ?? "").split("/");
  return run ? { run, wf } : null;
};

// Subscribes pull-only (it wakes nobody) and resolves the canonical subject. Idempotent: a retried step reuses this
// run's live subscription, targeted (an earlier attempt already retargeted) or pull-only with the run marker.
// Exangelos refuses only beside a subscription that wakes nobody either. If that one wakes another live run of this
// workflow by the time we look, the run watches the conversation (`duplicateOf`). If the run has ended, its cleanup is
// about to cancel the subscription, which is no longer in the way: that is an error like any other refusal, and the
// retried step subscribes.
export const subscribePull = (opts: { runId: string; workflow: string; connector: string; args: string[]; intent: string; until?: string; similarOk?: string[] }) =>
  Effect.gen(function* () {
    const marker = runMarker(opts.workflow, opts.runId);
    const targeted = (yield* ownSubs(opts.runId)).find((s) => s.connector === opts.connector && live(s));
    const marked = targeted ?? (yield* listSubs).find((s) => s.connector === opts.connector && live(s) && String(s.intent ?? "").includes(marker));
    if (marked) {
      const subject = subjectOf(marked);
      if (!subject) return yield* Effect.fail(new Error(`subscription ${marked.id} lists no subject`));
      return { id: String(marked.id), created: false, subject, duplicateOf: null };
    }
    const argsFor = (similarOk: ReadonlyArray<string>) => {
      const a = ["subscribe", opts.connector, ...opts.args, "--pull-only", "--intent", `${opts.intent} ${marker}`, "--json"];
      if (opts.until) a.push("--until", opts.until);
      if (similarOk.length) a.push("--similar-ok", similarOk.join(","));
      return a;
    };
    let similarOk = [...(opts.similarOk ?? [])];
    let args = argsFor(similarOk);
    let r = yield* execResult(EXANGELOS, args);
    // Another watcher between its own subscribe and retarget holds a pull-only subscription on the subject. It wakes
    // nobody, so it is no reason to refuse: subscribe next to it (once) and let the lease decide who retargets.
    for (let attempt = 0; !r.ok && attempt < 1; attempt++) {
      const named = similarIds(r);
      if (!named.length) break;
      const pull = (yield* listSubs).filter((s) => named.includes(String(s.id)) && live(s) && !s.wakeTarget).map((s) => String(s.id));
      if (!pull.length) break;
      similarOk = [...new Set([...similarOk, ...pull])];
      args = argsFor(similarOk);
      r = yield* execResult(EXANGELOS, args);
    }
    if (!r.ok) {
      const named = similarIds(r);
      if (named.length) {
        for (const s of yield* listSubs) {
          const other = workflowRunOf(s);
          if (named.includes(String(s.id)) && live(s) && other && other.wf === opts.workflow && other.run !== opts.runId && !runEnded(yield* runStatus(other.run))) return { id: "", created: false, subject: "", duplicateOf: other.run };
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

// Points the subscription at this run's channel. Idempotent: an already targeted subscription is left alone.
export const retargetToRun = (o: { sub: string; runId: string; workflow: string; channel: string }) =>
  Effect.gen(function* () {
    const target = targetOf(o.runId, o.workflow, o.channel);
    const s = (yield* listSubs).find((x) => String(x.id) === o.sub);
    if (!s || !live(s)) return yield* Effect.fail(new Error(`subscription ${o.sub} is not live; cannot retarget`));
    const run = workflowRunOf(s);
    if (run?.run === o.runId) return;
    yield* exec(EXANGELOS, ["retarget", o.sub, "--target", target]);
  });

// Cancels this run's pull-only subscriptions (found by the run marker), confirmed. Targeted ones are cancelOwn's.
export const cancelMarked = (workflow: string, runId: string) =>
  Effect.gen(function* () {
    const marker = runMarker(workflow, runId);
    const mine = (yield* listSubs).filter((s) => live(s) && String(s.intent ?? "").includes(marker));
    for (const s of mine) yield* exec(EXANGELOS, ["cancel", String(s.id)]);
    const left = (yield* listSubs).filter((s) => live(s) && String(s.intent ?? "").includes(marker) && !workflowRunOf(s));
    if (left.length) return yield* Effect.fail(new Error(`pull-only subscriptions still live after cancel: ${left.map((s) => s.id).join(", ")}`));
  });
