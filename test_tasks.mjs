// The test tasks must be complete: every test file has one, and its inputs hold every file the suite loads.
// Run from the directory that holds turbo.json. Suites live in runtime/ here and in tree/ in a private overlay.
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, matchesGlob, resolve } from "node:path";

const SKIP = /(^|\/)(node_modules|\.git|\.turbo|\.test|__pycache__)(\/|$)/;
const TEST_FILE = /(^|\/)(test_[\w-]+\.(py|mjs)|[\w-]+\.test\.([cm]?[jt]s)|test\/[\w-]+\.py)$/;
const ROOT = "$TURBO_ROOT$/";
const MODULE = /\.[cm]?[jt]s$/;
const PYTHON = process.env.T3WF_PYTHON ?? "python3.15";

function loads(root, file) {
  const found = new Set();
  const code = read(root, file).replace(/\b(from|import|require)\s*(?:(?:\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)\s*)+/g, "$1 ");
  const modules = /\b(?:from|import|require(?:\.resolve)?)\s*\(?\s*(["'`])(\.\.?\/[^"'`]*)\1/g;
  const urls = /\bnew\s+URL\(\s*(["'`])([^"'`]+)\1\s*,\s*import\.meta\.url/g;
  for (const [, , spec] of [...code.matchAll(modules), ...code.matchAll(urls)]) {
    if (/^(?:[a-z]+:|\/)/i.test(spec) || /[\\%*{}\[\]]/.test(spec)) continue;
    const path = join(dirname(file), spec.replace(/[?#].*$/, ""));
    if (!path.startsWith("../") && statSync(join(root, path), { throwIfNoEntry: false })?.isFile()) found.add(path);
  }
  return found;
}

function closure(root, entries, cache) {
  const seen = new Set(entries);
  for (const file of seen) {
    if (!MODULE.test(file)) continue;
    if (!cache.has(file)) cache.set(file, loads(root, file));
    cache.get(file).forEach(f => seen.add(f));
  }
  return seen;
}

const read = (root, path) => readFileSync(join(root, path), "utf8");

function layout(root) {
  const { tree, suites, extraInputs } = JSON.parse(read(root, "suites.json"));
  const files = readdirSync(root, { recursive: true })
    .filter((f) => !SKIP.test(f) && TEST_FILE.test(f))
    .filter((f) => tree === "runtime" || !f.startsWith("runtime/")).sort();
  for (const file of files) {
    const match = /^test\/([\w-]+)\.test\.([cm]?[jt]s)$/.exec(file.slice(tree.length + 1));
    if (!file.startsWith(tree + "/") || !match) continue;
    const name = match[1];
    assert.ok(!Object.hasOwn(suites, name), `Duplicate suite ${name}`);
    suites[name] = { command: `cd ${tree} && node --test --test-reporter=spec test/${name}.test.${match[2]}` };
  }
  const errors = [];
  for (const file of files) {
    const base = file.split("/").at(-1);
    const matches = Object.values(suites).filter(({ command }) =>
      command.split(/[\s/]+/).some((word) => word === base || word + ".py" === base));
    if (matches.length !== 1) errors.push(`${file} has ${matches.length} tasks`);
    else (matches[0].entries ??= []).push(file);
  }

  const generated = new Map(), cache = new Map();
  for (const [name, { command, entries = [], inputs = [], env }] of Object.entries(suites)) {
    assert.match(name, /^[\w-]+$/);
    const paths = new Set(inputs);
    for (const [pattern, more] of Object.entries(extraInputs)) {
      if (matchesGlob(name, pattern)) for (const path of more) paths.add(path);
    }
    for (const path of paths) {
      assert.ok(!path.startsWith("!"), `Use positive inputs for ${name}`);
      if (MODULE.test(path) && !path.includes("*") && existsSync(join(root, path))) entries.push(path);
    }
    const used = closure(root, entries, cache);
    const globs = [...paths].filter(path => path.includes("*"));
    for (const file of used) if (!globs.some(g => matchesGlob(file, g))) paths.add(file);
    const task = { inputs: [...paths].sort().map(f => ROOT + f), env };
    if (paths.has("**")) {
      for (const dir of [".git", "**/node_modules", "**/.turbo", ".test/home", "**/__pycache__"]) {
        task.inputs.push("!" + ROOT + dir + "/**");
      }
    }
    const run = "node ../../.test/reads/run.mjs '" + command.replaceAll("'", "'\\''") + "'";
    const pkg = { name, private: true, scripts: { test: run } };
    generated.set(`suites/${name}/package.json`, pkg);
    generated.set(`suites/${name}/turbo.json`, { extends: ["//"], tasks: { test: task } });
  }
  return { generated, errors };
}

function check(root, write = false) {
  const turbo = JSON.parse(read(root, "turbo.json"));
  assert.deepEqual(turbo.tasks, { test: {} });
  for (const pattern of [".test/reads/*.mjs", ".test/reads/*.py"]) assert.ok(turbo.globalDependencies.includes(pattern), pattern);
  assert.deepEqual(JSON.parse(read(root, "package.json")).scripts ?? {}, {});
  assert.equal(read(root, "pnpm-workspace.yaml").trim(), "packages:\n  - suites/*");
  const { generated, errors } = layout(root);
  const workspace = join(root, "suites");
  if (existsSync(workspace)) for (const name of readdirSync(workspace)) {
    if (!generated.has(`suites/${name}/package.json`)) errors.push(`Unexpected suite suites/${name}`);
  }
  for (const [file, value] of generated) {
    const text = JSON.stringify(value, null, 2) + "\n";
    if (existsSync(join(root, file)) && read(root, file) === text) continue;
    if (!write) errors.push(`Stale or missing ${file}. Run ./test.sh --generate`);
    else {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
  }
  return errors;
}

if (process.argv[2] === "--generate" || process.argv[2] === "--check") {
  const errors = check(process.cwd(), process.argv[2] === "--generate");
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  }
} else {
  test("every test file has one task with complete inputs", () => {
    assert.deepEqual(check(process.cwd()), []);
  });

  function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), "tasks-"));
    t.after(() => rmSync(root, { recursive: true }));
    const put = (file, text) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text); };
    const task = "suites/one/turbo.json";
    put("suites.json", JSON.stringify({ tree: "runtime", suites: {}, extraInputs: {} }));
    put("package.json", "{}");
    put("turbo.json", '{"tasks":{"test":{}},"globalDependencies":[".test/reads/*.mjs",".test/reads/*.py"]}');
    put("pnpm-workspace.yaml", "packages:\n  - suites/*\n");
    const inputs = () => JSON.parse(read(root, task)).tasks.test.inputs;
    return { root, put, task, inputs };
  }

  test("preflight includes sibling URL fixtures", (t) => {
    const { root, put, inputs } = fixture(t);
    put("runtime/test/one.test.mjs", 'new URL("probe.json", import.meta.url)');
    put("runtime/test/probe.json", "{}");
    assert.deepEqual(check(root, true), []);
    assert.ok(inputs().includes(ROOT + "runtime/test/probe.json"));
  });

  test("preflight follows JavaScript and TypeScript helpers through to their leaves", (t) => {
    const { root, put, inputs } = fixture(t);
    for (const ext of ["js", "cjs", "mjs", "ts", "cts", "mts"]) {
      put("runtime/test/one.test.mjs", `import "./probe.${ext}"`);
      put("runtime/test/probe." + ext, 'import "./leaf.mjs"');
      put("runtime/test/leaf.mjs", "");
      assert.deepEqual(check(root, true), []);
      assert.ok(inputs().includes(ROOT + "runtime/test/leaf.mjs"), ext);
    }
  });

  test("preflight rejects partial workspaces and changed root tasks or scripts", (t) => {
    const { root, put } = fixture(t);
    put("runtime/test/one.test.mjs", "");
    put("runtime/test/two.test.mjs", "");
    assert.deepEqual(check(root, true), []);
    for (const [file, text] of [
      ["pnpm-workspace.yaml", "packages:\n  - suites/one\n"],
      ["turbo.json", '{"tasks":{}}'],
      ["turbo.json", '{"tasks":{"test":{}},"globalDependencies":[]}'],
      ["package.json", '{"scripts":{"test":"true"}}'],
    ]) {
      const original = read(root, file);
      put(file, text);
      assert.throws(() => check(root), { name: "AssertionError" }, file);
      put(file, original);
    }
  });

  test("preflight follows re-exports, require and literal dynamic imports", (t) => {
    const { root, put, inputs } = fixture(t);
    put("runtime/test/one.test.mjs", 'export * from /* fixture */ "./bridge.mts";');
    put("runtime/test/bridge.mts", 'await import("./next.cjs?copy");');
    put("runtime/test/next.cjs", 'require("./last.cts");');
    put("runtime/test/last.cts", 'require.resolve("./leaf.js");');
    put("runtime/test/leaf.js", "");
    assert.deepEqual(check(root, true), []);
    assert.ok(inputs().includes(ROOT + "runtime/test/leaf.js"));
  });

  test("the suite cannot pass with undeclared reads, including in child processes", (t) => {
    const { root, put } = fixture(t);
    const runner = resolve(existsSync("test-inputs/run.mjs") ? "test-inputs/run.mjs" : ".test/reads/run.mjs");
    put("runtime/test/one.test.mjs", `
      import fs from "node:fs";
      import { execFileSync } from "node:child_process";
      import assert from "node:assert/strict";
      assert.equal(process.env.NODE_OPTIONS, "--no-warnings");
      const file = "test/probe.json";
      fs.readFileSync(file);
      await import("./helper.mjs");
      process.chdir("test");
      fs.existsSync("missing.json");
      fs.readdirSync("listed");
      execFileSync(process.execPath, ["-e", 'require("fs").readFileSync("child.json")']);
      execFileSync(${JSON.stringify(PYTHON)}, ["-B", "-c", 'import os; assert os.environ["NODE_OPTIONS"] == "--no-warnings"; open("python.json").read(); os.path.exists("absent")']);
    `);
    put("runtime/test/helper.mjs", 'import fs from "node:fs"; fs.readFileSync("test/indirect.json");');
    for (const name of ["probe.json", "indirect.json", "child.json", "python.json", "listed/file"]) put("runtime/test/" + name, "{}");
    const run = (command) => spawnSync(process.execPath, [runner, command], {
      cwd: join(root, "suites/one"), encoding: "utf8", env: { PATH: process.env.PATH, NODE_OPTIONS: "--no-warnings" },
    });
    const command = "cd runtime && node --test test/one.test.mjs";
    assert.deepEqual(check(root, true), []);
    const failed = run(command);
    assert.equal(failed.status, 1, failed.stdout + failed.stderr);
    const paths = ["probe.json", "indirect.json", "child.json", "python.json", "missing.json", "absent", "listed/**"];
    for (const path of paths) assert.ok(failed.stderr.includes("runtime/test/" + path), failed.stdout + failed.stderr);
    const blind = run(`node -e 'require("child_process").execFileSync(process.execPath, ["-e", ""], {env:{}})'`);
    assert.equal(blind.status, 1);
    assert.match(blind.stderr, /without recording/);
    const config = JSON.parse(read(root, "suites.json"));
    config.extraInputs.one = paths.map(path => "runtime/test/" + path);
    put("suites.json", JSON.stringify(config));
    assert.deepEqual(check(root, true), []);
    const passed = run(command);
    assert.equal(passed.status, 0, passed.stdout + passed.stderr);
    const result = run("node -e 'process.stdout.write(\"out\"); process.stderr.write(\"err\"); process.exit(7)'");
    assert.deepEqual([result.status, result.stdout, result.stderr], [7, "out", "err"]);
  });

  function recorded(t, body, command = "node test.mjs") {
    const { root, put } = fixture(t);
    const source = existsSync("test-inputs/run.mjs") ? "test-inputs" : ".test/reads";
    for (const file of ["run.mjs", "record.mjs", "sitecustomize.py"]) put("hooks/" + file, read(source, file));
    put("test.mjs", body);
    put("fixture.txt", "ok");
    put("suites/one/turbo.json", JSON.stringify({ tasks: { test: { inputs: ["test.mjs"] } } }));
    const run = () => spawnSync(process.execPath, [join(root, "hooks/run.mjs"), command], {
      cwd: join(root, "suites/one"), encoding: "utf8", env: { PATH: process.env.PATH, NODE_OPTIONS: "--no-warnings" },
    });
    return { put, run };
  }

  test("recorder rejects inline and file workers even if the caller catches the error", t => {
    for (const args of [`'require("fs").readFileSync("fixture.txt")', {eval:true}`, '"./worker.mjs"']) {
      const { put, run } = recorded(t, `
        import { Worker } from "node:worker_threads";
        try { new Worker(${args}).on("error", () => {}); } catch {}
      `);
      put("worker.mjs", 'import fs from "node:fs"; fs.readFileSync("fixture.txt")');
      const result = run();
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /worker threads/i);
    }
  });

  test("recorder requires each child to acknowledge startup", t => {
    const { put, run } = recorded(t, `
      import { execFileSync } from "node:child_process";
      execFileSync(process.execPath, ["-e", ""]);
      execFileSync(${JSON.stringify(PYTHON)}, ["-B", "-c", "open('fixture.txt').read()"]);
    `);
    put("hooks/sitecustomize.py", "");
    const result = run();
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /missing.*recorder/i);
  });

  test("recorder cannot lose a read when file descriptors run out", t => {
    const { run } = recorded(t, `
      import fs from "node:fs";
      const fds = [];
      try { while (fds.length < 512) fds.push(fs.openSync("/dev/null", "r")); } catch {}
      try { fs.readFileSync("fixture.txt"); } catch {}
      fds.forEach(fd => fs.closeSync(fd));
      fs.readFileSync("fixture.txt");
    `, "ulimit -n 128 && node test.mjs");
    const result = run();
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /undeclared input fixture.txt/);
  });

  test("recorder respects a child's own Node options", t => {
    const { run } = recorded(t, `
      import { execFileSync } from "node:child_process";
      const env = { ...process.env, NODE_OPTIONS: "--require=./missing-module.cjs" };
      execFileSync(process.execPath, ["-p", "true"], { env });
    `);
    const result = run();
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Cannot find module .*missing-module/);
  });

  test("recorder invalidates the run even when a write failure is caught", t => {
    const node = recorded(t, `
      import fs from "node:fs";
      const file = fs.statSync(process.env.SUITE_READS);
      for (let fd = 3; fd < 128; fd++) {
        let stat;
        try { stat = fs.fstatSync(fd); } catch { continue; }
        if (stat?.ino === file.ino && stat.dev === file.dev) { fs.closeSync(fd); break; }
      }
      try { fs.readFileSync("fixture.txt"); } catch {}
    `);
    const python = recorded(t, "", `"${PYTHON}" -B test.py`);
    python.put("test.py", `
import os, sitecustomize
os.close(sitecustomize.fd)
try:
    open("fixture.txt")
except OSError:
    pass
`);
    for (const { run } of [node, python]) {
      const result = run();
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /incomplete suite read trace/i);
    }
  });

  test("recorder keeps child options and observes a Python grandchild's Node launch", t => {
    const { run, put } = recorded(t, `
      import { execFileSync, spawn } from "node:child_process";
      import { once } from "node:events";
      import assert from "node:assert/strict";
      for (const value of ["--trace-warnings", "", undefined]) {
        const env = { ...process.env, NODE_OPTIONS: value };
        const child = execFileSync(process.execPath, ["-p", "process.env.NODE_OPTIONS"], {env});
        assert.equal(child.toString(), String(value) + "\\n");
      }
      const killed = spawn(process.execPath, ["-e", "process.stdin.resume()"]);
      killed.kill("SIGKILL");
      await once(killed, "exit");
      execFileSync(${JSON.stringify(PYTHON)}, ["-B", "child.py"]);
    `);
    put("child.py", `
import os, subprocess
subprocess.run(["node", "-e", """require("fs").readFileSync("@child hidden")"""],
               env=dict(os.environ, NODE_OPTIONS="--trace-warnings"), check=True)
`);
    put("@child hidden", "ok");
    const result = run();
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /undeclared input @child hidden/);
  });

  test("recorder lifetime rejects a detached child after it confirms startup", t => {
    const { run } = recorded(t, `
      import { spawn } from "node:child_process";
      import { once } from "node:events";
      const child = spawn(process.execPath, ["-e",
        'process.stdout.write("started"); setTimeout(() => require("fs").readFileSync("fixture.txt"), 750)'
      ], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
      await once(child.stdout, "data");
      child.stdout.destroy();
      child.unref();
      console.log(child.pid);
    `);
    const result = run();
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /still running/);
    assert.ok(result.stderr.includes(result.stdout.trim()));
  });

  for (const [name, body] of [
    ["failed synchronous spawn", 'assert.equal(cp.spawnSync("/nonexistent/node", []).error.code, "ENOENT")'],
    ["failed synchronous execFile", 'assert.throws(() => cp.execFileSync("/nonexistent/node"), { code: "ENOENT" })'],
    ["failed async spawn", 'assert.equal((await once(cp.spawn("/nonexistent/node"), "error"))[0].code, "ENOENT")'],
    ["failed promisified execFile", 'await assert.rejects(promisify(cp.execFile)("/nonexistent/node"), { code: "ENOENT" })'],
    ["version request", 'assert.match(cp.execFileSync(process.execPath, ["--version"]).toString(), /^v/)'],
  ]) test("recorder lifetime accepts a " + name, t => {
    const { run } = recorded(t, `
      import cp from "node:child_process";
      import { once } from "node:events";
      import { promisify } from "node:util";
      import assert from "node:assert/strict";
      ${body};
    `);
    const result = run();
    assert.equal(result.status, 0, result.stderr);
  });

  test("recorder lifetime accepts a caught Python launch failure", t => {
    const { run } = recorded(t, "", `"${PYTHON}" -B -c '
import subprocess
try:
    subprocess.run(["/nonexistent/python3"])
except FileNotFoundError:
    pass
else:
    raise AssertionError()
'`);
    const result = run();
    assert.equal(result.status, 0, result.stderr);
  });

  test("recorder sees a Python probe that a class keeps as an attribute", t => {
    const { run, put } = recorded(t, "", `"${PYTHON}" -B test.py`);
    put("test.py", `
import os
class Files:
    stat = os.stat
Files().stat("fixture.txt")
`);
    const result = run();
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /undeclared input fixture.txt/);
  });

  test("recorder sees the paths that pathlib checks, lists and opens", t => {
    const { run, put } = recorded(t, "", `"${PYTHON}" -B test.py`);
    put("listed/file", "");
    put("test.py", `
import os
from pathlib import Path
Path("fixture.txt").exists()
Path("missing.txt").is_file()
os.listdir(Path("listed"))
os.close(os.open(Path("opened.txt"), os.O_RDONLY))
`);
    put("opened.txt", "");
    const result = run();
    assert.equal(result.status, 1, result.stderr);
    for (const path of ["fixture.txt", "missing.txt", "listed/**", "opened.txt"]) {
      assert.ok(result.stderr.includes("undeclared input " + path), result.stderr);
    }
  });

  test("recorder lifetime keeps successful parallel, nonzero and signalled children distinct", t => {
    const { run } = recorded(t, `
      import cp from "node:child_process";
      import { once } from "node:events";
      import assert from "node:assert/strict";
      const child = cp.spawn(process.execPath, ["-e", "process.stdin.resume()"]);
      child.kill("SIGKILL");
      await once(child, "exit");
      await Promise.all([0, 7].map(async code => {
        const child = cp.spawn(process.execPath, ["-e", "process.exit(" + code + ")"]);
        assert.equal((await once(child, "exit"))[0], code);
      }));
      assert.throws(() => cp.execFileSync(process.execPath, ["-e", "process.exit(7)"]), { status: 7 });
      cp.execFileSync(${JSON.stringify(PYTHON)}, ["-V"]);
      assert.equal(cp.spawnSync("/nonexistent/node", [], { env: {} }).error.code, "ENOENT");
    `);
    const result = run();
    assert.equal(result.status, 0, result.stderr);
  });

  test("recorder lifetime checks Python and shell descendants before returning", t => {
    for (const [command, args] of [
      [PYTHON, ["-B", "-c", "import time; print('started', flush=True); time.sleep(1)"]],
      ["/bin/sh", ["-c", "node -e 'console.log(1); setTimeout(() => {}, 1000)'"]],
    ]) {
      const { run } = recorded(t, `
        import { spawn } from "node:child_process";
        import { once } from "node:events";
        const proc = spawn(${JSON.stringify(command)}, ${JSON.stringify(args)}, {
          detached: true, stdio: ["ignore", "pipe", "ignore"]
        });
        await once(proc.stdout, "data");
        proc.stdout.destroy();
        proc.unref();
      `);
      const result = run();
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /still running/);
    }
  });

  test("missing suites, changed imports, stale scripts and removed suites", (t) => {
    const { root, put, task, inputs } = fixture(t);
    put("runtime/test/one.test.mjs", 'import "../lib/a.ts";');
    put("runtime/lib/a.ts", "");
    assert.equal(check(root).length, 2);
    assert.deepEqual(check(root, true), []);
    put("runtime/lib/a.ts", 'import { x } from "./x1.ts";');
    put("runtime/lib/x1.ts", "");
    assert.deepEqual(check(root), [`Stale or missing ${task}. Run ./test.sh --generate`]);
    check(root, true);
    assert.ok(inputs().includes(ROOT + "runtime/lib/x1.ts"));
    put("runtime/flow.ts", "");
    put("runtime/test/one.test.mjs", 'const f = new URL("../flow.ts", import.meta.url);');
    check(root, true);
    assert.ok(inputs().includes(ROOT + "runtime/flow.ts"));
    put("runtime/test/one.test.mjs", 'const root = new URL("../", import.meta.url);');
    assert.equal(check(root).length, 1);
    check(root, true);
    assert.deepEqual(inputs(), [ROOT + "runtime/test/one.test.mjs"]);
    put("suites/one/package.json", "{}");
    assert.equal(check(root).length, 1);
    check(root, true);
    put("runtime/test/one.test.mjs", 'const fixture = new URL("support/input.json", import.meta.url);');
    put("runtime/test/support/input.json", "{}");
    check(root, true);
    assert.ok(inputs().includes(ROOT + "runtime/test/support/input.json"));
    put("runtime/test/two.test.mjs", "");
    assert.equal(check(root).length, 2);
    check(root, true);
    rmSync(join(root, "runtime/test/two.test.mjs"));
    assert.deepEqual(check(root), ["Unexpected suite suites/two"]);
    rmSync(join(root, "suites/two"), { recursive: true });
    put("test_unassigned.py", "");
    assert.deepEqual(check(root), ["test_unassigned.py has 0 tasks"]);
    put("suites.json", JSON.stringify({ tree: "runtime", extraInputs: {}, suites: {
      first: { command: "python test_unassigned.py" }, second: { command: "python test_unassigned.py" },
    } }));
    assert.deepEqual(check(root, true), ["test_unassigned.py has 2 tasks"]);
  });
}
