// The test tasks must be complete: every test file has one, and its inputs hold every file the suite loads.
// Run from the directory that holds turbo.json. Suites live in runtime/ here and in tree/ in a private overlay.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, matchesGlob } from "node:path";

const SKIP = /(^|\/)(node_modules|\.git|\.turbo|\.test|__pycache__)(\/|$)/;
const TEST_FILE = /(^|\/)(test_[\w-]+\.(py|mjs)|[\w-]+\.test\.(mjs|ts)|test\/[\w-]+\.py)$/;
const GLOBAL = ["package.json", "turbo.json"];

const covers = (inputs, file) => inputs.some((g) => !g.startsWith("!") && matchesGlob(file, g)) &&
  !inputs.some((g) => g.startsWith("!") && matchesGlob(file, g.slice(1)));

// Files that `file` names in imports and import.meta.url addresses. `whole` when it reads files it does not name.
function loads(root, file) {
  const source = readFileSync(join(root, file), "utf8");
  const found = new Set();
  let whole = false;
  for (const [, quote, spec] of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\bnew\s+URL\(\s*)(["'`])(\.\.?\/[^"'`]*)\1/g)) {
    const path = join(dirname(file), spec.replace(/[?#].*$/, ""));
    if (quote === "`" && spec.includes("${")) whole = true;
    else if (/\.\w+$/.test(path)) { if (existsSync(join(root, path))) found.add(path); }
    else whole = true;
  }
  return { found, whole };
}
function closure(root, entry) {
  const seen = new Set([entry]);
  let whole = false;
  for (const file of seen) {
    if (!/\.(ts|mjs)$/.test(file)) continue;
    const next = loads(root, file);
    // Only a test reads the whole tree. A library names a sibling folder for its installed location.
    if (file.includes("/test/")) whole ||= next.whole;
    next.found.forEach((f) => seen.add(f));
  }
  return { files: [...seen], whole };
}

export function problems(root) {
  const read = (name) => JSON.parse(readFileSync(join(root, name), "utf8"));
  const { scripts } = read("package.json");
  const { tasks, globalDependencies = [] } = read("turbo.json");
  const tree = existsSync(join(root, "tree")) ? "tree" : "runtime";
  const out = [];
  for (const name of Object.keys(scripts)) {
    if (!tasks[name]) out.push(`${name} has no task`);
    if (!tasks.test.dependsOn.includes(name)) out.push(`${name} is not part of the test task`);
  }
  for (const name of tasks.test.dependsOn) if (!scripts[name]) out.push(`${name} has no script`);
  const files = readdirSync(root, { recursive: true })
    .filter((f) => !SKIP.test(f) && TEST_FILE.test(f))
    .filter((f) => tree === "runtime" || !f.startsWith("runtime/")).sort(); // an overlay's own runtime/ is tested in tree/
  for (const file of files) {
    const base = file.split("/").at(-1);
    const names = Object.keys(scripts).filter((n) => scripts[n].split(/[\s/]+/).some((word) => word === base || word + ".py" === base));
    if (names.length !== 1) { out.push(`${file} has ${names.length} tasks`); continue; }
    const inputs = [...tasks[names[0]]?.inputs ?? [], ...globalDependencies, ...GLOBAL];
    const { files: used, whole } = /\.(ts|mjs)$/.test(file) ? closure(root, file) : { files: [file], whole: false };
    for (const f of used) if (!covers(inputs, f)) out.push(`${names[0]} loads ${f} outside its inputs`);
    if (whole && !(inputs.includes(tree + "/**") && !inputs.some((g) => g.startsWith("!")))) out.push(`${names[0]} reads the tree and needs ${tree}/** as input`);
  }
  return out;
}

test("every test file has one task with complete inputs", () => assert.deepEqual(problems(process.cwd()), []));

test("a missing task, an import outside the inputs and a scan of the tree are reported", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tasks-"));
  t.after(() => rmSync(root, { recursive: true }));
  const put = (file, text) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text); };
  const inputs = ["runtime/test/one.test.mjs", "runtime/lib/**", "!runtime/lib/x*.ts"];
  put("package.json", JSON.stringify({ scripts: { "test:one": "node --test test/one.test.mjs" } }));
  put("turbo.json", JSON.stringify({ tasks: { test: { dependsOn: ["test:one"] }, "test:one": { inputs } } }));
  put("runtime/lib/a.ts", 'import { x } from "./x1.ts";');
  put("runtime/lib/x1.ts", "");
  put("runtime/flow.ts", "");
  put("runtime/test/one.test.mjs", 'import "../lib/a.ts";');
  assert.deepEqual(problems(root), ["test:one loads runtime/lib/x1.ts outside its inputs"]);
  put("runtime/lib/a.ts", "");
  put("runtime/test/one.test.mjs", 'const f = new URL("../flow.ts", import.meta.url);');
  assert.deepEqual(problems(root), ["test:one loads runtime/flow.ts outside its inputs"]);
  put("runtime/test/one.test.mjs", 'const root = new URL("../", import.meta.url);');
  assert.deepEqual(problems(root), ["test:one reads the tree and needs runtime/** as input"]);
  put("runtime/test/one.test.mjs", "");
  assert.deepEqual(problems(root), []);
  put("runtime/test/two.test.mjs", "");
  assert.deepEqual(problems(root), ["runtime/test/two.test.mjs has 0 tasks"]);
});
