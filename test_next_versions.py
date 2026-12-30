import contextlib
import io
import json
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch

import next_versions as tool
import online
import setup

FILES = {
    "parent.ts": 'import { shared } from "./lib/shared.ts";\nconst file = new URL("./child.ts", import.meta.url);\n'
                 'export const parentV7 = T3.workflow("parent", { version: 7, payload: shared }, () => {});\n',
    "child.ts": 'import "./lib/leaf.ts";\nT3.workflow("child", { version: 4, payload: {} }, () => {});\n'
                'T3.workflow("child-check", { version: 2, payload: {} }, () => {});\n',
    "offset.ts": 'import { register } from "./lib/pool.ts";\nregister("pool", JSON.parse(`{"version":1}`));\n',
    "lib/pool.ts": 'export const register = (name, options) => T3.workflow(name, { payload: {}, version: options.version + 12 }, () => {});\n',
    "lib/shared.ts": "export const shared = {};\n",
    "lib/leaf.ts": "export const leaf = 1;\n",
    "test/parent.test.mjs": 'const mod = "../parent.ts";\nrun(mod, "parentV7");\nequal(r.opts.version, 7);\nequal(count, 7);\nconst all = ["parent@7", "other-parent@7"];\n',
}


class NextVersions(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.temp = Path(folder.name).resolve()
        self.package = self.temp / "package"
        self.runtime = self.package / "runtime"
        for name, text in FILES.items():
            self.write(name, text)
        (self.runtime / "audit").mkdir()
        for name in ("check.mjs", "inventory.mjs"):
            shutil.copy(setup.HERE / "runtime/audit" / name, self.runtime / "audit")
        self.seal()
        shutil.copytree(self.package, self.temp / "published")
        self.receipt = self.temp / "installed.json"
        self.current = online.describe(self.runtime, setup.manifest(setup.source_files(self.runtime)))
        self.install([])

    def write(self, name, text):
        file = self.runtime / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text)

    def change(self, name, old, new):
        text = (self.runtime / name).read_text()
        self.assertIn(old, text)
        self.write(name, text.replace(old, new))

    def seal(self):
        for name, args in (("runtime.json", ("check.mjs", "--candidate")), ("WORKFLOWS.md", ("inventory.mjs",))):
            data = tool.subprocess.check_output(["node", "--no-warnings", "audit/" + args[0], *args[1:]], cwd=self.runtime)
            (self.runtime / "audit" / name).write_bytes(data)
        (self.package / "sources.json").write_text(json.dumps(setup.manifest(setup.source_files(self.runtime))))

    def install(self, retained):
        self.receipt.write_text(json.dumps(dict(format=2, current=self.current, retained=retained)))

    def run_tool(self, *more):
        before = setup.manifest(setup.source_files(self.package))
        out = io.StringIO()
        with patch.object(tool, "HERE", self.package), patch("sys.argv", ["next_versions.py", "--installed", str(self.receipt), *more]), \
                contextlib.redirect_stdout(out):
            code = tool.main()
        self.assertEqual(setup.manifest(setup.source_files(self.package)), before)
        rows = {w[0]: (w[2], w[3], w[4], " ".join(w[5:])) for w in map(str.split, out.getvalue().split("\n\n")[0].splitlines()[1:])}
        return code, rows, out.getvalue()

    def test_nothing_changed(self):
        code, rows, out = self.run_tool()
        self.assertEqual(code, 0)
        self.assertEqual(rows, {"parent": ("7", "7", "7", "same"), "child": ("4", "4", "4", "same"),
                                "child-check": ("2", "2", "2", "same"), "pool": ("13", "13", "13", "same")})
        self.assertIn("accepts the typed numbers", out)
        self.assertIn("outdated number: none", out)
        self.assertNotIn("differ", out)

    def test_a_changed_library_raises_its_workflows_and_whoever_reads_their_source(self):
        self.change("lib/leaf.ts", "1", "2")
        code, rows, out = self.run_tool()
        self.assertEqual(code, 1)
        self.assertEqual(rows, {"parent": ("7", "8", "7", "TOO LOW"), "child": ("4", "5", "4", "TOO LOW"),
                                "child-check": ("2", "3", "2", "TOO LOW"), "pool": ("13", "13", "13", "same")})
        self.assertIn("refuses the typed numbers", out)
        self.assertIn("parent.test.mjs: parent 7 in lines 2, 3, 5\n", out)
        self.assertIn("parent.ts: parent 7 in line 3\n", out)
        self.assertIn("child.ts: child-check 2 in line 3\n", out)
        self.assertRegex(out, r"sources\.json: 2 entries differ\n +~ audit/runtime\.json\n +~ lib/leaf\.ts")

        self.change("child.ts", "version: 4", "version: 5")
        self.change("child.ts", "version: 2", "version: 3")
        self.assertEqual(self.run_tool()[1]["parent"], ("7", "8", "7", "TOO LOW"))
        self.change("parent.ts", "parentV7", "parentV9")
        self.change("parent.ts", "version: 7", "version: 9")
        code, rows, out = self.run_tool()
        self.assertEqual((code, rows["child"][3], rows["parent"]), (0, "ok", ("7", "8", "9", "ok, higher than needed")))
        self.assertIn("parent.test.mjs: parent 7 in lines 2, 3, 5\n", out)

    def test_other_line_ends_are_a_change(self):
        file = self.runtime / "lib/shared.ts"
        file.write_bytes(file.read_bytes().replace(b"\n", b"\r\n"))
        code, rows, out = self.run_tool()
        self.assertEqual((code, rows["parent"], rows["child"][3]), (1, ("7", "8", "7", "TOO LOW"), "same"))
        self.assertIn("refuses the typed numbers", out)

    def test_repeated_or_reordered_rows_of_a_list(self):
        file = self.runtime / "audit/WORKFLOWS.md"
        rows = file.read_text().splitlines(keepends=True)
        for wrong, expected in ((rows + rows[-1:], "~ "), (rows[:-2] + rows[:-3:-1], "order or layout")):
            file.write_text("".join(wrong))
            out = self.run_tool()[2]
            self.assertRegex(out, r"WORKFLOWS\.md: 1 entries differ\n +" + expected)

    def test_a_number_that_a_library_works_out(self):
        self.change("lib/pool.ts", "payload: {}", "payload: { more: 1 }")
        self.assertEqual(self.run_tool()[1]["pool"], ("13", "14", "13", "TOO LOW"))
        self.change("lib/pool.ts", "+ 12", "+ 13")
        code, rows, _ = self.run_tool()
        self.assertEqual((code, rows["pool"]), (0, ("13", "14", "14", "ok")))

    def test_raised_without_a_change_and_new(self):
        self.change("lib/pool.ts", "+ 12", "+ 13")
        self.write("fresh.ts", 'T3.workflow("fresh", { version: 1, payload: {} }, () => {});\n')
        code, rows, _ = self.run_tool()
        self.assertEqual((code, rows["pool"], rows["fresh"]),
                         (0, ("13", "13", "14", "raised without a change"), ("-", "1", "1", "new")))

    def test_numbers_stay_above_retained_ones(self):
        self.change("lib/shared.ts", "{}", "{ more: 1 }")
        self.change("parent.ts", "version: 7", "version: 8")
        old = {**self.current["parent.ts"], "source": "releases/" + "a" * 64 + "/parent.ts", "definitions": {"parent": [9]}}
        self.install([old])
        code, rows, _ = self.run_tool()
        self.assertEqual((code, rows["parent"]), (1, ("9", "10", "8", "TOO LOW")))
        self.install([])
        self.assertEqual(self.run_tool()[1]["parent"][3], "ok")

    def test_a_raised_number_skips_the_ones_of_the_public_branch(self):
        published = self.temp / "published/runtime"
        for name, old, new in (("parent.ts", "version: 7", "version: 8"), ("child.ts", "version: 4", "version: 5")):
            (published / name).write_text((published / name).read_text().replace(old, new))
        public = ("--published", str(self.temp / "published"))
        code, rows, _ = self.run_tool(*public)
        self.assertEqual((code, {row[3] for row in rows.values()}), (0, {"same"}))
        for number, expected in (("8", (1, "ALREADY PUBLISHED")), ("9", (0, "raised without a change"))):
            self.change("parent.ts", "version: 7", f"version: {number}")
            code, rows, _ = self.run_tool(*public)
            self.assertEqual((code, rows["parent"][3]), expected)
            self.change("parent.ts", f"version: {number}", "version: 7")
        self.change("lib/shared.ts", "{}", "{ more: 1 }")
        self.change("parent.ts", "version: 7", "version: 8")
        self.assertEqual(self.run_tool()[1]["parent"], ("7", "8", "8", "ok"))
        code, rows, out = self.run_tool(*public)
        self.assertEqual((code, rows["parent"], rows["child"][3]), (1, ("7", "9", "8", "TOO LOW"), "same"))
        self.assertIn("accepts the typed numbers", out)

    def test_a_number_that_cannot_be_found(self):
        self.write("offset.ts", 'import "./lib/pool.ts";\nT3.workflow("pool", { payload: {}, ...JSON.parse(`{"version":13}`) }, () => {});\n')
        with self.assertRaisesRegex(ValueError, "Cannot find the version number of pool"):
            self.run_tool()

    def test_a_retired_workflow(self):
        (self.runtime / "offset.ts").unlink()
        self.seal()
        code, rows, out = self.run_tool()
        self.assertEqual(code, 1)
        self.assertIn("not on the list of retired workflows: ['pool']", out)
        self.write("audit/retired.json", '["pool"]')
        self.seal()
        code, rows, out = self.run_tool()
        self.assertEqual(code, 0, out)
        self.assertNotIn("pool", rows)

    def test_an_overlay_with_pins_that_are_out_of_date(self):
        overlay = self.temp / "overlay"
        (overlay / "runtime/audit").mkdir(parents=True)
        (overlay / "runtime/extra.ts").write_text('import "./lib/leaf.ts";\nT3.workflow("extra", { version: 1, payload: {} }, () => {});\n')
        for name in setup.GENERATED:
            (overlay / "runtime" / name).write_text("{}" if name.endswith("json") else "")
        (overlay / "overlay.json").write_text('{"assembled": {}}')
        code, rows, out = self.run_tool("--overlay", str(overlay))
        self.assertEqual((code, rows["extra"], rows["child"][3]), (0, ("-", "1", "1", "new"), "same"))
        self.assertRegex(out, r"overlay/overlay\.json: \d+ entries differ")
        self.assertRegex(out, r"package/sources\.json: up to date")
        (overlay / "runtime/child.ts").write_text("")
        with self.assertRaisesRegex(ValueError, "shadows"):
            self.run_tool("--overlay", str(overlay))


if __name__ == "__main__":
    unittest.main()
