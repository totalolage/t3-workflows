"""Linux host tests: runtime-only installation, a primary on every interface
with a loopback origin, and the stock runtime snapshot. Only synthetic
directories are touched."""
import importlib.util
import json
import os
import re
from pathlib import Path
import shutil
import sqlite3
import stat
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import setup as pkg

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("stock", HERE / "runtime/support/worker/stock.py")
stock = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stock)


def save(file, value):
    file.write_text(json.dumps(value))


class Home(unittest.TestCase):
    """A primary T3 home whose workflow directory holds repo-owned workflows."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.temp = Path(tmp.name).resolve()
        self.root = self.temp / "server"
        self.data = self.root / "userdata"
        self.data.mkdir(parents=True)
        self.safety = self.root / "workflow-safety"
        self.safety.mkdir(mode=0o700)
        self.host({"host": "0.0.0.0", "port": 3773, "origin": "http://127.0.0.1:3773"})
        save(self.data / "settings.json", {"workflowsEnabled": False, "autoResumeLimitedThreads": True})
        (self.data / "environment-id").write_text("local")
        self.db = sqlite3.connect(self.data / "statev2.sqlite")
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE workflow_runs(run_id, ended_at)")
        self.db.execute("CREATE TABLE workflow_waits(run_id)")
        self.db.execute("CREATE TABLE workflow_pool_places(run_id)")
        self.db.execute("CREATE TABLE cluster_messages(entity_type, processed)")
        # Repo-owned workflows are mid-run. They are not part of the package.
        self.db.execute("INSERT INTO workflow_runs VALUES(?, NULL)", ("b" * 32,))
        self.db.execute("INSERT INTO workflow_waits VALUES('repo')")
        self.db.execute("INSERT INTO cluster_messages VALUES('Workflow/sample-issue-pool@3', 0)")
        self.db.commit()
        self.package = self.temp / "dot" / "t3-workflows"
        self.runtime = self.package / "runtime"
        for path, text in {
            "lib/runtime-v1.ts": "export const runtime = 1;\n",
            "lib/nested/helper.ts": "export const helper = 1;\n",
            "support/worker/control.mjs": "export {};\n",
            "conversation-watch-support/sender.ts": "export {};\n",
            "support/dotfiles-repair.py": "print('package only')\n",
            "package-workflow.ts": "full package only\n",
            "audit/inventory.mjs": "",
            "audit/WORKFLOWS.md": "",
            "audit/runtime.json": "{}",
            "test/sample.test.mjs": "",
        }.items():
            (self.runtime / path).parent.mkdir(parents=True, exist_ok=True)
            (self.runtime / path).write_text(text)
        shutil.copyfile(HERE / "runtime/audit/check.mjs", self.runtime / "audit/check.mjs")
        self.seal()
        self.live = self.root / "workflows"
        self.live.mkdir(mode=0o700)
        self.owned = {
            "sample-alert-inbox.ts": "repo owned\n",
            "sample-alert-inbox-lib/inbox.ts": "repo owned\n",
            ".issue-pool-1234/state.json": "{}\n",
            "support/repo-helper.mjs": "repo owned\n",
        }
        for path, text in self.owned.items():
            (self.live / path).parent.mkdir(parents=True, exist_ok=True)
            (self.live / path).write_text(text)

    def host(self, extra):
        save(self.data / "server-runtime.json", {"pid": os.getpid(), "serverVersion": "0.1.16", **extra})

    def seal(self):
        save(self.package / "sources.json", pkg.manifest(pkg.source_files(self.runtime)))

    def install(self):
        files, _ = pkg.select(self.package)
        pkg.install_runtime(self.root, files)

    def receipt(self):
        return pkg.config(self.safety / "installed.json")

    def assert_owned_untouched(self):
        for path, text in self.owned.items():
            self.assertEqual((self.live / path).read_text(), text)

    def check(self):
        return subprocess.run(["node", "audit/check.mjs"], cwd=self.live, capture_output=True, text=True)


class PrimaryHost(Home):
    def test_loopback_origin_rule(self):
        for host in ({"host": "127.0.0.1"}, {"host": "0.0.0.0", "origin": "http://127.0.0.1:3773"},
                     {"host": "0.0.0.0", "origin": "http://127.0.0.1:3773", "port": 3773}):
            self.assertTrue(pkg.loopback_primary(host), host)
        for host in ({"host": "0.0.0.0"}, {"host": "0.0.0.0", "origin": "http://10.0.0.5:3773"},
                     {"host": "0.0.0.0", "origin": "http://localhost:3773"},
                     {"host": "0.0.0.0", "origin": "http://127.0.0.1:3773/"},
                     {"host": "0.0.0.0", "origin": "http://127.0.0.1:3773\n"},
                     {"host": "0.0.0.0", "origin": "http://127.0.0.1:3773", "port": 3774},
                     {"host": "0.0.0.0", "origin": 3773}, {"host": "::", "origin": "http://127.0.0.1:3773"},
                     {"host": "10.0.0.5", "origin": "http://127.0.0.1:3773"}):
            self.assertFalse(pkg.loopback_primary(host), host)

    def test_setup_accepts_service_primary_only_with_loopback_origin(self):
        pkg.stopped(self.root)
        for origin in ("http://192.168.1.2:3773", None):
            self.host({"host": "0.0.0.0", "port": 3773, **({"origin": origin} if origin else {})})
            with self.assertRaisesRegex(ValueError, "tested local T3"):
                pkg.stopped(self.root)
            with self.assertRaisesRegex(ValueError, "tested local T3"):
                self.install()
        self.assertFalse((self.safety / "installed.json").exists())


class RuntimeInstall(Home):
    def test_installs_only_runtime_beside_unrelated_open_runs(self):
        # The full package refuses this home, which has open unrelated runs.
        with self.assertRaisesRegex(ValueError, "open runs"):
            pkg.install(self.root, *pkg.select(self.package))
        self.install()
        receipt = self.receipt()
        self.assertEqual(receipt["mode"], "runtime")
        self.assertEqual(sorted(receipt["files"]), [
            "audit/check.mjs", "audit/runtime.json", "conversation-watch-support/sender.ts", "lib/nested/helper.ts", "lib/runtime-v1.ts",
            "support/worker/control.mjs"])
        self.assertTrue((self.safety / receipt["previous"]).is_dir())
        audit = json.loads((self.live / "audit/runtime.json").read_text())
        self.assertEqual(sorted(audit), ["conversation-watch-support/sender.ts", "lib/nested/helper.ts", "lib/runtime-v1.ts", "support/worker/control.mjs"])
        self.assertFalse((self.live / "package-workflow.ts").exists())
        self.assertFalse((self.live / "support/dotfiles-repair.py").exists())
        self.assertFalse((self.live / "audit/inventory.mjs").exists())
        self.assert_owned_untouched()
        self.assertEqual(self.check().returncode, 0)
        for path in receipt["files"]:
            self.assertFalse((self.live / path).stat().st_mode & 0o077, path)
        self.assertFalse((self.safety / "install.lock").exists())
        self.assertEqual(stat.S_IMODE((self.safety / "installed.json").stat().st_mode), 0o600)
        self.assertEqual(pkg.config(self.data / "settings.json"),
                         {"workflowsEnabled": False, "autoResumeLimitedThreads": True})

    def test_every_installed_module_finds_its_imports(self):
        files = pkg.source_files(HERE / "runtime")
        chosen, _ = pkg.runtime_selection(files)
        for path, file in chosen.items():
            for spec in re.findall(r"""(?:from|import\()\s*["'](\.[^"']+)["']""", file.read_text()):
                target = os.path.normpath(os.path.join(os.path.dirname(path), spec))
                self.assertIn(target, chosen, f"{path} imports {spec}")

    def test_update_adds_a_folder_an_earlier_release_did_not_have(self):
        with patch.object(pkg, "RUNTIME_SCOPES", ("lib", "support/worker")):
            files, _ = pkg.select(self.package)
            check = self.runtime / "audit/check.mjs"
            new = check.read_text()
            check.write_text(new.replace(", 'conversation-watch-support'", ""))
            self.seal()
            self.install()
        self.assertFalse((self.live / "conversation-watch-support").exists())
        check.write_text(new)
        self.seal()
        self.install()
        self.assertIn("conversation-watch-support/sender.ts", self.receipt()["files"])
        self.assertEqual(self.check().returncode, 0)
        self.assert_owned_untouched()

    def test_idempotent_upgrade_backs_up_only_runtime_subtrees(self):
        self.install()
        first = self.receipt()
        self.install()
        self.assertEqual(first, self.receipt())
        (self.runtime / "lib/runtime-v1.ts").write_text("export const runtime = 2;\n")
        (self.runtime / "lib/nested/helper.ts").unlink()
        self.seal()
        self.install()
        second = self.receipt()
        backup = self.safety / second["previous"]
        self.assertEqual((backup / "runtime/lib/runtime-v1.ts").read_text(), "export const runtime = 1;\n")
        self.assertTrue((backup / "runtime/lib/nested/helper.ts").exists())
        self.assertEqual(pkg.config(backup / ".previous-receipt"), first)
        self.assertEqual((self.live / "lib/runtime-v1.ts").read_text(), "export const runtime = 2;\n")
        self.assertFalse((self.live / "lib/nested").exists())
        self.assertNotIn("lib/nested/helper.ts", second["files"])
        self.assert_owned_untouched()
        self.assertEqual(self.check().returncode, 0)

    def test_first_setup_accepts_each_tested_primary(self):
        service = {"host": "0.0.0.0", "origin": "http://127.0.0.1:3773", "port": 3773}
        for version in ("0.1.16", "0.1.17", "0.1.18"):
            with self.subTest(version=version):
                for bad in ({"serverVersion": "0.1.19"}, {"serverVersion": version, "origin": "http://10.0.0.5:3773"}):
                    self.host({**service, **bad})
                    with self.assertRaisesRegex(ValueError, "tested local T3"):
                        self.install()
                self.assertFalse((self.safety / "installed.json").exists())
                self.host({**service, "serverVersion": version})
                pkg.stopped(self.root)
                self.install()
                self.assertEqual(self.receipt()["mode"], "runtime")
                self.assert_owned_untouched()
            for scope in pkg.RUNTIME_SCOPES:
                shutil.rmtree(self.live / scope)
            shutil.rmtree(self.live / "audit")
            (self.safety / "installed.json").unlink()

    def test_update_accepts_each_tested_primary(self):
        service = {"host": "0.0.0.0", "origin": "http://127.0.0.1:3773", "port": 3773}
        self.host(service)
        self.install()
        first = self.receipt()
        (self.runtime / "lib/runtime-v1.ts").write_text("export const runtime = 2;\n")
        self.seal()
        for bad in ({"serverVersion": "0.1.19"}, {"serverVersion": "0.1.17-beta.1"}, {"serverVersion": ["0.1.17"]},
                    {"serverVersion": "0.1.17", "origin": "http://10.0.0.5:3773"}):
            self.host({**service, **bad})
            with self.assertRaisesRegex(ValueError, "tested local T3"):
                self.install()
            self.assertEqual(first, self.receipt())
        for number, version in ((2, "0.1.17"), (3, "0.1.18")):
            text = f"export const runtime = {number};\n"
            (self.runtime / "lib/runtime-v1.ts").write_text(text)
            self.seal()
            self.host({**service, "serverVersion": version})
            self.install()
            self.assertEqual((self.live / "lib/runtime-v1.ts").read_text(), text)
        self.assertEqual(self.receipt()["mode"], "runtime")
        self.assert_owned_untouched()

    def test_drifted_runtime_is_refused(self):
        self.install()
        before = self.receipt()
        target = self.live / "lib/runtime-v1.ts"
        changes = (
            lambda: target.write_text("tampered"),
            lambda: (self.live / "lib/extra.ts").write_text("extra"),
            lambda: (self.live / "support/worker/extra.mjs").write_text("extra"),
            lambda: (self.live / "lib/nested/helper.ts").unlink(),
            lambda: (self.live / "audit/runtime.json").write_text("{}"),
            lambda: (self.live / "lib/link.ts").symlink_to(target),
        )
        for change in changes:
            snapshot = {p: (self.live / p).read_bytes() for p in before["files"]}
            change()
            self.assertNotEqual(self.check().returncode, 0)
            with self.assertRaisesRegex(ValueError, "Current runtime installation|link"):
                self.install()
            self.assertEqual(before, self.receipt())
            self.assertFalse((self.safety / "install.lock").exists())
            for extra in ("lib/extra.ts", "support/worker/extra.mjs", "lib/link.ts"):
                if os.path.lexists(self.live / extra):
                    (self.live / extra).unlink()
            for path, data in snapshot.items():
                (self.live / path).write_bytes(data)
            self.assertEqual(self.check().returncode, 0)
        # Unrelated repo workflow changes never count as drift.
        (self.live / "sample-alert-inbox.ts").write_text("edited by its repo")
        (self.live / "new-repo-workflow.ts").write_text("new")
        self.install()
        self.assertEqual(self.check().returncode, 0)

    def test_armed_switch_or_enabled_workflows_refuse(self):
        save(self.data / "settings.json", {"workflowsEnabled": True})
        with self.assertRaisesRegex(ValueError, "Disable"):
            self.install()
        save(self.data / "settings.json", {})
        for ledger in ({"armed": True}, {"armed": False, "active": {"step": "one"}},
                       {"version": 2, "armed": True, "active": [], "blocked": []}):
            save(self.safety / "budget.json", ledger)
            with self.assertRaisesRegex(ValueError, "disarm"):
                self.install()
        (self.safety / "budget.json").unlink()
        (self.safety / "lock").mkdir()
        with self.assertRaisesRegex(ValueError, "Budget change"):
            self.install()
        (self.safety / "lock").rmdir()
        self.assertFalse((self.live / "lib").exists())
        self.assertFalse((self.safety / "installed.json").exists())
        self.assertFalse((self.safety / "install.lock").exists())
        self.assert_owned_untouched()
        # What the second server of earlier releases left behind does not matter.
        save(self.safety / "budget.json", {"version": 2, "armed": False, "active": [{"token": "x"}], "blocked": []})
        runtime = self.root / "workflow-worker/userdata/server-runtime.json"
        runtime.parent.mkdir(parents=True)
        save(runtime, {"pid": os.getpid()})
        self.install()
        self.assert_owned_untouched()

    def test_retired_runs_start_empty_beside_unrelated_open_runs(self):
        file = self.safety / "cutover.json"
        self.install()
        first = file.read_bytes()
        self.assertEqual((json.loads(first)["environment"], json.loads(first)["ids"]), ("local", []))
        self.assertEqual(stat.S_IMODE(file.stat().st_mode), 0o600)
        registry = (HERE / "runtime/lib/retirement-registry.ts").as_uri()
        subprocess.run(["node", "--no-warnings", "--input-type=module", "-e",
                        f"const {{registry}} = await import({json.dumps(registry)}); process.exit(registry({json.dumps(str(self.root))}).held ? 1 : 0)"],
                       check=True)
        self.install()
        self.assertEqual(first, file.read_bytes())
        # An earlier release left this to a command that a host may never have run.
        file.unlink()
        self.install()
        self.assertEqual(first, file.read_bytes())

    def test_an_existing_list_of_retired_runs_is_never_overwritten(self):
        file = self.safety / "cutover.json"
        kept = json.dumps({"environment": "local", "ids": ["a" * 32], "digest": "0" * 64}, indent=1)
        file.write_text(kept)
        for _ in range(2):  # a first installation and a repeated one, both beside an open run
            self.install()
            self.assertEqual(kept, file.read_text())
        pkg.enroll(self.root)  # a full installation
        self.assertEqual(kept, file.read_text())
        # A list that appears while the empty one is being written wins too.
        file.unlink()
        with patch.object(pkg.os, "fsync", side_effect=lambda _: file.write_text(kept)):
            with self.assertRaises(FileExistsError):
                pkg.enroll(self.root, shared=True)
        self.assertEqual(kept, file.read_text())
        self.assertEqual([], list(self.safety.glob("tmp*")))
        self.assert_owned_untouched()

    def test_a_migration_without_its_list_of_retired_runs_is_refused(self):
        save(self.safety / "legacy.json", {"runs": {}, "subs": {}})
        with self.assertRaisesRegex(ValueError, "Restore the original cutover.json"):
            self.install()
        self.assertFalse((self.safety / "cutover.json").exists())
        self.assertFalse((self.safety / "installed.json").exists())
        self.assertFalse((self.live / "lib").exists())
        self.assert_owned_untouched()

    def test_online_installation_state_refuses_runtime_install(self):
        # An enabled server never takes the runtime path, even with a runtime receipt.
        self.install()
        before = self.receipt()
        save(self.data / "settings.json", {"workflowsEnabled": True})
        with self.assertRaisesRegex(ValueError, "no online path"):
            self.install()
        save(self.data / "settings.json", {"workflowsEnabled": False})
        # A pending online transition or a concurrent installer blocks it.
        (self.safety / "online-pending.json").write_text("{}")
        with self.assertRaisesRegex(ValueError, "pending online update"):
            self.install()
        (self.safety / "online-pending.json").unlink()
        with pkg.install_guard(self.root):
            with self.assertRaisesRegex(ValueError, "in progress"):
                self.install()
        self.assertEqual(before, self.receipt())
        # An online (format 2) installation is a full package installation.
        save(self.safety / "installed.json", {"files": {}, "format": 2, "release": "0" * 64,
                                               "current": {}, "retained": [], "previous": "previous-x"})
        with self.assertRaisesRegex(ValueError, "full package"):
            self.install()
        self.assertFalse((self.safety / "install.lock").exists())
        self.assert_owned_untouched()

    def test_unmanaged_runtime_and_mode_mismatch_refuse(self):
        (self.live / "lib").mkdir()
        (self.live / "lib/runtime-v1.ts").write_text("unknown")
        with self.assertRaisesRegex(ValueError, "not managed"):
            self.install()
        shutil.rmtree(self.live / "lib")
        (self.live / "lib").symlink_to(self.live / "sample-alert-inbox-lib")
        with self.assertRaisesRegex(ValueError, "Unexpected runtime path"):
            self.install()
        (self.live / "lib").unlink()
        save(self.safety / "installed.json", {"files": {}, "previous": "previous-x"})
        with self.assertRaisesRegex(ValueError, "full package"):
            self.install()
        (self.safety / "installed.json").unlink()
        self.install()
        self.db.execute("DELETE FROM workflow_runs")
        self.db.execute("DELETE FROM workflow_waits")
        self.db.execute("UPDATE cluster_messages SET processed=1")
        self.db.commit()
        with self.assertRaisesRegex(ValueError, "runtime-only installation"):
            pkg.install(self.root, *pkg.select(self.package))

    def test_rollback_restores_previous_runtime_and_removes_new_folders(self):
        real = pkg.verify_runtime

        def fail(tree, expected):
            if tree == self.live:
                raise RuntimeError("interrupted")
            return real(tree, expected)

        with patch.object(pkg, "verify_runtime", fail), self.assertRaisesRegex(RuntimeError, "interrupted"):
            self.install()
        self.assertFalse((self.safety / "installed.json").exists())
        self.assertFalse((self.live / "lib").exists())
        self.assertFalse((self.live / "audit").exists())
        self.assertEqual(sorted(p.name for p in (self.live / "support").iterdir()), ["repo-helper.mjs"])
        self.assert_owned_untouched()
        self.install()
        before = self.receipt()
        (self.runtime / "lib/runtime-v1.ts").write_text("next")
        self.seal()
        with patch.object(pkg, "verify_runtime", fail), self.assertRaisesRegex(RuntimeError, "interrupted"):
            self.install()
        self.assertEqual(before, self.receipt())
        self.assertEqual(pkg.manifest(pkg.runtime_present(self.live)), before["files"])
        self.assertEqual(self.check().returncode, 0)
        self.assert_owned_untouched()

    def test_rollback_recovers_from_failure_at_each_rename(self):
        self.install()
        before = self.receipt()
        (self.runtime / "lib/runtime-v1.ts").write_text("v2\n")
        self.seal()
        real_rename = Path.rename
        total = 0

        def count_renames(path, target):
            nonlocal total
            total += 1
            return real_rename(path, target)

        with patch.object(Path, "rename", count_renames):
            self.install()
        self.assertGreaterEqual(total, 4)

        # Reset back to v1 and inject a failure on every single rename step of upgrading to v2.
        (self.runtime / "lib/runtime-v1.ts").write_text("export const runtime = 1;\n")
        self.seal()
        self.install()
        v1 = self.receipt()
        (self.runtime / "lib/runtime-v1.ts").write_text("v2\n")
        self.seal()
        for fail_at in range(1, total + 1):
            seen = 0

            def failing_rename(path, target):
                nonlocal seen
                seen += 1
                if seen == fail_at:
                    raise OSError(f"simulated rename failure #{fail_at}")
                return real_rename(path, target)

            with self.subTest(fail_at=fail_at):
                with patch.object(Path, "rename", failing_rename), self.assertRaisesRegex(OSError, f"#{fail_at}"):
                    self.install()
                self.assertEqual(v1, self.receipt())
                self.assertEqual(pkg.manifest(pkg.runtime_present(self.live)), v1["files"])
                self.assertEqual(self.check().returncode, 0)
                self.assert_owned_untouched()

    def test_cli_flag_is_exclusive_and_rejects_adopt(self):
        with patch.object(pkg, "HERE", self.package), patch.dict(os.environ, {"T3CODE_HOME": str(self.root)}):
            for argv in (["--install", "--install-runtime"], ["--install-runtime", "--out", str(self.temp / "x")]):
                with patch("sys.argv", ["setup.py", *argv]), self.assertRaises(SystemExit):
                    pkg.main()
            with patch("sys.argv", ["setup.py", "--install-runtime", "--adopt", "a" * 40]), \
                    self.assertRaisesRegex(ValueError, "--adopt requires --install"):
                pkg.main()
            previous = os.umask(0o077)
            try:
                with patch("sys.argv", ["setup.py", "--install-runtime"]):
                    pkg.main()
            finally:
                os.umask(previous)
        self.assertEqual(self.receipt()["mode"], "runtime")
        self.assert_owned_untouched()


class LinuxStock(unittest.TestCase):
    def setUp(self):
        self.addCleanup(os.umask, os.umask(0o022))
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.source = self.root / "runtime/versions" / stock.VERSION
        self.source.mkdir(parents=True, mode=0o700)
        self.source.chmod(0o700)
        (self.source / ".install-complete").write_text(stock.VERSION + "\n")
        self.t3 = self.source / "t3"
        self.t3.write_bytes(b"\x7fELF fixture")
        self.t3.chmod(0o755)
        modules = self.source / "node_modules/pkg"
        modules.mkdir(parents=True)
        (modules / "index.js").write_text("module.exports = 1;\n")
        (self.source / "node_modules/.bin").mkdir()
        (self.source / "node_modules/.bin/pkg").symlink_to("../pkg/index.js")
        (self.source / "client").mkdir()
        (self.source / "client/index.html").write_text("<html></html>")
        self.dest = self.root / "workflow-safety" / ("stock-" + stock.VERSION)
        self.versions = []
        self.probe = stock.binary_version
        patcher = patch.object(stock, "binary_version", self.version)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.reply = "t3 v" + stock.VERSION

    def version(self, t3):
        self.versions.append(t3)
        return self.reply

    def install(self):
        previous = os.umask(0o022)
        try:
            stock.install(self.root, "linux")
        finally:
            os.umask(previous)

    def test_private_snapshot_is_executable_and_idempotent(self):
        self.install()
        self.assertEqual(len(self.versions), 1)
        t3 = self.dest / "t3"
        self.assertEqual(t3.read_bytes(), b"\x7fELF fixture")
        self.assertEqual(stat.S_IMODE(t3.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE((self.dest / "client/index.html").stat().st_mode), 0o600)
        self.assertEqual(os.readlink(self.dest / "node_modules/.bin/pkg"), "../pkg/index.js")
        for folder in (self.root / "workflow-safety", self.dest, self.dest / "node_modules"):
            self.assertEqual(stat.S_IMODE(folder.stat().st_mode), 0o700, folder)
        self.assertEqual(stock.manifest(self.dest), stock.snapshot(self.source))
        self.assertEqual([p.name for p in (self.root / "workflow-safety").iterdir()], ["stock-" + stock.VERSION])
        self.install()
        self.assertEqual(len(self.versions), 1)
        (self.dest / "client/index.html").write_text("tampered")
        with self.assertRaisesRegex(ValueError, "differ"):
            self.install()
        (self.dest / "client/index.html").write_text("<html></html>")
        self.install()
        (self.source / "client/new.js").write_text("upgrade in place")
        with self.assertRaisesRegex(ValueError, "differ"):
            self.install()

    def test_incomplete_or_foreign_installations_are_refused(self):
        cases = []
        marker = self.source / ".install-complete"
        cases.append((lambda: marker.unlink(), lambda: marker.write_text(stock.VERSION), "No such file"))
        cases.append((lambda: marker.write_text("0.1.15"), lambda: marker.write_text(stock.VERSION), "Incomplete"))
        cases.append((lambda: self.t3.write_bytes(b"#!/bin/sh\n"), lambda: self.t3.write_bytes(b"\x7fELF fixture"),
                      "native"))
        cases.append((lambda: self.t3.chmod(0o644), lambda: self.t3.chmod(0o755), "executable"))
        cases.append((lambda: self.t3.chmod(0o775), lambda: self.t3.chmod(0o755), "Untrusted"))
        cases.append((lambda: self.source.chmod(0o770), lambda: self.source.chmod(0o700), "Untrusted"))
        index = self.source / "client/index.html"
        cases.append((lambda: index.chmod(0o666), lambda: index.chmod(0o644), "Untrusted"))
        link = self.source / "node_modules/.bin/escape"
        cases.append((lambda: link.symlink_to("../../../../outside"), lambda: link.unlink(), "External link"))
        cases.append((lambda: link.symlink_to("/etc/passwd"), lambda: link.unlink(), "External link"))
        # Chained links: each link looks relative/in-tree textually, but resolves outside the version dir.
        chain_dir = self.source / "a"
        chain_up = chain_dir / "up"
        chain_escape = self.source / "mod.js"
        outside_file = self.source.parent / "outside.js"

        def make_chain():
            outside_file.write_text("external\n")
            chain_dir.mkdir(exist_ok=True)
            chain_up.symlink_to("..")
            chain_escape.symlink_to("a/up/../outside.js")

        def undo_chain():
            if os.path.lexists(chain_escape):
                chain_escape.unlink()
            if os.path.lexists(chain_up):
                chain_up.unlink()
            if chain_dir.exists():
                chain_dir.rmdir()
            if outside_file.exists():
                outside_file.unlink()

        cases.append((make_chain, undo_chain, "External link"))
        loop_a = self.source / "loop_a"
        loop_b = self.source / "loop_b"

        def make_loop():
            loop_a.symlink_to("loop_b")
            loop_b.symlink_to("loop_a")

        def undo_loop():
            for p in (loop_a, loop_b):
                if os.path.lexists(p):
                    p.unlink()

        cases.append((make_loop, undo_loop, "Broken or cyclic link"))
        fifo = self.source / "client/pipe"
        cases.append((lambda: os.mkfifo(fifo, 0o600), lambda: fifo.unlink(), "special file"))
        for change, undo, message in cases:
            with self.subTest(message=message):
                change()
                with self.assertRaisesRegex((ValueError, FileNotFoundError), message):
                    self.install()
                undo()
                self.assertFalse(self.dest.exists())
        shutil.rmtree(self.source)
        with self.assertRaises(FileNotFoundError):
            self.install()
        self.assertEqual(self.versions, [])

    def test_wrong_binary_version_leaves_nothing_installed(self):
        self.reply = "t3 v0.1.15"
        with self.assertRaisesRegex(ValueError, "tested stock T3"):
            self.install()
        self.assertFalse(self.dest.exists())
        self.assertEqual(list((self.root / "workflow-safety").iterdir()), [])
        self.reply = stock.VERSION
        self.install()
        self.assertTrue((self.dest / "t3").exists())

    def test_version_probe_runs_the_copy_without_a_server(self):
        script = self.root / "probe"
        script.write_text('#!/bin/sh\n[ "$1" = --version ] && [ -n "$T3CODE_HOME" ] && echo "t3 v0.1.16"\n')
        script.chmod(0o700)
        self.assertEqual(self.probe(script), "t3 v0.1.16")
        script.write_text("#!/bin/sh\nexit 3\n")
        with self.assertRaises(subprocess.CalledProcessError):
            self.probe(script)

    def test_platform_dispatch_keeps_macos_path(self):
        with patch.object(stock, "install_macos") as macos, patch.object(stock, "install_linux") as linux:
            stock.install(self.root, "darwin")
            macos.assert_called_once_with(self.root)
            linux.assert_not_called()
            stock.install(self.root, "linux")
            linux.assert_called_once_with(self.root, self.root)
            stock.install(self.root, "linux", self.source)
            linux.assert_called_with(self.root, self.source)
        with self.assertRaisesRegex(ValueError, "Unsupported platform"):
            stock.install(self.root, "win32")


if __name__ == "__main__":
    unittest.main()
