---------------------------- MODULE OwnerQueue ----------------------------
(* A matched message of a watched conversation reaches the thread that owns the watch: queueOwner in
   runtime/conversation-watch-support/owner-queue.ts, deliverMatch in delivery.ts next to it, and queueMatch in
   runtime/conversation-watch-v2.ts. One conversation, one owner, and the runs of the watch, one after the other.
   COVERAGE.md says which lines each action stands for, what is assumed about T3, and what is left out.

   One action is what the code does between two points at which it waits. `Guard` is the `confirm` check together with the send that
   follows it without a wait. `Apply` is T3 carrying the command out, at any later moment. *)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS Parts,        \* how many deliveries there can be (a delivery is one part of deliveryParts, with its own journaled step)
          Runs,         \* how many runs of the watch can follow each other
          MaxEvents,    \* how often anything outside the runs happens
          MaxFaults,    \* server crashes, refused or dropped commands, lost answers, failed reads, failed reports
          Ticket,       \* whether the owner is a ticket's thread: then deliveries take turns, and the first says what the thread is for
          OwnMessages,  \* the assumption that no two runs match the same message, see Match. FALSE takes it away
          Broken        \* faults to put in, {} for the code as it is

VARIABLES
  topic,   \* the store entry conversation-watch/topics/<run>/<owner>: enabled or not, and a version of its intent
  thr,     \* whether the owner's thread can receive a message (`receives`): not archived or deleted
  hours,   \* whether it is within the watch's working hours
  last,    \* per run: it waits for no more working hours: this is its final batch, or the deadline comes before the next window
  st,      \* each run: "new", "live", "paused" (a step failed), "leaving" (cancelled, its running step still ends), "gone"
  n,       \* how many deliveries there have been
  d,       \* the deliveries, see Blank
  batch,   \* per run: its current batch, if any: the intent's version it was sorted for, and whether the owner unsubscribed since
  mem,     \* per run: the messages it will not deliver again (`reported`)
  net,     \* commands for the owner's thread that have left and that T3 has not carried out yet, oldest first
  acc, rej,\* the delivery keys with an accepted and with a rejected receipt
  box,     \* what the owner's thread has received, oldest first
  turn,    \* `queues` for this owner: the deliveries that take turns
  events, faults

vars == <<topic, thr, hours, last, st, n, d, batch, mem, net, acc, rej, box, turn, events, faults>>
outside == <<topic, thr, hours, last>>
t3 == <<net, acc, rej, box>>
R == 1..Runs
P == 1..n
NoBatch == [any |-> FALSE, ver |-> 0, left |-> FALSE]
Is(fault) == fault \in Broken
\* pc: "look", "before", "turn", "auth", "sent", "revoke", "result": inside the delivery step. "told": the step's result is stored.
\*     "window": the run sleeps until working hours begin.
\*     "done": the run is over with it. "dead": the step of a cancelled run, stopped by a crash.
\* src, key: the message, and the delivery key. ver: the version of the intent it matched. try: how often its step was started again.
\* sure: T3's answer confirmed it. clear: clearedForDispatch. defer: deferred. role: its text says what the thread is for.
\* out: the step's result. told: what the report says: "none", "sent", "check", "notsent".
\* held: it waited for working hours at least once.
\* left (what the owner did, not the code): the owner unsubscribed after the message was matched.
Blank == [run |-> 0, src |-> 0, key |-> 0, ver |-> 0, pc |-> "new", try |-> 0, sure |-> FALSE, clear |-> FALSE, defer |-> FALSE,
          role |-> FALSE, out |-> "none", told |-> "none", held |-> FALSE, left |-> FALSE]
InStep == {"look", "before", "turn", "auth", "sent", "revoke", "result"}
Works(p) == st[d[p].run] \in {"live", "leaving"}
Set(p, x) == d' = [d EXCEPT ![p] = x]
Mine(p) == {i \in 1..Len(net) : net[i].p = p}

----------------------------------------------------------------------------
(* What the code reads *)
Route(r) == topic[r].on /\ (Is("ended") \/ st[r] = "live")
Inspect(x) ==  \* inspect in delivery.ts, one read snapshot
  CASE x.key \in acc -> "queued"
    [] x.key \in rej -> "unconfirmed"
    [] ~Route(x.run) -> "changed"
    [] topic[x.run].ver # x.ver -> "reworded"
    [] OTHER -> IF thr THEN "ready" ELSE "unavailable"
\* The same in the world itself, whatever the code checks: may this message leave for the owner now?
Welcome(x) == st[x.run] = "live" /\ topic[x.run].on /\ topic[x.run].ver = x.ver /\ thr /\ hours

----------------------------------------------------------------------------
(* A run finds a match. The topics step has read the subscription, the classifier has answered, and both are in the journal. A
   delivery either belongs to a new batch or goes on with the current one, whose intent can be outdated by now. Deliveries of one run
   follow each other. A message can come a second time, with more details, alone or in other company: then its key is another one. *)
Match(r) ==
  /\ st[r] = "live" /\ n < Parts
  /\ \A p \in P : d[p].run = r => d[p].pc = "done" \/ (Is("parallel") /\ d[p].pc \in InStep)
  /\ \E b \in (IF topic[r].on THEN {[any |-> TRUE, ver |-> topic[r].ver, left |-> FALSE]} ELSE {}) \cup (IF batch[r].any THEN {batch[r]} ELSE {}) :
     \E m \in {[src |-> n + 1, key |-> n + 1]}
              \cup UNION {{[src |-> d[p].src, key |-> d[p].key], [src |-> d[p].src, key |-> n + 1]} : p \in {q \in P : d[q].run = r /\ d[q].src \notin mem[r]}}
              \cup (IF OwnMessages THEN {} ELSE {[src |-> d[p].src, key |-> n + 1] : p \in {q \in P : d[q].run # r}}) :
       /\ d' = [d EXCEPT ![n + 1] = [Blank EXCEPT !.run = r, !.src = m.src, !.key = m.key, !.ver = b.ver, !.left = b.left, !.pc = "look"]]
       /\ batch' = [batch EXCEPT ![r] = b]
  /\ n' = n + 1
  /\ UNCHANGED <<outside, st, mem, t3, turn, events, faults>>

----------------------------------------------------------------------------
(* The delivery step *)
Ends(p, x, what) == Set(p, [x EXCEPT !.pc = "result", !.out = what])
Out(p, what) == Ends(p, d[p], what)
Only == UNCHANGED <<outside, st, n, batch, mem, events>>   \* what no part of the step changes

\* queueMatch: the step starts, also again after a crash. It concludes nothing itself: deliverMatch looks for the receipt first.
Look(p) == LET x == d[p]  e == topic[x.run] IN
  /\ x.pc = "look" /\ Works(p)
  /\ IF ~Is("routefirst") THEN Set(p, [x EXCEPT !.pc = "before"])
     ELSE IF ~e.on THEN Out(p, "changed") ELSE IF e.ver # x.ver THEN Out(p, "reworded") ELSE Set(p, [x EXCEPT !.pc = "before"])
  /\ Only /\ UNCHANGED <<t3, turn, faults>>

\* deliverMatch up to its first wait: the first inspect, the hours, and the place in the queue of a ticket's thread.
Key(x) == IF Is("newkey") THEN x.key + 20 * x.try ELSE x.key
Before(p) == LET x == [d[p] EXCEPT !.key = Key(d[p])]  now == Inspect(x) IN
  /\ x.pc = "before" /\ Works(p)
  /\ IF now # "ready" THEN Ends(p, x, now) /\ UNCHANGED turn
     ELSE IF ~hours THEN Ends(p, x, "closed") /\ UNCHANGED turn
     ELSE Set(p, [x EXCEPT !.pc = IF Ticket THEN "turn" ELSE "auth"]) /\ turn' = IF Ticket THEN Append(turn, p) ELSE turn
  /\ Only /\ UNCHANGED <<t3, faults>>

\* inTurn: its turn comes. withRole reads what the thread has received so far, and the login starts.
IsTold == IF Is("toldflag") THEN \E q \in P : d[q].role ELSE \E i \in 1..Len(box) : box[i].role
HasTurn(p) == Is("noturn") \/ (turn # <<>> /\ Head(turn) = p)
TakeTurn(p) ==
  /\ d[p].pc = "turn" /\ HasTurn(p)
  /\ Set(p, [d[p] EXCEPT !.pc = "auth", !.role = ~IsTold])
  /\ Only /\ UNCHANGED <<t3, turn, faults>>

\* `confirm`, and the request that leaves right after it. A veto ends in the finally block of `send`, which revokes the session.
Guard(p) == LET x == d[p]  now == Inspect(x) IN
  /\ x.pc = "auth"
  /\ IF ~Is("confirm") /\ (now # "ready" \/ ~hours) THEN Set(p, [x EXCEPT !.pc = "revoke", !.defer = (now = "ready")]) /\ UNCHANGED net
     ELSE /\ Set(p, [x EXCEPT !.pc = "sent", !.clear = TRUE])
          /\ net' = Append(net, [p |-> p, key |-> x.key, src |-> x.src, run |-> x.run, role |-> x.role, ok |-> Welcome(x)])
  /\ Only /\ UNCHANGED <<acc, rej, box, turn, faults>>

\* T3 carries out the oldest command: receipt, event and projection in one transaction. A known command id changes nothing.
Apply == LET c == Head(net) IN
  /\ net # <<>> /\ net' = Tail(net)
  /\ thr' = IF c.p = 0 THEN c.open ELSE thr
  /\ IF c.p = 0 \/ c.key \in acc \cup rej THEN UNCHANGED <<acc, rej, box>>
     ELSE IF ~thr THEN rej' = rej \cup {c.key} /\ UNCHANGED <<acc, box>>
     ELSE /\ acc' = acc \cup {c.key} /\ UNCHANGED rej
          /\ box' = Append(box, [p |-> c.p, src |-> c.src, key |-> c.key, run |-> c.run, role |-> c.role, ok |-> c.ok,
                                 there |-> st[c.run] = "live" /\ topic[c.run].on])
  /\ UNCHANGED <<topic, hours, last, st, n, d, batch, mem, turn, events, faults>>

Answer(p) ==
  /\ d[p].pc = "sent" /\ Mine(p) = {}
  /\ Set(p, [d[p] EXCEPT !.pc = "revoke", !.sure = d[p].key \in acc])
  /\ Only /\ UNCHANGED <<t3, turn, faults>>

\* The session is revoked, the next delivery to this ticket's thread may start, and deliverMatch concludes.
\* Once the request has left, only the receipt counts.
After(x) == LET now == Inspect(x)
                denied == (Is("reworded") /\ now = "reworded") \/ (Is("neversent") /\ now \in {"changed", "unavailable"}) IN
  IF now = "queued" THEN "queued"
  ELSE IF now # "ready" /\ (~x.clear \/ denied) THEN now
  ELSE IF x.defer THEN "closed"
  ELSE IF Is("optimist") THEN "queued" ELSE "unconfirmed"
Leave(p) == turn' = IF Is("keepturn") /\ ~d[p].sure THEN turn ELSE SelectSeq(turn, LAMBDA q : q # p)
Finish(p) ==
  /\ d[p].pc = "revoke" /\ Leave(p)
  /\ Out(p, IF d[p].sure THEN "queued" ELSE After(d[p]))
  /\ Only /\ UNCHANGED <<t3, faults>>

----------------------------------------------------------------------------
(* What the run does with the step's result *)
\* T3 stores the result. A cancelled run ends here.
End(p) == LET x == d[p] IN
  /\ x.pc = "result" /\ Works(p)
  /\ IF st[x.run] = "leaving" THEN st' = [st EXCEPT ![x.run] = "gone"] /\ UNCHANGED <<d, batch>>
     ELSE /\ UNCHANGED st
          /\ IF x.out = "changed" THEN Set(p, [x EXCEPT !.pc = "done"]) /\ batch' = [batch EXCEPT ![x.run] = NoBatch]
             ELSE Set(p, [x EXCEPT !.pc = "told"]) /\ UNCHANGED batch
  /\ UNCHANGED <<outside, n, mem, t3, turn, events, faults>>
\* queueMatch after "closed": the step delivery-clock-... reads the time. Within working hours it tries again at once, in a new step. Outside
\* them it sleeps until they begin. When the run waits for no more of them (`last`), "closed" is the answer, and Report comes next.
Again(p) == Set(p, [d[p] EXCEPT !.pc = "look", !.out = "none", !.defer = FALSE, !.clear = FALSE, !.role = FALSE, !.held = TRUE])
Clock(p) ==
  /\ d[p].pc = "told" /\ d[p].out = "closed" /\ st[d[p].run] = "live" /\ ~last[d[p].run]
  /\ IF hours THEN Again(p) ELSE Set(p, [d[p] EXCEPT !.pc = "window"])
  /\ Only /\ UNCHANGED <<t3, turn, faults>>
Wakes(p) ==
  /\ d[p].pc = "window" /\ st[d[p].run] = "live" /\ hours /\ Again(p)
  /\ Only /\ UNCHANGED <<t3, turn, faults>>
\* workflowNote, a step of its own, and `remember`.
Report(p) == LET x == d[p] IN
  /\ x.pc = "told" /\ st[x.run] = "live" /\ (x.out = "closed" => last[x.run] \/ Is("hurry"))
  /\ Set(p, [x EXCEPT !.pc = "done", !.told = IF x.out = "queued" THEN "sent" ELSE IF x.out # "unconfirmed" THEN "notsent"
                                                ELSE IF Is("silent") THEN "none" ELSE "check"])
  /\ mem' = [mem EXCEPT ![x.run] = IF Is("forget") /\ x.out # "queued" THEN @ ELSE @ \cup {x.src}]
  /\ UNCHANGED <<outside, st, n, batch, t3, turn, events, faults>>

\* What the runs and T3 do by themselves, for NeverStuck. Next lists the same actions.
Step(p) == Look(p) \/ Before(p) \/ TakeTurn(p) \/ Guard(p) \/ Answer(p) \/ Finish(p) \/ End(p) \/ Clock(p) \/ Wakes(p) \/ Report(p)
Work == Apply \/ \E p \in P : Step(p)

----------------------------------------------------------------------------
(* What happens outside the runs *)
Event == events < MaxEvents /\ events' = events + 1
Calm == UNCHANGED <<n, batch, mem, t3, turn, faults>>
Subscribes(r, on) == /\ Event /\ st[r] = "live" /\ topic[r].on # on /\ topic' = [topic EXCEPT ![r].on = on]
  /\ d' = [p \in 1..Parts |-> IF ~on /\ d[p].run = r THEN [d[p] EXCEPT !.left = TRUE] ELSE d[p]]
  /\ batch' = [batch EXCEPT ![r].left = (@ \/ ~on) /\ batch[r].any]
  /\ UNCHANGED <<thr, hours, last, st, n, mem, t3, turn, faults>>
\* Another wording, or the first one again.
Rewords(r) == /\ Event /\ st[r] = "live" /\ topic[r].on /\ \E v \in {0, topic[r].ver + 1} \ {topic[r].ver} : topic' = [topic EXCEPT ![r].ver = v] /\ UNCHANGED <<thr, hours, last, st, d>> /\ Calm
\* Somebody archives the thread or brings it back. T3 takes this command in its turn too.
Archives == \E open \in BOOLEAN : Event /\ net' = Append(net, [p |-> 0, open |-> open, ok |-> TRUE])
  /\ UNCHANGED <<outside, st, n, d, batch, mem, acc, rej, box, turn, faults>>
Closes == hours /\ Event /\ hours' = FALSE /\ UNCHANGED <<topic, thr, last, st, d>> /\ Calm
\* They always begin again, so this takes no change from the budget.
Opens == ~hours /\ hours' = TRUE /\ UNCHANGED <<topic, thr, last, st, d, events>> /\ Calm
\* The run gets to its final batch, or so close to its deadline that no working hours are left.
LastCall(r) == Event /\ st[r] = "live" /\ ~last[r] /\ last' = [last EXCEPT ![r] = TRUE] /\ UNCHANGED <<topic, thr, hours, st, d>> /\ Calm
\* T3 records at once that a cancelled run has ended. The step that runs goes on to its end. A run that ends by itself, at its deadline
\* or because its subscription was cancelled, has no delivery open by then: that is the second way.
Cancel(r) == /\ Event /\ st[r] \in {"live", "paused"} /\ r < Runs
  /\ \/ (\E p \in P : d[p].run = r /\ d[p].pc \in InStep) /\ st' = [st EXCEPT ![r] = "leaving"]
     \/ (\A p \in P : d[p].run = r => d[p].pc \notin InStep \ {"look"}) /\ st' = [st EXCEPT ![r] = "gone"]
  /\ UNCHANGED <<outside, d>> /\ Calm
\* The next run of the watch claims the lease, which it can as soon as the earlier run counts as ended.
Begin(r) == /\ r > 1 /\ st[r] = "new" /\ st[r-1] \in {"leaving", "gone"} /\ st' = [st EXCEPT ![r] = "live"]
  /\ UNCHANGED <<outside, n, d, batch, mem, t3, turn, events, faults>>
\* Only a person does this: safeRuntime registers every workflow with `resumeAfter: []`, so T3 never resumes one by itself.
Resume(r) == st[r] = "paused" /\ st' = [st EXCEPT ![r] = "live"] /\ UNCHANGED <<outside, d, events>> /\ Calm

(* What goes wrong *)
Fault == faults < MaxFaults /\ faults' = faults + 1
Same == UNCHANGED <<outside, st, n, batch, mem, events>>
\* The server stops. Every running step starts again from its first line. Commands that were not carried out are gone.
Crash == /\ Fault /\ net' = <<>> /\ turn' = <<>>
  /\ d' = [p \in 1..Parts |-> IF d[p].pc \notin InStep THEN d[p] ELSE IF st[d[p].run] # "live" THEN [d[p] EXCEPT !.pc = "dead"]
             ELSE [d[p] EXCEPT !.pc = "look", !.try = @ + 1, !.sure = FALSE, !.clear = FALSE, !.defer = FALSE, !.role = FALSE, !.out = "none"]]
  /\ st' = [r \in R |-> IF st[r] = "leaving" THEN "gone" ELSE st[r]]
  /\ UNCHANGED <<outside, n, batch, mem, acc, rej, box, events>>
Refused == Fault /\ net # <<>> /\ Head(net).p # 0 /\ net' = Tail(net) /\ rej' = (IF Head(net).key \in acc THEN rej ELSE rej \cup {Head(net).key}) /\ UNCHANGED <<acc, box, d, turn>> /\ Same
Dropped == Fault /\ net # <<>> /\ Head(net).p # 0 /\ net' = Tail(net) /\ UNCHANGED <<acc, rej, box, d, turn>> /\ Same   \* fails in T3 without a receipt
\* The time limit passes or the connection closes. T3 can still carry the command out.
AnswerLost(p) == Fault /\ d[p].pc = "sent" /\ Set(p, [d[p] EXCEPT !.pc = "revoke"]) /\ UNCHANGED <<t3, turn>> /\ Same
\* The login, a read in withRole or in `confirm`, or the connection fails before anything leaves.
LoginFails(p) == Fault /\ (d[p].pc = "auth" \/ (d[p].pc = "turn" /\ HasTurn(p))) /\ Set(p, [d[p] EXCEPT !.pc = "revoke"]) /\ UNCHANGED <<t3, turn>> /\ Same
\* A read fails: in the first inspect (then the second one can work), or in the last one.
ReadFails(p) == /\ Fault /\ d[p].pc \in InStep /\ Works(p)
  /\ \/ d[p].pc = "before" /\ (Out(p, "unconfirmed") \/ Out(p, After(d[p]))) /\ UNCHANGED turn
     \/ d[p].pc = "revoke" /\ ~d[p].sure /\ Out(p, "unconfirmed") /\ Leave(p)
  /\ UNCHANGED t3 /\ Same
\* A step outside step.try fails: the report, the clock or a status can't be written. The run pauses until a person resumes it, and tries
\* the same step again.
StepFails(p) == Fault /\ d[p].pc \in {"told", "window"} /\ st[d[p].run] = "live" /\ st' = [st EXCEPT ![d[p].run] = "paused"]
  /\ UNCHANGED <<outside, n, d, batch, mem, t3, turn, events>>

----------------------------------------------------------------------------
Init == /\ topic = [r \in R |-> [on |-> TRUE, ver |-> 0]] /\ thr = TRUE /\ hours = TRUE /\ last = [r \in R |-> FALSE]
  /\ st = [r \in R |-> IF r = 1 THEN "live" ELSE "new"] /\ n = 0 /\ d = [p \in 1..Parts |-> Blank]
  /\ batch = [r \in R |-> NoBatch] /\ mem = [r \in R |-> {}] /\ net = <<>> /\ acc = {} /\ rej = {} /\ box = <<>> /\ turn = <<>>
  /\ events = 0 /\ faults = 0
\* TLC names a step after the operator that stands here. It does so only when each \E here goes over a constant set, so not over P.
Next ==
  \/ \E p \in 1..Parts : Look(p) \/ Before(p) \/ TakeTurn(p) \/ Guard(p) \/ Answer(p) \/ Finish(p) \/ End(p) \/ Clock(p) \/ Wakes(p) \/ Report(p)
  \/ Apply \/ Archives \/ Closes \/ Opens \/ Crash \/ Refused \/ Dropped
  \/ \E r \in R : Match(r) \/ Subscribes(r, TRUE) \/ Subscribes(r, FALSE) \/ Rewords(r) \/ LastCall(r) \/ Cancel(r) \/ Begin(r) \/ Resume(r)
  \/ \E p \in 1..Parts : AnswerLost(p) \/ LoginFails(p) \/ ReadFails(p) \/ StepFails(p)
Spec == Init /\ [][Next]_vars
\* The same, and what can go on by itself does so sooner or later. SPECIFICATION Fair leaves a paused run to a person who never comes.
Fair == Spec /\ WF_vars(Work) /\ WF_vars(Opens)
FairResumed == Fair /\ WF_vars(\E r \in R : Resume(r))

----------------------------------------------------------------------------
(* The promise *)
In(k) == \E i \in 1..Len(box) : box[i].key = k
\* No message enters the owner's thread twice.
NeverTwice == \A i, j \in 1..Len(box) : i < j => box[i].src # box[j].src
\* When the run is over with a match, the thread has it or a report shows it, unless the owner unsubscribed in the meantime.
NeverLost == \A p \in P : d[p].pc = "done" => In(d[p].key) \/ d[p].told # "none" \/ d[p].left
\* "sent" is said only of a delivery that the thread has. "No thread received it" is said only of a message that the thread does not have,
\* under any delivery key, now and later. Nothing takes such a report back: the watch closes only its requests to resume or restart it.
Has(src) == \E i \in 1..Len(box) : box[i].src = src
ReportsAreTrue == \A p \in P : (d[p].told = "sent" => In(d[p].key)) /\ (d[p].told = "notsent" => ~Has(d[p].src))
\* A part of it: a report denies a message that came in another delivery.
NotDeniedUnderAnotherKey == \A p \in P : d[p].told = "notsent" => \A i \in 1..Len(box) : box[i].src = d[p].src => box[i].key = d[p].key
\* The thread gets the messages in the order in which the runs matched them.
InOrder == \A i, j \in 1..Len(box) : i < j => box[i].p < box[j].p
\* A request leaves only for an owner who is subscribed to this run with this intent, whose thread is open, within working hours.
LeavesOnlyForTheOwner == (\A i \in 1..Len(net) : net[i].ok) /\ (\A i \in 1..Len(box) : box[i].ok)
\* A message is given up because of the working hours only when the run waits for no more of them.
GivesUpOnlyAtTheEnd == \A p \in P : d[p].pc = "done" /\ d[p].out = "closed" => last[d[p].run]
\* No deadlock: when neither a live run nor T3 has anything left to do, each delivery of a live run is over or sleeps until working hours
\* begin. This says nothing about a paused run, and not that the end is ever reached. ComesToAnEnd does.
NeverStuck == ~ENABLED Work => \A p \in P : st[d[p].run] = "live" => d[p].pc = "done" \/ (d[p].pc = "window" /\ ~hours)
\* Each delivery comes to its end, or its run is cancelled. Holds with FairResumed only.
Ended(p) == d[p].pc \in {"new", "done", "dead"} \/ st[d[p].run] = "gone"
ComesToAnEnd == \A p \in 1..Parts : (d[p].pc # "new") ~> Ended(p)
\* The first message that a ticket's thread gets says what the thread is for.
FirstSaysTheRole == Ticket /\ box # <<>> => box[1].role
\* Only one says so. After a lost answer two can, which does no harm (open-role-twice). It is checked without faults.
OneSaysTheRole == \A i, j \in 1..Len(box) : i < j => ~(box[i].role /\ box[j].role)

(* Checks that must fail *)
\* The gap between `confirm` and T3: the owner can have left when the message arrives.
NothingAfterLeaving == \A i \in 1..Len(box) : box[i].there
\* Good ends that must be reachable
NoSentAfterCrash == ~\E p \in P : d[p].try > 0 /\ d[p].told = "sent"
NoFoundAfterLostAnswer == ~\E p \in P : d[p].out = "queued" /\ ~d[p].sure /\ d[p].try = 0 /\ d[p].clear
NoTwoSent == ~\E p, q \in P : p # q /\ d[p].told = "sent" /\ d[q].told = "sent" /\ d[p].src # d[q].src
NoOverlap == ~(st[1] = "leaving" /\ \E p, q \in P : d[p].run = 1 /\ d[q].run = 2 /\ d[p].pc = "sent" /\ d[q].pc = "turn")
NoClosedReport == ~\E p \in P : d[p].out = "closed" /\ d[p].told = "notsent"
NoSentAfterHours == ~\E p \in P : d[p].held /\ d[p].told = "sent"
=============================================================================
