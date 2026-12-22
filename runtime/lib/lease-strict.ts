// Admit a run only after reading its own ID from the lease. A concurrent
// release can leave an empty entry after update. Claim it again in that case.
// Run inside a step only.
import { runStatus } from "./v2g-xng.ts";
import { claimNext, leaseKey, runEnded, takeoverNext } from "./v2h-pure.ts";

const LeaseSchema = Schema.Struct({ runId: Schema.String });

export const claimLeaseStrict = (o: { workflow: string; subject: string; runId: string }) =>
  Effect.gen(function* () {
    const entry = T3.store.entry(leaseKey(o.workflow, o.subject), LeaseSchema);
    for (let n = 0; n < 8; n++) {
      yield* entry.update((c: any) => claimNext(Option.isSome(c) ? c.value : null, o.runId));
      const now = yield* entry.get;
      if (Option.isNone(now)) continue;
      const holder = (now.value as any).runId as string;
      if (holder === o.runId) return { admitted: true, holder };
      if (!runEnded(yield* runStatus(holder))) return { admitted: false, holder };
      yield* entry.update((c: any) => takeoverNext(Option.isSome(c) ? c.value : null, holder, o.runId));
    }
    return yield* Effect.fail(new Error(`could not settle the lease for ${o.subject}`));
  });
