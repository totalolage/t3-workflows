"""Install immutable workflow sources without stopping a T3 server or its worker."""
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
import time
import uuid

import versions
from setup import (HERE, build, config, current, directory, exact, loopback_primary, manifest, require,
                   source_files, verify)

ENTRY = "online.ts"
AUDIT = "audit/runtime.json"
STATE = "audit/online.json"
PENDING = "online-pending.json"
HOSTS = ("0.1.16", "0.1.17")
CONTROL = "support/worker/control.mjs"


def encoded(data):
    return (json.dumps(data, sort_keys=True, indent=2) + "\n").encode()


def digest(data):
    return hashlib.sha256(encoded(data)).hexdigest()


def sync_dir(folder):
    fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def persist(tree):
    """Make the backup and release durable before publishing their references."""
    for folder, _, names in os.walk(tree, topdown=False):
        for name in names:
            with (Path(folder) / name).open("rb") as file:
                os.fsync(file.fileno())
        sync_dir(folder)


def atomic(file, data, scratch):
    """Work outside the watched directory until the rename."""
    with tempfile.NamedTemporaryFile(dir=scratch, delete=False) as out:
        out.write(data)
        out.flush()
        os.fsync(out.fileno())
    os.replace(out.name, file)
    sync_dir(file.parent)


def identity(root):
    directory(root)
    directory(root / "userdata")
    directory(root / "workflow-safety", private=True)
    s = config(root / "userdata/server-runtime.json")
    # A Linux service may listen on 0.0.0.0 while publishing its loopback origin.
    require(s.get("serverVersion") in HOSTS and loopback_primary(s)
            and type(s.get("pid")) is int and s["pid"] > 1
            and type(s.get("port")) is int and 0 < s["port"] < 65536
            and s.get("origin") == f"http://127.0.0.1:{s['port']}", "Expected the tested local T3 server")
    os.kill(s["pid"], 0)
    require(config(root / "userdata/settings.json").get("workflowsEnabled") is True,
            "The live T3 server is no longer enabled")
    return s


class RegistryUnavailable(ValueError):
    """T3 did not answer in time. This says nothing about the registrations."""


def registry(root, server):
    require(identity(root) == server, "T3 changed during update")
    try:
        result = subprocess.run(["node", str(HERE / "registry.mjs"), str(root), str(server["pid"]), str(server["port"])],
                                env={**os.environ, "T3CODE_HOME": str(root)}, capture_output=True, timeout=65)
    except subprocess.TimeoutExpired:
        result = None
    if result is None or result.returncode != 0:
        raise RegistryUnavailable("Could not read the stock T3 registry")
    state = json.loads(result.stdout)
    require(state.get("enabled") is True and state.get("problem") is False,
            "T3 reported a workflow definition problem")
    return state


def labels(entries):
    return sorted(f"{k}@{v[0]}" for row in entries for k, v in row["definitions"].items())


def confirmed(root, server, entries, *, previous=None, publishing=False):
    """Compare the live registry, including triggers. A CLI write is never a receipt."""
    names = labels(entries.values())
    triggers = sorted(t for row in entries.values() for t in row["triggers"])
    deadline = time.monotonic() + (120 if publishing else 40)
    while True:
        try:
            state = registry(root, server)
        except RegistryUnavailable:
            # A busy computer can delay the answer. The files are in place, so ask again.
            if not publishing or time.monotonic() >= deadline:
                raise
            time.sleep(2)
            continue
        if (state["names"] == names and state["triggered"] == triggers
                and (previous is None or state["revision"] > previous)):
            return state["revision"]
        require(publishing and time.monotonic() < deadline,
                "T3 has not confirmed the expected registrations and triggers")
        time.sleep(0.5)


def end_handlers(active, retained):
    return {tag for row in [*active.values(), *retained] for tag in row["cleanup"]}


def checked_db(root, *, pruning, handlers):
    """Keep the original handlers for runs, waits, pool allocations and queued work."""
    file = root / "userdata/statev2.sqlite"
    require(stat.S_ISREG(file.lstat().st_mode), "Missing local run history")
    db = sqlite3.connect(file.as_uri() + "?mode=ro", uri=True, timeout=8)
    try:
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        needed = set()
        for name, version, tag in db.execute(
                "SELECT workflow,version,engine_tag FROM workflow_runs WHERE ended_at IS NULL"):
            require(tag == f"{name}@{version}", "Unexpected workflow identity")
            needed.add(tag)
        if handlers:
            # Stock 0.1.16 runsToEnd schedules up to five attempts after
            # cancellation. Never collect a final attempt still in flight.
            for tag, in db.execute("""
                    SELECT DISTINCT r.engine_tag FROM workflow_runs r
                    LEFT JOIN workflow_steps s ON s.run_id = r.run_id AND s.name = 'onEnd'
                    WHERE r.status = 'cancelled'
                      AND (s.status IS NULL OR s.status = 'running'
                           OR (s.status != 'completed' AND s.attempts < 5))"""):
                if tag in handlers:
                    needed.add(tag)
        for table in ("workflow_waits", "workflow_pool_places"):
            require(db.execute(f"SELECT 1 FROM {table} h LEFT JOIN workflow_runs r USING(run_id) "
                               "WHERE r.run_id IS NULL OR r.ended_at IS NOT NULL LIMIT 1").fetchone() is None,
                    "Unresolved workflow journal reference")
        if db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='cluster_messages'").fetchone():
            for kind, clock_owner in db.execute("""
                    SELECT DISTINCT m.entity_type, r.engine_tag FROM cluster_messages m
                    LEFT JOIN workflow_runs r ON m.entity_type = 'Workflow/-/DurableClock'
                      AND r.run_id = m.entity_id
                    WHERE m.entity_type GLOB 'Workflow/*' AND m.processed IS NOT 1"""):
                tag = kind[len('Workflow/'):]
                if tag == "-/DurableClock":
                    if clock_owner is not None:
                        needed.add(clock_owner)
                    elif pruning:
                        return None
                else:
                    needed.add(tag)
        else:
            require(db.execute("SELECT 1 FROM workflow_runs LIMIT 1").fetchone() is None,
                    "Missing scheduler history")
        return needed
    finally:
        db.close()


def inventory(tree, *opts):
    # Inspect old flat installations with the current reader as well. Their
    # original inventories did not record which definitions have an onEnd.
    return json.loads(subprocess.check_output(
        ["node", "--no-warnings", HERE / "runtime/audit/inventory.mjs", "--json", *opts],
        cwd=tree, timeout=45))


def describe(tree, hashes, prefix=""):
    require(not any(k.casefold() in (ENTRY, STATE) or k.casefold().startswith("releases/") for k in hashes),
            "Reserved release path")
    data = inventory(tree)
    require(data and set(data) == {s for s in hashes if "/" not in s and s.endswith(".ts")},
            "Incomplete source inventory")
    records = {}
    for key, row in data.items():
        closure = {key, *row["dependencies"]}
        require(closure <= hashes.keys(), "An import is outside the verified package")
        # A workflow may obtain a child version by reading its sibling source
        # without importing it (which would register that sibling twice).
        requires = set()
        for path in sorted(closure):
            for other in re.findall(r"""new\s+URL\(\s*["']\./([^"'\\]+)["']\s*,\s*import\.meta\.url\s*\)""",
                                    (tree / path).read_text()):
                sibling = (Path(path).parent / other).as_posix()
                closure.add(sibling)
                if sibling in data:
                    requires.update(labels([data[sibling]]))
        require(closure <= hashes.keys(), "An import is outside the verified package")
        # A helper change is a code change even when the entrypoint text is identical.
        records[key] = dict(source=prefix + key, digest=digest({k: hashes[k] for k in closure}),
                            definitions=row["definitions"], triggers=row["triggers"],
                            cleanup=row.get("cleanup", []), requires=sorted(requires))
    return records


# Only the primary calls startupDelay. These are the exact reviewed
# preflight functions before and after the host gained worker diagnostics.
# Compare every other byte of the shared module, including all reservation,
# spend, proof and recovery code. Even an extra line in preflight is drift.
HOST_PREFLIGHT = {
    "2cefd2863b4674ec3bb1eb430f8193d77c21b5b56804a255e2495320395f3bb5",
    "016033ee223f2b0fc3fb562c9bb737792812444d07989e303f172d0963988c0d",
}


def worker_budget(source):
    start = source.find(b"  async function startupDelay(")
    end = source.find(b"  function reserve(", start)
    if start >= 0 and end > start and hashlib.sha256(source[start:end]).hexdigest() in HOST_PREFLIGHT:
        return b"reviewed:" + source[:start] + source[end:]
    return b"other:" + source


# The launcher runs the root control file. The running worker loaded its copy at
# startup and never reloads it. Only the switch from one of these reviewed
# copies to CONTROL_AFTER is allowed. The first checked the primary's version,
# the second its process and route, the third added the full stop.
# CONTROL_AFTER also works while the worker is not running.
# A newer copy needs the worker files next to it and has no online path.
CONTROL_BEFORE = ("9140f40834cbfd4e16cb94315f70d318099fb5e95c25eb44bf80e2e79ce4c229",
                  "8c67645fde56d740aa5ff35384815f88d871dc0c5dd1886667557f4b14f078aa",
                  "f3db2ca6cf4b8664067727b5c2fdb4de35fad74da93501d7352e10dfd17f88dc")
CONTROL_AFTER = "b42c48ed6e80c7c3685260d0ac3e5ceb51ebec5bee4253430d6ceb0ef441ef36"


def compatible_control(before, candidate):
    return before == candidate or before in CONTROL_BEFORE and candidate == CONTROL_AFTER


def compatible_worker(before, candidate):
    """The long-lived relay stays on the installation's original control code."""
    def interface(tree):
        pins = manifest(source_files(tree / "support"))
        for path in ("machine-load.ts", "network-v1.ts", "quota-events.ts", "quota-v1.ts",
                     "retirement-registry.ts", "worker-evidence-v1.ts", "worker-v1.ts"):
            pins["lib/" + path] = hashlib.sha256((tree / "lib" / path).read_bytes()).hexdigest()
        # The worker imports only the ledger and transport classifiers. The
        # host-only agent and reconnect wrappers can gain presentation hooks.
        for path, end in (("model-budget-v1.ts", "guardedAgent"), ("reconnect-v1.ts", "reconnectingSteps")):
            source = (tree / "lib" / path).read_bytes().removeprefix(b'import type { StatusReporter } from "./status1.ts";\n')
            body, sep, _ = source.partition(f"\nexport function {end}(".encode())
            require(sep, "Unsupported worker interface")
            if path == "model-budget-v1.ts":
                body = worker_budget(body)
            pins["lib/" + path] = hashlib.sha256(body).hexdigest()
        return pins
    old, new = interface(before), interface(candidate)
    control = CONTROL.removeprefix("support/")
    if compatible_control(old.get(control), new.get(control)):
        new[control] = old.get(control)
    exact(old, new, "Worker interface, keep this server on its current release")


def copy_checked(tree, dest, files):
    dest.mkdir(mode=0o700)
    for name in sorted(files):
        target = dest / name
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        shutil.copy2(tree / name, target)
    exact(manifest(source_files(dest)), files, "Staged copy")


def layout(active, retained):
    return dict(active=sorted(e["source"] for e in active.values()), draining=sorted(e["source"] for e in retained))


def entrypoints(index):
    return "".join(f'import "./{path}";\n' for path in sorted(index["active"] + index["draining"])
                   if "/" in path).encode()


def audit_hashes(files):
    return {k: v for k, v in files.items() if not k.endswith(".md") and k.split("/")[0] not in ("audit", "test")}


def guides(files):
    """Keep operator instructions in the installation root current, including after cleanup."""
    return {path: h for path, h in files.items() if path.endswith(".md") and
            ("/" not in path or Path(path).parent == Path("audit")) and path != "audit/WORKFLOWS.md"}


def check_plan(tree, release):
    active, retained = release["current"], release["retained"]
    versions.prune(active, retained, set())
    require(config(tree / STATE) == layout(active, retained), "Unexpected release map")
    require((tree / ENTRY).read_bytes() == entrypoints(layout(active, retained)), "Unexpected online module")
    verify(tree, release["files"])
    expected = {r["source"]: (r["definitions"], r["triggers"], r["cleanup"]) for r in [*active.values(), *retained]}
    loaded = inventory(tree, "--loaded")
    require({k: (r["definitions"], r["triggers"], r.get("cleanup", [])) for k,r in loaded.items()} == expected,
            "Entrypoint inventory mismatch")


def planned_files(before, expected, active, retained):
    """Derive every source hash from the previous receipt and the selected package."""
    index = layout(active, retained)
    live = {*index["active"], *index["draining"]}
    folders = {str(Path(path).parent) for path in live if "/" in path}
    files = {path: h for path, h in before["files"].items()
             if (not path.startswith("releases/") or "/".join(path.split("/")[:2]) in folders)
             and ("/" in path or not path.endswith(".ts") or path in live)}
    if expected is not None:
        key = digest(expected)
        if not before["files"]:
            files.update({p: h for p, h in expected.items() if "/" in p or not p.endswith(".ts")})
        files.update({f"releases/{key}/{path}": h for path, h in expected.items()})
        files["audit/inventory.mjs"] = expected["audit/inventory.mjs"]
        # Recovery derives the same plan, so check the transition here as well.
        require(compatible_control(files.get(CONTROL), expected[CONTROL]), "Unreviewed worker control change")
        files[CONTROL] = expected[CONTROL]
        files.update(guides(expected))
    files[STATE] = digest(index)
    files[ENTRY] = hashlib.sha256(entrypoints(index)).hexdigest()
    files[AUDIT] = digest(audit_hashes(files))
    # One generated Markdown table is verified separately against the
    # registrations captured by the pinned inventory script.
    del files["audit/WORKFLOWS.md"]
    return files


def verify_inputs(tree, before, expected, active, retained):
    versions.prune(active, retained, set())
    files = manifest(source_files(tree))
    files.pop("audit/WORKFLOWS.md", None)
    exact(files, planned_files(before, expected, active, retained), "Unexpected staged sources")


def prepare(backup, before, stage, expected, active, retained, removed):
    """Only copy preverified inputs. Derive the combined seal before exposing any code."""
    prior = before["files"]
    plan = backup / "plan"
    copy_checked(backup / "runtime", plan, prior)
    if stage is not None:
        key = digest(expected)
        if not prior:
            # Empty, enabled server. Put the control files at the usual paths.
            for path in sorted(expected):
                if "/" not in path and path.endswith(".ts"):
                    continue
                target = plan / path
                target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                shutil.copy2(stage / path, target)
        releases = plan / "releases"
        releases.mkdir(mode=0o700, exist_ok=True)
        copy_checked(stage, releases / key, expected)
        for path in ("audit/inventory.mjs", CONTROL):
            shutil.copy2(stage / path, plan / path)
        for path in guides(expected):
            shutil.copy2(stage / path, plan / path)
    else:
        key = before["release"]
    for path in {r["source"] for r in removed}:
        if "/" not in path:
            (plan / path).unlink()
    keep = {r["source"].split("/")[1] for r in [*active.values(), *retained] if "/" in r["source"]}
    for folder in (plan / "releases").iterdir():
        if folder.name not in keep:
            shutil.rmtree(folder)
    index = layout(active, retained)
    (plan / STATE).write_bytes(encoded(index))
    (plan / ENTRY).write_bytes(entrypoints(index))
    sources = planned_files(before, expected, active, retained)
    (plan / AUDIT).write_bytes(encoded(audit_hashes(sources)))
    verify_inputs(plan, before, expected, active, retained)
    (plan / "audit/WORKFLOWS.md").write_bytes(subprocess.check_output(
        ["node", "--no-warnings", "audit/inventory.mjs"], cwd=plan, timeout=45))
    result = dict(files=manifest(source_files(plan)), release=key, current=active, retained=retained,
                  previous=backup.name, format=2)
    check_plan(plan, result)
    return result


def is_release(name):
    return re.fullmatch(r"releases/[a-f0-9]{64}", name) is not None


def write_needed(tree, before, after):
    """The only recoverable partial state is a mix of the two sealed trees."""
    seen = manifest(source_files(tree, checkout=True))
    for k in before.keys() | after.keys() | seen.keys():
        require(seen.get(k) in (before.get(k), after.get(k))
                and (k in before or k in after), f"Concurrent source change at {k}")
    return {k for k in set(seen) | set(after) if seen.get(k) != after.get(k)}


def verify_journal(root, target, *, removing_from=None):
    # Check the handlers we propose removing, including on recovery.
    source = removing_from or target
    needs = checked_db(root, pruning=removing_from is not None,
                       handlers=end_handlers(source["current"], source["retained"]))
    require(needs is not None, "A timer has no known owner. Leave this release in place")
    versions.prune(target["current"], target["retained"], needs)


def finish(root, server, journal, expected, *, revision=None):
    try:
        commit(root, server, journal, expected, revision=revision)
    except Exception:
        # A newly queued delivery can veto cleanup between planning and
        # publication. Only abandon an untouched prune, never a partial one.
        if journal["pruning"]:
            safety = root / "workflow-safety"
            before = journal["before"]
            marker = safety / PENDING
            if (marker.exists() and config(marker) == journal
                    and config(safety / "installed.json") == before
                    and manifest(source_files(root / "workflows", checkout=True)) == before["files"]):
                marker.unlink()
                sync_dir(safety)
        raise


def commit(root, server, journal, expected, *, revision=None):
    """Finish an already pinned change. Never blindly roll a visible version back."""
    safety, tree = root / "workflow-safety", root / "workflows"
    receipt = safety / "installed.json"
    before, after = journal["before"], journal["after"]
    require(re.fullmatch("previous-[0-9a-f]{32}", after["previous"]), "Invalid backup")
    backup = safety / after["previous"]
    directory(backup, private=True)
    plan = backup / "plan"
    installed = config(receipt) if os.path.lexists(receipt) else {"files": {}}
    require(installed in (before, after), "Another installation changed the receipt")
    require(config(backup / ".previous-receipt") == before, "Backup receipt changed")
    exact(manifest(source_files(backup / "runtime")), before["files"], "Backup")
    verify_inputs(plan, before, expected, after["current"], after["retained"])
    check_plan(plan, after)
    if installed == after:
        check_plan(tree, after)
        confirmed(root, server, after["current"])
        verify_journal(root, after)
        marker = safety / PENDING
        marker.unlink()
        sync_dir(safety)
        print("Confirmed the previous publication")
        return
    changes = write_needed(tree, before["files"], after["files"])
    pruning = journal["pruning"]
    # After an interrupted update this may be a fresh server. If the root
    # module is still to be published, observe this server's own baseline.
    if revision is None and any("/" not in k and k.endswith(".ts") for k in changes):
        revision = registry(root, server)["revision"]
    # Nothing placed here can be loaded until the single root module imports it.
    releases = tree / "releases"
    releases.mkdir(mode=0o700, exist_ok=True)
    directory(releases, private=True)
    if not pruning:
        key = after["release"]
        require(is_release("releases/" + key), "Invalid release path")
        if not os.path.lexists(releases / key):
            incoming = Path(tempfile.mkdtemp(dir=backup)) / "release"
            copy_checked(plan / "releases" / key, incoming, expected)
            persist(incoming)
        else:
            exact(manifest(source_files(releases / key)), expected, "Incomplete published release")
            incoming = None

    # Prepare the small set of atomic renames outside the watched tree.
    staged = Path(tempfile.mkdtemp(dir=backup))
    operations = []
    for name in sorted(changes - {ENTRY, AUDIT}) + [AUDIT, ENTRY]:
        if name not in changes or name.startswith("releases/"):
            continue
        target = tree / name
        if name not in after["files"]:
            require(pruning and "/" not in name and name.endswith(".ts"), "Unexpected removal")
            operations.append((target, staged / ("removed-" + name)))
            continue
        temp = staged / name
        temp.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        shutil.copy2(plan / name, temp)
        require(hashlib.sha256(temp.read_bytes()).hexdigest() == after["files"][name], "Staging changed")
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        operations.append((temp, target))
    persist(staged)
    require(write_needed(tree, before["files"], after["files"]) == changes, "Live files changed")
    require(identity(root) == server, "Server changed before publication")
    verify_journal(root, after, removing_from=before if pruning else None)
    if not pruning and incoming is not None:
        incoming.rename(releases / after["release"])
        sync_dir(releases)
    for src, dest in operations:
        os.replace(src, dest)
    sync_dir(releases)
    sync_dir(tree / "audit")
    sync_dir((tree / CONTROL).parent)
    sync_dir(tree)

    # Deletion is a separate operation. Keep every previously referenced
    # module on disk until T3 confirms removal of its root imports.
    confirmed(root, server, after["current"], previous=revision, publishing=True)
    verify_journal(root, after, removing_from=before if pruning else None)
    if pruning:
        for folder in sorted({"/".join(name.split("/")[:2]) for name in changes if name.startswith("releases/")}):
            require(is_release(folder) and not any(k.startswith(folder + "/") for k in after["files"]),
                    "Unexpected removal from live release")
            (tree / folder).rename(staged / Path(folder).name)
    check_plan(tree, after)
    require(identity(root) == server, "Server changed during publication")
    atomic(receipt, encoded(after), safety)
    (safety / PENDING).unlink()
    sync_dir(safety)
    print(f"Verified online release {after['release']}. Previous source in {backup}")


def upgrade(root, *, files=None, expected=None, adopt=None):
    pruning = files is None
    tree, safety = root / "workflows", root / "workflow-safety"
    server = identity(root)
    require(not adopt, "Only an exact managed installation or an empty home can be updated online")
    require(not os.path.lexists(safety / "install.lock"), "Another installation is in progress")
    tree.mkdir(mode=0o700, exist_ok=True)
    directory(tree)
    require(tree.stat().st_dev == safety.stat().st_dev, "Use a single local filesystem")
    marker, receipt = safety / PENDING, safety / "installed.json"
    if os.path.lexists(marker):
        journal = config(marker)
        require(journal["pruning"] is pruning, "Repeat the interrupted operation first")
        if not pruning:
            require(journal["after"]["release"] == digest(expected), "Resume with the same verified release")
        return finish(root, server, journal, expected)
    actual = current(tree, safety, None)
    before = config(receipt) if os.path.lexists(receipt) else {"files": {}}
    require(before["files"] == actual, "Installation receipt changed")
    if "format" in before:
        require(before["format"] == 2, "Unsupported managed installation")
        check_plan(tree, before)
        active, retained = before["current"], before["retained"]
    elif actual:
        verify(tree, actual)
        active, retained = describe(tree, actual), []
    else:
        require(server["serverVersion"] == "0.1.16", "A first installation requires T3 0.1.16")
        active, retained = {}, []
    initial = confirmed(root, server, active)
    needs = checked_db(root, pruning=pruning, handlers=end_handlers(active, retained))
    if needs is None:
        print("A pending clock has no known owner. Kept all earlier definitions")
        return
    keep, remove = versions.prune(active, retained, needs)
    with tempfile.TemporaryDirectory(dir=safety) as folder:
        stage = None
        if pruning:
            if not remove:
                print("No releases can be removed yet" if keep else "No earlier releases to remove")
                return
            retained = keep
        else:
            remove = []
            stage = Path(folder) / "runtime"
            build(stage, files, expected)
            if actual:
                compatible_worker(tree, stage)
            chosen = describe(stage, expected, f"releases/{digest(expected)}/")
            latest, retained = versions.advance(active, chosen, retained)
            if active == latest:
                print("Already serving the requested workflow versions")
                return
            active = latest
        backup = safety / ("previous-" + uuid.uuid4().hex)
        backup.mkdir(mode=0o700)
        copy_checked(tree, backup / "runtime", actual)
        after = prepare(backup, before, stage, expected, active, retained, remove)
    exact(current(tree, safety, None), actual, "Live files changed during staging")
    if os.path.lexists(receipt):
        require(config(receipt) == before, "Concurrent receipt change")
    # A revision change between snapshots can signal another writer.
    require(confirmed(root, server, before.get("current", {}) if "format" in before else
                      (describe(tree, actual) if actual else {})) == initial, "T3 reloaded during staging")
    verify_journal(root, after, removing_from=before if pruning else None)
    journal = dict(before=before, after=after, pruning=pruning)
    atomic(backup / ".previous-receipt", encoded(before), backup)
    persist(backup)
    atomic(marker, encoded(journal), safety)
    finish(root, server, journal, expected, revision=initial)


def update(root, files, expected, adopt=None):
    upgrade(root, files=files, expected=expected, adopt=adopt)


def cleanup(root):
    from setup import install_guard
    with install_guard(root):
        upgrade(root)
