"""Work out the version numbers and generated lists of a release and print them beside the typed ones. Changes nothing."""
import argparse
from collections import Counter
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

import online
import versions
from setup import GENERATED, HERE, TEST_OUTPUT, config, manifest, require, source_files

NUMBER = re.compile(r"(\bversion:\s*(?:[\w.]+\s*\+\s*)?)(\d+)\b")
EXPORT = r"\bexport const (\w*V){}\b"
STEP = 100_000
CANDIDATE = "releases/" + "0" * 64 + "/"


def assemble(package, overlay, tree):
    """The files of the working copies, without the pins that a finished release also has."""
    parts = [source_files(package / "runtime")] + ([source_files(overlay / "runtime")] if overlay else [])
    for files in parts:
        for name, file in files.items():
            target = tree / name
            require(files is parts[0] or name in GENERATED or not target.exists(), f"Overlay shadows shared source {name}")
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(file.read_bytes())


class Tree:
    """An assembled copy whose version numbers can be changed."""

    def __init__(self, tree):
        self.tree = tree
        files = [f for f in sorted(tree.rglob("*.ts")) if f.relative_to(tree).parts[0] not in ("test", "audit")]
        self.text = {f: f.read_text(newline="") for f in files}
        self.typed = self.numbers()
        places = [(f, m.start(2), int(m[2])) for f, text in self.text.items() for m in NUMBER.finditer(text)]
        self.write({place: place[2] + STEP * n for n, place in enumerate(places, 1)}, {})
        self.place = {}
        for name, number in self.numbers().items():
            index, rest = divmod(number - self.typed[name], STEP)
            require(rest == 0 and 0 < index <= len(places), f"Cannot find the version number of {name} in the sources")
            self.place[name] = places[index - 1]
        self.exports = {}
        for name, (file, _, _) in self.place.items():
            if found := re.findall(EXPORT.format(self.typed[name]), self.text[file]):
                self.exports[name] = found[0]
        self.set(self.typed)

    def numbers(self):
        return {name: v[0] for row in online.inventory(self.tree).values() for name, v in row["definitions"].items()}

    def write(self, literals, renamed):
        for file, text in self.text.items():
            for (_, at, old), new in sorted((x for x in literals.items() if x[0][0] == file), key=lambda x: -x[0][1]):
                text = text[:at] + str(new) + text[at + len(str(old)):]
            for old, new in renamed.items():
                text = re.sub(rf"\b{old}\b", new, text)
            file.write_text(text, newline="")

    def set(self, numbers):
        """Write these numbers, in the names of the exports as well."""
        self.write({place: place[2] + numbers[name] - self.typed[name] for name, place in self.place.items()},
                   {f"{prefix}{self.typed[name]}": f"{prefix}{numbers[name]}" for name, prefix in self.exports.items()})
        require(self.numbers() == {name: numbers[name] for name in self.typed}, "Cannot change the version numbers in the sources")

    def records(self):
        return online.describe(self.tree, manifest(source_files(self.tree)), CANDIDATE)


def highest(current, retained):
    known = {}
    for record in [*current.values(), *retained]:
        for name, (number,) in record["definitions"].items():
            known[name] = max(number, known.get(name, 0))
    return known


def plan(tree, current, retained, published):
    """The lowest numbers that the installer accepts. A raised one is also above the published one."""
    known = highest(current, retained)
    numbers = {name: known.get(name, published.get(name, 0) + 1) for name in tree.typed}
    changed = True
    while changed:
        changed = False
        tree.set(numbers)
        for file, record in tree.records().items():
            if file in current and versions._identity(record) == versions._identity(current[file]):
                continue
            for name in record["definitions"]:
                if name in known and numbers[name] == known[name]:
                    numbers[name] = max(known[name], published.get(name, 0)) + 1
                    changed = True
    versions.advance(current, tree.records(), retained)
    tree.set(tree.typed)
    return known, numbers


def refused(tree, current, retained):
    try:
        versions.advance(current, tree.records(), retained)
    except ValueError as error:
        return str(error)


def leftovers(folders, names, sources):
    """Lines that name an outdated number, {(file, workflow and number): {line}}. names is {name: (number, export prefix or None)}."""
    found = {}
    for folder in folders:
        for root, folders_here, files in os.walk(folder):
            folders_here[:] = sorted(d for d in folders_here if d not in TEST_OUTPUT | {".git", "tree", "__pycache__"})
            for file in (Path(root) / f for f in sorted(files)):
                if file.name in ("WORKFLOWS.md", "runtime.json", "sources.json", "overlay.json", "pnpm-lock.yaml"):
                    continue
                try:
                    text = file.read_text()
                except UnicodeDecodeError:
                    continue
                for name, (old, prefix) in names.items():
                    ways = [rf"(?<![\w-]){re.escape(name)}[\"'`]?\s*[@/,:]?\s*{old}\b"]
                    if prefix:
                        ways.append(rf"\b{prefix}{old}\b")
                    if "test" in file.relative_to(folder).parts and any(word in text for word in (name, sources[name], prefix) if word):
                        ways.append(rf"\bversion\b.{{1,50}}(?<![\w.-]){old}\b(?![.-])")
                    for number, line in enumerate(text.splitlines(), 1):
                        if any(re.search(way, line) for way in ways):
                            found.setdefault((file, f"{name} {old}"), set()).add(number)
    return found


def lists(package, overlay, trees):
    """Each generated list as it should be, beside the committed one."""
    def run(tree, *args):
        return subprocess.check_output(["node", "--no-warnings", *args], cwd=tree)
    for folder, tree in zip((package, overlay), trees):
        for name, args in (("runtime.json", ("audit/check.mjs", "--candidate")), ("WORKFLOWS.md", ("audit/inventory.mjs",))):
            data = run(tree, *args)
            (tree / "audit" / name).write_bytes(data)
            yield folder / "runtime/audit" / name, data, (folder / "runtime/audit" / name).read_bytes()
    yield package / "sources.json", manifest(source_files(trees[0])), config(package / "sources.json")
    if overlay:
        yield overlay / "overlay.json", manifest(source_files(trees[1])), config(overlay / "overlay.json")["assembled"]


def difference(wanted, typed):
    if wanted == typed:
        return []
    if isinstance(wanted, bytes):
        try:
            wanted, typed = json.loads(wanted), json.loads(typed)
        except ValueError:
            wanted, typed = (Counter(data.decode().splitlines()) for data in (wanted, typed))
    changes = [f"{'+' if key not in typed else '-' if key not in wanted else '~'} {key}"
            for key in sorted(wanted.keys() | typed.keys()) if wanted.get(key) != typed.get(key)]
    return changes or ["order or layout"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--overlay", type=Path, help="Checkout with private runtime additions. Its pins may be out of date")
    parser.add_argument("--published", type=Path, help="Package folder of the public main branch. A raised number is above the one used there")
    parser.add_argument("--installed", type=Path, help="Receipt to follow instead of the one of this home")
    args = parser.parse_args()
    home = Path(os.environ.get("T3CODE_HOME", Path.home() / ".t3"))
    receipt = config(args.installed or home / "workflow-safety/installed.json")
    require(receipt.get("format") == 2, "Expected the receipt of an online installation")
    with tempfile.TemporaryDirectory() as folder:
        shared, whole, earlier = (Path(folder).resolve() / name for name in ("shared", "whole", "earlier"))
        assemble(HERE, None, shared)
        trees = [shared]
        if args.overlay:
            assemble(HERE, args.overlay, whole)
            trees.append(whole)
        published = {}
        if args.published:
            assemble(args.published, None, earlier)
            published = Tree(earlier).typed
        main_tree = Tree(trees[-1])
        state = (receipt["current"], receipt["retained"])
        typed, (known, needed) = main_tree.typed, plan(main_tree, *state, published)
        sources = {name: main_tree.place[name][0].name for name in typed}
        low = []
        print(f"{'workflow':32}{'published':>10}{'installed':>10}{'needed':>8}{'typed':>7}")
        for name in sorted(typed):
            has, wants, is_ = known.get(name), needed[name], typed[name]
            word = ("TOO LOW" if is_ < wants else "ALREADY PUBLISHED" if is_ != has and is_ <= published.get(name, 0) else "new" if has is None else "same" if is_ == has
                    else "raised without a change" if wants == has else "ok" if is_ == wants else "ok, higher than needed")
            low += [name] if word.isupper() else []
            print(f"{name:32}{published.get(name, '-'):>10}{has or '-':>10}{wants:>8}{is_:>7}  {word}")
        problem = refused(main_tree, *state)
        print("\nThe installer " + (f"refuses the typed numbers: {problem}" if problem else "accepts the typed numbers"))
        old = {n: (known[n], main_tree.exports.get(n)) for n in typed if n in known and max(typed[n], needed[n]) > known[n]}
        folders = [p for p in (HERE, args.overlay) if p]
        stale = leftovers(folders, old, sources)
        for name, (file, at, _) in main_tree.place.items():
            if typed[name] < needed[name]:
                part = file.relative_to(main_tree.tree)
                source = next(f / "runtime" / part for f in folders if (f / "runtime" / part).exists())
                stale.setdefault((source, f"{name} {typed[name]}"), set()).add(main_tree.text[file].count("\n", 0, at) + 1)
        print("\nLines that name an outdated number" + (". Some may mean the earlier version on purpose" if stale else ": none"))
        for (file, what), lines in sorted(stale.items()):
            print(f"  {os.path.relpath(file)}: {what} in line{'s' * (len(lines) > 1)} {', '.join(map(str, sorted(lines)))}")
        print("\nGenerated lists of the files as they are now")
        for file, wanted, now in lists(HERE, args.overlay, trees):
            changes = difference(wanted, now)
            print(f"  {os.path.relpath(file)}: " + ("up to date" if not changes else f"{len(changes)} entries differ"), *changes[:40], sep="\n      ")
    return 1 if problem or low else 0


if __name__ == "__main__":
    sys.exit(main())
