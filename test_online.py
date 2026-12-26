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


def save(file, value):
    file.write_bytes(online.encoded(value))


def reviewed_control():
    """The last launcher that an online update may publish, rebuilt from the current one by undoing the Linux support."""
    source = (setup.HERE / "runtime" / online.CONTROL).read_bytes()
    for new, before in (
            (b", version, loopbackPrimary }", b", version }"),
            (b"{ checkQuota, quotaPolicy }", b"{ checkQuota }"),
            (b"  checkSource(undefined, root);\n  const installed", b"  checkSource();\n  const installed"),
            (b'  const primary=read(join(root,"userdata/server-runtime.json"));\n  const {pid,port,origin}=primary;\n  if(!loopbackPrimary(primary) ||',
             b'  const {host,pid,port,origin}=read(join(root,"userdata/server-runtime.json"));\n  if(host!=="127.0.0.1" ||'),
            (b'  const instances={Claude:"claudeAgent",Codex:"codex"};\n'
             b'  try { if (quotaPolicy(root).allowGemini) instances.Gemini="antigravity"; }\n'
             b'  catch(error) { providers.policy=error.message; }\n'
             b'  for (const [p,instance] of Object.entries(instances)) {', b'  for (const p of ["Claude","Codex"]) {'),
            (b"failed[instance]", b'failed[p==="Claude"?"claudeAgent":"codex"]'),
            (b"send({ root, main, worker }, items)", b"send({ root, main }, items)"),
            (b'!(worker ? host.host === "127.0.0.1" : loopbackPrimary(host))', b'host.host !== "127.0.0.1"'),
            (b"(cli(main), [...args,", b"(process.execPath, [cli(main), ...args,"),
            (b'  const runtime=action==="prepare" && args[0]==="--runtime";\n  if(runtime) args=args.slice(1);\n', b""),
            (b"    checkSource(undefined, root);\n", b"    checkSource();\n"),
            (b"    const [port,workerPort]=args.length?args.map(Number):[48731,48730];\n    prepare(root,port,workerPort,{runtime});\n",
             b"    prepare(root,...(args.length?args.map(Number):[48731,48730]));\n"),
            (b"prepare [--runtime] [relayPort", b"prepare [relayPort")):
        if source.count(new) != 1:
            raise AssertionError(f"Expected once: {new}")
        source = source.replace(new, before)
    return source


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

    def earlier_control(self, copy=0):
        """Rebuild one of the pinned earlier launchers: 0 is the original, 1 the last one without the full stop, 2 the last one that needs a running worker."""
        current = reviewed_control()
        def cut(source, first, last, put=b""):
            start = source.index(first)
            return source[:start] + put + source[source.index(last, start):]
        old = cut(current, b"// Only what is certainly not there", b"export function preflight(")
        old = cut(old, b"// A worker whose records may not be read", b"export const servers = ")
        for new, before in (
                (b"import { realpathSync,statSync }", b"import { existsSync,realpathSync }"), (b"|| recorded(s));", b'|| exists(join(s.root, "userdata/statev2.sqlite")));')):
            self.assertEqual(old.count(new), 1, new)
            old = old.replace(new, before)
        old = old.replace(b"exists(", b"existsSync(")
        for new, before in (
                (b", workerProcessExists, listening }", b", workerProcessExists }"), (b"preflight(root,worker=true)", b"preflight(root)"),
                (b"worker?verifyWorker(root):null", b"verifyWorker(root)"),
                (b"link && (port===link.port || port===link.workerPort || identity(root)===link.environment))", b"port===link.port || port===link.workerPort || identity(root)===link.environment)"),
                (b"checkedRelease(root,active,worker) {\n  if(worker) {\n    verifyWorker(root);\n    workerIdle(root);\n  }", b"checkedRelease(root,active) {\n  verifyWorker(root);\n  workerIdle(root);"),
                (b"    const worker=await workerRuns(root);\n    gate.release(", b"    gate.release("), (b"checkedRelease(root,active,worker));", b"checkedRelease(root,active));"),
                (b"    const worker=await workerRuns(root);\n", b""), (b"{link,providers,retiring,held}=preflight(root,worker)", b"{link,providers,retiring,held}=preflight(root)"),
                (b"    if(worker) await probe(link);", b"    await probe(link);"),
                (b"!worker?{running:0,current:existsSync(file)?gate.ledger():initialLedger()}\n      :existsSync(file)", b"existsSync(file)"),
                (b'worker:worker?"ready":"not running"', b'worker:"ready"'), (b"if(worker) workerIdle(root);", b"workerIdle(root);"),
                (b"current=preflight(root,worker)", b"current=preflight(root)")):
            self.assertEqual(old.count(new), 1, new)
            old = old.replace(new, before)
        if copy < 2: old = self.without_full_stop(old, copy, cut)
        self.assertEqual(hashlib.sha256(old).hexdigest(), online.CONTROL_BEFORE[copy])
        self.assertEqual(hashlib.sha256(current).hexdigest(), online.CONTROL_AFTER)
        (self.live / online.CONTROL).write_bytes(old)
        (self.base / online.CONTROL).write_bytes(current)
        save(self.live / online.AUDIT, online.audit_hashes(hashes(self.live)))
        save(self.receipt, {"files": hashes(self.live), "previous":"fixture"})
        self.initial = self.receipt.read_bytes()
        return old, current

    def without_full_stop(self, old, copy, cut):
        old = cut(old, b"import { execFile }", b"import { serve }")
        old = cut(old, b"// The full stop:", b"export async function control(")
        old = cut(old, b"  const disarm=", b'  if(action==="disarm"')
        for new, before in ((b", rows, workerHome, workerProcessExists }", b", rows }"), (b"inspect, stop [--now],", b"inspect,"), (b"root=t3home(),on={})", b"root=t3home())"),
                            (b"    disarm();\n", b"    if(existsSync(file)) gate.setArmed(false);\n")):
            self.assertEqual(old.count(new), 1)
            old = old.replace(new, before)
        if not copy: old = cut(old, b"  // Desktop updates independently.", b"  const providers={};",
            b'  const versionInfo=read(join(root,"userdata/server-runtime.json"));\n'
            b'  if(versionInfo.serverVersion!==version || versionInfo.host!=="127.0.0.1" || identity(root)===link.environment)\n'
            b'    throw Error("Incompatible main T3 runtime");\n')
        return old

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

    def test_the_last_control_gets_the_full_stop(self):
        old, new = self.earlier_control(1)
        self.assertNotIn(b"fullStop", old)
        self.release(2)
        self.install()
        self.assert_verified(1,2)
        self.assertEqual((self.live / online.CONTROL).read_bytes(), new)
        # The earlier copies cannot follow each other any more.
        self.assertFalse(any(online.compatible_control(a, b) for a in online.CONTROL_BEFORE for b in online.CONTROL_BEFORE if a != b))

    def test_the_control_with_the_full_stop_learns_to_work_without_the_worker(self):
        old, new = self.earlier_control(2)
        self.assertIn(b"fullStop", old)
        self.assertNotIn(b"workerRuns", old)
        self.release(2)
        self.install()
        self.assert_verified(1,2)
        self.assertEqual((self.live / online.CONTROL).read_bytes(), new)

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
