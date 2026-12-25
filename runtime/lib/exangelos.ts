// Shared commands for workflow-owned Exangelos subscriptions.
// Run every helper that returns an Effect inside a step or onEnd only.
import { existsSync } from "node:fs";
import { EXANGELOS, T3_CLI, exec } from "./operation-exec-v2.ts";
export { EXANGELOS, T3_CLI, exec };
// Trusted installation paths only: Homebrew on macOS, the distribution package on Linux.
export const GH = ["/opt/homebrew/bin/gh", "/usr/bin/gh", "/usr/local/bin/gh"]
  .find(path => existsSync(path)) ?? "/opt/homebrew/bin/gh";
export const LIVE_STATES = ["Active", "Paused", "Suspended"];

export const xng = (args: string[]) => exec(EXANGELOS, args);

export const WakeEvent = Schema.Struct({
  number: Schema.Number,
  type: Schema.String,
  summary: Schema.optional(Schema.String),
  occurredAt: Schema.optional(Schema.String),
  link: Schema.optional(Schema.String),
  payload: Schema.optional(Schema.Unknown),
});
export type WakeEvent = typeof WakeEvent.Type;

export const Wake = Schema.Struct({
  source: Schema.optional(Schema.String),
  subscription: Schema.String,
  connector: Schema.optional(Schema.String),
  subject: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
  why: Schema.optional(Schema.Unknown),
  events: Schema.Array(WakeEvent),
  through: Schema.optional(Schema.Number),
  ack: Schema.optional(Schema.String),
});
export type Wake = typeof Wake.Type;

export const targetOf = (runId: string, workflow: string, channel: string) => `t3-workflow:${runId}/${workflow}/${channel}`;

export const listSubs = Effect.suspend(() => Effect.map(xng(["list", "--all", "--json"]), (out) => JSON.parse(out) as any[]));

export const ownSubs = (runId: string) =>
  Effect.map(listSubs, (subs) =>
    subs.filter((s) => s.wakeTarget?.harness === "t3-workflow" && String(s.wakeTarget.sessionId).startsWith(`${runId}/`)),
  );

// Idempotent: a retried step finds the subscription it already made for this run and connector.
// similarOk lets a run subscribe next to a legacy subscription on the same subject (a migration).
export const subscribe = (opts: {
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
    if (live) return { id: String(live.id), created: false };
    const args = ["subscribe", opts.connector, ...opts.args, "--target", targetOf(opts.runId, opts.workflow, opts.channel), "--intent", opts.intent, "--json"];
    if (opts.until) args.push("--until", opts.until);
    if (opts.similarOk?.length) args.push("--similar-ok", opts.similarOk.join(","));
    const out = yield* xng(args);
    const parsed = JSON.parse(out);
    const id = parsed.id ?? parsed.subscription?.id ?? parsed.subscriptionId;
    if (!id) return yield* Effect.fail(new Error(`subscribe printed no id: ${out.slice(0, 300)}`));
    return { id: String(id), created: true };
  });

export const ack = (subId: string, through: number) => Effect.asVoid(xng(["ack", subId, "--through", String(through)]));

export const cancelOwn = (runId: string) =>
  Effect.gen(function* () {
    for (const s of yield* ownSubs(runId)) if (LIVE_STATES.includes(s.state?._tag)) yield* xng(["cancel", s.id]);
  });

export const threadIdOf = (handle: unknown) => {
  if (typeof handle === "string") return handle;
  const h = handle as { threadId?: string; id?: string } | null;
  return h?.threadId ?? h?.id ?? "";
};
