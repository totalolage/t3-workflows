#!/usr/bin/env python3
"""Collect what a person needs to check a T3 version before the installer accepts it.

Writes only to the given folder: a copy of the installed stock server, and what changed in T3's
public source since the last accepted version. It never edits hosts.json. Accepting is a reviewed commit.
"""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys

sys.dont_write_bytecode = True

from online import HOSTS
from setup import HERE, config, git, require

sys.path.insert(0, str(HERE / "runtime/support/worker"))
import stock

SOURCE = "https://github.com/pingdotgg/t3code"
EMPTY = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"  # Git's empty tree
SERVER = "apps/server/src/"
V2 = SERVER + "orchestration-v2/"
# What the installer and the workflows depend on. Git reads each entry as a glob, and a folder includes what is in it.
PATHS = {
    "workflows": (SERVER + "workflows/**", SERVER + "cli/workflow.ts"),
    "orchestration": (V2 + "Orchestrator.ts", V2 + "ThreadLaunchService.ts", V2 + "*Command*.ts", V2 + "*Event*.ts",
                      V2 + "*Projection*.ts", V2 + "*Settle*.ts", SERVER + "persistence/Orchestration*.ts"),
    "auth": (SERVER + "auth/**", SERVER + "cli/auth*.ts", SERVER + "persistence/Auth*.ts"),
    "migrations": (SERVER + "persistence/Migrations.ts", SERVER + "persistence/Migrations/**"),
    "contracts": tuple(f"packages/contracts/src/{name}.ts" for name in ("workflow", "rpc", "orchestrationV2")),
}


def compared(version):
    """The accepted version to compare with, and the known commit of `version` if it is accepted itself."""
    versions = [h["version"] for h in HOSTS]
    at = versions.index(version) if version in versions else len(HOSTS)
    require(at > 0, f"No accepted version before {version}")
    require(HOSTS[at - 1]["commit"], f"hosts.json has no commit for {HOSTS[at - 1]['version']}")
    return HOSTS[at - 1], HOSTS[at]["commit"] if at < len(HOSTS) else None


def new_folder(path, home):
    out = path.resolve()
    for kept in (HERE, stock.ARCHIVE.parents[2], *(home / n for n in ("workflows", "workflow-safety", "userdata", "runtime"))):
        require(not out.is_relative_to(kept), f"Use a folder outside {kept}")
    out.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(not any(out.iterdir()), "Use a new or an empty folder")
    return out


def stock_copy(version, out, home, platform):
    """The unmodified installed server, and the start of its source commit. The Linux runtime does not name one."""
    stock.VERSION = version
    stock.install(out, platform, home)
    folder = out / "workflow-safety" / f"stock-{version}"
    if platform == "linux":
        return folder, ""
    commit = config(folder / "package.json").get("t3codeCommitHash")
    require(type(commit) is str and re.fullmatch("[0-9a-f]{7,40}", commit), "The app does not name its source commit")
    return folder, commit


def fetch(version, old, built, out):
    """Both source versions. The release tag must be the commit that the app was built from, if the app names it."""
    repo = out / "source"
    git(out, "init", "--quiet", "--bare", str(repo))
    git(repo, "fetch", "--quiet", "--depth=1", "--no-tags", SOURCE, f"{old}:refs/compare/old", f"refs/tags/v{version}:refs/compare/new")
    new = git(repo, "rev-parse", "refs/compare/new^{commit}").decode().strip()
    require(new.startswith(built), f"The app was built from {built}, but the tag v{version} is {new}")
    return repo, new


def differences(repo, old, new, out):
    """One file per area. Returns the overview lines."""
    folder = out / "changes"
    folder.mkdir()
    lines = []
    for area, paths in PATHS.items():
        specs = [":(glob)" + p for p in paths]
        diff = ("diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames")
        (folder / f"{area}.diff").write_bytes(git(repo, *diff, old, new, "--", *specs))
        rows = [r.split("\t", 2) for r in git(repo, *diff, "--numstat", old, new, "--", *specs).decode().splitlines()]
        lines += ["", f"## {area}", "", f"[{area}.diff](changes/{area}.diff)" if rows else "No changes."]
        # A path that T3 moved has no differences to show from then on. Say so instead of looking unchanged.
        lines += [f"- **Not in the new version: `{p}`.** Find where it went and correct PATHS." for p, spec in zip(paths, specs)
                  if not git(repo, *diff, "--name-only", EMPTY, new, "--", spec)]
        lines += [f"- `{name}` +{added} -{gone}" for added, gone, name in rows]
    return lines


def prepare(version, out, platform=sys.platform):
    require(re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?", version), "Give the full T3 version, such as 0.1.16")
    base, known = compared(version)
    home = Path(os.environ.get("T3CODE_HOME", Path.home() / ".t3")).resolve()
    out = new_folder(out, home)
    copy, built = stock_copy(version, out, home, platform)
    repo, new = fetch(version, base["commit"], built, out)
    require(known in (None, new), f"hosts.json has another commit for {version}")
    overview = out / "OVERVIEW.md"
    overview.write_text("\n".join([
        f"# T3 {version} compared with {base['version']}", "",
        f"- Source: {base['commit']} to {new}",
        f"- Stock server: `{copy}`",
        *([] if built else ["- **The server does not name its source commit.** The new commit is that of the release tag."]),
        *differences(repo, base["commit"], new, out), "",
        "## Still to do", "",
        "1. Read the changes. Look for anything that the installer, the queries on T3's database or the owner queue rely on.",
        "2. By hand: run this stock server as a throwaway server with its own home. Update an installation with an open run, route an "
        "event to a thread, and send the thread commands. This script does not do that.",
        "3. Accept the version in a reviewed commit that adds this line to `hosts.json`, then install again:", "",
        "   `" + json.dumps({"version": version, "commit": new}) + "`", ""]))
    print(f"Wrote {overview}\nStill to do by hand: the run on a throwaway server (update, route, commands), then a reviewed commit to hosts.json")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("version", help="The installed T3 version")
    parser.add_argument("--out", type=Path, required=True, help="A new or empty folder for the results")
    args = parser.parse_args()
    os.umask(0o077)
    prepare(args.version, args.out)


if __name__ == "__main__":
    main()
