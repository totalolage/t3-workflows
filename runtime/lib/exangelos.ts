import { beforeThreadCommand } from "./model-budget-v1.ts";
// Shared commands for workflow-owned Exangelos subscriptions.
// Run every helper that returns an Effect inside a step or onEnd only.
import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";

// Resolve trusted installation paths, never a command supplied in a payload.
export const EXANGELOS = ["/opt/homebrew/bin/exangelos", homedir() + "/.local/bin/exangelos", "/usr/local/bin/exangelos"]
  .find(path => existsSync(path)) ?? "/opt/homebrew/bin/exangelos";
export const T3_CLI = join(process.env.T3CODE_HOME || join(homedir(), ".t3"), "workflow-safety", "stock-0.1.16", "t3");
export const GH = "/opt/homebrew/bin/gh";
export const LIVE_STATES = ["Active", "Paused", "Suspended"];

export const exec = (cmd: string, args: string[], timeoutMs = 120_000) =>
  Effect.tryPromise({
    try: () =>
      new Promise<string>((resolve, reject) => {
        if (cmd === T3_CLI) beforeThreadCommand(args);
        execFile(
          cmd,
          args,
          { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: "1" } },
          (err, stdout, stderr) => {
            if (err) {
              const shown = [cmd.split("/").pop(), ...args].join(" ").slice(0, 300);
              reject(new Error(`${shown} failed: ${String(stderr || err.message).trim().slice(-800)}`));
            } else resolve(String(stdout));
          },
        );
      }),
    catch: (e) => (e instanceof Error ? e : new Error(String(e))),
  });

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

export const Sub = Schema.Struct({ id: Schema.String, created: Schema.Boolean });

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

// Resume a paused subscription and renew one within 3 days of expiry.
export const upkeep = (subId: string, until?: string) =>
  Effect.gen(function* () {
    const s = (yield* listSubs).find((x) => x.id === subId);
    if (!s) return "missing";
    if (until && Date.now() >= Date.parse(until)) return "expired";
    const state = s.state?._tag;
    if (state === "Paused") {
      yield* xng(["resume", subId]);
      return "resumed";
    }
    const cap = until ? Date.parse(until) : Infinity;
    if (state === "Active" && s.expiresAt && Date.parse(s.expiresAt) - Date.now() < 3 * 86_400_000 && Date.parse(s.expiresAt) < cap) {
      yield* xng(["renew", subId]);
      return "renewed";
    }
    return String(state);
  });

export const ack = (subId: string, through: number) => Effect.asVoid(xng(["ack", subId, "--through", String(through)]));

export const cancelOwn = (runId: string) =>
  Effect.gen(function* () {
    for (const s of yield* ownSubs(runId)) if (LIVE_STATES.includes(s.state?._tag)) yield* xng(["cancel", s.id]);
  });

// Splits wakes into events not handled yet. `handled` maps subscription -> last acked number.
export const freshEvents = (handled: Map<string, number>, wake: Wake) => {
  const seen = handled.get(wake.subscription) ?? 0;
  const fresh = wake.events.filter((e) => e.number > seen);
  const through = Math.max(seen, wake.through ?? 0, ...wake.events.map((e) => e.number));
  return { fresh, through, seen };
};

export const threadIdOf = (handle: unknown) => {
  if (typeof handle === "string") return handle;
  const h = handle as { threadId?: string; id?: string } | null;
  return h?.threadId ?? h?.id ?? "";
};
