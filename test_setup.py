"""Installation tests only touch new synthetic directories."""
import contextlib
import io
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

    def update(self, *texts):
        for text in texts:
            (self.runtime / "sample.ts").write_text(text)
            self.seal()
            self.install()

    def kept(self):
        """What the backups hold, newest first."""
        return [(folder / "runtime/sample.ts").read_text() for folder, _, _ in pkg.backups(self.safety)
                if (folder / "runtime/sample.ts").exists()]

    def folders(self, kind="previous"):
        return {f.name for f in self.safety.glob(kind + "-*")}

    def test_only_the_newest_three_backups_stay(self):
        self.update("1", "2", "3", "4")
        self.assertEqual(self.kept(), ["3", "2", "1"])
        first, = self.folders() - {folder.name for folder, _, _ in pkg.backups(self.safety)}
        self.assertFalse((self.safety / first / ".previous-receipt").exists())
        self.update("5", "6")
        self.assertEqual(self.kept(), ["5", "4", "3"])
        self.assertEqual(len(self.folders()), 4)
        self.assertEqual(self.folders("removing"), set())
        before = self.folders()
        self.install()
        self.assertEqual(self.folders(), before)

    def test_a_backup_with_other_contents_stays(self):
        self.update("1", "2")
        for name, text, stays in (("notes.md", "mine", True), ("runtime/notes.md", "mine", True), ("runtime/sample.ts", "changed", True),
                                  ("plan/sample.ts", "other", True), ("tmpabcd1234/sample.ts", "unknown", True),
                                  ("mine/sample.ts", "original", True), ("tmpabcd1234/my-copy.txt", None, True),
                                  ("tmpabcd1234/mine/", None, True), ("runtime/mine/", None, True), ("mine/", None, True),
                                  ("tmpabcd1234/sample.ts", None, True), ("tmpabcd1234/", None, True), ("plan/", None, True), (None, None, False)):
            newest = next(pkg.backups(self.safety))[0]
            file = newest / (name or "")
            if name and name.endswith("/"):
                file.mkdir(parents=True)
            elif name:
                file.parent.mkdir(exist_ok=True)
                file.write_text((newest / "runtime/sample.ts").read_text() if text is None else text)
            with self.subTest(name=name, text=text), contextlib.redirect_stdout(io.StringIO()) as out:
                self.update(*(f"{name} {text} {n}" for n in range(4)))
                self.assertEqual(newest.exists(), stays)
                self.assertEqual(f"Kept {newest}" in out.getvalue(), stays)

    def test_folders_that_no_receipt_names_stay(self):
        self.update("1", "2")
        copy = self.safety / ("previous-" + "a" * 32)
        shutil.copytree(next(pkg.backups(self.safety))[0], copy)
        mine = "previous-old", "removing-old", "removing-" + "b" * 32, "other"
        for name in mine:
            (self.safety / name).mkdir(mode=0o700)
            (self.safety / name / "notes").write_text("mine")
        self.update("3", "4", "5", "6")
        self.assertTrue(copy.exists())
        self.assertEqual({(self.safety / name / "notes").read_text() for name in mine}, {"mine"})

    def test_a_folder_that_takes_the_place_of_a_checked_backup_stays(self):
        self.update("1", "2", "3", "4")
        with patch.object(pkg, "trim"):
            self.update("5")
        oldest = list(pkg.backups(self.safety))[-1][0]
        real = pkg.check_backup
        for name in "notes", ".previous-receipt":
            def swap(folder, *receipts):
                files = real(folder, *receipts)
                folder.rename(self.temp / "moved")
                folder.mkdir(mode=0o700)
                shutil.copyfile(self.temp / "moved/.previous-receipt", folder / name)
                return files

            with self.subTest(name=name), patch.object(pkg, "check_backup", swap):
                pkg.trim(self.safety)
                self.assertEqual([f.name for f in oldest.iterdir()], [name])
                self.assertFalse((self.safety / "removing.json").exists())
            shutil.rmtree(oldest)
            (self.temp / "moved").rename(oldest)
        pkg.trim(self.safety)
        self.assertFalse(oldest.exists())

    def test_an_interrupted_removal_goes_on_with_the_next_installation(self):
        self.update("1", "2", "3", "4")
        real = shutil.rmtree

        def stop(folder, *args, **kwargs):
            if Path(folder).name.startswith("removing-"):
                next(Path(folder).rglob("sample.ts")).unlink()
                raise KeyboardInterrupt
            return real(folder, *args, **kwargs)

        with patch.object(shutil, "rmtree", stop), self.assertRaises(KeyboardInterrupt):
            self.update("5")
        self.assertEqual((self.live / "sample.ts").read_text(), "5")
        self.assertEqual(self.kept(), ["4", "3", "2"])
        gone, = self.folders("removing")
        record = (self.safety / "removing.json").read_bytes()
        for name in "runtime/notes", "mine/":
            other = self.safety / gone / name
            other.mkdir() if name.endswith("/") else other.write_text("mine")
            pkg.trim(self.safety)
            self.assertTrue(other.exists())
            self.assertFalse((self.safety / "removing.json").exists())
            other.rmdir() if name.endswith("/") else other.unlink()
            (self.safety / "removing.json").write_bytes(record)
        self.update("6")
        self.assertEqual(self.kept(), ["5", "4", "3"])
        self.assertEqual(self.folders("removing"), set())

    def test_a_folder_that_takes_the_place_of_a_half_removed_backup_stays(self):
        self.update("1", "2", "3", "4")
        with patch.object(pkg, "trim"):
            self.update("5")
        with patch.object(shutil, "rmtree", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            pkg.trim(self.safety)
        gone, = self.folders("removing")
        (self.safety / gone).rename(self.temp / "moved")
        (self.safety / gone).mkdir(mode=0o700)
        shutil.copyfile(self.temp / "moved/.previous-receipt", self.safety / gone / ".previous-receipt")
        self.update("6")
        self.assertEqual([f.name for f in (self.safety / gone).iterdir()], [".previous-receipt"])
        self.assertFalse((self.safety / "removing.json").exists())

    def test_a_removal_that_stopped_before_it_began_starts_again(self):
        self.update("1", "2", "3", "4")
        real = Path.rename

        def stop(folder, target):
            if Path(target).name.startswith("removing-"):
                raise KeyboardInterrupt
            return real(folder, target)

        with patch.object(Path, "rename", stop), self.assertRaises(KeyboardInterrupt):
            self.update("5")
        self.assertEqual(self.kept(), ["4", "3", "2", "1"])
        self.assertTrue((self.safety / "removing.json").exists())
        self.update("6")
        self.assertEqual(self.kept(), ["5", "4", "3"])
        self.assertFalse((self.safety / "removing.json").exists())

    def test_a_removal_that_fails_is_only_a_warning(self):
        self.update("1", "2", "3", "4")
        with patch.object(pkg, "trim", side_effect=PermissionError("not allowed")), \
                contextlib.redirect_stderr(io.StringIO()) as err:
            self.update("5")
        self.assertIn("not allowed", err.getvalue())
        self.assertEqual((self.live / "sample.ts").read_text(), "5")
        self.assertEqual(self.kept(), ["4", "3", "2", "1"])
        self.update("6")
        self.assertEqual(self.kept(), ["5", "4", "3"])

    def test_nothing_is_removed_while_an_installation_is_unfinished(self):
        self.update("1", "2", "3", "4")
        with patch.object(pkg, "trim"):
            self.update("5")
        for name in ("online-pending.json", "install.lock"):
            (self.safety / name).write_text("{}")
            with self.subTest(name=name):
                pkg.trim(self.safety)
                self.assertEqual(self.kept(), ["4", "3", "2", "1"])
            (self.safety / name).unlink()
        pkg.trim(self.safety)
        self.assertEqual(self.kept(), ["4", "3", "2"])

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
        self.db.execute("INSERT INTO workflow_runs VALUES(?,NULL)", ("a"*32,))
        self.db.commit()
        with self.assertRaisesRegex(ValueError, "open runs"):
            self.install()
        self.assertFalse(self.live.exists())

    def test_only_a_closed_switch_admits_a_cold_install(self):
        file = self.safety / "budget.json"
        state = {"version":2, "armed":False, "active":[], "blocked":[], "calls":[], "failedAt":{}}
        for text, refusal in ((json.dumps({**state, "version":3}), "Hold back new agents"),
                              (json.dumps({**state, "armed":True}), "Hold back new agents"),
                              (json.dumps({**state, "armed":"false"}), "Hold back new agents"),
                              *((json.dumps({**state, key:wrong}), "Hold back new agents")
                                for key in ("active", "blocked", "calls", "failedAt") for wrong in (None, "")),
                              ('{"armed": false}', "Hold back new agents"), ("[]", "Hold back new agents"),
                              ("{", "switch for agents cannot be read"), ("", "switch for agents cannot be read")):
            file.write_text(text)
            with self.assertRaisesRegex(ValueError, refusal):
                self.install()
            self.assertEqual(file.read_text(), text)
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

    def test_state_of_earlier_releases_is_neither_made_nor_needed_nor_removed(self):
        self.install()
        self.assertFalse((self.safety / "cutover.json").exists(), "a new home has no earlier release that reads it")
        # Installed earlier releases go on reading theirs.
        for name in ("cutover.json", "retirement-verified.json"):
            (self.safety / name).write_text("kept")
        (self.runtime / "sample.ts").write_text("second")
        self.seal()
        self.install()
        self.assertEqual((self.live / "sample.ts").read_text(), "second")
        for name in ("cutover.json", "retirement-verified.json"):
            self.assertEqual((self.safety / name).read_text(), "kept")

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
        suite = self.package / "suites/example"
        (suite / ".turbo").mkdir(parents=True)
        (suite / ".turbo/turbo-test.log").write_text("passed")
        (suite / "node_modules").mkdir()
        (suite / "node_modules/tool").symlink_to(self.temp)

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
        changed = self.package / "suites/example/package.json"
        changed.write_text("unreviewed")
        with self.assertRaisesRegex(ValueError, "Pinned package"):
            pkg.select(self.package, overlay)
        changed.unlink()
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
