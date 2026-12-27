# A matched message reaches the thread that owns the watch: what the model covers

The checker reads the model, not the TypeScript. After a change to the code under [Which step stands for which code](#which-step-stands-for-which-code), make the same change in `OwnerQueue.tla` and run both commands below.

**The promise.** When `conversation-watch` finds a message for a subscribed thread, that thread gets it once, in order, and only while it is subscribed. If the thread does not get it, a report shows the message and says truthfully whether the thread may have it.

**When it breaks.** An agent misses an answer that it waits for, or does the same work twice, and nobody notices, because the report says something else.

## Run it

From the root of this package:

```sh
verify/owner-queue/check.sh                      # every configuration but the deep ones
DEEP=1 verify/owner-queue/check.sh               # with the deep ones
CONTROL=1 verify/owner-queue/check.sh            # the broken-* ones without their fault: all must hold
verify/owner-queue/check.sh code-no-faults       # one of them
node --test verify/owner-queue/replay/findings.mjs   # the corrected findings on the real code
```

`check.sh` needs Java 11 or later and `shasum`. It compares every result with the first line of the file in `cfg/` and fails when one differs. It downloads the checker, TLC 1.7.4, once with `curl` from GitHub into `~/.cache/tla`, unless `TLA2TOOLS` names a copy, and verifies its checksum. The replay needs only Node 24. Neither is part of `./test.sh`.

## Properties

| Property | In plain words | The code as it is |
| --- | --- | --- |
| `NeverTwice` | No message enters the owner's thread twice. | Holds |
| `NeverLost` | When the run is over with a match, the thread has it or a report shows it, unless the owner unsubscribed in the meantime. | Holds |
| `ReportsAreTrue` | "Sent" is said only of a delivery that the thread has. "No thread received it" is said only of a message that the thread does not have and will not get, in this or in any other delivery. | Holds |
| `InOrder` | The thread gets the messages in the order in which the runs matched them. | Holds |
| `LeavesOnlyForTheOwner` | A request leaves only while the thread is subscribed to this run with the same topic, is open, and it is within working hours. | Holds |
| `GivesUpOnlyAtTheEnd` | A message is given up because of the working hours only in the final batch, or when no working hours come before the deadline. Otherwise it waits and is tried again. | Holds |
| `NeverStuck` | No deadlock: when neither a run nor T3 has anything left to do, each delivery of a live run is over, or it sleeps until working hours begin. It says nothing about a paused run. | Holds |
| `ComesToAnEnd` | Every delivery comes to its end, or its run is cancelled. | Holds under the three assumptions below. Without the third it fails (`open-needs-a-person`) |
| `FirstSaysTheRole` | The first message that a ticket's thread gets says what the thread is for. | Holds |
| `OneSaysTheRole` | Only one message says so. | Holds when nothing fails. After a lost answer two can say it, which does no harm |

**What `ComesToAnEnd` needs.** It is checked over whole runs, not state by state, and only with these assumptions (`FairResumed` in the model): the run's steps and T3 go on sooner or later, working hours begin again, and **a person resumes a paused run**. A run pauses when a step outside `step.try` fails: the report, `delivery-clock-…` or a status can't be written. T3 would resume a run by itself after 5, 20 and 80 minutes, but `safeRuntime` in `lib/runtime-v1.ts` registers every workflow with `resumeAfter: []`, so this one stays paused. Until a person resumes it, no report shows the match, whether the thread has it or not.

**A closed report.** The watch closes some of its reports, which takes them out of the inbox: its request to resume the subscription, and the requests of earlier runs to restart the watch (`failure-*`, `wake-limit*`). It never closes a report about a message (`topic-deliver-…`), also not in a run that it replaces. So `ReportsAreTrue` and `NeverLost` count every report about a message as one that stays, and a false one stays too.

## Findings

Four, all corrected in `conversation-watch` 38. The tests in `replay/findings.mjs` run the real code through each of them and fail on version 36. For 1, 2 and 4, a `broken-*` puts the old logic back into the model.

**Finding 1. A step that ran again looked at the subscription before it looked for the receipt.** `queueMatch` in `conversation-watch-v2.ts` read the subscription and concluded `reworded` or `changed` from it. Only `deliverMatch` after that would have found T3's receipt.

*A false report* (`broken-routefirst-report`):

1. The run delivers a message. T3 accepts it, and the thread has it.
2. The server stops before the step's result is stored.
3. Somebody rewords the topic.
4. The step runs again. `queueMatch` sees the new wording and returns `reworded`.
5. The inbox gets "read this message, no thread received it". The thread did receive it.

*A second copy* (`broken-routefirst-twice`): in step 3 the owner unsubscribes instead. The step returns `changed`, which neither reports the message nor remembers it. The owner subscribes again, the connector sends more details of the same message together with a new one, and the message arrives a second time.

**Finding 2. After a request had left, `changed` and `unavailable` were taken as "never sent".** `deliverMatch` guarded only `reworded` with `clearedForDispatch`.

*A second copy* (`broken-neversent-twice`):

1. The request leaves, T3 is slow, and the time limit of 10 seconds passes.
2. The owner unsubscribes in that time.
3. `deliverMatch` finds no receipt yet and returns `changed`. The message is neither reported nor remembered.
4. T3 carries the request out, and the thread has the message.
5. The owner subscribes again, the connector sends more details of the same message together with a new one, and it arrives a second time.

*A false report* (`broken-neversent-report`): the thread goes to the archive and comes back while the request waits in T3. In between `deliverMatch` returns `unavailable`, and the inbox gets "no thread received it". This needs both changes ahead of the request in T3's queue, so it was hardly ever seen.

**Finding 4. A report denied a message that the thread got in an earlier delivery.** Findings 1 and 2 could end in `changed`, after which the watch had forgotten a message that the thread has. When the message came again together with a new one, that delivery had another key, so nobody found the receipt of the first.

After a lost answer, one example (`broken-neversent-otherkey` finds another order of the same things):

1. The request leaves, and T3's answer gets lost.
2. The owner unsubscribes. `deliverMatch` returns `changed`, so the message is neither reported nor remembered.
3. T3 carries the request out, and the thread has the message.
4. The owner subscribes again.
5. The thread is archived.
6. The connector sends more details of the same message, together with a new one. `deliverMatch` looks for a receipt of this new delivery, finds none, and returns `unavailable`.
7. The inbox gets "read this message, no thread received it" with both messages. The thread did receive the first.

After a crash (`broken-routefirst-otherkey`) it is the same, but in step 1 the server stops after T3 took the message and before the step's result is stored, in step 2 `queueMatch` returns `changed` as in finding 1, and step 3 falls away.

**The correction of 1, 2 and 4.** The whole decision is in `deliverMatch`, which looks for the receipt first. `queueMatch` no longer checks the route. Once the request has left (`clearedForDispatch`), only `queued` is trusted, and everything else is `unconfirmed`. So the watch never forgets a message that may have left, which closes finding 4. Everything before the request leaves stayed: the refusals `changed`, `reworded` and `unavailable`, and the wait for working hours.

`wakeOwner` in `lib/owner-wake-v1.ts` already worked this way. `lib/agent-limits-v1.ts` also calls `owner-queue.ts`, but must keep its own way: `unconfirmed` as a result would break its caller's error handling.

After a lost answer the next delivery can still prepare its text before T3 has carried the first one out, and then both messages say what the thread is for. A repeated line does no harm (`open-role-twice`).

**Finding 3, outside the model. A watch that starts again could give way to a run that had already ended.** It needs a cancel at exactly the wrong moment, and is corrected in `subscribePull` in `lib/cw4-xng.ts`.

Exangelos refuses a second subscription for a conversation only when both wake the same target. The watch subscribes without a target and sets it in a later step. So a subscription that wakes a run is never in the way of a new watch, and the lease alone decides, which ignores ended runs. Only a run that has no target yet is in the way:

1. A run of the watch is cancelled while it sets the target of its subscription. T3 lets that step end.
2. Somebody starts the watch again. Exangelos refuses its subscription, because the first one has no target yet.
3. The cancelled run's step sets the target.
4. The new run looks at the subscription that was named, and finds that it wakes the cancelled run. It ended with "Already watched by another run".
5. The cancelled run's cleanup cancels its subscription. Nobody watches the conversation, and no report says so.

Now the new run gives way only to a run that has not ended. Otherwise its step fails and is tried again. The first subscription has a target by then, so the new one is accepted, and the lease decides.

## Bounds

Every order of steps is checked, within these numbers. A "change" is anything outside the run's own steps: the owner unsubscribes, subscribes again or rewords the topic, the thread is archived or brought back, working hours end, a run gets to its final batch or too close to its deadline to wait for the next working hours, or a run is cancelled. Working hours begin again and a person resumes a paused run without being counted. A "failure" is a server crash, a refused command, a command that is dropped without a receipt, a lost answer, a failed login or connection, a failed read, or a step outside `step.try` that fails.

| Configuration | Deliveries | Runs | Changes | Failures | Ticket thread | Properties |
| --- | --- | --- | --- | --- | --- | --- |
| `code-details` | 2 | 1 | 3 | 1 | no | all state properties |
| `code-ends` | 2 | 2 | 2 | 1 | yes | `ComesToAnEnd` |
| `code-faults` | 2 | 2 | 2 | 2 | yes | all state properties but `OneSaysTheRole` |
| `code-no-faults` | 3 | 2 | 3 | 0 | no | all state properties |
| `code-parts` | 3 | 2 | 2 | 1 | yes | all state properties but `OneSaysTheRole` |
| `code-ticket` | 3 | 2 | 2 | 0 | yes | all state properties |
| `deep-details` | 3 | 1 | 3 | 2 | no | all state properties |
| `deep-faults` | 2 | 2 | 3 | 2 | yes | all state properties but `OneSaysTheRole` |
| `deep-no-faults` | 3 | 2 | 4 | 0 | yes | all state properties |

A state property is each property above but `ComesToAnEnd`. The two role properties are only about a ticket's thread.

A delivery is one part of a batch for one owner, with its own step. `broken-*`, `open-*` and `reach-*` use the smallest numbers that show their point.

## Which step stands for which code

`watch` is `runtime/conversation-watch-v2.ts`, `delivery` and `queue` are `delivery.ts` and `owner-queue.ts` in `runtime/conversation-watch-support`. Between two points where the code waits it runs without a pause, so nothing else can come in between.

| Action | Code |
| --- | --- |
| `Match` | `watch`, `routeBatch`: the step `topics-<name>`, the classifier's result, the check of `reported`, and the next part of `deliveryParts`. All of it is in the journal and has no effect outside. |
| `Look` | `watch`, `queueMatch`: the step `topic-deliver-…` starts, also again after a crash. It concludes nothing itself. |
| `Before` | `delivery`, `deliverMatch`: the first `inspect` and `open`, up to the first wait in `queueOwner`. |
| `TakeTurn` | `queue`, `inTurn` and `withRole`, for a ticket's thread only: its turn comes, it reads whether the thread was told, and the login starts. |
| `Guard` | `queue`, `send`: `confirm` and the `socket.send` after it, without a wait between them. `confirm` is the callback in `deliverMatch`. |
| `Apply` | T3 carries the oldest command for the thread out. Receipt and message are one transaction. |
| `Answer` | `queue`, `dispatch`: T3's answer is there. |
| `Finish` | `queue`, the `finally` of `send` and of `inTurn`, then the end of `deliverMatch`: `queued`, or its `catch` with the second `inspect`. |
| `End` | T3 stores the step's result. A cancelled run ends here. `changed` ends the batch without a report. |
| `Clock`, `Wakes` | `watch`, `queueMatch` after `closed`: `delivery-clock-…` reads the time. Within working hours it tries again at once, in a new step. Otherwise it sleeps in `delivery-window-…` until they begin and then tries again. |
| `Report` | `watch`, `routeBatch`: `workflowNote` and `remember`. It reports `closed` only when the run waits no more (`last`): in the final batch, or when the deadline comes before the next working hours. |
| `Subscribes`, `Rewords` | Somebody writes the store entry `conversation-watch/topics/<run>/<owner>`. |
| `Archives` | A command for the thread, which T3 takes in its turn. |
| `Closes`, `Opens` | Working hours end and begin. |
| `LastCall` | The run gets to its final batch, or its deadline comes before the next working hours. |
| `Cancel`, `Begin` | A run is cancelled while its step still runs (`leaving`), and the next run already works. Or a run ends between two steps. A run that ends by itself does that too: `finish` delivers the last batch first, and when the subscription was cancelled no batch is open. |
| `Crash` | The server stops: every running step starts again from its first line, commands that were not carried out are gone, and so are the turns. |
| `Refused`, `Dropped` | T3 refuses the command and keeps a receipt of that, or the command fails without one. |
| `AnswerLost` | The time limit passes or the connection closes, while T3 may still carry the command out. |
| `LoginFails`, `ReadFails` | Something fails before the request leaves; a read of the store or of T3's database fails. |
| `StepFails`, `Resume` | The report, the clock or a status can't be written. The run pauses until a person resumes it, and then tries the same step again. |
| Not in the model | `watch`: the checks of the subscription, the requests to resume or restart the watch and their closing (`lib/report-end1.ts`, `earlier.ts` in `runtime/conversation-watch-support`), and the last look at the subscription in `finish`. They come between two batches and change nothing that a delivery reads. A new subscription within the same run changes neither the run nor the delivery key. |

A failed write of a step's result has no action of its own: T3 tries it again until it works, so `End` just comes later, and `Crash` can come before it.

## Branch by branch

Every branch of the four parts, and whether the model has it. "Left out" is on purpose, with the reason.

| Code | Branch | Model |
| --- | --- | --- |
| `queueMatch` | the step starts | `Look` |
| | the step fails | Left out: `deliverMatch` answers every error itself, and a failed step would count as `unconfirmed` too |
| | any outcome but `closed` | `Report`, or `End` for `changed` |
| | `closed` in the final batch, or the deadline comes first | `Report` with `last` |
| | `closed`, and working hours have begun already | `Clock`, tries again at once |
| | `closed`, and they have not | `Clock`, then `Wakes` |
| | `closed` without working hours | Can't happen: `deliverMatch` answers `closed` only when there are some |
| | the clock or a status can't be written | `StepFails` |
| `deliverMatch` | no sources or no text | Left out: `unavailable` before anything is read. `deliveryParts` makes no part without sources, and nothing is sent |
| | the first `inspect` finds a receipt, accepted or refused | `Before` |
| | the first `inspect`: not subscribed or the run is over, another wording, thread closed | `Before` |
| | the first `inspect`: the lease, the run's tag, the record of a cancelled subscription | Left out as conditions of their own, all give `changed`. The lease goes to another run only after this one ended, and the other two change only when no delivery is open |
| | outside working hours | `Before` |
| | `queueOwner` refuses the text, the login fails, the server is another one | `LoginFails`, before anything left |
| | `confirm`: not ready, or outside working hours | `Guard` |
| | `confirm`: the read fails | `LoginFails` |
| | T3 confirms | `Answer`, `Finish` |
| | T3 refuses with or without a receipt, the time limit passes, the connection closes | `Refused`, `Dropped`, `AnswerLost`, then `Finish` |
| | the second `inspect`: `queued`, or another answer before the request left, or after it (`unconfirmed`), or `deferred` | `Finish` |
| | the first or the second `inspect` fails | `ReadFails` |
| `routeBatch`, report | the message is in `reported` | `Match` offers only others |
| | a watch without an owner thread | Left out: it only writes a report and sends nothing |
| | the classifier failed, so all messages go out unsorted | Left out: it decides what is matched, not how it is delivered |
| | several parts | several deliveries of one batch |
| | `changed` ends the batch without a report | `End`. The parts that were not tried are dropped too. `NeverLost` excuses this only because the owner unsubscribed |
| | each other outcome with its report, then `remember` | `Report` |
| | `gap`, `delivered`, the text of the report | Left out: they decide the wording of the last status and when old subscriptions are retired |
| | the report is too long and goes to a file | Left out: the report then names the file |
| | the report can't be written | `StepFails` |
| `finish` | the last messages are read before the last batch | Left out: before a match |
| | `final-lifecycle`, `final-observation` and the reports about gaps | Left out: they do not concern a matched message |
| | closing the request to resume | Left out, see "A closed report" |
| | the last batch, then the run stops | `Match` after `LastCall`, then `Cancel` between two steps |
| | no batch | `Cancel` between two steps |
| | a step fails | `StepFails` while a delivery is open. Otherwise left out: no match is open |

## Broken variants

Each puts one fault into the code and has one property that catches it. `CONTROL=1` shows that each of them holds without its fault. The `broken-routefirst-*` and `broken-neversent-*` are the logic before version 38.

| Configuration | The fault | Caught by |
| --- | --- | --- |
| `broken-confirm` | deliverMatch: confirm checks nothing. | `LeavesOnlyForTheOwner` |
| `broken-ended` | inspect: a cancelled run counts as the watch too. | `LeavesOnlyForTheOwner` |
| `broken-ends` | the same fault as `broken-keepturn`, under the assumptions of `code-ends`. | `ComesToAnEnd` |
| `broken-forget` | routeBatch: only a confirmed message is remembered. | `NeverTwice` |
| `broken-hurry` | queueMatch: `closed` is the answer at once, also when working hours come before the deadline. | `GivesUpOnlyAtTheEnd` |
| `broken-keepturn` | inTurn: a delivery that failed keeps its turn. | `NeverStuck` |
| `broken-neversent-otherkey` | deliverMatch: after the request has left, `changed` and `unavailable` count as never sent (findings 2 and 4). | `NotDeniedUnderAnotherKey` |
| `broken-neversent-report` | the same | `ReportsAreTrue` |
| `broken-neversent-twice` | the same | `NeverTwice` |
| `broken-newkey` | queueOwner: every attempt has a command id of its own. | `NeverTwice` |
| `broken-noturn` | inTurn: deliveries to a ticket's thread do not wait for each other. | `OneSaysTheRole` |
| `broken-optimist` | deliverMatch: a lost answer counts as queued. | `ReportsAreTrue` |
| `broken-parallel` | routeBatch: deliveries of one run do not wait for each other. | `InOrder` |
| `broken-reworded` | deliverMatch: a reworded topic counts as never sent, also after the request has left. | `ReportsAreTrue` |
| `broken-routefirst-otherkey` | queueMatch: it looks at the subscription before `deliverMatch` looks for the receipt (findings 1 and 4). | `NotDeniedUnderAnotherKey` |
| `broken-routefirst-report` | the same | `ReportsAreTrue` |
| `broken-routefirst-twice` | the same | `NeverTwice` |
| `broken-silent` | routeBatch: an unconfirmed message is not reported. | `NeverLost` |
| `broken-toldflag` | withRole goes by what was sent before, not by what T3 has received. | `FirstSaysTheRole` |

`reach-*` say that a good end is never reached. TLC must refute them, or the properties would hold for nothing.

## What is assumed about T3

Read in the server code of the installed app, version 0.1.17. The library itself logs in with the command line tool of 0.1.16.

| Assumption | How it was checked |
| --- | --- |
| A step's result is stored after its body. A crash before that repeats the whole step. T3 tries the write of a result again until it works. | Known before this work. The repeated write is `retryPersistence` in the workflow engine. |
| A cancelled run has ended for every reader at once, and its running step still goes on to its end. | `cancelRun` writes `cancelled` and `ended_at` before it interrupts, and steps are not interruptible. |
| Nobody can pause a run while its step runs. A run pauses only when a step failed, and with `resumeAfter: []` T3 does not resume it by itself. | There is no such request in the engine, and `runPaused` is called only for failed steps. This matters: `inspect` would take a paused run as `changed`, and the message would be dropped without a report. |
| Commands for one thread are carried out one at a time, in the order in which they arrived. | The lock per thread is a semaphore with one permit, whose waiters are in a list. That no request overtakes another before the lock is assumed. `InOrder` depends on it only after a lost answer. |
| Receipt, event and projection change in one transaction. A repeated command id gets its first receipt back, also a refusal. | `commitCommand`, `commitRejectedCommand` and `replayReceipt`. |
| A message for an archived or deleted thread is refused. | `dispatchMessage`. |
| Commands that were not carried out are gone after a crash. | They are only in the memory of the server's process. |
| After a crash the running step of a cancelled run is not repeated. | Known before this work. If it were, `inspect` would return `changed`. |

One more is about the connector (`OwnMessages`): **no two runs of the watch match the same message.** The delivery key contains the run, so the code does not protect against it. A new subscription reports nothing older than itself, and the lease lets a new run work only when the earlier one has ended. It can still happen when a message comes after the new run has subscribed and before the earlier one ends, or when the connector sends more details of a message after a new run took over. `open-two-runs-one-message` shows the second copy.

## Not covered

- **Late arrival.** `confirm` runs right before the request leaves, and T3 carries it out a moment later. An owner who unsubscribes in between still gets that message (`open-late-arrival`). The code can't prevent this.
- **What a cancelled run was holding.** Messages that it had taken but not delivered are only in its journal. No later run reads them.
- What the thread does with a message after T3 has queued it. A person can remove it from the queue, and settling the thread cancels queued automatic messages.
- Everything before a match: the connector, wakes, acknowledgements, the classifier and the cutoff at the deadline.
- Two owners of one watch. Their deliveries follow each other and share nothing but the run. The model has one.
- The lease. A run can only claim it when the earlier one has ended, and then `inspect` already stops the earlier run. The model has the end of the run, and `conversation-delivery.test.mjs` tests the lease itself.
- `wakeOwner` in `lib/owner-wake-v1.ts`. It uses the same queue and receipts with one fixed event per key. It was read, not modelled: it looks for the receipt first and trusts only the receipt once the request has left, so it never had these findings.
- The other commands of `owner-queue.ts`: settle, bring back, rename, link and opening a ticket's thread.
- The login itself, the checks on files and processes, and limits on text.
- Real time. `last` stands for the deadline, and a run that sleeps wakes when working hours begin. A run that wakes so late that they are over again would sleep once more.
- Whether a person hears of a paused run. T3 shows it as paused, but the watch can write no report then.
- How a watch starts, with its subscription and its lease.
