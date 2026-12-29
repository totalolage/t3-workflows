"""Installation tests only touch new synthetic directories."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import setup as pkg


def save(file, value):
    file.write_text(json.dumps(value))


def git(path, *args):
    return subprocess.check_output(["git", "-c", "user.name=Fixture", "-c", "user.email=user@example.invalid",
                                    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", *args],
                                   cwd=path, stderr=subprocess.PIPE).decode().strip()


def commit(path):
    git(path, "add", ".")
    # The fixture needs only an exact tree and HEAD. Commit hooks and local
    # attribution tools can otherwise recreate a deleted test directory.
    revision = git(path, "commit-tree", git(path, "write-tree"), "-m", "fixture")
    git(path, "update-ref", "HEAD", revision)
    return revision


class Install(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.temp = Path(tmp.name).resolve()
        self.root = self.temp / "server"
        self.data = self.root / "userdata"
        self.data.mkdir(parents=True)
        self.safety = self.root / "workflow-safety"
        self.safety.mkdir(mode=0o700)
        save(self.data / "server-runtime.json", {"host":"127.0.0.1", "pid":os.getpid(), "serverVersion":"0.1.16"})
        save(self.data / "settings.json", {"autoResumeLimitedThreads":True})
        (self.data / "environment-id").write_text("local")
        self.db = sqlite3.connect(self.data / "statev2.sqlite")
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE workflow_runs(run_id, ended_at)")
        self.db.execute("CREATE TABLE workflow_waits(run_id)")
        self.db.execute("CREATE TABLE workflow_pool_places(run_id)")
        self.db.execute("CREATE TABLE cluster_messages(entity_type, processed)")
        self.dot = self.temp / "dot"
        self.package = self.dot / "t3-workflows"
        self.live = self.root / "workflows"
        self.runtime = self.package / "runtime"
        (self.runtime / "audit").mkdir(parents=True)
        for file in ("check.mjs", "inventory.mjs", "WORKFLOWS.md", "runtime.json"):
            (self.runtime / "audit" / file).write_text("")
        (self.runtime / "sample.ts").write_text("original")
        self.seal()

    def seal(self):
        save(self.package / "sources.json", pkg.manifest(pkg.source_files(self.runtime)))

    def install(self, adopt=None):
        pkg.install(self.root, *pkg.select(self.package), adopt)

    def test_setup_idempotent_backup_and_preservation(self):
        self.install()
        first = pkg.config(self.safety / "installed.json")
        self.install()
        self.assertEqual(first, pkg.config(self.safety / "installed.json"))
        (self.runtime / "sample.ts").write_text("second")
        self.seal()
        self.install()
        previous = pkg.config(self.safety / "installed.json")["previous"]
        self.assertEqual((self.safety / previous / "runtime/sample.ts").read_text(), "original")
        self.assertEqual((self.live / "sample.ts").read_text(), "second")
        self.assertEqual(pkg.config(self.data / "settings.json"), {"autoResumeLimitedThreads":True})
        (self.live / "another.ts").write_text("local")
        with self.assertRaisesRegex(ValueError, "Current installation"):
            self.install()

    def test_cold_installation_on_each_accepted_version_only(self):
        file = self.data / "server-runtime.json"
        server = pkg.config(file)
        for version in ("0.1.15", "0.1.99", "0.1.180", "0.1.18-beta.1", "", None, ["0.1.18"]):
            save(file, {**server, "serverVersion": version})
            with self.subTest(version=version), self.assertRaisesRegex(ValueError, "tested local T3"):
                self.install()
        self.assertFalse(self.live.exists())
        for row in pkg.config(pkg.HERE / "hosts.json"):
            save(file, {**server, "serverVersion": row["version"]})
            with self.subTest(version=row["version"]):
                self.install()
                self.assertEqual((self.live / "sample.ts").read_text(), "original")
            shutil.rmtree(self.live)
            (self.safety / "installed.json").unlink()

    def test_rollback_after_live_verification_fails(self):
        self.install()
        before = pkg.config(self.safety / "installed.json")
        (self.runtime / "sample.ts").write_text("next")
        self.seal()
        real = pkg.verify

        def fail(tree, expected):
            if tree == self.live:
                raise RuntimeError("interrupted")
            return real(tree, expected)

        with patch.object(pkg, "verify", fail), self.assertRaisesRegex(RuntimeError, "interrupted"):
            self.install()
        self.assertEqual(before, pkg.config(self.safety / "installed.json"))
        self.assertEqual(pkg.manifest(pkg.source_files(self.live)), before["files"])

    def test_adopt_exact_git_tree_once(self):
        self.live.mkdir()
        git(self.live, "init")
        old = self.live / "prior.ts"
        old.write_text("reviewed")
        sha = commit(self.live)
        with self.assertRaisesRegex(ValueError, "exact reviewed"):
            self.install()
        old.write_text("changed")
        with self.assertRaisesRegex(ValueError, "differs"):
            self.install(sha)
        old.write_text("reviewed")
        self.install(sha)
        self.assertEqual(sha, git(self.live, "rev-parse", "HEAD"))
        with self.assertRaisesRegex(ValueError, "Already managed"):
            self.install(sha)

    def test_malformed_settings_and_unsafe_cold_installs_fail(self):
        for value in ("false", 0):
            save(self.data / "settings.json", {"workflowsEnabled":value})
            with self.assertRaisesRegex(ValueError, "Invalid Workflows setting"):
                self.install()
        save(self.data / "settings.json", {})
        for ledger in ({"armed":True}, {"armed":False,"active":{"step":"one"}}, {"armed":False,"active":None,"blocked":"limit"}):
            save(self.safety / "budget.json", ledger)
            with self.assertRaisesRegex(ValueError, "Hold back new agents"):
                self.install()
        (self.safety / "budget.json").unlink()
        self.db.execute("INSERT INTO workflow_runs VALUES(?,NULL)", ("a"*32,))
        self.db.commit()
        save(self.safety / "cutover.json", {"ids":["a"*32]})
        (self.safety / "cutover.json").chmod(0o600)
        with self.assertRaisesRegex(ValueError, "open runs"):
            self.install()
        digest = hashlib.sha256(json.dumps(["local",["a"*32]],separators=(",",":")).encode()).hexdigest()
        save(self.safety / "cutover.json", {"ids":["a"*32],"digest":digest,"environment":"local"})
        with self.assertRaisesRegex(ValueError, "open runs"):
            self.install()
        self.assertFalse(self.live.exists())

    def test_ledger_format_and_closed_switch(self):
        file = self.safety / "budget.json"
        state = {"version":2, "armed":False, "active":[], "blocked":[], "calls":[], "failedAt":{}}
        for change in ({"version":3}, {"armed":True}, {"active":None}, {"blocked":None},
                       {"version":1}):
            save(file, {**state, **change})
            with self.assertRaisesRegex(ValueError, "Hold back new agents"):
                self.install()
            self.assertFalse((self.safety / "install.lock").exists())
            self.assertFalse((self.safety / "installed.json").exists())
        # What the second server left there does not matter once no run is open.
        state = {**state, "active":[{"token":"pending"}], "blocked":[{"token":"limit"}]}
        save(file, state)
        self.install()
        self.assertEqual(pkg.config(file), state)

    def test_empty_profile_without_lazy_scheduler_tables(self):
        self.db.execute("DROP TABLE cluster_messages")
        self.db.commit()
        self.install()
        self.install()
        self.assertEqual((self.live / "sample.ts").read_text(), "original")
        self.assertFalse(pkg.config(self.data / "settings.json").get("workflowsEnabled", False))

    def test_missing_scheduler_after_workflow_history_blocks_install(self):
        self.db.execute("DROP TABLE cluster_messages")
        self.db.execute("INSERT INTO workflow_runs VALUES (?, 1)", ("a"*32,))
        self.db.commit()
        with self.assertRaisesRegex(ValueError, "scheduler history"):
            self.install()
        self.assertFalse(self.live.exists())
        self.assertFalse((self.safety / "installed.json").exists())

    def test_only_drained_workflows_can_be_replaced(self):
        for table, label in (("workflow_waits", "waits"), ("workflow_pool_places", "pool places")):
            self.db.execute(f"INSERT INTO {table} VALUES('prior')")
            self.db.commit()
            with self.assertRaisesRegex(ValueError, label):
                self.install()
            self.db.execute(f"DELETE FROM {table}")
        self.db.execute("INSERT INTO cluster_messages VALUES ('Workflow/-/DurableClock',0),('Workflow/old@1',0),('Other',0)")
        self.db.commit()
        for kind in ("Workflow/-/DurableClock", "Workflow/old@1"):
            with self.assertRaisesRegex(ValueError, "pending workflow messages"):
                self.install()
            self.db.execute("UPDATE cluster_messages SET processed=1 WHERE entity_type=?", (kind,))
            self.db.commit()
        self.install()

    def test_install_excludes_budget_changes(self):
        lock = self.safety / "lock"
        lock.mkdir()
        with self.assertRaisesRegex(ValueError, "Budget change"):
            self.install()
        self.assertFalse(self.live.exists())
        lock.rmdir()
        # A runtime file that the second server of earlier releases left behind does not matter.
        runtime = self.root / "workflow-worker/userdata/server-runtime.json"
        runtime.parent.mkdir(parents=True)
        save(runtime, {"pid": os.getpid()})
        self.install()

    def test_first_installation_starts_the_list_of_retired_runs(self):
        file = self.safety / "cutover.json"
        (self.data / "environment-id").write_text("loc\u00e4l\n")
        for name in ("legacy.json", "retirement-verified.json"):
            save(self.safety / name, {})
            with self.assertRaisesRegex(ValueError, "Restore the original"):
                self.install()
            (self.safety / name).unlink()
        self.assertFalse(self.live.exists() and any(self.live.iterdir()))
        self.install()
        read = subprocess.run(["node", "--no-warnings", "--input-type=module", "-e",
                               "const r = (await import(process.argv[1])).registry(process.argv[2]); console.log(r.size, r.held)",
                               str(pkg.HERE / "runtime/lib/retirement-registry.ts"), str(self.root)], capture_output=True, text=True)
        self.assertEqual((read.stdout, read.stderr), ("0 false\n", ""))
        self.assertEqual([p.name for p in self.safety.iterdir() if p.name.startswith("tmp")], [])
        first = file.read_bytes()
        (self.runtime / "sample.ts").write_text("second")
        self.seal()
        self.install()
        self.assertEqual(file.read_bytes(), first)
        file.unlink()  # A home with a receipt had one. A new, empty one would forget what was retired.
        (self.runtime / "sample.ts").write_text("third")
        self.seal()
        self.install()
        self.assertFalse(file.exists())

    def test_install_checks_live_os_lock_but_ignores_file_left_after_exit(self):
        db = sqlite3.connect(self.safety / "budget-mutex.sqlite")
        try:
            db.execute("BEGIN IMMEDIATE")
            with self.assertRaisesRegex(ValueError, "Budget change"):
                self.install()
            self.assertFalse(self.live.exists())
        finally:
            db.close()
        self.install()

    def test_output_must_be_separate_from_package_and_live_tree(self):
        with patch.object(pkg, "HERE", self.package), patch.dict(os.environ, {"T3CODE_HOME": str(self.root)}):
            for target in (self.live, self.live / "child", self.package, self.package / "child"):
                with self.subTest(target=target), patch("sys.argv", ["setup.py", "--out", str(target)]):
                    previous = os.umask(0o077)
                    try:
                        with self.assertRaisesRegex(ValueError, "Use --install"):
                            pkg.main()
                    finally:
                        os.umask(previous)
            self.assertFalse(self.live.exists())
            self.assertFalse((self.package / "child").exists())

    def leave_test_output(self):
        """What test.sh leaves at the package root, links included."""
        for name in pkg.TEST_OUTPUT:
            (self.package / name).mkdir()
        (self.package / "node_modules/turbo").symlink_to(self.temp)

    def test_test_output_is_refused_inside_the_library(self):
        (self.runtime / "node_modules").mkdir()
        (self.runtime / "node_modules/extra.ts").write_text("")
        with self.assertRaisesRegex(ValueError, "Library"):
            pkg.select(self.package)

    def test_standalone_overlay_requires_its_own_exact_root_commit(self):
        git(self.package, "init")
        sha = commit(self.package)
        overlay = self.temp / "overlay"
        extra = overlay / "runtime"
        (extra / "audit").mkdir(parents=True)
        for path in pkg.GENERATED:
            (extra / path).write_text("")
        (extra / "extra.ts").write_text("private")
        files = pkg.source_files(self.runtime) | pkg.source_files(extra)
        metadata = {"format": 1, "assembled": pkg.manifest(files), "dotfiles": sha}
        save(overlay / "overlay.json", metadata)
        with self.assertRaisesRegex(ValueError, "full Git commit"):
            pkg.select(self.package, overlay)
        save(overlay / "overlay.json", {**metadata, "standalone": sha})
        self.assertEqual(pkg.select(self.package, overlay)[0], files)
        self.leave_test_output()
        self.assertEqual(pkg.select(self.package, overlay)[0], files)
        (self.package / "unexpected.txt").write_text("unreviewed")
        with self.assertRaisesRegex(ValueError, "Pinned package"):
            pkg.select(self.package, overlay)
        commit(self.package)
        with self.assertRaisesRegex(ValueError, "Pinned package"):
            pkg.select(self.package, overlay)

    def test_overlay_pin_and_shadowing(self):
        git(self.dot,"init")
        sha = commit(self.dot)
        overlay = self.temp / "overlay"
        extra = overlay / "runtime"
        (extra / "audit").mkdir(parents=True)
        (extra / "extra.ts").write_text("private")
        for path in pkg.GENERATED:
            (extra / path).write_text("")
        (self.dot / "other").write_text("unrelated")
        commit(self.dot)
        files = pkg.source_files(self.runtime) | pkg.source_files(extra)
        save(overlay / "overlay.json", {"format":1,"assembled":pkg.manifest(files),"dotfiles":sha})
        self.leave_test_output()
        self.assertEqual(pkg.select(self.package, overlay)[0], files)
        generated = extra / "audit/runtime.json"
        generated.unlink()
        with self.assertRaisesRegex(ValueError, "Missing integrated audit"):
            pkg.select(self.package, overlay)
        generated.write_text("")
        (extra / "SAMPLE.ts").write_text("override")
        with self.assertRaisesRegex(ValueError, "Case collision"):
            pkg.select(self.package, overlay)
        (extra / "SAMPLE.ts").unlink()
        (extra / "sample.ts").write_text("override")
        with self.assertRaisesRegex(ValueError,"shadows"):
            pkg.select(self.package, overlay)
        (extra / "sample.ts").unlink()
        (self.package / "setup.py").write_text("unreviewed")
        with self.assertRaisesRegex(ValueError,"Pinned package"):
            pkg.select(self.package, overlay)

    def test_tampering_and_links(self):
        path = self.runtime / "sample.ts"
        path.write_text("changed")
        with self.assertRaisesRegex(ValueError,"Library"):
            self.install()
        path.unlink()
        path.symlink_to(self.data / "settings.json")
        with self.assertRaisesRegex(ValueError,"link"):
            self.install()


if __name__ == "__main__":
    unittest.main()
