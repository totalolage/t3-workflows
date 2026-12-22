import { xng } from "./exangelos.ts";

import { registry } from "./retirement-registry.ts";

const reason = "Legacy run retired by the December 2026 workflow cutover.";

type Run = { id: string };
type End = Run & { outcome: string; reason?: string };
type Options = { onEnd?: (payload: any, end: End) => any };
type Register = (name: string, options: Options, body: (payload: any, run: Run) => any) => any;

const silenceDeliveryWatch = (payload: { ownerWatch?: string }, end: End) =>
  Effect.gen(function* () {
    const id = payload.ownerWatch;
    if (!id) return;
    const claim = yield* T3.store.entry(`deliver-ticket/owner-watch/${id}`, Schema.String).get;
    if (Option.isNone(claim) || claim.value !== end.id) return;
    const { subscription } = JSON.parse(yield* xng(["show", id, "--json"]));
    if (subscription?.id !== id) throw new Error("Could not verify the retiring run's owner watch.");
    if (subscription.state?._tag === "Cancelled" || subscription.wakeTarget === undefined) return;
    const detached = JSON.parse(yield* xng(["retarget", id, "--pull-only", "--json"]));
    if (detached?.id !== id || detached.wakeTarget !== undefined) {
      throw new Error("Could not detach the retiring run's owner watch before cancellation.");
    }
  });

export function wrapWorkflow<Original extends Register>(original: Original): Original {
  function workflow(this: unknown, name: string, options: Options, body: Parameters<Register>[2]) {
    const onEnd = options.onEnd;
    const needsQuietCleanup = name === "deliver-ticket" || name === "pr-review-rounds";
    return original.call(
      this,
      name,
      onEnd === undefined || !needsQuietCleanup ? options : {
        ...options,
        onEnd(payload, end) {
          if (!registry().has(end.id) || !(end.outcome === "cancelled" || (end.outcome === "stopped" && end.reason === reason))) {
            return onEnd.call(this, payload, end);
          }
          if (name === "pr-review-rounds") {
            // Its cancellation branch cleans up subscriptions and leases without settling the thread.
            return onEnd.call(this, payload, { ...end, outcome: "cancelled" });
          }
          const receiver = this;
          return Effect.gen(function* () {
            yield* silenceDeliveryWatch(payload, end);
            yield* onEnd.call(receiver, payload, end);
          });
        },
      },
      function (this: unknown, payload, run) {
        const retired = registry();
        if (run?.id && retired.has(run.id)) return T3.stop(reason);
        if (retired.held) return T3.skip("Retirement in progress. Start again after cutover.");
        return body.call(this, payload, run);
      },
    );
  }
  return workflow as Original;
}
