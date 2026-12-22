"""Reconcile this Mac's managed subagent installation under the sync job's lock."""
import fcntl
import os
from pathlib import Path
import subprocess
import sys


def run(args, cwd):
    return subprocess.run(args, cwd=cwd, stdin=subprocess.DEVNULL, capture_output=True,
                          text=True, env={**os.environ, "GIT_OPTIONAL_LOCKS": "0"})


def reconcile(home, execute=run):
    repo = home / ".dotfiles"
    source = repo / "subagents/dot-config/subagents"
    link = home / ".config/subagents"

    def git(*args):
        result = execute(["/usr/bin/git", *args], repo)
        if result.returncode:
            raise RuntimeError("git check failed")
        return result.stdout.strip()

    def ready():
        if git("branch", "--show-current") != "master":
            return "deferred: not on master"
        if git("rev-parse", "HEAD") != git("rev-parse", "refs/remotes/origin/master"):
            return "deferred: master and origin/master differ"
        git_dir = Path(git("rev-parse", "--absolute-git-dir"))
        for state in ("MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD"):
            if (git_dir / state).exists():
                return "deferred: git operation in progress"
        if git("ls-files", "-u") or git("status", "--porcelain", "--untracked-files=all",
                                        "--", "subagents/dot-config/subagents/scripts"):
            return "deferred: conflicts or local installer edits"
        return None

    reason = ready()
    if reason:
        return reason
    head = git("rev-parse", "HEAD")
    if not (source / "scripts/install.py").is_file() or source.resolve() != source:
        return "blocked: canonical source unavailable"
    repaired = False
    if not link.is_symlink() and not link.exists():
        link.parent.mkdir(parents=True, exist_ok=True)
        link.symlink_to(os.path.relpath(source, link.parent), target_is_directory=True)
        repaired = True
    if not link.is_symlink() or link.resolve() != source:
        return "blocked: occupied ~/.config/subagents"

    def script(name, *args):
        return execute([sys.executable, str(source / "scripts" / name), *args], source)

    if script("install.py", "check").returncode:
        if script("install.py", "routing").returncode:
            return "blocked: inspect machine-local routing"
        if ready() or git("rev-parse", "HEAD") != head:
            return "deferred: checkout changed"
        if script("install.py", "install").returncode:
            return "blocked: install.py install failed, inspect occupied paths or config"
        repaired = True
        if script("install.py", "check").returncode:
            return "blocked: install.py check still fails"
    # Installation integrity is local. Runtime discovery and quota collection
    # are separate operator diagnostics and can launch provider processes.
    if git("rev-parse", "HEAD") != head or ready():
        return "deferred: checkout changed"
    status = "repaired" if repaired else "healthy"
    return f"{status} {head[:12]}"


def main():
    directory = os.getenv("XDG_RUNTIME_DIR") or os.getenv("TMPDIR") or "/tmp"
    with (Path(directory) / "dotfiles-sync.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return "deferred: sync in progress"
        return reconcile(Path.home())


if __name__ == "__main__":
    try:
        print(main())
    except Exception as error:
        print("blocked: installation probe failed", type(error).__name__)
