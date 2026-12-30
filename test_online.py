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
import sys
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
        # What the second server of earlier releases left behind.
        self.peer = self.home / "workflow-worker/userdata/server-runtime.json"
        self.peer.parent.mkdir(parents=True)
        save(self.peer, {"pid": os.getpid()})
        self.budget = self.safe / "budget.json"
        save(self.budget, dict(version=2, armed=True, active=[{"token":"pending"}], blocked=[]))
        self.db = stack.enter_context(contextlib.closing(sqlite3.connect(self.data / "statev2.sqlite")))
        self.db.executescript("""
            CREATE TABLE workflow_runs(run_id, workflow, version, engine_tag, ended_at, status);
            CREATE TABLE workflow_steps(run_id, name, status, attempts, ended_at);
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
            triggered = active
        else:
            newest = {}
            for row in online.inventory(self.live, "--loaded").values():
                for name, (number,) in row["definitions"].items():
                    if number > newest.get(name, (0, False))[0]:
                        newest[name] = number, f"{name}@{number}" in row["triggers"]
            unfinished = {tag for tag, in self.db.execute("SELECT engine_tag FROM workflow_runs WHERE ended_at IS NULL")}
            if not unfinished <= set(self.loaded()):
                raise ValueError("T3 reported a workflow definition problem")
            active = sorted(f"{name}@{number}" for name, (number, _) in newest.items())
            triggered = sorted(f"{name}@{number}" for name, (number, has) in newest.items() if has)
            source = (self.live / online.ENTRY).read_bytes() + " ".join(sorted(f.name for f in self.live.glob("*.ts"))).encode()
            if self.last != source:
                self.last = source
                self.revision += 1
        return dict(enabled=True, problem=False, revision=self.revision, names=active, triggered=triggered)

    def install(self):
        files = setup.source_files(self.base)
        setup.install(self.home, files, setup.manifest(files))

    def serve(self, version):
        self.server = {**self.server, "serverVersion": version}
        save(self.data / "server-runtime.json", self.server)

    # What the root of an earlier release has and this one does not: the second server's code and the libraries it shared.
    GONE = {"support/worker/prepare.mjs": "export const prepare = 1\n", "support/worker/relay.mjs": "export {}\n",
            "support/worker/run.mjs": 'import "./prepare.mjs"\n', "lib/model-budget-v1.ts": "export const guardedAgent = 1\n"}
    OLD_CONTROL = b'import { prepare } from "./prepare.mjs"\nimport { guardedAgent } from "../../lib/model-budget-v1.ts"\n'

    def earlier(self, tree):
        """Give a tree the files of an earlier release. Its library copies are the real ones."""
        shutil.copytree(setup.HERE / "runtime/test/support/installed-root", tree, dirs_exist_ok=True)
        for path, text in self.GONE.items():
            (tree / path).write_text(text)
        (tree / online.CONTROL).write_bytes(self.OLD_CONTROL)
        for path in online.TOOL[1:]:
            (tree / path).unlink()

    def earlier_root(self):
        new = (self.live / online.CONTROL).read_bytes()
        self.earlier(self.live)
        save(self.live / online.AUDIT, online.audit_hashes(hashes(self.live)))
        save(self.receipt, {"files": hashes(self.live), "previous":"fixture"})
        self.initial = self.receipt.read_bytes()
        return self.OLD_CONTROL, new

    def open(self, n, status="waiting"):
        self.db.execute("INSERT INTO workflow_runs VALUES(?, 'demo', ?, ?, NULL, ?)", (n, n, f"demo@{n}", status))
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

    def test_waiting_run_switch_and_settings_unchanged(self):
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

    def test_online_updates_keep_the_newest_three_backups(self):
        def held():
            return [setup.config(folder / ".previous-receipt").get("release") for folder, _, _ in setup.backups(self.safe)]

        releases = [None]
        for version in range(2, 6):
            self.release(version)
            self.install()
            releases.insert(0, setup.config(self.receipt)["release"])
        self.assertEqual(held(), releases[1:4])
        self.assertEqual(len(list(self.safe.glob("previous-*"))), 3)
        self.release(6)
        with patch.object(online, "commit", side_effect=InterruptedError), self.assertRaises(InterruptedError):
            self.install()
        setup.trim(self.safe)
        self.assertEqual(held(), releases[1:4])
        self.assertEqual(len(list(self.safe.glob("previous-*"))), 4)
        self.install()
        self.assertEqual(held(), releases[:3])
        self.assertEqual(len(list(self.safe.glob("previous-*"))), 3)
        online.cleanup(self.home)
        self.assert_verified(6)
        self.assertEqual(len(list(self.safe.glob("previous-*"))), 4)
        self.release(7)
        self.install()
        self.assertEqual(len(list(self.safe.glob("previous-*"))), 3)
        self.assert_verified(6, 7)
        self.release(8)
        self.install()
        changed, same = [folder for folder, _, _ in setup.backups(self.safe)][:2]
        online.cleanup(self.home)
        pruned = next(setup.backups(self.safe))[0]
        incoming = f"releases/{setup.config(self.receipt)['release']}/sample.ts"
        copies = []
        for folder, source, path in ((changed, online.ENTRY, online.ENTRY), (changed, incoming, "release/sample.ts"),
                                     (same, "lib/demo.ts", "lib/demo.ts"), (pruned, incoming, "release/sample.ts")):
            copies.append(folder / "tmpabcd1234" / path)
            copies[-1].parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(folder / "plan" / source, copies[-1])
        for version in range(9, 12):
            self.release(version)
            self.install()
        self.assertEqual([copy.exists() for copy in copies], [False, False, True, True])

    def test_online_first_install(self):
        self.receipt.unlink()
        shutil.rmtree(self.live)
        self.live.mkdir()
        self.db.execute("DROP TABLE cluster_messages")
        self.serve("0.1.99")
        with self.assertRaisesRegex(ValueError, "tested local T3"):
            self.install()
        self.assertEqual(hashes(self.live), {})
        self.assertFalse(self.marker.exists())
        for version in (h["version"] for h in online.HOSTS):
            with self.subTest(version=version):
                self.serve(version)
                self.install()
                self.assert_verified(1)
                self.assertFalse((self.safe / "cutover.json").exists(), "a new home has no earlier release that reads it")
                online.check_control(self.live)
            shutil.rmtree(self.live)
            self.live.mkdir()
            self.receipt.unlink()
            self.last = None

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
                self.db.execute("INSERT INTO workflow_steps VALUES(2, 'onEnd', ?, ?, NULL)",(state, attempts))
                self.db.commit()
                online.cleanup(self.home)
                self.assert_verified(2,3)
        self.db.execute("UPDATE workflow_steps SET status='completed'")
        self.db.commit()
        online.cleanup(self.home)
        self.assert_verified(3)

    def test_cancelled_run_whose_own_end_work_failed_five_times_is_cleaned_up_once_more(self):
        self.open(1)
        self.close(1)
        self.release(2, cleanup=True)
        self.install()
        self.open(2)
        self.close(2)
        self.release(3)
        self.install()
        def state(cancelled, tried, status="failed", attempts=5):
            """Minutes since the cancellation and since the last try ended, in the format of T3's times."""
            at = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-' || ? || ' minutes')"
            self.db.execute("DELETE FROM workflow_steps")
            self.db.execute(f"UPDATE workflow_runs SET status='cancelled', ended_at={at} WHERE run_id=2", (cancelled,))
            self.db.execute(f"INSERT INTO workflow_steps VALUES(2, 'onEnd', ?, ?, {at})", (status, attempts, tried))
            self.db.commit()
        needed = lambda: online.checked_db(self.home, pruning=True, handlers={"demo@2"})
        day = 24 * 60
        for label, row, held in (
                ("before the last cleanup", (1, 500), True),
                ("more than five tries", (1, 500, "failed", 7), True),
                ("a step under way for hours", (day - 10, day + 500), True),
                ("the run's own last try failed just after the cancellation", (30, 28), True),
                ("the last cleanup is done", (1, 0, "completed", 1), False),
                ("all five tries of the cancellation failed", (500, 60), False),
                ("beyond the limit", (day + 10, day + 500), False)):
            with self.subTest(label):
                state(*row)
                self.assertEqual(needed(), {"demo@2"} if held else set())
        state(1, 500)
        online.cleanup(self.home)
        self.assert_verified(2,3)
        state(day + 10, day + 500)
        online.cleanup(self.home)
        self.assert_verified(3)

    def test_cancellation_on_flat_install_before_first_upgrade(self):
        self.release(1, cleanup=True)
        shutil.copytree(self.base, self.live, dirs_exist_ok=True)
        save(self.receipt, {"files": hashes(self.live), "previous":"fixture"})
        self.open(1)
        self.close(1)
        self.db.execute("UPDATE workflow_runs SET status='cancelled'")
        self.db.execute("INSERT INTO workflow_steps VALUES(1, 'onEnd', 'failed', 1, NULL)")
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

    def extra(self, version, retired=(), step=1):
        """The release of `version` with a second workflow, or without it and with this list."""
        file, listed = self.base / "extra.ts", self.base / online.RETIRED
        file.unlink(missing_ok=True)
        listed.unlink(missing_ok=True)
        if version:
            file.write_text('T3.workflow("extra",{version:' + str(version) + ',payload:Schema.Struct({}),onEnd:()=>{},'
                            'triggers:[T3.every("5 minutes")]},()=>{})')
        if retired:
            save(listed, list(retired))
        self.release(self.version + step)

    def loaded(self):
        return online.labels(online.inventory(self.live, "--loaded").values())

    def refused(self, reason):
        before = self.receipt.read_bytes(), hashes(self.live)
        with self.assertRaisesRegex(ValueError, reason):
            self.install()
        self.assertEqual((self.receipt.read_bytes(), hashes(self.live)), before)
        self.assertFalse(self.marker.exists())

    def run_extra(self, status, ended=None):
        self.db.execute("DELETE FROM workflow_runs")
        self.db.execute("INSERT INTO workflow_runs VALUES('x','extra',1,'extra@1',?,?)", (ended, status))
        self.db.commit()

    def test_a_retired_workflow_leaves_with_all_its_versions(self):
        self.extra(1)
        self.install()
        self.extra(2)
        self.install()
        self.assertTrue({"extra@1", "extra@2"} <= set(self.loaded()))
        self.extra(None)
        self.refused("not on the list of retired workflows.*extra")
        self.extra(None, ["extra"])
        self.run_extra("waiting")
        self.refused("open runs of retired workflows.*extra@1")
        self.run_extra("cancelled", "2999-01-01")
        self.refused("open runs of retired workflows.*extra@1")
        self.run_extra("completed", "2999-01-01")
        self.install()
        after = setup.config(self.receipt)
        self.assertEqual(after["retired"], {"extra": 2})
        self.assertEqual(after["files"], hashes(self.live))
        online.check_plan(self.live, after)
        self.assertFalse([name for name in self.loaded() if name.startswith("extra")])
        self.assertEqual(self.db.execute("SELECT workflow, status FROM workflow_runs").fetchall(), [("extra", "completed")])

        self.release(self.version + 1)
        self.install()
        online.cleanup(self.home)
        self.assertEqual(setup.config(self.receipt)["retired"], {"extra": 2})
        self.extra(2)
        self.refused("above 2")
        self.extra(3, ["extra"])
        self.refused("still on the list.*extra")
        self.extra(3)
        self.install()
        self.assertNotIn("retired", setup.config(self.receipt))
        self.assertIn("extra@3", self.loaded())

    def flat_extra(self):
        """An installation from before online updates that also has the second workflow, and the registry of its server."""
        source = 'T3.workflow("extra",{version:1,payload:Schema.Struct({})},()=>{})'
        (self.live / "extra.ts").write_text(source)
        (self.live / "audit/WORKFLOWS.md").write_bytes(subprocess.check_output(
            ["node", "--no-warnings", "audit/inventory.mjs"], cwd=self.live))
        save(self.live / online.AUDIT, online.audit_hashes({k: v for k, v in hashes(self.live).items()}))
        save(self.receipt, {"files": hashes(self.live), "previous": "fixture"})
        real = self.snapshot

        def flat(root, server):
            if (self.live / online.ENTRY).exists():
                return real(root, server)
            names = [f"{name}@1" for name, file in (("demo", "sample.ts"), ("extra", "extra.ts")) if (self.live / file).exists()]
            if "extra@1" not in names and self.db.execute("SELECT 1 FROM workflow_runs WHERE ended_at IS NULL").fetchone():
                raise ValueError("T3 reported a workflow definition problem")
            return {**real(root, server), "names": names}
        self.extra(None, ["extra"])
        return source, patch.object(online, "registry", flat)

    def test_a_workflow_of_a_flat_installation_can_be_retired(self):
        source, registry = self.flat_extra()
        with registry:
            with patch.object(online, "confirmed", self.at_publication(lambda: self.run_extra("waiting"))), \
                    self.assertRaisesRegex(ValueError, "open runs.*extra@1"):
                self.install()
            self.assertEqual((self.live / "extra.ts").read_text(), source)
            self.assertIn("extra@1", self.loaded())
            self.run_extra("completed", "2999-01-01")
            self.install()
        self.assertFalse((self.live / "extra.ts").exists())
        self.assertEqual(setup.config(self.receipt)["retired"], {"extra": 1})
        self.assert_verified(1, self.version)

    def test_a_flat_workflow_comes_back_if_only_its_removal_was_done(self):
        source, registry = self.flat_extra()
        real = os.replace

        def stop(src, dst):
            if Path(dst) == self.live / online.ENTRY:
                self.run_extra("waiting")
                raise InterruptedError
            return real(src, dst)
        with registry:
            with patch.object(os, "replace", stop), self.assertRaises(InterruptedError):
                self.install()
            self.assertFalse((self.live / "extra.ts").exists())
            for _ in range(2):
                with self.assertRaisesRegex(ValueError, "open runs.*extra@1"):
                    self.install()
                self.assertEqual((self.live / "extra.ts").read_text(), source)
            self.run_extra("completed", "2999-01-01")
            self.install()
        self.assertFalse((self.live / "extra.ts").exists())
        self.assert_verified(1, self.version)

    def test_an_interrupted_retirement_goes_on(self):
        self.extra(1)
        self.install()
        self.extra(None, ["extra"])
        with patch.object(online, "confirmed", self.at_publication(self.interrupt)), self.assertRaises(InterruptedError):
            self.install()
        self.assertTrue(self.marker.exists())
        self.assertFalse([name for name in self.loaded() if name.startswith("extra")])
        self.run_extra("waiting")
        with self.assertRaisesRegex(ValueError, "open runs.*extra@1"):
            self.install()
        self.assertIn("extra@1", self.loaded())
        self.run_extra("completed", "2999-01-01")
        self.install()
        self.assertEqual(setup.config(self.receipt)["retired"], {"extra": 1})
        self.assertEqual(setup.config(self.receipt)["files"], hashes(self.live))

    def interrupt(self):
        raise InterruptedError

    def at_publication(self, act):
        real = online.confirmed

        def confirmed(*args, publishing=False, **kwargs):
            if publishing:
                act()
            return real(*args, publishing=publishing, **kwargs)
        return confirmed

    def test_a_release_can_only_retire(self):
        self.extra(1)
        self.install()
        demo = f"demo@{self.version}"
        self.extra(None, ["extra"], step=0)
        self.install()
        self.assertEqual(self.loaded(), ["demo@1", demo])
        self.assertEqual(setup.config(self.receipt)["files"], hashes(self.live))
        self.release(self.version + 1)
        self.install()
        online.cleanup(self.home)
        self.assert_verified(self.version)

    def test_a_run_that_starts_with_the_publication_keeps_its_workflow(self):
        self.extra(1)
        self.install()
        self.extra(2)
        self.install()
        old = self.version
        self.extra(None, ["extra"])
        with patch.object(online, "confirmed", self.at_publication(lambda: self.run_extra("waiting"))), \
                self.assertRaisesRegex(ValueError, "open runs.*extra@1"):
            self.install()
        self.assertTrue(self.marker.exists())
        self.assertTrue({"extra@1", "extra@2", f"demo@{old}", f"demo@{self.version}"} <= set(self.loaded()))
        live = hashes(self.live)
        with self.assertRaisesRegex(ValueError, "open runs.*extra@1"):
            self.install()
        self.assertEqual(hashes(self.live), live)
        self.run_extra("completed", "2999-01-01")
        self.install()
        self.assertFalse([name for name in self.loaded() if name.startswith("extra")])
        after = setup.config(self.receipt)
        self.assertEqual((after["retired"], after["files"]), ({"extra": 2}, hashes(self.live)))
        self.assertFalse(self.marker.exists())

    def test_a_run_that_starts_during_a_retirement_stops_it_before_publication(self):
        self.extra(1)
        self.install()
        live = hashes(self.live)
        self.extra(None, ["extra"])
        real = online.persist

        def started(tree):
            if tree.name.startswith("tmp"):
                self.run_extra("waiting")
            return real(tree)
        with patch.object(online, "persist", started), self.assertRaisesRegex(ValueError, "open runs.*extra@1"):
            self.install()
        self.assertEqual(hashes(self.live), live)
        self.assertFalse(self.marker.exists())
        self.run_extra("completed", "2999-01-01")
        self.install()
        self.assertEqual(setup.config(self.receipt)["retired"], {"extra": 1})

    def test_version_bump_required_for_changed_helper(self):
        (self.base / "lib/demo.ts").write_text("export const name='demo'")
        self.release(1)
        with self.assertRaisesRegex(ValueError,"version above"):
            self.install()
        self.assertEqual(self.initial, self.receipt.read_bytes())
        self.assertFalse(self.marker.exists())

    def test_orphan_journal_is_refused(self):
        self.release(2)
        self.open(7)
        with self.assertRaisesRegex(ValueError, "unknown required"):
            self.install()
        self.assertEqual(self.initial, self.receipt.read_bytes())
        self.assertFalse(self.marker.exists())

    def test_update_from_a_release_with_the_second_server_keeps_every_open_run(self):
        """As installed today: definitions at the root and in a release folder, both with the code that this release drops."""
        def guarded(version):
            entry = self.base / "sample.ts"
            self.release(version)
            entry.write_text('import "./lib/model-budget-v1.ts";\n' + entry.read_text())
            (self.base / "audit/WORKFLOWS.md").write_bytes(subprocess.check_output(
                ["node", "--no-warnings", "audit/inventory.mjs"], cwd=self.base))
            save(self.base / online.AUDIT, online.audit_hashes(hashes(self.base)))
        new = {path: (self.base / path).read_bytes() for path in setup.source_files(self.base)}
        self.earlier(self.base)
        guarded(1)
        shutil.rmtree(self.live)
        shutil.copytree(self.base, self.live)
        save(self.receipt, {"files": hashes(self.live), "previous":"fixture"})
        self.last = (self.live / "sample.ts").read_bytes()
        self.open(1, "waiting")
        for version, status in ((2, "paused"), (3, "running")):
            guarded(version)
            self.install()
            self.open(version, status)
        self.db.execute("INSERT INTO cluster_messages VALUES ('Workflow/demo@2', NULL, 2), ('Workflow/-/DurableClock', 0, 1)")
        self.db.commit()
        dump, before, earlier = list(self.db.iterdump()), setup.config(self.receipt), hashes(self.live)
        kept = [self.budget, self.peer, self.data / "settings.json", self.safe / "cutover.json", self.safe / "retirement-verified.json"]
        for path in kept[-2:]:
            save(path, {"kept": path.name})
        starting = [p.read_bytes() for p in kept]

        for path in setup.source_files(self.base):
            (self.base / path).unlink()
        for path, data in new.items():
            (self.base / path).write_bytes(data)
        self.release(4)
        self.assertFalse(any((self.base / path).exists() for path in self.GONE))
        self.install()
        self.assert_verified(1, 2, 3, 4)
        after, now = setup.config(self.receipt), hashes(self.live)
        # Each open run still has its own definition, from the same files: at the root as well as in the release folders.
        self.assertEqual(sorted(after["retained"], key=lambda r: r["source"]),
                         sorted([*before["retained"], *before["current"].values()], key=lambda r: r["source"]))
        replaced = {path for path, was in earlier.items() if now.get(path) != was}
        self.assertEqual(replaced, {online.CONTROL, online.ENTRY, online.AUDIT, online.STATE, "audit/WORKFLOWS.md"})
        for path in online.TOOL:
            self.assertEqual((self.live / path).read_bytes(), new[path])
        self.assertEqual((dump, starting), (list(self.db.iterdump()), [p.read_bytes() for p in kept]))
        # The paused run keeps its handler for as long as it is open, however often old versions are removed.
        self.db.execute("UPDATE cluster_messages SET processed=1")
        for n in (1, 3):
            self.close(n)
        online.cleanup(self.home)
        self.assert_verified(2, 4)
        # The root's control tool goes on working next to what is left of the earlier libraries.
        online.check_control(self.live)

    def test_a_quota_reader_of_an_earlier_release_stays_at_the_root(self):
        """The control tool of earlier releases had it. Nothing at the root is removed while versions may load from there."""
        old = self.live / "support/worker/quota.ts"
        old.write_text('import { readLocalReadings, RESERVE_PERCENT, type Reading } from "./quota-events.ts";\n'
                       'export const reader = [typeof readLocalReadings, RESERVE_PERCENT];\n')
        (self.live / "support/worker/switch.ts").unlink()
        (self.live / online.CONTROL).write_bytes(b'import { reader } from "./quota.ts"\n')
        save(self.live / online.AUDIT, online.audit_hashes(hashes(self.live)))
        save(self.receipt, {"files": hashes(self.live), "previous":"fixture"})
        was = old.read_bytes()
        self.open(1)
        for version in (2, 3):
            self.release(version)
            self.install()
            self.assert_verified(*range(1, version + 1))
            self.assertEqual(old.read_bytes(), was)
        online.cleanup(self.home)
        self.assert_verified(1, 3)
        for path in online.TOOL:
            self.assertEqual((self.live / path).read_bytes(), (self.base / path).read_bytes())
        self.assertEqual(setup.config(self.live / online.AUDIT)["support/worker/quota.ts"], hashlib.sha256(was).hexdigest())
        # It still finds what it imports from the reader that is kept current.
        self.assertEqual(subprocess.check_output(["node", "--no-warnings", "--input-type=module", "-e",
            'console.log((await import("./support/worker/quota.ts")).reader.join())'], cwd=self.live, text=True), "function,5\n")

    def test_control_must_load_with_the_libraries_that_stay_at_the_root(self):
        control, library = self.base / online.CONTROL, self.base / "lib/worker-v1.ts"
        source, shared = control.read_text(), library.read_text()
        for change, lib in (('import "../../lib/fresh.ts";\n', "lib/fresh.ts"),
                            ('import { fresh } from "../../lib/worker-v1.ts";\n', "lib/worker-v1.ts")):
            with self.subTest(change=change):
                control.write_text(source + change)
                (self.base / lib).write_text((shared if lib == "lib/worker-v1.ts" else "") + "export const fresh = 1;\n")
                self.release(2)
                online.check_control(self.base)  # complete in itself
                before = hashes(self.live)
                with self.assertRaisesRegex(ValueError, "does not load with the installed libraries"):
                    self.install()
                self.assertEqual((before, self.initial), (hashes(self.live), self.receipt.read_bytes()))
                self.assertFalse(self.marker.exists())

    def test_a_missing_or_wrong_list_accepts_no_version(self):
        file = self.home / "hosts.json"
        good = {"version": "0.1.18", "commit": "a" * 40}
        save(file, [good, {"version": "0.1.19", "commit": None}])
        self.assertEqual([h["version"] for h in online.accepted_hosts(file)], ["0.1.18", "0.1.19"])
        for text in ("", "{", "null", "[]", "{}", '"0.1.18"', '["0.1.18"]', *(json.dumps(rows) for rows in (
                good, [good, good], [{"version": "0.1.18"}], [{**good, "version": "*"}], [{**good, "version": "0.1"}],
                [{**good, "version": None}], [{**good, "commit": "54edf6af"}], [{**good, "commit": ""}], [{**good, "any": True}]))):
            with self.subTest(text), self.assertRaisesRegex(ValueError, "accepted T3 versions"):
                file.write_text(text)
                online.accepted_hosts(file)
        file.unlink()
        with self.assertRaisesRegex(ValueError, "accepted T3 versions"):
            online.accepted_hosts(file)
        # The installer itself stops before it looks at the installation.
        package = self.home / "package"
        package.mkdir()
        for name in ("setup.py", "online.py", "versions.py"):
            shutil.copyfile(setup.HERE / name, package / name)
        result = subprocess.run([sys.executable, "-B", "-c", "import setup; setup.install(None, {}, {})"], cwd=package,
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn("Cannot read the accepted T3 versions", result.stderr)

    def test_accepting_a_version_changes_the_list_and_no_workflow(self):
        listed = self.safe / online.ACCEPTED
        self.release(2)
        with patch.object(online, "commit", side_effect=InterruptedError), self.assertRaises(InterruptedError):
            self.install()
        self.assertFalse(listed.exists())
        self.install()
        self.assertEqual(setup.config(listed), online.HOSTS)
        self.assertEqual(listed.stat().st_mode & 0o777, 0o600)
        before, receipt = hashes(self.live), self.receipt.read_bytes()
        self.serve("0.1.99")
        with self.assertRaisesRegex(ValueError, "tested local T3"):
            self.install()
        self.assertEqual(setup.config(listed), online.HOSTS)
        more = [*online.HOSTS, {"version": "0.1.99", "commit": None}]
        with patch.object(online, "HOSTS", more):
            self.install()
        self.assertEqual(setup.config(listed), more)
        self.assertEqual((before, receipt), (hashes(self.live), self.receipt.read_bytes()))
        self.assert_verified(1,2)

    def test_only_tested_local_hosts(self):
        self.assertEqual([h["version"] for h in online.HOSTS], ["0.1.16", "0.1.17", "0.1.18"])
        for version in ("0.1.16", "0.1.17", "0.1.18"):
            for host in ("127.0.0.1", "0.0.0.0"):
                self.server = {**self.server, "serverVersion": version, "host": host}
                save(self.data / "server-runtime.json", self.server)
                self.assertEqual(online.identity(self.home), self.server)
        self.server = {**self.server, "host": "127.0.0.1"}
        save(self.data / "server-runtime.json", self.server)
        good = self.server
        for change in (*({"serverVersion": v} for v in
                         ("0.1.15", "0.1.19", "0.1.170", "0.1.180", "0.1.17-beta.1", "0.1", "*", "", None, ["0.1.17"])),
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
        old, new = self.earlier_root()
        self.serve("0.1.17")
        self.open(1)
        watched = [self.data / "settings.json", self.data / "server-runtime.json", self.budget, self.peer]
        starting = [p.read_bytes() for p in watched]
        self.release(2)
        self.install()
        self.assert_verified(1,2)
        self.assertEqual((self.live / online.CONTROL).read_bytes(), new)
        receipt = setup.config(self.receipt)
        self.assertEqual(receipt["files"][online.CONTROL], hashlib.sha256(new).hexdigest())
        self.assertEqual((self.safe / receipt["previous"] / "runtime" / online.CONTROL).read_bytes(), old)
        self.assertEqual(starting, [p.read_bytes() for p in watched])

    def interrupted_control(self, stop):
        """Stop the real publication at one rename, then return the known contents."""
        contents = self.earlier_root()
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
        self.earlier_root()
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
        self.earlier_root()
        before = hashes(self.live)
        self.serve("0.1.19")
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

    def test_optional_overlay_data_is_part_of_identity_when_present(self):
        parent, data = self.base / "sample.ts", self.base / "rules.json"
        parent.write_text('const rules = new URL("./rules.json", import.meta.url);\n' + parent.read_text())
        def digest(text):
            if text is not None:
                data.write_text(text)
            return online.describe(self.base, hashes(self.base))["sample.ts"]["digest"]
        self.assertEqual(len({digest(None), digest("{}"), digest('{"a":1}')}), 3)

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
