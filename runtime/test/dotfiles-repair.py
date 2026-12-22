"""Integration with the Mac's actual upstream installer, isolated from live harnesses."""
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

HELPER = Path(__file__).resolve().parents[1] / "support/dotfiles-repair.py"
SOURCE = Path.home() / ".dotfiles"


class Repair(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.repo = self.home / ".dotfiles"
        self.repo.mkdir()
        self.env = dict(HOME=str(self.home), TMPDIR=str(self.home), PATH="/usr/bin:/bin",
                        GIT_CONFIG_NOSYSTEM="1")
        self.git("init", "-q", "-b", "master")
        archive = subprocess.check_output(["git", "-C", SOURCE, "archive", "origin/master",
                                           "subagents/dot-config/subagents"])
        subprocess.run(["tar", "-xf", "-"], cwd=self.repo, input=archive, check=True)
        self.root = self.repo / "subagents/dot-config/subagents"
        (self.root / "scripts/check_runtime.py").write_text("pass\n")
        self.git("add", ".")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture")
        self.git("update-ref", "refs/remotes/origin/master", "HEAD")
        (self.home / ".config").mkdir()
        (self.home / ".config/subagents.local.json").write_bytes((self.root / "subagents.local.example.json").read_bytes())
        for name in (".claude", ".codex"):
            (self.home / name).mkdir()

    def git(self, *args):
        subprocess.run(["git", *args], cwd=self.repo, env=self.env, check=True)

    def probe(self, expected):
        value = subprocess.check_output([sys.executable, "-I", HELPER], env=self.env, text=True)
        self.assertTrue(value.startswith(expected), value)

    def test_repair(self):
        self.probe("repaired")
        link = self.home / ".config/subagents"
        self.assertEqual(link.readlink(), Path("../.dotfiles/subagents/dot-config/subagents"))
        self.assertEqual(link.resolve(), self.root)
        skill = self.home / ".codex/skills/watch"
        self.assertTrue(skill.is_symlink())
        skill.unlink()
        instructions = self.home / ".claude/CLAUDE.md"
        instructions.write_text("Personal text\n")
        self.probe("repaired")
        self.assertTrue(skill.is_symlink())
        self.assertIn("Personal text", instructions.read_text())
        self.probe("healthy")
        skill.unlink()
        skill.write_text("keep")
        self.probe("blocked")
        self.assertEqual(skill.read_text(), "keep")

    def test_local_only(self):
        for name in ("check_runtime", "quota_context"):
            (self.root / f"scripts/{name}.py").write_text(
                "from pathlib import Path\n(Path.home() / 'called').touch()\nraise SystemExit(1)\n")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qam", "probe")
        self.git("update-ref", "refs/remotes/origin/master", "HEAD")
        self.probe("repaired")
        self.probe("healthy")
        self.assertFalse((self.home / "called").exists())

    def test_defer(self):
        self.git("switch", "-qc", "wip")
        self.probe("deferred: not on master")
        self.git("switch", "-q", "master")
        (self.root / "scripts/install.py").write_text("raise Exception()")
        self.probe("deferred: conflicts")
        self.assertFalse((self.home / ".config/subagents").exists())


if __name__ == "__main__":
    unittest.main()
