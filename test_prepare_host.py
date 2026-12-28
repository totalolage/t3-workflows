"""The preparation of a check, against a small Git repository. No app, no network and no server."""
import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import prepare_host as tool

FILES = {path.replace("/**", "/one.ts").replace("*", "Some"): "one\n" for paths in tool.PATHS.values() for path in paths}
ENGINE = "apps/server/src/workflows/one.ts"
CONTRACT = "packages/contracts/src/rpc.ts"


class Prepare(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.printed = stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
        self.temp = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.home, self.out = self.temp / "home", self.temp / "out"
        for name in ("workflows", "workflow-safety", "userdata"):
            (self.home / name).mkdir(parents=True)
        self.source = self.temp / "t3"
        self.source.mkdir()
        self.git("init", "--quiet")
        self.old = self.commit({**FILES, "apps/web/other.ts": "one\n"}, "v0.1.18")
        self.new = self.commit({ENGINE: "two\n", CONTRACT: None, "apps/web/other.ts": "two\n"}, "v0.1.19")
        self.hosts = [{"version": "0.1.17", "commit": None}, {"version": "0.1.18", "commit": self.old}]
        self.built = self.new[:12]
        for change in (patch.object(tool, "SOURCE", str(self.source)), patch.object(tool, "HOSTS", self.hosts),
                       patch.object(tool.stock, "install", self.stock), patch.object(tool.stock, "VERSION", tool.stock.VERSION),
                       patch.dict(os.environ, T3CODE_HOME=str(self.home))):
            stack.enter_context(change)
        self.accepted = (tool.HERE / "hosts.json").read_bytes()

    def git(self, *args):
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        return subprocess.check_output(["git", "-c", "user.name=Fixture", "-c", "user.email=user@example.invalid", "-c", "commit.gpgSign=false",
                                        "-c", "tag.gpgSign=false", "-c", "core.hooksPath=/dev/null", *args], cwd=self.source, env=env, text=True).strip()

    def commit(self, files, tag):
        for name, text in files.items():
            file = self.source / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.unlink() if text is None else file.write_text(text)
        self.git("add", "-A")
        revision = self.git("commit-tree", self.git("write-tree"), "-m", tag)
        self.git("tag", tag, revision)
        return revision

    def stock(self, root):
        folder = root / "workflow-safety" / ("stock-" + tool.stock.VERSION)
        folder.mkdir(parents=True)
        (folder / "package.json").write_text(json.dumps({"t3codeCommitHash": self.built}))

    def test_collects_the_changes_and_names_what_is_left(self):
        tool.prepare("0.1.19", self.out)
        overview = (self.out / "OVERVIEW.md").read_text()
        for part in (f"{self.old} to {self.new}", str(self.out / "workflow-safety/stock-0.1.19"), f"- `{ENGINE}` +1 -1", f"- `{CONTRACT}` +0 -1",
                     f"Not in the new version: `{CONTRACT}`", "throwaway server", json.dumps({"version": "0.1.19", "commit": self.new})):
            self.assertIn(part, overview)
        self.assertEqual(overview.count("Not in the new version"), 1)
        self.assertNotIn("apps/web", overview)
        self.assertEqual({f.stem for f in (self.out / "changes").iterdir()}, set(tool.PATHS))
        self.assertIn("-one\n+two\n", (self.out / "changes/workflows.diff").read_text())
        self.assertEqual((self.out / "changes/auth.diff").read_bytes(), b"")
        self.assertIn("Still to do by hand", self.printed.getvalue())
        self.assertEqual(self.accepted, (tool.HERE / "hosts.json").read_bytes())
        self.assertFalse(any(f for name in ("workflows", "workflow-safety", "userdata") for f in (self.home / name).iterdir()))

    def test_an_accepted_version_is_compared_with_the_one_before(self):
        self.hosts.append({"version": "0.1.19", "commit": self.new})
        tool.prepare("0.1.19", self.out)
        self.assertIn(f"{self.old} to {self.new}", (self.out / "OVERVIEW.md").read_text())
        self.hosts[-1]["commit"] = "a" * 40
        with self.assertRaisesRegex(ValueError, "another commit"):
            tool.prepare("0.1.19", self.temp / "second")

    def test_refuses_an_unknown_start_and_a_tag_that_is_not_the_app(self):
        for version, message in (("0.1.17", "No accepted version before"), ("0.1.18", "no commit for 0.1.17"), ("v0.1.19", "full T3 version"),
                                 ("../0.1.19", "full T3 version")):
            with self.subTest(version), self.assertRaisesRegex(ValueError, message):
                tool.prepare(version, self.out)
        self.assertFalse(self.out.exists())
        self.built = self.old[:12]
        with self.assertRaisesRegex(ValueError, "was built from"):
            tool.prepare("0.1.19", self.out)
        self.assertFalse((self.out / "OVERVIEW.md").exists())

    def test_writes_only_to_a_new_folder_outside_the_installation(self):
        for name in ("workflows", "workflow-safety/check", "userdata"):
            with self.subTest(name), self.assertRaisesRegex(ValueError, "folder outside"):
                tool.prepare("0.1.19", self.home / name)
        with self.assertRaisesRegex(ValueError, "folder outside"):
            tool.prepare("0.1.19", tool.HERE / "check")
        self.out.mkdir()
        (self.out / "mine").write_text("")
        with self.assertRaisesRegex(ValueError, "empty folder"):
            tool.prepare("0.1.19", self.out)


if __name__ == "__main__":
    unittest.main()
