"""Actual file swaps and audits in temporary homes. Only stock RPCs are simulated."""
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import online
import setup

REGISTRY = online.registry

# Exact control.mjs from the reviewed Desktop-update transition (online.CONTROL_AFTER).
REVIEWED_CONTROL_AFTER = (
    b'#!/usr/bin/env node\n'
    b'import { join,resolve } from "node:path";\n'
    b'import { existsSync,realpathSync } from "node:fs";\n'
    b'import { fileURLToPath } from "node:url";\n'
    b'import { serve } from "./run.mjs";\n'
    b'import { state, cli, prepare, checkSource, identity, create, read, openRuns, settings, version } from "./prepare.mjs";\n'
    b'import { workerReady, workerIdle, t3home, address, verifyWorker, rows } from "../../lib/worker-v1.ts";\n'
    b'import { machineLoad } from "../../lib/machine-load.ts";\n'
    b'import { budget, initialLedger } from "../../lib/model-budget-v1.ts";\n'
    b'import { checkQuota } from "../../lib/quota-v1.ts";\n'
    b'import { registry } from "../../lib/retirement-registry.ts";\n'
    b'import { admissionRun } from "../../lib/worker-evidence-v1.ts";\n'
    b'\n'
    b'export function preflight(root) {\n'
    b'  checkSource();\n'
    b'  const installed=join(root,"workflows");\n'
    b'  if (realpathSync(installed)!==realpathSync(fileURLToPath(new URL("../../",import.meta.url))))\n'
    b'    throw Error("Run the installed control tool");\n'
    b'  const retired=registry(root);\n'
    b'  const old=openRuns(root).filter(r=>retired.has(r.id));\n'
    b'  const link=verifyWorker(root);\n'
    b'  // Desktop updates independently. Check the current local process and route.\n'
    b'  const {host,pid,port,origin}=read(join(root,"userdata/server-runtime.json"));\n'
    b'  if(host!=="127.0.0.1" || !Number.isSafeInteger(pid) || pid<2 ||\n'
    b'     !Number.isInteger(port) || port<1 || port>65535 || origin!==address(port) ||\n'
    b'     port===link.port || port===link.workerPort || identity(root)===link.environment)\n'
    b'    throw Error("Incompatible main T3 runtime");\n'
    b'  process.kill(pid,0);\n'
    b'  const providers={};\n'
    b'  const file=join(state(root),"budget.json");\n'
    b'  const failed=existsSync(file)?budget(root).ledger().failedAt:{};\n'
    b'  for (const p of ["Claude","Codex"]) {\n'
    b'    try {checkQuota(root,[p],Date.now()/1000,failed[p==="Claude"?"claudeAgent":"codex"]??-1);providers[p]="ready";}\n'
    b'    catch(error) {providers[p]=error.message;}\n'
    b'  }\n'
    b'  return {link,providers,retiring:old.length,held:retired.held};\n'
    b'}\n'
    b'\n'
    b'async function probe(link) {\n'
    b'  const response=await fetch(address(link.port)+"/.well-known/t3/environment",\n'
    b'    {signal:AbortSignal.timeout(3000),redirect:"error"});\n'
    b'  const data=await response.json();\n'
    b'  if (!response.ok || data.environmentId!==link.environment || data.serverVersion!==version)\n'
    b'    throw Error("Unexpected worker descriptor");\n'
    b'}\n'
    b'const quote=s=>"\'"+s.replaceAll("\'","\'\'")+"\'";\n'
    b'function checkedRelease(root,active) {\n'
    b'  verifyWorker(root);\n'
    b'  workerIdle(root);\n'
    b'  const run=admissionRun(root,active.step,active.token);\n'
    b'  const [terminal]=rows(root,"SELECT ended_at FROM workflow_runs WHERE run_id="+quote(run));\n'
    b'  if(!terminal?.ended_at) throw Error("Wait for the owning workflow to end or cancel it first.");\n'
    b'  if(active.spent && run!==active.run) throw Error("Run identity mismatch");\n'
    b'}\n'
    b'export async function control([action,...args],root=t3home()) {\n'
    b'  const gate=budget(root);\n'
    b'  const file=join(state(root),"budget.json");\n'
    b'  if(action==="disarm" && !args.length){\n'
    b'    if(existsSync(file)) gate.setArmed(false);\n'
    b'    console.log("Admission closed. In-flight work may still complete.");\n'
    b'    return;\n'
    b'  }\n'
    b'  if(action==="inspect" && !args.length){\n'
    b'    const ledger=existsSync(file)?gate.ledger():initialLedger();\n'
    b'    console.log(JSON.stringify({enabled:settings(root).workflowsEnabled===true,armed:ledger.armed,\n'
    b'      charged:ledger.calls.length, blocked:ledger.blocked.map(({provider,step})=>({provider,step})),\n'
    b'      leases:ledger.active.map(({step,run,spent,token,provider,uncertain})=>({\n'
    b'        step,run,spent,lease:token,provider,uncertain:!!uncertain\n'
    b'      }))},null,2));\n'
    b'    return;\n'
    b'  }\n'
    b'  if(action==="prepare" && [0,2].includes(args.length)){\n'
    b'    checkSource();\n'
    b'    if(!existsSync(cli(root))) throw Error("Install the verified stock runtime first.");\n'
    b'    prepare(root,...(args.length?args.map(Number):[48731,48730]));\n'
    b'    console.log("Worker data prepared. No models enabled.");\n'
    b'    return;\n'
    b'  }\n'
    b'  if(action==="serve") {\n'
    b'    const pairing=args[0]==="--pair";\n'
    b'    return serve(root,{ pairing, folders:pairing?args.slice(1):args });\n'
    b'  }\n'
    b'  if(action==="release" && args.length===1){\n'
    b'    gate.release(args[0],active=>checkedRelease(root,active));\n'
    b'    console.log("Released the inspected terminal lease. Admission is still closed.");\n'
    b'    return;\n'
    b'  }\n'
    b'  if((action==="check" || action==="arm") && !args.length){\n'
    b'    const {link,providers,retiring,held}=preflight(root);\n'
    b'    await probe(link);\n'
    b'    const load=await machineLoad();\n'
    b'    const {running,current}=existsSync(file)?gate.inspect():{running:workerReady(root,[]),current:initialLedger()};\n'
    b'    console.log(JSON.stringify({enabled:settings(root).workflowsEnabled===true,armed:current.armed,retiring,held,\n'
    b'      worker:"ready",running,reservations:current.active.length,quotaStops:current.blocked.length,\n'
    b'      unconfirmed:current.active.filter(p=>p.uncertain).length,load,providers},null,2));\n'
    b'    if(action==="check") return;\n'
    b'    if(retiring || held) throw Error("Retire the historical runs with model dispatch closed first.");\n'
    b'    if(!Object.values(providers).includes("ready")) throw Error("No eligible quota readings");\n'
    b'    if(!existsSync(file)) create(file,initialLedger());\n'
    b'    gate.setArmed(true,()=>{\n'
    b'      workerIdle(root);\n'
    b'      const current=preflight(root);\n'
    b'      if(current.retiring || current.held) throw Error("Legacy runs still open");\n'
    b'    });\n'
    b'    console.log("Manual admission enabled. Each turn must pass its provider checks.");\n'
    b'    return;\n'
    b'  }\n'
    b'  throw Error("Use prepare [relayPort workerPort], serve [--pair] [project paths], check, inspect, disarm, release <inspected-lease> or arm.");\n'
    b'}\n'
    b'if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {\n'
    b'  process.umask(0o077);\n'
    b'  control(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=1;});\n'
    b'}\n'
)


def save(file, value):
    file.write_bytes(online.encoded(value))


def hashes(tree):
    return setup.manifest(setup.source_files(tree, checkout=True))


class OnlineInstall(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
        self.home = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.live, self.safe = self.home / "workflows", self.home / "workflow-safety"
        self.live.mkdir(mode=0o700)
        self.safe.mkdir(mode=0o700)
        self.data = self.home / "userdata"
        self.data.mkdir()
        self.receipt = self.safe / "installed.json"
        self.marker = self.safe / online.PENDING
        self.server = dict(host="127.0.0.1", serverVersion="0.1.16", pid=os.getpid(), port=54321,
                           origin="http://127.0.0.1:54321")
        save(self.data / "server-runtime.json", self.server)
        save(self.data / "settings.json", dict(workflowsEnabled=True, autoResumeLimitedThreads=True))
        self.peer = self.home / "workflow-worker/userdata/server-runtime.json"
        self.peer.parent.mkdir(parents=True)
        save(self.peer, {"pid": os.getpid()})
        self.budget = self.safe / "budget.json"
        save(self.budget, dict(version=2, armed=True, active=[{"token":"pending"}], blocked=[]))
        self.db = stack.enter_context(contextlib.closing(sqlite3.connect(self.data / "statev2.sqlite")))
        self.db.executescript("""
            CREATE TABLE workflow_runs(run_id, workflow, version, engine_tag, ended_at, status);
            CREATE TABLE workflow_steps(run_id, name, status, attempts);
            CREATE TABLE workflow_pool_places(run_id);
            CREATE TABLE workflow_waits(run_id);
            CREATE TABLE cluster_messages(entity_type, processed, entity_id);
        """)
        self.base = self.home / "next"
        self.base.mkdir()
        for d in ("lib", "support"):
            shutil.copytree(setup.HERE / "runtime" / d, self.base / d)
        (self.base / "audit").mkdir()
        for f in ("audit/check.mjs", "audit/inventory.mjs"):
            shutil.copyfile(setup.HERE / "runtime" / f, self.base / f)
        (self.base / "lib/demo.ts").write_text('export const name = "demo"')
        self.release(1)
        shutil.copytree(self.base, self.live, dirs_exist_ok=True)
        save(self.receipt, {"files": hashes(self.live), "previous":"fixture"})
        self.initial = self.receipt.read_bytes()
        self.revision = 1
        self.last = (self.live / 'sample.ts').read_bytes()
        stack.enter_context(patch.object(online, "registry", self.snapshot))

    def release(self, version, cleanup=False):
        self.version = version
        (self.base / "sample.ts").write_text('import {name} from "./lib/demo.ts";\n'
            'T3.workflow(name,{version:' + str(version) + ',payload:Schema.Struct({}),' +
            ('onEnd:()=>{},' if cleanup else '') + 'triggers:[T3.every("5 minutes")]},()=>{})')
        (self.base / "audit/WORKFLOWS.md").write_bytes(subprocess.check_output(
            ["node", "--no-warnings", "audit/inventory.mjs"], cwd=self.base))
        save(self.base / online.AUDIT, online.audit_hashes(hashes(self.base)))

    def snapshot(self, root, server):
        self.assertEqual(root, self.home)
        self.assertEqual(server, self.server)
        if not (self.live / online.ENTRY).exists():
            active = ["demo@1"] if (self.live / "sample.ts").exists() else []
        else:
            active = online.labels(online.inventory(self.live).values())
            source = (self.live / online.ENTRY).read_bytes() + bytes([(self.live / "sample.ts").exists()])
            if self.last != source:
                self.last = source
                self.revision += 1
        return dict(enabled=True, problem=False, revision=self.revision, names=active, triggered=active)

    def install(self):
        files = setup.source_files(self.base)
        setup.install(self.home, files, setup.manifest(files))

    def serve(self, version):
        self.server = {**self.server, "serverVersion": version}
        save(self.data / "server-runtime.json", self.server)

    def earlier_control(self):
        """Rebuild the original pinned launcher fixture."""
        current = REVIEWED_CONTROL_AFTER
        start = current.index(b"  // Desktop updates independently.")
        end = current.index(b"  const providers={};", start)
        old = current[:start] + (
            b'  const versionInfo=read(join(root,"userdata/server-runtime.json"));\n'
            b'  if(versionInfo.serverVersion!==version || versionInfo.host!=="127.0.0.1" || identity(root)===link.environment)\n'
            b'    throw Error("Incompatible main T3 runtime");\n'
        ) + current[end:]
        self.assertEqual(hashlib.sha256(old).hexdigest(), online.CONTROL_BEFORE)
        self.assertEqual(hashlib.sha256(current).hexdigest(), online.CONTROL_AFTER)
        (self.live / online.CONTROL).write_bytes(old)
        (self.base / online.CONTROL).write_bytes(current)
        save(self.live / online.AUDIT, online.audit_hashes(hashes(self.live)))
        save(self.receipt, {"files": hashes(self.live), "previous":"fixture"})
        self.initial = self.receipt.read_bytes()
        return old, current

    def open(self, n):
        self.db.execute("INSERT INTO workflow_runs VALUES(?, 'demo', ?, ?, NULL, 'waiting')", (n, n, f"demo@{n}"))
        self.db.execute("INSERT INTO workflow_waits VALUES(?)", (n,))
        self.db.execute("INSERT INTO workflow_pool_places VALUES(?)", (n,))
        self.db.commit()

    def close(self, n):
        self.db.execute("UPDATE workflow_runs SET ended_at=1 WHERE run_id=?", (n,))
        for table in ("workflow_waits", "workflow_pool_places"):
            self.db.execute(f"DELETE FROM {table} WHERE run_id=?", (n,))
        self.db.commit()

    def assert_verified(self, *wanted):
        after = setup.config(self.receipt)
        self.assertEqual(after["files"], hashes(self.live))
        online.check_plan(self.live, after)
        versions = online.labels(online.inventory(self.live, "--loaded").values())
        self.assertEqual(versions, sorted(f"demo@{v}" for v in wanted))
        self.assertFalse(self.marker.exists())

    def test_waiting_run_and_busy_worker_unchanged(self):
        self.open(1)
        original = (self.live / "sample.ts").read_bytes()
        (self.base / "AGENTS.md").write_text("Use the active inventory")
        watched = [self.data / "settings.json", self.data / "server-runtime.json", self.budget, self.peer]
        starting = [p.read_bytes() for p in watched]
        self.release(2)
        self.install()
        self.assert_verified(1,2)
        self.assertEqual(online.labels(online.inventory(self.live).values()), ["demo@2"])
        self.assertEqual((self.live / "sample.ts").read_bytes(), original)
        self.assertEqual((self.live / "AGENTS.md").read_text(), "Use the active inventory")
        self.assertEqual(self.db.execute("SELECT * FROM workflow_waits").fetchall(), [(1,)])
        self.assertEqual(starting, [p.read_bytes() for p in watched])
        same = self.receipt.read_bytes()
        self.install()
        online.cleanup(self.home)
        self.assertEqual(same, self.receipt.read_bytes())

    def test_prune_keeps_current_pins_and_queued_work(self):
        self.open(1)
        self.release(2)
        self.install()
        self.open(2)
        self.release(3)
        self.install()
        self.assert_verified(1,2,3)
        self.close(1)
        self.db.execute("INSERT INTO cluster_messages VALUES ('Workflow/demo@1', NULL, 1)")
        self.db.commit()
        online.cleanup(self.home)
        self.assert_verified(1,2,3)
        self.db.execute("UPDATE cluster_messages SET processed=1")
        self.db.commit()
        online.cleanup(self.home)
        self.assert_verified(2,3)
        self.close(2)
        self.db.execute("INSERT INTO cluster_messages VALUES ('Workflow/-/DurableClock', 0, 2)")
        self.db.commit()
        online.cleanup(self.home)
        self.assert_verified(2,3)
        self.db.execute("UPDATE cluster_messages SET processed=1")
        self.db.commit()
        self.open(3)
        online.cleanup(self.home)
        self.assert_verified(3)
        self.assertEqual(len(list((self.live / "releases").iterdir())),1)
        self.assertTrue((self.live / "support/worker/control.mjs").exists())

    def test_online_first_install(self):
        self.receipt.unlink()
        shutil.rmtree(self.live)
        self.live.mkdir()
        self.db.execute("DROP TABLE cluster_messages")
        self.serve("0.1.17")
        with self.assertRaisesRegex(ValueError, "first installation"):
            self.install()
        self.assertEqual(hashes(self.live), {})
        self.assertFalse(self.marker.exists())
        self.serve("0.1.16")
        self.install()
        self.assert_verified(1)

    def test_cancelled_run_keeps_only_registered_end_work(self):
        self.open(1)
        self.close(1)
        self.release(2, cleanup=True)
        self.install()
        self.open(2)
        self.close(2)
        self.release(3)
        self.install()
        self.db.execute("UPDATE workflow_runs SET status='cancelled'")
        self.db.commit()
        # No step yet. v1 never had an end handler and can be collected.
        online.cleanup(self.home)
        self.assert_verified(2,3)
        for state, attempts in [("failed", 1), ("running", 2), ("failed", 4), ("running", 5)]:
            with self.subTest(state=state, attempts=attempts):
                self.db.execute("DELETE FROM workflow_steps")
                self.db.execute("INSERT INTO workflow_steps VALUES(2, 'onEnd', ?, ?)",(state, attempts))
                self.db.commit()
                online.cleanup(self.home)
                self.assert_verified(2,3)
        self.db.execute("UPDATE workflow_steps SET status='completed'")
        self.db.commit()
        online.cleanup(self.home)
        self.assert_verified(3)

    def test_cancellation_on_flat_install_before_first_upgrade(self):
        self.release(1, cleanup=True)
        shutil.copytree(self.base, self.live, dirs_exist_ok=True)
        save(self.receipt, {"files": hashes(self.live), "previous":"fixture"})
        self.open(1)
        self.close(1)
        self.db.execute("UPDATE workflow_runs SET status='cancelled'")
        self.db.execute("INSERT INTO workflow_steps VALUES(1, 'onEnd', 'failed', 1)")
        self.db.commit()
        self.release(2)
        self.install()
        online.cleanup(self.home)
        self.assert_verified(1,2)
        self.db.execute("UPDATE workflow_steps SET attempts=5")
        self.db.commit()
        online.cleanup(self.home)
        self.assert_verified(2)

    def test_unrelated_current_clock_during_interrupted_prune(self):
        self.release(2)
        self.install()
        self.open(2)
        real = os.replace
        def partial(a, b):
            real(a, b)
            if Path(a) == self.live / "sample.ts":
                raise InterruptedError()
        with patch.object(os,"replace",partial), self.assertRaises(InterruptedError):
            online.cleanup(self.home)
        self.assertTrue(self.marker.exists())
        self.db.execute("INSERT INTO cluster_messages VALUES ('Workflow/-/DurableClock', 0, 2)")
        self.db.commit()
        online.cleanup(self.home)
        self.assert_verified(2)
        self.release(3)
        self.install()
        self.assert_verified(2,3)

    def test_prune_refused_before_any_change_does_not_obstruct_install(self):
        self.open(1)
        self.close(1)
        self.release(2)
        self.install()
        original = self.receipt.read_bytes()
        publish = online.commit
        def raced(*args, **kwargs):
            self.db.execute("INSERT INTO cluster_messages VALUES ('Workflow/-/DurableClock', 0, 1)")
            self.db.commit()
            return publish(*args, **kwargs)
        with patch.object(online,"commit",raced), self.assertRaisesRegex(ValueError,"required|timer"):
            online.cleanup(self.home)
        self.assertFalse(self.marker.exists())
        self.assertEqual(self.receipt.read_bytes(),original)
        self.assert_verified(1,2)
        self.release(3)
        self.install()
        self.assert_verified(1,2,3)

    def test_unowned_clock_defers_prune_only(self):
        self.release(2)
        self.install()
        self.db.execute("INSERT INTO cluster_messages VALUES ('Workflow/-/DurableClock', 0, 999)")
        self.db.commit()
        online.cleanup(self.home)
        self.assert_verified(1,2)
        self.release(3)
        self.install()
        self.assert_verified(1,2,3)

    def test_misspelled_trigger_rejected_before_publication(self):
        self.release(2)
        entry = self.base / "sample.ts"
        entry.write_text(entry.read_text().replace("triggers:", "trigers:"))
        save(self.base / online.AUDIT, online.audit_hashes(hashes(self.base)))
        # A stale generated table would also reject the package. Check
        # the registration itself before comparing with that table.
        with self.assertRaises(subprocess.CalledProcessError):
            online.describe(self.base, hashes(self.base))
        with self.assertRaises(subprocess.CalledProcessError):
            self.install()
        self.assertFalse(self.marker.exists())
        self.assertEqual(self.receipt.read_bytes(),self.initial)

    def test_version_bump_required_for_changed_helper(self):
        (self.base / "lib/demo.ts").write_text("export const name='demo'")
        self.release(1)
        with self.assertRaisesRegex(ValueError,"version above"):
            self.install()
        self.assertEqual(self.initial, self.receipt.read_bytes())
        self.assertFalse(self.marker.exists())

    def test_corrupt_worker_code_and_orphan_journal_are_refused(self):
        self.release(2)
        self.open(7)
        with self.assertRaisesRegex(ValueError, "unknown required"):
            self.install()
        self.close(7)
        for key in ("lib/worker-v1.ts","support/worker/control.mjs","lib/model-budget-v1.ts"):
            file = self.base / key
            original = file.read_bytes()
            file.write_bytes(b"// changed\n" + original)
            self.release(2)
            with self.assertRaisesRegex(ValueError, "Worker interface"):
                self.install()
            file.write_bytes(original)
        self.assertEqual(self.initial, self.receipt.read_bytes())
        self.assertFalse(self.marker.exists())

    def test_preflight_is_an_exact_exception_and_all_shared_worker_code_stays_pinned(self):
        path = self.base / "lib/model-budget-v1.ts"
        original = path.read_bytes()
        start = original.index(b"  async function startupDelay(")
        end = original.index(b"  function reserve(", start)
        self.assertEqual(online.worker_budget(original), b"reviewed:" + original[:start] + original[end:])
        path.write_bytes(original[:start] + original[end:])
        with self.assertRaisesRegex(ValueError, "Worker interface"):
            online.compatible_worker(self.live, self.base)
        for at in (start, start + 35, end - 3, end, original.index(b"function consume("),
                   original.index(b"function finish("), original.index(b"function change<")):
            with self.subTest(at=at):
                path.write_bytes(original[:at] + b"/*drift*/" + original[at:])
                with self.assertRaisesRegex(ValueError, "Worker interface"):
                    online.compatible_worker(self.live, self.base)
        path.write_bytes(original)
        online.compatible_worker(self.live, self.base)

    def test_only_tested_local_hosts(self):
        for version in ("0.1.16", "0.1.17"):
            for host in ("127.0.0.1", "0.0.0.0"):
                self.server = {**self.server, "serverVersion": version, "host": host}
                save(self.data / "server-runtime.json", self.server)
                self.assertEqual(online.identity(self.home), self.server)
        self.server = {**self.server, "host": "127.0.0.1"}
        save(self.data / "server-runtime.json", self.server)
        good = self.server
        for change in (*({"serverVersion": v} for v in
                         ("0.1.15", "0.1.18", "0.1.170", "0.1.17-beta.1", "0.1", "*", "", None, ["0.1.17"])),
                       {"host": "192.168.0.10"},
                       {"host": "0.0.0.0", "origin": "http://192.168.0.10:54321"},
                       {"host": "0.0.0.0", "origin": "http://127.0.0.1:54322"},
                       {"origin": "http://127.0.0.1:1"}):
            with self.subTest(change=change):
                save(self.data / "server-runtime.json", {**good, **change})
                with self.assertRaisesRegex(ValueError, "tested local T3"):
                    online.identity(self.home)

    def test_registry_read_requires_the_same_server(self):
        self.serve("0.1.17")
        state = dict(enabled=True, problem=False, revision=1, names=[], triggered=[])
        reply = subprocess.CompletedProcess([], 0, stdout=json.dumps(state).encode())
        with patch.object(online.subprocess, "run", return_value=reply) as run:
            self.assertEqual(REGISTRY(self.home, self.server), state)
            self.assertEqual(run.call_args.args[0][2:], [str(self.home), str(os.getpid()), "54321"])
            for change in ({"serverVersion": "0.1.16"}, {"pid": os.getppid()}, {"startedAt": "later"}):
                with self.assertRaisesRegex(ValueError, "changed during update"):
                    REGISTRY(self.home, {**self.server, **change})
            self.assertEqual(run.call_count, 1)
        failed = subprocess.CompletedProcess([], 1, stdout=b"")
        for answer in (dict(return_value=failed), dict(side_effect=subprocess.TimeoutExpired("node", 65))):
            with patch.object(online.subprocess, "run", **answer), self.assertRaises(online.RegistryUnavailable):
                REGISTRY(self.home, self.server)
        broken = subprocess.CompletedProcess([], 0, stdout=json.dumps({**state, "problem": True}).encode())
        with patch.object(online.subprocess, "run", return_value=broken), self.assertRaisesRegex(ValueError, "definition problem"):
            REGISTRY(self.home, self.server)

    def test_root_control_is_published_for_the_launcher(self):
        old, new = self.earlier_control()
        self.serve("0.1.17")
        self.open(1)
        watched = [self.data / "settings.json", self.data / "server-runtime.json", self.budget, self.peer]
        starting = [p.read_bytes() for p in watched]
        self.release(2)
        self.install()
        self.assert_verified(1,2)
        self.assertEqual((self.live / online.CONTROL).read_bytes(), new)
        receipt = setup.config(self.receipt)
        self.assertEqual(receipt["files"][online.CONTROL], online.CONTROL_AFTER)
        self.assertEqual((self.safe / receipt["previous"] / "runtime" / online.CONTROL).read_bytes(), old)
        self.assertEqual(starting, [p.read_bytes() for p in watched])
        # No later release can put the earlier control back.
        (self.base / online.CONTROL).write_bytes(old)
        self.release(3)
        with self.assertRaisesRegex(ValueError, "Worker interface"):
            self.install()
        self.assertEqual(setup.config(self.receipt), receipt)
        self.assertFalse(self.marker.exists())

    def test_control_exception_is_one_exact_transition(self):
        old, new = self.earlier_control()
        online.compatible_worker(self.live, self.base)
        control = self.base / online.CONTROL
        for data in (new + b"\n", b"// drift\n" + new, old + b"\n",
                     new.replace(b"  process.kill(pid,0);", b"")):
            control.write_bytes(data)
            with self.assertRaisesRegex(ValueError, "Worker interface"):
                online.compatible_worker(self.live, self.base)
            with self.assertRaisesRegex(ValueError, "Unreviewed"):
                online.planned_files(setup.config(self.receipt), hashes(self.base), {}, [])
        control.write_bytes(new)
        # The exception does not cover the rest of the worker, or an edited
        # starting point.
        for path in ("support/worker/prepare.mjs", "support/worker/run.mjs", "support/worker/relay.mjs",
                     "support/worker/stock.py", "lib/worker-v1.ts"):
            with self.subTest(path=path):
                file = self.base / path
                original = file.read_bytes()
                file.write_bytes(original + b"\n")
                with self.assertRaisesRegex(ValueError, "Worker interface"):
                    online.compatible_worker(self.live, self.base)
                file.write_bytes(original)
        (self.live / online.CONTROL).write_bytes(old + b"\n")
        with self.assertRaisesRegex(ValueError, "Worker interface"):
            online.compatible_worker(self.live, self.base)

    def interrupted_control(self, stop):
        """Stop the real publication at one rename, then return the known contents."""
        contents = self.earlier_control()
        self.serve("0.1.17")
        self.release(2)
        real = os.replace
        def fail(src, dst):
            if dst == self.live / stop:
                raise InterruptedError()
            return real(src, dst)
        with patch.object(os, "replace", fail), self.assertRaises(InterruptedError):
            self.install()
        self.assertTrue(self.marker.exists())
        self.assertEqual(self.initial, self.receipt.read_bytes())
        self.assertFalse((self.live / online.ENTRY).exists())
        return contents

    def test_interruption_before_root_control(self):
        old, new = self.interrupted_control(online.CONTROL)
        self.assertEqual((self.live / online.CONTROL).read_bytes(), old)
        self.install()
        self.assertEqual((self.live / online.CONTROL).read_bytes(), new)
        self.assert_verified(1,2)

    def test_interruption_after_root_control(self):
        old, new = self.interrupted_control(online.AUDIT)
        control = self.live / online.CONTROL
        self.assertEqual(control.read_bytes(), new)
        control.write_bytes(new + b"\n")
        with self.assertRaisesRegex(ValueError, "Concurrent source change"):
            self.install()
        self.assertEqual(self.initial, self.receipt.read_bytes())
        control.write_bytes(new)
        inode = control.stat().st_ino
        # The rename may not have reached the disk before the interruption.
        synced = []
        real = online.sync_dir
        def record(folder):
            synced.append((Path(folder), self.receipt.read_bytes() == self.initial))
            real(folder)
        with patch.object(online, "sync_dir", record):
            self.install()
        self.assertIn((control.parent, True), synced)
        self.assertEqual(control.stat().st_ino, inode)
        self.assert_verified(1,2)

    def test_resealed_plan_cannot_carry_unreviewed_control(self):
        self.interrupted_control(online.CONTROL)
        journal = setup.config(self.marker)
        after = journal["after"]
        plan = self.safe / after["previous"] / "plan"
        (plan / online.CONTROL).write_text("throw Error('must never be run')")
        save(plan / online.AUDIT, online.audit_hashes(
            {k: v for k, v in hashes(plan).items() if k != online.AUDIT}))
        after["files"] = hashes(plan)
        save(self.marker, journal)
        with self.assertRaisesRegex(ValueError, "Unexpected staged sources"):
            self.install()
        self.assertEqual(self.initial, self.receipt.read_bytes())

    def test_host_update_during_publication_is_not_confirmed(self):
        self.earlier_control()
        self.release(2)
        def replaced(root, server):
            state = self.snapshot(root, server)
            if (self.live / online.ENTRY).exists():
                self.serve("0.1.17")
            return state
        with patch.object(online, "registry", replaced), self.assertRaisesRegex(ValueError, "Server changed"):
            self.install()
        self.assertTrue(self.marker.exists())
        self.assertEqual(self.initial, self.receipt.read_bytes())
        self.install()
        self.assert_verified(1,2)

    def test_unsupported_host_changes_nothing(self):
        self.earlier_control()
        before = hashes(self.live)
        self.serve("0.1.18")
        self.release(2)
        with self.assertRaisesRegex(ValueError, "tested local T3"):
            self.install()
        self.assertEqual(before, hashes(self.live))
        self.assertEqual(self.initial, self.receipt.read_bytes())
        self.assertFalse(self.marker.exists())

    def test_no_downgrade_and_no_drift(self):
        self.release(2)
        self.install()
        first = self.receipt.read_bytes()
        self.release(1)
        with self.assertRaisesRegex(ValueError, "version above"):
            self.install()
        (self.live / "sample.ts").write_text("throw Error()")
        with self.assertRaisesRegex(ValueError, "Current installation"):
            self.install()
        self.assertEqual(first, self.receipt.read_bytes())

    def test_no_admission_when_another_installer_holds_the_lock(self):
        with setup.install_guard(self.home):
            with self.assertRaisesRegex(ValueError, "in progress"):
                self.install()
        self.assertEqual(self.initial, self.receipt.read_bytes())

    def test_linux_service_primary_updates_online_only_with_its_loopback_origin(self):
        self.server = dict(self.server, host="0.0.0.0")
        save(self.data / "server-runtime.json", self.server)
        self.release(2)
        self.install()
        self.assert_verified(1, 2)
        first = self.receipt.read_bytes()
        for bad in (dict(origin="http://192.168.0.10:54321"), dict(origin="http://127.0.0.1:54322"),
                    dict(host="192.168.0.10")):
            with self.subTest(**bad):
                save(self.data / "server-runtime.json", dict(self.server, **bad))
                self.release(self.version + 1)
                with self.assertRaisesRegex(ValueError, "tested local T3 server"):
                    self.install()
                self.assertEqual(first, self.receipt.read_bytes())
                self.assertFalse(self.marker.exists())

    def test_runtime_only_home_has_no_online_path(self):
        runtime = dict(mode="runtime", files=setup.config(self.receipt)["files"], previous="fixture")
        save(self.receipt, runtime)
        before = hashes(self.live)
        self.release(2)
        with self.assertRaisesRegex(ValueError, "runtime-only installation"):
            self.install()
        with self.assertRaisesRegex(ValueError, "runtime-only installation"):
            online.cleanup(self.home)
        self.assertEqual(before, hashes(self.live))
        self.assertEqual(setup.config(self.receipt), runtime)
        self.assertFalse(self.marker.exists())

    def test_no_write_on_bad_live_preflight(self):
        self.release(2)
        with patch.object(online, "registry", return_value={"names":[],"triggered":[],"revision":0}):
            with self.assertRaisesRegex(ValueError, "not confirmed"):
                self.install()
        self.assertFalse(self.marker.exists())
        self.assertEqual(self.initial, self.receipt.read_bytes())
        self.assertFalse((self.live / "releases").exists())

    def test_interruption_before_publication_resumes_exact_candidate_only(self):
        self.release(2)
        real = os.replace
        def fail_entry(src, dst):
            if dst == self.live / online.ENTRY:
                raise InterruptedError()
            return real(src,dst)
        with patch.object(os,"replace",fail_entry), self.assertRaises(InterruptedError):
            self.install()
        self.assertTrue(self.marker.exists())
        self.assertEqual(self.initial, self.receipt.read_bytes())
        self.assertFalse((self.live / online.ENTRY).exists())
        self.release(3)
        with self.assertRaisesRegex(ValueError,"same verified release"):
            self.install()
        self.release(2)
        published = next((self.live / "releases").iterdir()) / "lib/demo.ts"
        original = published.read_bytes()
        published.unlink()
        with self.assertRaisesRegex(ValueError, "Incomplete published release"):
            self.install()
        self.assertFalse((self.live / online.ENTRY).exists())
        published.write_bytes(original)
        # A previous server revision is meaningless on a new boot. The
        # first registry read after publication can still see the old list.
        stale = []
        def delayed(root, server):
            if (self.live / online.ENTRY).exists() and not stale:
                stale.append(True)
                return {"revision": self.revision, "names":["demo@1"], "triggered":["demo@1"]}
            return self.snapshot(root, server)
        with patch.object(online, "registry", delayed):
            self.install()
        self.assertTrue(stale)
        self.assert_verified(1,2)

    def test_interrupted_after_receipt_is_idempotent(self):
        self.release(2)
        real = Path.unlink
        def loss(file, *args, **kwargs):
            if file == self.marker:
                raise InterruptedError()
            return real(file, *args, **kwargs)
        with patch.object(Path, "unlink", loss), self.assertRaises(InterruptedError):
            self.install()
        self.assertTrue(self.marker.exists())
        committed = self.receipt.read_bytes()
        inode = (self.live / online.ENTRY).stat().st_ino
        self.install()
        self.assertEqual(self.receipt.read_bytes(), committed)
        self.assertEqual((self.live / online.ENTRY).stat().st_ino, inode)
        self.assert_verified(1,2)

    def test_interrupted_plan_cannot_reseal_an_unapproved_file(self):
        self.release(2)
        with patch.object(online, "commit", side_effect=InterruptedError), self.assertRaises(InterruptedError):
            self.install()
        journal = setup.config(self.marker)
        after = journal["after"]
        plan = self.safe / after["previous"] / "plan"
        relative = "releases/" + after["release"] + "/sample.ts"
        (plan / relative).write_text("throw Error('must never be run')")
        after["files"] = hashes(plan)
        save(plan / online.AUDIT, online.audit_hashes(after["files"]))
        after["files"] = hashes(plan)
        save(self.marker, journal)
        with self.assertRaisesRegex(ValueError, "Unexpected staged sources"):
            self.install()
        self.assertEqual(self.initial, self.receipt.read_bytes())
        self.assertFalse((self.live / online.ENTRY).exists())

    def test_new_url_child_version_is_part_of_parent_identity(self):
        child = self.base / "child.ts"
        parent = self.base / "sample.ts"
        parent.write_text('const child = new URL("./child.ts", import.meta.url);\n' + parent.read_text())
        def pair(n):
            child.write_text('T3.workflow("child",{payload:Schema.Struct({}),version:' + str(n) + '},()=>{})')
            return online.describe(self.base, hashes(self.base))
        first, next_pair = pair(1), pair(2)
        self.assertEqual(first["sample.ts"]["requires"], ["child@1"])
        self.assertNotEqual(first["sample.ts"]["digest"], next_pair["sample.ts"]["digest"])

    def test_slow_registry_answer_is_asked_again_only_while_publishing(self):
        self.release(2)
        busy = online.RegistryUnavailable("Could not read the stock T3 registry")
        with (patch.object(online, "registry", side_effect=busy) as read,
              self.assertRaises(online.RegistryUnavailable)):
            self.install()
        self.assertEqual(read.call_count, 1)
        self.assertFalse(self.marker.exists())
        late = []
        def slow(root, server):
            if (self.live / online.ENTRY).exists() and len(late) < 2:
                late.append(True)
                raise busy
            return self.snapshot(root, server)
        with patch.object(online, "registry", slow), patch.object(online, "time") as clock:
            clock.monotonic.side_effect = time.monotonic
            self.install()
        self.assertEqual([c.args for c in clock.sleep.call_args_list], [(2,), (2,)])
        self.assert_verified(1,2)

    def test_registry_that_stays_silent_ends_the_install_and_can_resume(self):
        self.release(2)
        clock = [0.0]
        def silent(root, server):
            if (self.live / online.ENTRY).exists():
                raise online.RegistryUnavailable("Could not read the stock T3 registry")
            return self.snapshot(root, server)
        def wait(seconds):
            clock[0] += seconds
        with (patch.object(online, "registry", silent),
              patch.object(online, "time", SimpleNamespace(sleep=wait, monotonic=lambda: clock[0])),
              self.assertRaises(online.RegistryUnavailable)):
            self.install()
        self.assertEqual(clock[0], 120)
        self.assertTrue(self.marker.exists())
        self.assertEqual(self.initial, self.receipt.read_bytes())
        self.install()
        self.assert_verified(1,2)

    def test_unknown_postcondition_preserves_new_run_and_refuses_a_second_switch(self):
        self.release(2)
        def lost(root, server):
            if (self.live / online.ENTRY).exists():
                self.open(2)
                raise ValueError("RPC unavailable")
            return self.snapshot(root,server)
        with patch.object(online, "registry", lost), self.assertRaisesRegex(ValueError, "RPC unavailable"):
            self.install()
        f = self.live / online.ENTRY
        self.assertTrue(self.marker.exists())
        stamp = f.stat().st_ino
        data = f.read_bytes()
        f.write_bytes(data+b"// drift")
        with self.assertRaisesRegex(ValueError,"Concurrent source change"):
            self.install()
        f.write_bytes(data)
        self.install()
        self.assertEqual(f.stat().st_ino,stamp)
        self.assert_verified(1,2)
        self.assertEqual(self.db.execute("SELECT * FROM workflow_waits").fetchall(), [(2,)])


if __name__ == "__main__":
    unittest.main()
