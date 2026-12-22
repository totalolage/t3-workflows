// The shared workflow-store lease, claimed strictly. Same entry, key and rules as lib/v2g-xng.ts claimLease, which
// stays as it is for the runs that already loaded it. The difference: a run is admitted only when the stored holder is
// that run. In v2g-xng an empty read after `update` (the previous holder released in between) counted as admission
// without any lease being stored, so a later run could claim the same subject. Here an empty read claims again.
// The workflow loader does not reload imported helpers: a change here needs a new file name or a server restart.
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
