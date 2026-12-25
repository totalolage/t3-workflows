# T3 workflows

Reusable T3 workflow definitions for macOS and Linux. This package is opt-in. Stow ignores it. Verification and assembly have no effect on a running server.

[Registered versions and dependencies](runtime/audit/WORKFLOWS.md) · [Runtime](runtime/lib/runtime-v1.ts) · [Guarded worker](runtime/support/worker/control.mjs)

## What runs

| Workflow | How it starts | When it uses a model |
| --- | --- | --- |
| `conversation-watch` | Explicit Slack or Teams watch with a topic and optional owner | One read-only Drone turn per batch of new messages. Matches go to each subscribed owner in bounded batches. Empty waits, notices, outages and deadlines cannot initiate discovery. |
| `await-release` | Explicit GitHub tag, branch, release or Jira watch | Never. Code verifies the requested evidence. The owner thread is woken once with the release or the end of the watch, and the follow-up brief. |
| `operation-watch` and `operation-check` | Five-minute local inventory and due checks | Never. Code measures progress of specific operations. A possible stall is visible on the check. |
| `validate-at-sha` | Trusted caller provides a command, worktree and commit | One analysis of an actual failed validation, by an agent on this server that has half an hour to start. Checks run under a lock and reattach on replay. A check that did not pass wakes the owner thread once. |
| `dotfiles-repair` | Manual, with an explicit store opt-in | Never. Checks the dotfiles subagents installer and repairs local links when safe. |
| `subscription-control` | A signed-in local panel submits a specific revision and target | Never. A bounded local request applies a user-selected Exangelos change. |

Reports and status records remain passive. Two event-driven deliveries can wake an owner thread: a [conversation match](runtime/conversation-watch-support/delivery.ts) and an [awaited result](runtime/lib/owner-wake-v1.ts). An overlay can also [open the one thread that owns a ticket](runtime/conversation-watch-support/owner-queue.ts) after a person approved that work. Its IDs follow from the ticket, so a repeat never opens a second one. The core rule is **zero agent polling**. Never launch a model to see whether work happened, check quota, retry a failed lookup, or read a missed conversation. Use Exangelos events or explicit deterministic checks. Keep work policies, account identifiers, saved connector data and project defaults outside this package.

### Conversation matches

A verified Slack or Teams message, reply or edit enters the pending journal before acknowledgement. Each batch uses the shared Drone helper to classify new messages against enabled topics. When a message is ambiguous or lacks a preview, the classifier may use up to five read-only lookups across the batch. It can read the referenced message, its parent and recent replies, or relevant Jira, PR, code and running session context where available. Prior context can clarify a match but cannot trigger one. The classifier returns event positions and topic codes. The watch supplies the original permalink and rechecks the topic and conversation lease before delivery.

A plausible match that remains unclear is marked for verification. If the messages cannot be classified, every subscribed thread receives them, marked as unsorted, and decides for itself. An ownerless watch leaves one inbox note instead. A relevant batch goes to the subscribed working thread. Long batches split on message boundaries, with a receipt per part. If working hours close during classification, the watch holds the result for the next window and checks the subscription again. When the watch ends before that window, the match stays in Reports. When it ends and messages may have been missed, or at its wake limit, one inbox note asks a person to check or restart it. An outage during the watch stays in Reports, because the subscription continues where it stopped. A subscription that had to be replaced cannot report earlier messages, so an inbox note asks a person to check the conversation. No request cards or reminder children are created. The owner continues its existing work and asks a person only when it needs a decision. A watch grants no permission to post or approve anything. Ownerless watches record reports only. Shared subscribers can disable their own topic without changing anyone else's.

The [local transport](runtime/conversation-watch-support/owner-queue.ts) uses a short-lived session on this server with the `orchestration:operate` scope. It explicitly queues after active work and leaves pending answers untouched. Stock T3 labels the input as server-originated with user role, so the message identifies itself as automated. A stable command ID lets a replay find the original receipt. An unconfirmed delivery leaves a warning in Reports for reconciliation. The working thread uses its own normal provider and can consume quota. No update goes to a different owner as a fallback.

## Verify or assemble

Clone the [standalone package](https://github.com/totalolage/t3-workflows) and run these commands from its root. If you already manage the package inside dotfiles, use the `t3-workflows` subdirectory instead.

Use Node 24 and Python 3 (3.15 on macOS). First setup targets stock T3 Code 0.1.16 and its SQLite schema: the signed macOS app, or the stock Linux runtime under `$T3CODE_HOME/runtime/versions`. Online installation and pruning support primary servers 0.1.16 and 0.1.17, whose scheduler and registry contracts have been verified. An upgrade leaves the primary, the pinned 0.1.16 worker and its CLI in place. Once installed, the launcher and Conversation Watch check the local server process and route independently of the Desktop version. The worker must still match its pinned version. Git, system SQLite, the GitHub CLI and Exangelos support the corresponding features. The Python dotfiles integration test uses the local `~/.dotfiles` checkout and archives `origin/master` into a disposable fixture.

```sh
./test.sh
```

This verifies the package and runs every suite whose files changed since it last passed. [Turborepo](https://turborepo.dev) keeps the results in one local cache for all checkouts (`~/Library/Caches/t3-workflows-turbo` on macOS, `${XDG_CACHE_HOME:-~/.cache}/t3-workflows-turbo` on Linux). Remote cache and telemetry are off. Arguments go to turbo, such as `./test.sh test:flows` or `./test.sh --force`. It needs pnpm (or corepack) and installs the pinned turbo on first use. A new test file needs a script in [package.json](package.json) and a task in [turbo.json](turbo.json) that lists every file it loads. `test:tasks` fails until both are complete.

`setup.py --out /absolute/new-directory` produces a verified copy. Supply `--overlay /path/to/private-checkout` for additions. Use `format` 1 and `assembled` with a SHA-256 for each runtime-relative file. Pin the full standalone Git commit in `standalone` or the full dotfiles commit in `dotfiles`. An overlay that supports both layouts should supply both. The installer compares the full package against the pin for the current layout. Unrelated dotfiles changes are allowed. It refuses to shadow shared source. Only `audit/runtime.json` and `audit/WORKFLOWS.md` can be replaced by their integrated versions. The overlay must be trusted and independently reviewed before running setup because registration loads the modules.

## Installation and upgrades

For a managed installation, use the normal install command with the server, Workflows and the paired worker still running. Add the same `--overlay /path/to/checkout` for combined installations. `T3CODE_HOME` defaults to `~/.t3`.

```sh
python3.15 -B setup.py --install
```

New runs use the newest version of each name. Each existing run keeps its original handler, dependencies, waits, approvals and subscription. The installer checks the prior receipt, the journal and the worker interface, stages an immutable directory under `workflows/releases` and publishes one root import file. It checks the stock server's registered versions, triggers and definition revision with a short-lived read-only session, revokes the session and saves the receipt. After publishing it asks a busy server again for up to two minutes. It leaves settings, budgets and recovery unchanged.

Run `python3.15 -B setup.py --prune` to remove drained versions. It uses the installed receipt. It keeps releases containing current handlers, open or paused work, unfinished cancellation cleanup, queued messages or a pinned child that a retained parent could still invoke. A durable timer protects its own run's version. An unattributed clock defers cleanup. Pruning keeps the private backup and history. From the installed directory, `node audit/inventory.mjs --json` shows current sources and `node audit/inventory.mjs --loaded --json` includes retained registrations.

Verify the whole assembled release in an isolated stock server before publishing it. The offline inventory checks the supported workflow options and registrations. T3 additionally checks schemas and engine behavior. Reloading definitions in place can replay in-flight steps, so every external write needs a replay-safe receipt. The server and worker processes continue running.

If interrupted, repeat the same operation with the same verified sources. `workflow-safety/online-pending.json` protects the transition. A visible version may already have new runs, so recovery verifies the saved plan and finishes it in place. If the registry, journal, receipt or source no longer agrees, leave service running and inspect the mismatch. Never delete the pending record or replace live files by hand.

Ship one current version per name. Increase every version in an entrypoint whose code or local dependencies change. Keep the same workflow names between online releases. Renames, removals and incompatible worker interface changes require a separate migration plan. A refused update is not a request to stop services.

### First setup

On a fresh profile with the engine already off, prepare the stock server tools and the paired profile once.

```sh
export T3CODE_HOME="$HOME/.t3"
python3.15 -B runtime/support/worker/stock.py
node runtime/support/worker/control.mjs prepare
python3.15 -B setup.py --install
```

`prepare` creates private local state. A cold installation checks that no prior work needs the old handlers. For one-time adoption of an existing reviewed checkout on an inactive profile, add `--adopt` and a full Git revision. The installer verifies all files and keeps the checkout metadata. Subsequent installs use the receipt. An empty enabled server with the stock tools already available also supports the online path.

On macOS, `stock.py` verifies the app signature and unpacks the server. On Linux, it checks the completed stock install at `$T3CODE_HOME/runtime/versions/0.1.16`, copies it into a private `workflow-safety/stock-0.1.16` and runs the copy's `t3 --version`. It refuses links that resolve outside that directory, special files, world-writable paths, and a group-writable version directory or `t3` binary. Later runs compare the copy with the source and change nothing. On both platforms, the worker and the online installer's registry check run `workflow-safety/stock-0.1.16/t3`. On macOS this file starts the Node that was in use when `stock.py` created it, by its full path. Keep that Node version installed: `stop --now` also starts the CLI this way.

A primary server can listen on `0.0.0.0`, as a Linux service does, only if its `server-runtime.json` origin is `http://127.0.0.1:<port>`. Cold and online installs, the registry check and the worker apply the same rule. The worker and relay still require `127.0.0.1`.

### Runtime-only installation

Some hosts keep repository-owned workflows in `$T3CODE_HOME/workflows`. On those hosts, install only the shared runtime:

```sh
python3.15 -B runtime/support/worker/stock.py
python3.15 -B setup.py --install-runtime
node "$T3CODE_HOME/workflows/support/worker/control.mjs" prepare --runtime
```

This mode owns only `lib/`, `support/worker/`, `conversation-watch-support/`, which `lib/` imports, `audit/check.mjs` and a generated `audit/runtime.json` that lists exactly the files in those subtrees. `workflow-safety/installed.json` records `"mode": "runtime"`. Other top-level files and folders stay unchanged. The installer refuses to proceed while Workflows is on, the worker runs, admission is armed or holds permits, or installed runtime files differ from the receipt. Open runs of other workflows do not block it, because it replaces no workflow source. The source check verifies every file in these subtrees and rejects links. On a fresh runtime-only home, `prepare --runtime` writes an empty retirement registry even if other workflows have open runs. Migrations with retired IDs and full installations keep the strict open-run checks. `--install`, cold or online, and `--prune` refuse a runtime-only home. `--install-runtime` refuses a full or online installation and a pending online update. A runtime-only home has no online path: turn Workflows off, disarm and stop the worker before each runtime update. The first setup needs a 0.1.16 primary. Later runtime updates also accept 0.1.17 and keep the pinned 0.1.16 worker and CLI. After an update, start the worker, run `check`, `arm`, then turn Workflows on.

## Run the worker

The worker is a foreground process. On the first run, while Workflows is disabled, register absolute folders that already exist and pair the two local environments. Include the scratch folder and the project roots needed by callers. For example, with the scratch directory present, run

```sh
cd "$T3CODE_HOME/workflows"
node support/worker/control.mjs serve --pair "$T3CODE_HOME/scratch"
```

In another terminal, run `node support/worker/control.mjs check` from the same directory. Check worker identity, link expiry, outstanding leases, provider telemetry and retirement state. Further starts use `serve` without `--pair`. Keep the worker running for [online updates](#installation-and-upgrades). If the installer reports an incompatible worker, leave the existing deployment in place and plan that migration separately. Renew an expired link with the stock environment controls while disarmed. Do not expose the worker or relay ports outside loopback. The worker shares the OS account, project files and installed provider clients. It is a trusted local process with no sandbox for untrusted code.

The engine and model controls are separate. A migrated installation also retains a local record of retired runs.

1. Leave model admission closed. Check the retirement hold before starting work. A fresh installation has an empty registry. With a hold, current runs skip and retired IDs cannot run again. For a one-time migration, verify terminal states, cleanup, leases and connector state with the original reviewed retirement release. Only that release’s `accept-retirement` command, run from its verified runtime or retained backup with the same primary home, can release the hold. Never edit the registry or manufacture a receipt.
2. Run `check` again. `arm` is an explicit separate decision. A fresh setup never arms itself. Ordinary thread recovery settings stay unchanged.
3. `disarm` holds back new agent starts on both servers. It closes new dispatches to the worker and revokes pending quota approvals. Agent steps on the main server that use [agent-limits](runtime/lib/agent-limits-v1.ts) read the same switch before each start and wait until `arm`. It does not cancel an in-flight turn. `inspect` shows the recent reservation count, pending decisions and outstanding leases. After a failed or uncertain send, inspect the associated run and external effects. For a terminal parent with an idle worker, `release <lease>` can clear that specific reservation while disarmed. A later `arm` repeats preflight.

**Full stop.** `node support/worker/control.mjs stop` lists every workflow agent that is working on either server, every thread that T3 will resume after a usage limit or go on with after a restart, and every agent that left something running after its turn. It changes nothing. `stop --now` does the full stop:

1. It holds back new agents, as `disarm` does.
2. It stops the turns of workflow agents and of the tasks they handed on, and switches off the planned resumes. In a thread that a step only borrowed, such as an owner's, it stops the step's turn, also when T3 went on with it after a restart or a usage limit, and nothing else. Tasks that such a turn handed on keep running. Other threads, and forks a person made of an agent's thread, are left alone.
3. It watches until nothing has come back for 12 seconds. It gives up when something still works after 90 seconds. After a restart T3 can take up to three minutes to go on with a turn. The command waits for that start and stops it once it is there.

The last line says `ALL STOPPED`, or `NOT ALL STOPPED` with what did not end or can start again, and the exit code is then 1. An agent that ignores the stop and a server that does not run are reported this way. A step can also be left without a turn while T3 still counts it as running, for example when someone stopped its thread by hand. T3 can then start it again minutes later. The command names such a step with its run: run `stop --now` again once it has started, or cancel the run. PR watches and scheduled tasks that an agent set up for itself are not looked at. Runs are not cancelled. Each sees a stopped step and goes on as its workflow decides, and the next agent waits until `arm`. Cancel a run with `t3 workflow cancel <run>` if it should not go on.

It works with Workflows on or off. Do it while Workflows is on if you can, and switch Workflows off afterwards if wanted, under Settings → Labs → Workflows on the main server. If a turn failed while Workflows was off, for example on a usage limit, T3 starts that step once more when Workflows is on again, even while new agents are held back. The command names these steps and ends with `ALL STOPPED FOR NOW`. Run `stop --now` again right after switching Workflows on.

Turning Workflows off is not enough on its own. New runs are refused and no new step starts, but a running turn works on to its end, and its run can no longer be cancelled. If such a turn meets a usage limit, T3 resumes its thread by itself at the reset. Once Workflows is on again, T3 may also start the same step a second time in a new thread. `disarm` alone has a similar gap: when a running turn fails, T3 starts that step once more by itself.

The worker disables automatic quota recovery, fallback and idle compaction. The loopback relay admits only the exact first request for a journaled permit, including the workflow, step, brief, provider, project and worker. The permit is spent before forwarding. Native retries, structured-output corrections and ambiguous sends cannot spend it twice. This protects the workflow dispatch path. An agent's tools and user-provided shell commands remain trusted. Never put model CLIs, nested agents or scheduling into a validation command or a brief.

Stock T3 can start a separate continuation after a process restart even when quota recovery is off. Check the original turn and any subsequent restart notifications before interpreting an outstanding permit. A continuation can finish local work after the parent has stopped. Its result cannot stand in for the original turn receipt.

## Parallel turns and local load

Each independent operation can run alongside other authorized work on the same linked T3 server. There is no global turn count or fixed pool size. Only a short update of the local permit ledger is serialized. Each continuation requires its own idle transcript. The relay checks every active turn against its exact request. Unrecognized activity blocks dispatch. A provider limit leaves other providers available.

When a worker thread starts a subagent or receives a follow-up notification, the guard checks the parent against the workflow journal or its live spent permit. A verified child can delay new starts until it finishes. It cannot inherit spending permission. Within each admission attempt the workflow reports each distinct worker hold once, including the thread, run and step. It waits on durable timers without spending a permit. It checks again before dispatch. Ordinary authorized turns continue in parallel.

An unknown worker, unsafe settings or an ambiguous receipt still stops the attempt. Read the stop detail and the matching report before acting. If the agent step fails while its permit still appears unspent, the report records that observation. The guard cannot infer why the relay refused a request and never resends it automatically. Admission reports contain diagnostic labels and verified identifiers only. No prompts, exception dumps or message contents are copied into them. For independent review, have the workflow issue a separate guarded reviewer turn with its own permit. Never ask a worker turn to delegate review.

Before issuing a permit, the guard checks the selected provider and samples the local machine. The worker command `check` reports `worker: "ready"` even when known turns are running. It reports `running`, `reservations`, `unconfirmed`, `quotaStops`, `providers` and `load` separately. Use `inspect` to identify a specific permit. The five-hour count is diagnostic. A long turn or a burst of simultaneous starts can still consume substantial quota between readings.

Use the standalone [machine load helper](runtime/lib/machine-load.ts) before any optional local work.

```ts
import { machineLoad } from "./lib/machine-load.ts";

const load = await machineLoad({ maxCpuPercent: 90, minAvailablePercent: 10 });
if (load.ready) await runLocalJob();
```

The example shows the defaults. CPU is the busy share across all cores over about 250 ms. macOS must report normal kernel memory pressure. On Linux, the available fraction uses `MemAvailable / MemTotal`. Unknown measurements defer work. Existing workflow tasks wait in code, usually 30 seconds between load checks, without a permit or a model call. An absolute deadline can still expire. A busy machine never cancels work already sent.

Quota comes from `caches/delegation-quota/windows-v2.json` and newer local T3 provider events. No provider request is made to obtain quota. Claude needs weekly and five-hour data. Codex requires weekly data and checks any additional reported window. Every window must be fresh within ten minutes, have a future reset and have more than 5 percent remaining. A reported Codex limit or spend stop blocks admission even if that event has no windows. A later balance or an omitted status does not clear a stop. An explicit false spend flag clears only the spend stop. The reader can see only the bounded local log tails from the last six hours. If a window available only in those logs becomes stale, the workflow requests an operator decision. A monitor has no reason to sample load or quota until it has concrete work.

A host without a quota cache writer can add an owner-only `workflow-safety/quota-policy.json` file. Without this file, the rules above apply unchanged. It applies only to agent steps that need a permit: [agent-limits](runtime/lib/agent-limits-v1.ts) does not read it and keeps its own quota check. The file is strict. An unknown key, a wrong type or a readable-by-others file blocks admission.

| Key | Default | Effect |
| --- | --- | --- |
| `maxAgeSeconds` | `600` | Freshness limit for every window, up to `21600` |
| `requireClaude5h` | `true` | With `false`, Claude needs only `weekly`. A reported five-hour window is still checked |
| `staleAction` | `"wait"` | With `"ask"`, an old (unexpired) reading asks for a Desktop decision instead of waiting for a refresh; approving admits one turn while still rejecting low, rejected, or expired windows |
| `allowGemini` | `false` | With `true`, `prepare` enables `antigravity` on the worker and admits it on the Gemini `weekly` and `5h` cache windows |

A quota stop can present a Desktop question. Check partial work, then choose to stop or authorize a single new attempt. A newer healthy quota observation can permit an early retry even before the original reset time. No timer calls a provider. Non-repeatable steps, unverified failures and uncertain receipts require inspection. A limit hit does not change recovery for ordinary threads.

## Laptop sleep and reconnects

A powered-off machine cannot receive events. When T3 restarts, the journal retains finished work and pending waits. Exangelos supplies retained events. A missing interval is a coverage gap, and the absence of an event proves nothing about that interval.

Use [`limitedAgent`](runtime/lib/agent-limits-v1.ts) for an agent on this T3 server. A new thread has to name its model. It handles a usage limit inside the run: it settles the limited threads, sleeps until the reset and continues the thread that did the work. Every result has a `receipt` that tells whether the turn was never sent, was sent with an unknown outcome, or finished, and in which thread. `validate-at-sha` uses it for its failure analysis. An agent is told to work alone unless the step sets `delegates: true`, and a new thread runs in `auto` mode unless the step names another `runtimeMode`. A wait can last days, so a workflow whose start depends on live state passes `recheck`: it runs after every wait, right before the turn, and can refuse it. T3 starts a failed step once more by itself, so move only steps that are safe to start twice.

Use [the reconnect helper](runtime/lib/reconnect-v1.ts) through `safeRuntime(T3).step` for a read or a request whose ownership and previous result can be checked on every attempt. For example, inside a workflow body with an existing lookup Effect, use

```ts
const version = yield* step("lookup", {
  returns: Schema.String,
  reconnect: { until: payload.until },
}, lookup);
```

With `reconnect: true`, an eligible operation can wait indefinitely. Timers back off from one minute to fifteen minutes. A deadline still uses wall time. Use an absolute millisecond `notAfter` on a time-sensitive agent request too. If it expires before admission, `agent.try` returns a failed result with `expired: true` so the workflow can report pending evidence. A required `agent` step stops. Neither path reserves a new turn. Let final reads of already retained evidence reconnect after the cutoff, and apply the cutoff to event times and any fresh action. Never opt a model, unguarded write or arbitrary command into reconnection. Authentication, ownership changes, quota and invalid data need their own handling.

The shared command helper treats a silent timeout of an Exangelos `show`, `list` or `events` read as a temporary loss of service. The helper issues one command. The surrounding workflow chooses whether to wait or defer until its next scheduled check. A timeout alone gives no authority to repeat a write.

The workflow worker remains a foreground process. After a reboot, start the paired worker with `node support/worker/control.mjs serve` in the installed directory. No pairing or new scheduler is needed for routine restarts. A prepared worker can come up after the host. A queued task waits without reserving any model budget for the worker, a usable network interface or a fresh reading to replace old healthy quota data. The interface check cannot guarantee remote service availability. Missing or invalid quota data, an actual limit, a lost link or an ambiguous previous launch still prevent work. Inspect outstanding permits before authorizing any replacement.

Validation uses the operating system's boot identity when reattaching. A previous boot's PID cannot identify today's process. A saved result is reused, an unclaimed job can start, and a claimed job with no reliable exit requires inspection. A recognized final transport error without a recorded test failure is inconclusive. Triage requires a nonzero exit or a parsed failing count. A missing exit alone never launches an agent. Never discard an interrupted job's evidence to force a rerun.

## Build a workflow

The [map](runtime/audit/WORKFLOWS.md) lists direct imports for each source file. Run `node audit/inventory.mjs --json` in `runtime` to see both `direct` imports and the full `dependencies` chain. The inventory rejects a second registration for a name.

### Current status and durable reports

Use [`createStatus`](runtime/lib/status1.ts) once inside each workflow body. Write a short, plain-English status before the first long wait and whenever the situation changes. Compute it from the request and recorded results. A quiet wake adds no record. Never fetch data or call a model for the sidebar.

```ts
import { createStatus } from "./lib/status1.ts";
import { safeRuntime } from "./lib/runtime-v1.ts";

const { workflow, tracking, wait } = safeRuntime(T3);

// Inside a serial workflow body, after the checks were confirmed
const status = createStatus("PR #" + p.pr);
const { step, agent } = tracking(status);
yield* status("waiting", "Checks passed, waiting for a review", {
  facts: [{ label: "Checks", value: "Passed", ok: true }],
});
```

Use the returned `step` for reconnecting reads and `agent` for guarded work. A retry or a busy worker temporarily shows a wait and restores the previous phase when work can continue. Prefer one serial writer. Independent parallel writers need separate, deterministic branch names, such as `createStatus("Build", "lint")`. Recreate them in the same place on replay. The clock runs inside the durable status step.

Each completed `status/<slug>` is a full `t3wf/status` v1 snapshot. Read the latest in journal order. It includes `about`, `now`, `at` and `state` (`working`, `waiting`, `blocked` or `done`). Reserve `blocked` for work requiring outside help. Keep identifiers, message contents, log output and hashes out of display text. A fact's `ok` is `null` when unknown or neutral. Omitted facts and watches clear previous ones.

Include `watch` only after confirming the subscription channel. `monitorOnly` joins a pure watch to the subscription row. Enable `controls` only when the workflow honours pause, resume and cancel. Set `cancelStopsRun` when cancellation ends monitoring. The frontend gives native decisions, pauses, errors and terminal state priority, including when a forced stop prevents a final record. An ended run has no controls.

Keep durable evidence in notes, such as a release link, coverage gap or handoff. Preserve notes used for routing, including the original subscriber announcement on a shared conversation. A status change alone should never fill the reports inbox. Every note states `inbox`. Use `true` only when a person has to act or asked for that result, and `false` to keep it in the run's history. Write it with `noteText`: a first line of at most 80 characters that says what happened or what to do, then short details.

When an awaited event lets a waiting thread continue, call [`wakeOwner`](runtime/lib/owner-wake-v1.ts) once inside a named step. If it does not return `queued`, show the note in the inbox instead.

### Decisions and evidence

Use [`safeRuntime(T3)`](runtime/lib/runtime-v1.ts) for every registration and agent call. Give one action a stable cause and step name. Use [`note`](runtime/lib/report1.ts) for evidence the reader will need later and `ask` for a decision. A long note stores the complete text in a private file under `workflow-reports` and journals a short reference. Use [`droneAgent`](runtime/lib/drone1.ts) for one mechanical operation with explicit inputs. It runs on Claude Haiku. If Claude quota refuses the start, or the turn is confirmed to have hit a usage limit, the same brief runs once on Codex Luna as `<step>/fallback`. Any other failure ends the attempt. Write briefs that are safe to repeat and read existing state before a write. For example, inside a workflow body with a concrete failed check and a registered project, use

```ts
import { droneAgent } from "./lib/drone1.ts";
import { note, noteText } from "./lib/report1.ts";

const summarizeFailure = (runId: string, project: string, log: string) =>
  Effect.gen(function* () {
    const result = yield* droneAgent("summarize-failure", {
      project, title: "Summarize failed check",
      brief: "Summarize only this failed output. Never run the check again.\n" + log,
      returns: Schema.Struct({ summary: Schema.String }),
    });
    yield* note({ workflow: "example", runId, step: "outcome", inbox: result.outcome !== "done" },
      result.outcome === "done" ? noteText("Failed check summarized", result.value.summary) : noteText("Read the failed check: no summary was made", result.reason),
      result.outcome === "done" ? "done" : "failed");
  });
```

For an event consumer, [validate provenance](runtime/conversation-watch-support/events.ts), claim a canonical subject, persist accepted data with [`persistBatch`](runtime/lib/pending-v1.ts) before acknowledging it, and release only the run's own subscriptions. Make a missing or stale connection visible without guessing which events were missed. Test quiet periods, ambiguous handoffs, failed workers, replay, normal events and cancellation. Review runtime changes before updating the [digest](runtime/audit/runtime.json), [registration map](runtime/audit/WORKFLOWS.md) and [package hashes](sources.json).
