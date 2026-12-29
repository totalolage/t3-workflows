#!/usr/bin/env python3
"""Verify, assemble or install a T3 workflow library with an optional pinned overlay."""
import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import stat
import subprocess
import tempfile
import uuid
import sys

sys.dont_write_bytecode = True

HERE = Path(__file__).resolve().parent
GENERATED = {"audit/runtime.json", "audit/WORKFLOWS.md"}
TEST_OUTPUT = {"node_modules", ".turbo", ".test"}  # ignored folders of test.sh at the package root


def require(ok, message):
    if not ok:
        raise ValueError(message)


def config(file):
    require(stat.S_ISREG(file.lstat().st_mode), f"Expected a regular file at {file}")
    return json.loads(file.read_bytes())


def directory(path, private=False):
    st = path.lstat()
    require(stat.S_ISDIR(st.st_mode) and st.st_uid == os.getuid(), f"Not an owned directory at {path}")
    if private:
        require(not st.st_mode & 0o077, f"Make {path} private")


def source_files(tree, checkout=False, package=False):
    directory(tree)
    result = {}
    seen = set()

    def walk(folder):
        for file in sorted(folder.iterdir()):
            if file == tree / ".git" and checkout:
                continue
            if package and folder == tree and file.name in TEST_OUTPUT:
                continue
            relative = file.relative_to(tree).as_posix()
            lower = relative.casefold()
            require(lower not in seen and file.name.lower() not in (".git", ".private", "__pycache__"),
                    f"Ambiguous or local path {relative}")
            seen.add(lower)
            mode = file.lstat().st_mode
            if stat.S_ISDIR(mode):
                walk(file)
            else:
                require(stat.S_ISREG(mode), f"Unexpected link or special file {relative}")
                result[relative] = file
    walk(tree)
    return result


def manifest(files):
    return {name: hashlib.sha256(path.read_bytes()).hexdigest() for name, path in sorted(files.items())}


def exact(actual, expected, label):
    diff = [p for p in set(actual) | set(expected) if actual.get(p) != expected.get(p)]
    require(not diff, label + " differs at " + ", ".join(sorted(diff)[:5]))


def git(path, *args):
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    return subprocess.check_output(["git", "-C", str(path), *args], env=env)


def snapshot(repo, commit, prefix=""):
    require(re.fullmatch("[0-9a-f]{40}", commit), "Specify a full Git commit")
    raw = git(repo, "ls-tree", "-r", "-z", commit + (":" + prefix if prefix else ""))
    result = {}
    for entry in raw.split(b"\0"):
        if not entry:
            continue
        meta, name = entry.split(b"\t", 1)
        mode, kind, oid = meta.decode().split()
        require(kind == "blob" and mode in ("100644", "100755"), "Unexpected Git entry")
        result[os.fsdecode(name)] = oid
    require(result, "Missing source snapshot")
    return result


def git_blobs(files):
    result = {}
    for path, file in files.items():
        data = file.read_bytes()
        result[path] = hashlib.sha1(f"blob {len(data)}\0".encode() + data, usedforsecurity=False).hexdigest()
    return result


def select(public, overlay=None):
    """Pin the public subtree, allowing unrelated dotfiles to evolve."""
    files = source_files(public / "runtime")
    public_hashes = config(public / "sources.json")
    exact(manifest(files), public_hashes, "Library")
    if overlay is None:
        return files, public_hashes
    meta = config(overlay / "overlay.json")
    require(meta["format"] == 1, "Unknown overlay format")
    repo = Path(os.fsdecode(git(public, "rev-parse", "--show-toplevel")).strip()).resolve()
    if public.resolve() == repo:
        # Standalone publications start with a fresh Git history. Check the
        # whole package at its own pin and exclude only checkout metadata.
        files_at_pin = snapshot(repo, meta.get("standalone", ""))
        actual = source_files(public, checkout=True, package=True)
    else:
        prefix = public.resolve().relative_to(repo).as_posix()
        require(prefix == "t3-workflows", "Use the package root or the t3-workflows dotfiles subtree")
        files_at_pin = snapshot(repo, meta["dotfiles"], prefix)
        actual = source_files(public, package=True)
    exact(git_blobs(actual), files_at_pin, "Pinned package")
    additions = source_files(overlay / "runtime")
    for path, file in additions.items():
        require(path not in files or path in GENERATED, f"Overlay shadows shared source {path}")
        files[path] = file
    require(GENERATED.issubset(additions), "Missing integrated audit")
    require(len({p.casefold() for p in files}) == len(files), "Case collision")
    exact(manifest(files), meta["assembled"], "Integrated runtime")
    return files, meta["assembled"]


def verify(tree, expected):
    exact(manifest(source_files(tree, checkout=True)), expected, "Assembled files")
    subprocess.run(["node", "audit/check.mjs"], cwd=tree, check=True)
    table = subprocess.check_output(["node", "audit/inventory.mjs"], cwd=tree)
    require(table == (tree / "audit/WORKFLOWS.md").read_bytes(), "Registration map mismatch")


def build(tree, files, expected):
    tree.mkdir(mode=0o700)
    try:
        for path, src in files.items():
            dest = tree / path
            dest.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            with dest.open("xb") as out:
                out.write(src.read_bytes())
            dest.chmod(0o700 if src.stat().st_mode & 0o111 else 0o600)
        verify(tree, expected)
    except BaseException:
        shutil.rmtree(tree)
        raise


def stopped(root):
    from online import HOSTS
    directory(root)
    directory(root / "userdata")
    host = config(root / "userdata/server-runtime.json")
    require(host["serverVersion"] in [h["version"] for h in HOSTS] and host["host"] == "127.0.0.1"
            and type(host["pid"]) is int and host["pid"] > 1, "Expected the tested local T3 server")
    os.kill(host["pid"], 0)
    require(config(root / "userdata/settings.json").get("workflowsEnabled", False) is False,
            "The cold installation was superseded by a live server. Rerun --install")
    safety = root / "workflow-safety"
    directory(safety, private=True)
    mutex = safety / "budget-mutex.sqlite"
    if os.path.lexists(mutex):
        require(stat.S_ISREG(mutex.lstat().st_mode), "Invalid workflow budget lock")
        db = sqlite3.connect(mutex.as_uri() + "?mode=rw", uri=True, timeout=0)
        try:
            db.execute("BEGIN IMMEDIATE")
            db.rollback()
        except sqlite3.Error as error:
            raise ValueError("Budget change in progress or lock unavailable") from error
        finally:
            db.close()
    budget = safety / "budget.json"
    if os.path.lexists(budget):
        gate = config(budget)
        # What the second server of earlier releases left there belongs to runs, and inactive() refuses while one is open.
        known = (gate.get("version") == 2 and type(gate.get("active")) is list and type(gate.get("blocked")) is list
                 or "version" not in gate and gate.get("active", False) is None and not gate.get("blocked"))
        require(gate.get("armed") is False and known, "Hold back new agents with `control.mjs disarm` first")
    require(not os.path.lexists(safety / "lock"), "Budget change in progress")
    return safety


def inactive(root):
    safety = stopped(root)
    db = root / "userdata/statev2.sqlite"
    conn = sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)
    try:
        conn.execute("PRAGMA query_only=ON")
        conn.execute("BEGIN")
        # A previous version may still own a durable wait, queued activity or
        # clock even if the run table looks quiet. Never change its handler.
        for table, clause, label in (
            ("workflow_runs", "ended_at IS NULL", "open runs"),
            ("workflow_waits", "1", "waits"),
            ("workflow_pool_places", "1", "pool places"),
        ):
            require(conn.execute(f"SELECT 1 FROM {table} WHERE {clause} LIMIT 1").fetchone() is None,
                    f"Finish {label} on the previous release before installing")
        # Stock T3 creates the scheduler tables on first use. A database
        # with workflow history must also have its original message queue.
        queue = conn.execute(
            "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='cluster_messages'"
        ).fetchone()
        if queue is None:
            require(conn.execute("SELECT 1 FROM workflow_runs LIMIT 1").fetchone() is None,
                    "Missing scheduler history. Verify the previous release before installing")
        else:
            pending = conn.execute(
                "SELECT 1 FROM cluster_messages WHERE entity_type GLOB 'Workflow/*' "
                "AND processed IS NOT 1 LIMIT 1"
            ).fetchone()
            require(pending is None, "Finish pending workflow messages on the previous release before installing")
    finally:
        conn.close()
    return safety


def enroll(root):
    """Give a new home its empty list of retired runs. Every workflow reads it before it does anything."""
    safety = root / "workflow-safety"
    file = safety / "cutover.json"
    if os.path.lexists(file):
        return
    require(not any(os.path.lexists(safety / name) for name in ("legacy.json", "retirement-verified.json")),
            "The list of retired runs is missing. Restore the original cutover.json")
    db = sqlite3.connect((root / "userdata/statev2.sqlite").as_uri() + "?mode=ro", uri=True)
    try:
        require(db.execute("SELECT 1 FROM workflow_runs WHERE ended_at IS NULL LIMIT 1").fetchone() is None,
                "Finish open runs on the previous release before setup")
    finally:
        db.close()
    environment = (root / "userdata/environment-id").read_text().strip()
    require(environment, "This T3 has no environment ID yet")
    # The digest as retirement-registry.ts computes it, over what JSON.stringify writes.
    digest = hashlib.sha256(json.dumps([environment, []], separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()
    with tempfile.NamedTemporaryFile("w", dir=safety, delete=False) as out:
        json.dump({"environment": environment, "ids": [], "digest": digest}, out)
        out.flush()
        os.fsync(out.fileno())
    try:
        os.link(out.name, file)  # never over one that appeared meanwhile
    finally:
        os.unlink(out.name)


def current(tree, safety, adopt):
    files = source_files(tree, checkout=True)
    receipt = safety / "installed.json"
    if os.path.lexists(receipt):
        require(not adopt, "Already managed")
        exact(manifest(files), config(receipt)["files"], "Current installation")
    elif adopt:
        directory(tree / ".git")
        exact(git_blobs(files), snapshot(tree, adopt), "Existing reviewed checkout")
        require(not git(tree, "diff", "--cached", "--name-only"), "The installation has staged changes")
    else:
        require(not files and not os.path.lexists(tree / ".git"), "Adopt only an exact reviewed Git snapshot")
    return manifest(files)


def replace(tree, staged, backup, root, expected, before, *, recheck=inactive):
    """Keep the live .git directory in place. Roll back each completed move on failure."""
    backup.mkdir(mode=0o700)
    saved, added = [], []
    receipt = backup.parent / "installed.json"
    next_file = backup / ".new-receipt"
    try:
        if os.path.lexists(receipt):
            shutil.copyfile(receipt, backup / ".previous-receipt")
        with next_file.open("x") as f:
            json.dump({"files": expected, "previous": backup.name}, f, sort_keys=True)
            f.flush()
            os.fsync(f.fileno())
        old = backup / "runtime"
        old.mkdir(mode=0o700)
        for file in sorted(tree.iterdir()):
            if file.name == ".git":
                continue
            file.rename(old / file.name)
            saved.append(file)
        exact(manifest(source_files(old)), before, "Backup")
        for file in sorted(staged.iterdir()):
            require(not os.path.lexists(tree / file.name), "Concurrent change during installation")
            file.rename(tree / file.name)
            added.append(file)
        verify(tree, expected)
        recheck(root)
        os.replace(next_file, receipt)
    except BaseException:
        for file in reversed(added):
            (tree / file.name).rename(file)
        for file in reversed(saved):
            require(not os.path.lexists(file), f"Concurrent change. Inspect {backup} before restoring")
            (old / file.name).rename(file)
        raise


@contextmanager
def install_guard(root):
    """Mutual exclusion without leaving a stale online lock on shutdown."""
    directory(root)
    safety = root / "workflow-safety"
    safety.mkdir(mode=0o700, exist_ok=True)
    directory(safety, private=True)
    fd = os.open(safety / "installer-mutex", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        require(stat.S_ISREG(os.fstat(fd).st_mode), "Invalid installer mutex")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise ValueError("An installation is in progress") from exc
        yield safety
    finally:
        os.close(fd)


def install(root, files, expected, adopt=None):
    from online import announce  # refuses without a valid list of accepted T3 versions
    with install_guard(root) as safety:
        install_locked(root, files, expected, adopt, safety)
        announce(safety)


def install_locked(root, files, expected, adopt, safety):
    enabled = config(root / "userdata/settings.json").get("workflowsEnabled", False)
    require(type(enabled) is bool, "Invalid Workflows setting")
    if enabled:
        from online import update
        return update(root, files, expected, adopt)

    # A cold install remains available for an unused home. An interactive
    # update never enters this branch, even on a busy server.
    require(not os.path.lexists(safety / "online-pending.json"), "Finish the pending online update")
    inactive(root)
    lock = safety / "install.lock"
    lock.mkdir(mode=0o700)
    try:
        tree = root / "workflows"
        tree.mkdir(mode=0o700, exist_ok=True)
        prior = current(tree, safety, adopt)
        if prior == expected and os.path.lexists(safety / "installed.json"):
            verify(tree, expected)
            print("Already installed")
            return
        with tempfile.TemporaryDirectory(dir=safety) as folder:
            stage = Path(folder) / "runtime"
            build(stage, files, expected)
            inactive(root)
            exact(current(tree, safety, adopt), prior, "Live files changed during staging")
            if not os.path.lexists(safety / "installed.json"):
                enroll(root)
            backup = safety / ("previous-" + uuid.uuid4().hex)
            replace(tree, stage, backup, root, expected, prior)
        print(f"Installed with Workflows disabled. Previous source in {backup}")
    finally:
        lock.rmdir()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--overlay", type=Path, help="Checkout containing overlay.json and private runtime additions")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--out", type=Path, help="Assemble into a new directory")
    group.add_argument("--install", action="store_true", help="Install or update in place. Keep running versions available on an enabled server")
    group.add_argument("--prune", action="store_true", help="Remove only drained releases from an online installation")
    parser.add_argument("--adopt", help="Full commit of the one-time reviewed existing local source")
    args = parser.parse_args()
    require(args.install or not args.adopt, "--adopt requires --install")
    os.umask(0o077)
    if args.prune:
        from online import cleanup
        require(not args.overlay, "Cleanup uses only the installed receipt")
        return cleanup(Path(os.environ.get("T3CODE_HOME", Path.home() / ".t3")).resolve(strict=True))
    files, expected = select(HERE, args.overlay.resolve(strict=True) if args.overlay else None)
    if args.install:
        root = Path(os.environ.get("T3CODE_HOME", Path.home() / ".t3")).resolve(strict=True)
        install(root, files, expected, args.adopt)
    elif args.out:
        root = Path(os.environ.get("T3CODE_HOME", Path.home() / ".t3")).resolve()
        target = args.out.resolve()
        require(not target.is_relative_to(root / "workflows") and not target.is_relative_to(HERE),
                "Use --install for the live directory and keep the package unchanged")
        build(target, files, expected)
    else:
        with tempfile.TemporaryDirectory() as folder:
            build(Path(folder) / "runtime", files, expected)
        print("Verified in a temporary directory. No installation changes.")


if __name__ == "__main__":
    main()
