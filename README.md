# T3 workflows

Reusable T3 workflow definitions for macOS and Linux. This package is opt-in. Stow ignores it. Verification and assembly have no effect on a running server.

[Registered versions and dependencies](runtime/audit/WORKFLOWS.md) · [Runtime](runtime/lib/runtime-v1.ts) · [Control tool](runtime/support/worker/control.mjs)

## What runs

| Workflow | How it starts | When it uses a model |
| --- | --- | --- |
| `conversation-watch` | Explicit Slack or Teams watch with a topic and optional owner | One read-only Drone turn per batch of new messages. Matches go to each subscribed owner in bounded batches. Empty waits, notices, outages and deadlines cannot initiate discovery. |
| `await-release` | Explicit GitHub tag, branch, release or Jira watch, or a pull request to follow through its merge to the release | Never. Code verifies the requested evidence. A pull request that closes unmerged, or a source that stays unreadable for a day, also wakes the owner once. With a known commit, so do a tag that stays without its GitHub release and each failed run of a workflow the start names in `workflows`. The owner thread is woken once with the release or the end of the watch, and the follow-up brief. |
| `operation-watch` and `operation-check` | Five-minute local inventory and due checks | Never. Code measures progress of specific operations. A possible stall is visible on the check. It can also [tell one thread](#a-new-t3-version) about a T3 version that nobody checked. |
| `validate-at-sha` | Trusted caller provides a command, worktree and commit | One analysis of an actual failed validation, by an agent on this server that has half an hour to start. Checks run under a lock and reattach on replay. A check that did not pass wakes the owner thread once. |
| `dotfiles-repair` | Manual, with an explicit store opt-in | Never. Checks the dotfiles subagents installer and repairs local links when safe. |
| `subscription-control` | A signed-in local panel submits a specific revision and target | Never. A bounded local request applies a user-selected Exangelos change. |

Reports and status records remain passive. Two event-driven deliveries can wake an owner thread: a [conversation match](runtime/conversation-watch-support/delivery.ts) and an [awaited result](runtime/lib/owner-wake-v1.ts). The notice of an unchecked T3 version uses the second one. An overlay can also [open the one thread that owns a ticket](runtime/conversation-watch-support/owner-queue.ts) after a person approved that work. Its IDs follow from the ticket, so a repeat never opens a second one. The core rule is **zero agent polling**. Never launch a model to see whether work happened, check quota, retry a failed lookup, or read a missed conversation. Use Exangelos events or explicit deterministic checks. Keep work policies, account identifiers, saved connector data and project defaults outside this package.

### Conversation matches

A verified Slack or Teams message, reply or edit enters the pending journal before acknowledgement. Each batch uses the shared Drone helper to classify new messages against enabled topics. When a message is ambiguous or lacks a preview, the classifier may use up to five read-only lookups across the batch. It can read the referenced message, its parent and recent replies, or relevant Jira, PR, code and running session context where available. Prior context can clarify a match but cannot trigger one. The classifier returns event positions and topic codes. The watch supplies the original permalink and rechecks the topic and conversation lease before delivery.

A plausible match that remains unclear is marked for verification. If the messages cannot be classified, every subscribed thread receives them, marked as unsorted, and decides for itself. An ownerless watch leaves one inbox note instead. A relevant batch goes to the subscribed working thread. Long batches split on message boundaries, with a receipt per part. If working hours close during classification, the watch holds the result for the next window and checks the subscription again. When the watch ends before that window, the match stays in Reports. When it ends and messages may have been missed, or at its wake limit, one inbox note asks a person to check or restart it. An outage during the watch stays in Reports, because the subscription continues where it stopped. A subscription that had to be replaced cannot report earlier messages, so an inbox note asks a person to check the conversation. No request cards or reminder children are created. The owner continues its existing work and asks a person only when it needs a decision. A watch grants no permission to post or approve anything. Ownerless watches record reports only. Shared subscribers can disable their own topic without changing anyone else's.

The [local transport](runtime/conversation-watch-support/owner-queue.ts) uses a short-lived session on this server with the `orchestration:operate` scope. It explicitly queues after active work and leaves pending answers untouched. Stock T3 labels the input as server-originated with user role, so the message identifies itself as automated. A stable command ID lets a replay find the original receipt. An unconfirmed delivery leaves a warning in Reports for reconciliation. The working thread uses its own normal provider and can consume quota. No update goes to a different owner as a fallback.

## Verify or assemble

Clone the [standalone package](https://github.com/totalolage/t3-workflows) and run these commands from its root. If you already manage the package inside dotfiles, use the `t3-workflows` subdirectory instead.

Use Node 24 and Python 3 (3.15 on macOS). Installation, first or later, and pruning support the primary servers in [hosts.json](hosts.json), whose scheduler and registry contracts have been verified. A missing or wrong list accepts none. An upgrade leaves the primary and the pinned 0.1.16 CLI in place. Once installed, the launcher and Conversation Watch check the local server process and route independently of the Desktop version. Git, system SQLite, the GitHub CLI and Exangelos support the corresponding features. The Python dotfiles integration test uses the local `~/.dotfiles` checkout and archives `origin/master` into a disposable fixture.

```sh
./test.sh
```

This verifies the package and runs every suite whose files changed since it last passed. [Turborepo](https://turborepo.dev) keeps the results in one local cache for all checkouts (`~/Library/Caches/t3-workflows-turbo` on macOS, `${XDG_CACHE_HOME:-~/.cache}/t3-workflows-turbo` on Linux). Remote cache and telemetry are off. Arguments go to turbo, such as `./test.sh test:flows` or `./test.sh --force`. It needs pnpm (or corepack) and installs the pinned turbo on first use. Use `./test.sh --force` to run every suite without reading cached results.

Add a runtime suite as `runtime/test/<name>.test.mjs` or use another Node JavaScript or TypeScript extension (`.js`, `.cjs`, `.ts`, `.mts`, `.cts`). For a custom command, add a suite in [suites.json](suites.json). The generator follows literal imports, re-exports, requires and relative file URLs. Each suite records project files accessed by Node and Python before Turbo can cache a pass. Declare directories as `runtime/path/**` for listings, and include missing files checked for existence. Wait for child processes before returning. The runner rejects unfinished recorded processes and checks startup for direct Node and Python launches, except for failed launches and version queries. A failed trace write invalidates the run. Worker threads are unsupported and fail the suite. Native programs, Git, isolated Python, and children that replace the environment can bypass recording. Cover the directories they use explicitly. List any other files the suite reads under `extraInputs`, including directory scans and subprocess inputs. Use `runtime/**` when the suite can read arbitrary runtime files.

Run `./test.sh --generate` after adding a suite or changing its dependencies. Commit the generated files under `suites/` and any change to `pnpm-lock.yaml`. Remove the old suite folder when renaming or deleting a suite. Both the launcher and `test:tasks` check for missing or stale packages.

A formal model of how a watched message reaches its owner is in [verify/owner-queue](verify/owner-queue/COVERAGE.md). It has its own commands and needs Java. `./test.sh` does not run it.

`setup.py --out /absolute/new-directory` produces a verified copy. Supply `--overlay /path/to/private-checkout` for additions. Use `format` 1 and `assembled` with a SHA-256 for each runtime-relative file. Pin the full standalone Git commit in `standalone` or the full dotfiles commit in `dotfiles`. An overlay that supports both layouts should supply both. The installer compares the full package against the pin for the current layout. Unrelated dotfiles changes are allowed. It refuses to shadow shared source. Only `audit/runtime.json` and `audit/WORKFLOWS.md` can be replaced by their integrated versions. An overlay names its own long shell steps and check intervals for `operation-watch` in `lib/operation-rules.json`, described in [operation-rules-v1.ts](runtime/lib/operation-rules-v1.ts). The overlay must be trusted and independently reviewed before running setup because registration loads the modules.

## Installation and upgrades

For a managed installation, use the normal install command with the server and Workflows still running. This also works from an installation of an earlier release. Add the same `--overlay /path/to/checkout` for combined installations. `T3CODE_HOME` defaults to `~/.t3`.

```sh
python3.15 -B setup.py --install
```

New runs use the newest version of each name. Each existing run keeps its original handler, dependencies, waits, approvals and subscription. The installer checks the prior receipt and the journal, stages an immutable directory under `workflows/releases` and publishes one root import file. The libraries at the root stay at their earlier version, because older registered versions load them. Only the control tool, the inventory script and the guides there are replaced. The installer refuses a control tool that does not load with those libraries. It checks the stock server's registered versions, triggers and definition revision with a short-lived read-only session, revokes the session and saves the receipt. After publishing it asks a busy server again for up to two minutes. It leaves settings, budgets and recovery unchanged.

Run `python3.15 -B setup.py --prune` to remove drained versions. It uses the installed receipt. It keeps releases containing current handlers, open or paused work, unfinished cancellation cleanup, queued messages or a pinned child that a retained parent could still invoke. A durable timer protects its own run's version. An unattributed clock defers cleanup. Pruning keeps the private backup and history. From the installed directory, `node audit/inventory.mjs --json` shows current sources and `node audit/inventory.mjs --loaded --json` includes retained registrations.

Verify the whole assembled release in an isolated stock server before publishing it. The offline inventory checks the supported workflow options and registrations. T3 additionally checks schemas and engine behavior. Reloading definitions in place can replay in-flight steps, so every external write needs a replay-safe receipt. The server continues running.

After a verified installation, the installer keeps its newest three backups, `workflow-safety/previous-*`, and removes older ones. It removes a backup only if the receipts name it and every file and folder in it is one that the installer put there. It keeps all others and names the reason, and it removes nothing while an update is pending. A [runtime-only installation](#runtime-only-installation) keeps all its backups. A failed removal is only a warning. `workflow-safety/removing.json` records it, and the next installation continues it.

If interrupted, repeat the same operation with the same verified sources. `workflow-safety/online-pending.json` protects the transition. A visible version may already have new runs, so recovery verifies the saved plan and finishes it in place. If the registry, journal, receipt or source no longer agrees, leave service running and inspect the mismatch. Never delete the pending record or replace live files by hand.

Ship one current version per name. Increase every version in an entrypoint whose code or local dependencies change. To see which, run `python3.15 -B next_versions.py`, with `--overlay` for a combined installation and `--published <folder>` for a checkout of the public main branch, which numbers its own merges. It reads the receipt of this home and prints the lowest number that the installer accepts and the public branch does not use yet beside the typed one, the lines in tests and guides that still name the earlier number, and the generated lists that are out of date. It changes nothing, and its exit code is 1 while a number is too low or already published. The search for lines cannot see a number without its workflow, so the tests still decide. Keep the same workflow names between online releases. To retire a workflow, remove its file and add its name to the JSON list `runtime/audit/retired.json`, in the overlay for a workflow of the overlay. The installer refuses a release in which any other workflow is missing, and one whose retired workflow still has an open run or unfinished cleanup. If a run starts in the moment of the switch, the installer loads the retired workflow again beside the new release and stops. Repeat the same installation once that run has ended. It then removes every version of it, so T3 no longer offers it. Earlier runs stay readable. The receipt keeps the last number: a workflow that comes back leaves the list and needs a higher one. All workflows of one file retire together. A rename is a retirement and a new workflow. The control tool may import from `lib/` and `audit/` only what the [earlier copies at the root](runtime/test/support/installed-root) export too. A refused update is not a request to stop services.

With Workflows off, the same command replaces the whole installation instead. This needs a primary server from [hosts.json](hosts.json) that keeps running and new agents held back with `disarm`. The installer refuses while a run, a wait or a queued workflow message is left. The previous source stays in `workflow-safety/previous-*`.

### A new T3 version

T3 updates itself. The installer refuses a version that is not in [hosts.json](hosts.json), while installed workflows go on running. `operation-watch` can tell the thread that manages workflow releases, once per version. It never asks a person and pauses nothing. Name the thread to switch this on. Without it nothing is sent:

```sh
t3 workflow store set operation-watch/release-thread '"<thread ID>"'
```

The notice works whether progress checks are enabled or not. Each successful `--install` writes the list to `workflow-safety/accepted-hosts.json`, outside the installed sources. The workflow reads it there, so accepting a version needs no new version of a workflow. A [runtime-only installation](#runtime-only-installation) has no `operation-watch` and gets no list. To accept one:

1. Run `python3.15 -B prepare_host.py <version> --out <new folder>` while that version is installed. It copies the stock server from the signed macOS app, or on Linux from `$T3CODE_HOME/runtime/versions`. It fetches T3's public source of the last accepted and the new version, and writes what changed in the parts we depend on, with an `OVERVIEW.md`. It changes nothing else. The Linux runtime does not name its source commit, so there the commit is that of the release tag and nothing confirms that the runtime was built from it.
2. Read the changes, and try the stock copy as a throwaway server by hand: update an installation with an open run, route an event to a thread and send the thread commands.
3. Add the version and its source commit at the end of `hosts.json` in a reviewed commit, with the tests that name the accepted versions. Then run `--install` again, also when no workflow changed.

### First setup

On a fresh profile with the engine already off, install the stock server tools and the package.

```sh
export T3CODE_HOME="$HOME/.t3"
python3.15 -B runtime/support/worker/stock.py
python3.15 -B setup.py --install
```

The stock tools are the CLI of T3 0.1.16 on every accepted version, and `stock.py` takes them from the signed 0.1.16 macOS app, or on Linux from the stock runtime at `$T3CODE_HOME/runtime/versions/0.1.16`. It refuses when a newer app is installed or that Linux runtime is missing. Then restore a kept copy of `workflow-safety/stock-0.1.16` at the same path instead. On macOS, its `t3` script names absolute paths of that home and of Node 24.

New agents are held back until the first [`arm`](#control-agent-starts), which creates the file with that switch. Nothing has to be paired. A cold installation checks that no prior work needs the old handlers. For one-time adoption of an existing reviewed checkout on an inactive profile, add `--adopt` and a full Git revision. The installer verifies all files and keeps the checkout metadata. Subsequent installs use the receipt. An empty enabled server with the stock tools already available also supports the online path.

On macOS, `stock.py` verifies the app signature and unpacks the server. On Linux, it checks the completed stock install at `$T3CODE_HOME/runtime/versions/0.1.16`, copies it into a private `workflow-safety/stock-0.1.16` and runs the copy's `t3 --version`. It refuses links that resolve outside that directory, special files, world-writable paths, and a group-writable version directory or `t3` binary. Later runs compare the copy with the source and change nothing. On both platforms, the full stop and the online installer's registry check run `workflow-safety/stock-0.1.16/t3`. On macOS this file starts the Node that was in use when `stock.py` created it, by its full path. Keep that Node version installed, as `stop --now` needs it.

A primary server can listen on `0.0.0.0`, as a Linux service does, only if its `server-runtime.json` origin is `http://127.0.0.1:<port>`. Cold and online installs, the registry check and the control tool apply the same rule.

### Runtime-only installation

Some hosts keep repository-owned workflows in `$T3CODE_HOME/workflows`. On those hosts, install only the shared runtime:

```sh
python3.15 -B runtime/support/worker/stock.py
python3.15 -B setup.py --install-runtime
```

This mode owns only `lib/`, `support/worker/`, `conversation-watch-support/`, which `lib/` imports, `audit/check.mjs` and a generated `audit/runtime.json` that lists exactly the files in those subtrees. `workflow-safety/installed.json` records `"mode": "runtime"`. Other top-level files and folders stay unchanged. The installer refuses to proceed while Workflows is on, new agents are not held back, or installed runtime files differ from the receipt. Open runs of other workflows do not block it, because it replaces no workflow source. The source check verifies every file in these subtrees and rejects links. `--install`, cold or online, and `--prune` refuse a runtime-only home. `--install-runtime` refuses a full or online installation and a pending online update. A runtime-only home has no online path: before each runtime update, turn Workflows off and disarm. The first setup and later updates accept every version in [hosts.json](hosts.json). An update keeps the pinned 0.1.16 CLI. After an update, run `check`, `arm`, then turn Workflows on.

## Control agent starts

Every agent of a workflow runs on this T3 server, in a thread that the sidebar does not show. Agents start only through [agent-limits](runtime/lib/agent-limits-v1.ts), which reads one switch before each start: `armed` in `workflow-safety/budget.json`. The control tool sets it. Run the tool in `$T3CODE_HOME/workflows`.

| Command | What it does |
| --- | --- |
| `node support/worker/control.mjs check` | Shows whether agents may start (`armed`), the machine load and the quota of each provider. |
| `… inspect` | Shows only whether Workflows is on (`enabled`) and whether agents may start (`armed`). |
| `… arm` | Lets agents start, after its checks. |
| `… disarm` | Holds back new agents. |
| `… stop`, `… stop --now` | Lists what the full stop would end, or does it. |

The switch and T3's own Workflows setting are separate. A missing file means that agents are held back. A file that cannot be read or has another format is refused and left as it is, and no agent starts.

1. Keep new agents held back at first. `arm` is an explicit separate decision, and a fresh setup never arms itself. It needs unchanged sources and the local T3 server. Ordinary thread recovery settings stay unchanged.
2. `check` and `arm` judge quota as each agent start does. A provider is `low` when a reading that still counts shows 5% or less, or a limit that was reached. Otherwise it is `ready`, also when nothing is known about it, because every start looks again. `arm` refuses when every provider is `low`.
3. `disarm` holds back new agent starts. Agent steps wait until `arm`. It does not cancel an in-flight turn. A later `arm` repeats the checks.

**Full stop.** `node support/worker/control.mjs stop` lists every workflow agent that is working, every thread that T3 will resume after a usage limit or go on with after a restart, and every agent that left something running after its turn. It changes nothing. `stop --now` does the full stop:

1. It holds back new agents, as `disarm` does.
2. It stops the turns of workflow agents and of the tasks they handed on, and switches off the planned resumes. In a thread that a step only borrowed, such as an owner's, it stops the step's turn, also when T3 went on with it after a restart or a usage limit, and nothing else. Tasks that such a turn handed on keep running. Other threads, and forks a person made of an agent's thread, are left alone.
3. It watches until nothing has come back for 12 seconds. It gives up when something still works after 90 seconds. After a restart T3 can take up to three minutes to go on with a turn. The command waits for that start and stops it once it is there.

The last line says `ALL STOPPED`, or `NOT ALL STOPPED` with what did not end or can start again, and the exit code is then 1. An agent that ignores the stop and a server that does not run are reported this way. A step can also be left without a turn while T3 still counts it as running, for example when someone stopped its thread by hand. T3 can then start it again minutes later. The command names such a step with its run: run `stop --now` again once it has started, or cancel the run. PR watches and scheduled tasks that an agent set up for itself are not looked at. Runs are not cancelled. Each sees a stopped step and goes on as its workflow decides, and the next agent waits until `arm`. Cancel a run with `t3 workflow cancel <run>` if it should not go on.

It works with Workflows on or off. Do it while Workflows is on if you can, and switch Workflows off afterwards if wanted, under Settings → Labs → Workflows on the main server. If a turn failed while Workflows was off, for example on a usage limit, T3 starts that step once more when Workflows is on again, even while new agents are held back. The command names these steps and ends with `ALL STOPPED FOR NOW`. Run `stop --now` again right after switching Workflows on.

Turning Workflows off is not enough on its own. New runs are refused and no new step starts, but a running turn works on to its end, and its run can no longer be cancelled. If such a turn meets a usage limit, T3 resumes its thread by itself at the reset. Once Workflows is on again, T3 may also start the same step a second time in a new thread. `disarm` alone has a similar gap: when a running turn fails, T3 starts that step once more by itself.

### Runs of earlier releases

Earlier releases sent their agents to a second local T3 server, the worker. That server is retired, and nothing here starts it any more. **A run that began under a release that used the second server cannot start agents any more.** It keeps its original code, its waits and its subscription, but an agent step in it waits or fails, because that server does not come back. Let such a run end, or cancel it with `t3 workflow cancel <run>` and start the work again under the current version. Runs that already start their agents on this server are not affected.

`safeRuntime(T3)` no longer has an `agent`. Move a host's own workflow that still uses it to [`limitedAgent`](runtime/lib/agent-limits-v1.ts), and raise its version, before you update the shared runtime. The same goes for one that imports `lib/retire-v1.ts`, `lib/retirement-registry.ts` or `support/worker/quota.ts`, which are gone.

- `workflow-safety/budget.json` keeps its format, because installed earlier releases read it. What that server left there next to `armed` stays as it is and has no effect here.
- An installation can also hold `cutover.json` and `retirement-verified.json`, which only earlier releases read. Leave them there. A home that starts with this release has neither.
- The old files of that server at the installation root are not used. Its data folder, `$T3CODE_HOME/workflow-worker`, holds its transcripts, drafts and worktrees. Keep it for as long as you want them.

## Parallel turns and local load

Agents of independent steps run in parallel. There is no global count or fixed pool. Never put model CLIs, nested agents or scheduling into a validation command or a brief.

Use the standalone [machine load helper](runtime/lib/machine-load.ts) before any optional local work.

```ts
import { machineLoad } from "./lib/machine-load.ts";

const load = await machineLoad({ maxCpuPercent: 90, minAvailablePercent: 10 });
if (load.ready) await runLocalJob();
```

The example shows the defaults. CPU is the busy share across all cores over 3 seconds, so a call takes that long. macOS must report normal kernel memory pressure. On Linux, the available fraction uses `MemAvailable / MemTotal`. Treat an unknown measurement as busy. A busy machine never cancels work already sent.

`check`, `arm` and each agent start read quota from `caches/delegation-quota/windows-v2.json` and newer local T3 provider events. No provider request is made for it. Workflows ask no question about quota: an agent that meets a usage limit waits for the reset and goes on.

A host that runs Gemini agents can add an owner-only `workflow-safety/quota-policy.json` file with `{"allowGemini": true}`. Then `check` and `arm` also judge the quota of Gemini, by the same rule. [agent-limits](runtime/lib/agent-limits-v1.ts) does not read the file. It is strict: with an unknown key, a wrong type or a file that others can read, `check` and `arm` fail. A file that still has `maxAgeSeconds`, `requireClaude5h` or `staleAction` of earlier releases stays valid. These keys have no effect.

## Laptop sleep and reconnects

A powered-off machine cannot receive events. When T3 restarts, the journal retains finished work and pending waits. Exangelos supplies retained events. A missing interval is a coverage gap, and the absence of an event proves nothing about that interval.

Use [`limitedAgent`](runtime/lib/agent-limits-v1.ts) for an agent on this T3 server. A new thread has to name its model. It handles a usage limit inside the run: it settles the limited threads, sleeps until the reset and continues the thread that did the work. Every result has a `receipt` that tells whether the turn was never sent, was sent with an unknown outcome, or finished, and in which thread. `validate-at-sha` uses it for its failure analysis. An agent is told to work alone unless the step sets `delegates: true`, and a new thread runs in `auto` mode unless the step names another `runtimeMode`. A wait can last days, so a workflow whose start depends on live state passes `recheck`: it runs after every wait, right before the turn, and can refuse it. T3 starts a failed step once more by itself. Let code push or post, or let the step look for its earlier work first and write nothing when it cannot read it.

Read T3's own records with [`rowsLater` or `reading`](runtime/lib/worker-v1.ts). A read that fails says `busy` or `unreadable`, and `failedRead` tells which, also from the reason that a step kept. Busy records are read again within seconds, and a `reconnect` step goes on with that for about an hour before it fails. Never take a failed read for a lost network, or for a sign that somebody is still at work. [`activity`](runtime/lib/thread-activity-v1.ts) returns what T3 records about a thread and its subagents at any depth: open turns, attempts, effects and subagents. The caller decides which of these count.

Use [the reconnect helper](runtime/lib/reconnect-v1.ts) through `safeRuntime(T3).step` for a read or a request whose ownership and previous result can be checked on every attempt. For example, inside a workflow body with an existing lookup Effect, use

```ts
const version = yield* step("lookup", {
  returns: Schema.String,
  reconnect: { until: payload.until },
}, lookup);
```

With `reconnect: true`, an eligible operation can wait indefinitely. Timers back off from one minute to fifteen minutes. A deadline still uses wall time. Use an absolute millisecond `notAfter` on a time-sensitive agent request too. If it passes before the turn could start, `limitedAgent(…).try` returns a failed result with `expired: true` and sends nothing, so the workflow can report pending evidence. Let final reads of already retained evidence reconnect after the cutoff, and apply the cutoff to event times and any fresh action. Never opt a model, unguarded write or arbitrary command into reconnection. Authentication, ownership changes, quota and invalid data need their own handling.

The shared command helper treats a silent timeout of an Exangelos `show`, `list` or `events` read as a temporary loss of service. The helper issues one command. The surrounding workflow chooses whether to wait or defer until its next scheduled check. A timeout alone gives no authority to repeat a write.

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
const { step } = tracking(status);
yield* status("waiting", "Checks passed, waiting for a review", {
  waitsFor: "review",
  facts: [{ label: "Checks", value: "Passed", ok: true }],
});
```

Use the returned `step` for reconnecting reads and [`limitedAgent(T3, run, status)`](#decisions-and-evidence) for agents. A retry or a usage limit temporarily shows a wait and restores the previous phase when work can continue. Prefer one serial writer. Independent parallel writers need separate, deterministic branch names, such as `createStatus("Build", "lint")`. Recreate them in the same place on replay. The clock runs inside the durable status step.

Each completed `status/<slug>` is a full `t3wf/status` v1 snapshot. Read the latest in journal order. It includes `about`, `now`, `at` and `state` (`working`, `waiting`, `blocked` or `done`). Reserve `blocked` for work requiring outside help. Keep identifiers, message contents, log output and hashes out of display text. A fact's `ok` is `null` when unknown or neutral. Omitted facts and watches clear previous ones.

Pass `needsPerson: true` while the run waits for something that only the person it belongs to can do and no question about it is open, such as marking a draft ready. The record has the field only then. Leave it out when somebody else is awaited. A usage limit or an outage in between takes it out by itself and brings it back.

Pass `waitsFor` with every `waiting` status: `review`, `approval`, `checks`, `pull-request`, `dependency`, `release`, `qa`, `reply`, `meeting`, `machine` or `other`. [`status1.ts`](runtime/lib/status1.ts) says what each word means. The record has the field only in that state. `status.hold` takes a word of its own, such as `{ waitsFor: "machine" }`, and `restore` brings the earlier one back.

The record carries its `icon`, such as `{ "kind": "lucide", "name": "eye" }`, so a list needs no table of its own. `createStatus` takes it from [`status-icons1.ts`](runtime/lib/status-icons1.ts), by the `waitsFor` word or for the state `working`. Change an icon only there. When none of the words fits, pass a [Lucide](https://lucide.dev/icons) name in the details, such as `icon: "rocket"`. A name that is not spelled like one is left out. A reader needs a fallback for a missing or unknown icon.

Include `watch` only after confirming the subscription channel. `monitorOnly` joins a pure watch to the subscription row. Enable `controls` only when the workflow honours pause, resume and cancel. Set `cancelStopsRun` when cancellation ends monitoring. The frontend gives native decisions, pauses, errors and terminal state priority, including when a forced stop prevents a final record. An ended run has no controls.

Keep durable evidence in notes, such as a release link, coverage gap or handoff. Preserve records used for routing, including the `original-owner` step of a shared conversation. A status change alone should never fill the reports inbox. Every note states `inbox`. Use `true` only when a person has to act or asked for that result, and `false` to keep it in the run's history. Write it with `noteText`: a first line of at most 80 characters that says what happened or what to do, then short details.

A report that is over should leave the inbox by itself. The run that wrote it closes it with [`closeNotes`](runtime/lib/report-end1.ts) as soon as it sees that the matter is settled. A later run finds what earlier runs left open with `openNotes`, inside a named step. Close only for a change that was seen, and leave the report when the state can't be read. The frontend then takes it out of the inbox, and the history keeps it with the reason.

A run that ends early says which kind of end it was. T3 shows "stopped" for a run that failed as well as for one that a person ended. So end it with [`endRun`](runtime/lib/run-end1.ts), which first records `finished`, `declined`, `expired`, `replaced` or `failed` with the sentence. Others read that word with `endOf`, inside a named step, and never go by the sentence. A run that a later try can help does not end: its step fails, and T3 pauses it until it is resumed. `safeRuntime` switches T3's own retries off, so say in the report who has to resume it. A run that lost its work to another run ends as `replaced` and never pauses.

When an awaited event lets a waiting thread continue, call [`wakeOwner`](runtime/lib/owner-wake-v1.ts) once inside a named step. If it does not return `queued`, show the note in the inbox instead.

### Decisions and evidence

Use [`safeRuntime(T3)`](runtime/lib/runtime-v1.ts) for every registration. Run an agent with [`limitedAgent(T3, run, status)`](runtime/lib/agent-limits-v1.ts): it runs on this server in a hidden thread, waits out a usage limit and respects `disarm`. T3 itself starts a turn that failed once more, so every step must be safe to start twice. Give one action a stable cause and step name. Use [`note`](runtime/lib/report1.ts) for evidence the reader will need later and `ask` for a decision. A long note stores the complete text in a private file under `workflow-reports` and journals a short reference. Use [`droneAgent`](runtime/lib/drone1.ts) for one mechanical operation with explicit inputs. It runs on Claude Haiku. If Claude quota is too low for the start, or the turn hit a usage limit, the same brief runs once on Codex Luna as `<step>/fallback`. After any other failure only T3's own second start follows. Write briefs that are safe to repeat, read existing state before a write, and write nothing when that state cannot be read. For example, inside a workflow body with a concrete failed check and a registered project, use

```ts
import { droneAgent } from "./lib/drone1.ts";
import { note, noteText } from "./lib/report1.ts";

const summarizeFailure = (run: { id: string }, project: string, log: string) =>
  Effect.gen(function* () {
    const result = yield* droneAgent(run, "summarize-failure", {
      project, title: "Summarize failed check",
      brief: "Summarize only this failed output. Never run the check again.\n" + log,
      returns: Schema.Struct({ summary: Schema.String }),
    });
    yield* note({ workflow: "example", runId: run.id, step: "outcome", inbox: result.outcome !== "done" },
      result.outcome === "done" ? noteText("Failed check summarized", result.value.summary) : noteText("Read the failed check: no summary was made", result.reason),
      result.outcome === "done" ? "done" : "failed");
  });
```

For an event consumer, [validate provenance](runtime/conversation-watch-support/events.ts), claim a canonical subject, persist accepted data with [`persistBatch`](runtime/lib/pending-v1.ts) before acknowledging it, and release only the run's own subscriptions. Make a missing or stale connection visible without guessing which events were missed. Test quiet periods, ambiguous handoffs, failed agents, replay, normal events and cancellation. Review runtime changes before updating the [digest](runtime/audit/runtime.json), [registration map](runtime/audit/WORKFLOWS.md) and [package hashes](sources.json).
