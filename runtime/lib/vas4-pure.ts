// Pure helpers for validate-at-sha: reading counts and false passes out of a validation log, and the verdict.
// No Effect, no I/O, so the test suite imports them directly.

export type Counts = { passed: number; failed: number; skipped: number; total: number };
// noTests: one entry per run that found no test files and chose to exit 0. `named` says it was given a file name filter or
// a project, so a requested target matched nothing.
export type NoTests = { name: string; line: string; named: boolean };
export type Parsed = { tests: Counts | null; tasks: Counts | null; falsePasses: string[]; noTests: NoTests[]; vitestPassed: boolean };

const n = (s: string | undefined) => (s === undefined ? 0 : Number(s));
const add = (a: Counts | null, b: Counts): Counts =>
  a === null ? b : { passed: a.passed + b.passed, failed: a.failed + b.failed, skipped: a.skipped + b.skipped, total: a.total + b.total };
// Terminal colour codes would split the summary lines the patterns look for.
export const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");

const pick = (line: string, word: RegExp) => {
  const m = word.exec(line);
  return m ? Number(m[1]) : undefined;
};

// pnpm -r / nx prefix each output line with the package and script ("apps/x test: ", "x:test: ").
const PREFIX = /^(\S+?(?:\s+[\w:.-]+)?):\s(?=\s*\S)/;
const unprefix = (line: string) => line.replace(PREFIX, "");
const NO_TEST_FILES = /^\s*No test files found, exiting with code 0\s*$/;

// Every summary line in the log is added up, because a monorepo run prints one per package. Fed line by line, so a
// large log never has to be held in memory.
export const createParser = () => {
  let tests: Counts | null = null;
  let tasks: Counts | null = null;
  let vitestPassed = false;
  let nodeTest: Partial<Record<"pass" | "fail" | "skipped" | "todo" | "tests", number>> | null = null;
  const falsePasses: string[] = [];
  const noTests: { source: string; name: string; line: string }[] = [];
  const named = new Set<string>();
  const directories = new Map<string, string>();
  const flag = (s: string) => { const t = s.slice(0, 300); if (falsePasses.length < 50 && !falsePasses.includes(t)) falsePasses.push(t); };

  const feedOne = (line: string) => {
    // vitest: " Tests  12 passed | 1 failed | 2 skipped (15)"
    let m = /^\s*Tests\s{2,}(.*)\((\d+)\)\s*$/.exec(line);
    if (m && !/Test Files/.test(line)) {
      const passed = pick(m[1], /(\d+) passed/) ?? 0;
      if (passed > 0) vitestPassed = true;
      tests = add(tests, { passed, failed: pick(m[1], /(\d+) failed/) ?? 0, skipped: (pick(m[1], /(\d+) skipped/) ?? 0) + (pick(m[1], /(\d+) todo/) ?? 0), total: Number(m[2]) });
      return true;
    }
    // jest: "Tests:       1 failed, 2 skipped, 12 passed, 15 total"
    m = /^\s*Tests:\s+(.*\d+ total)\s*$/.exec(line);
    if (m) {
      tests = add(tests, { passed: pick(m[1], /(\d+) passed/) ?? 0, failed: pick(m[1], /(\d+) failed/) ?? 0, skipped: (pick(m[1], /(\d+) skipped/) ?? 0) + (pick(m[1], /(\d+) todo/) ?? 0), total: pick(m[1], /(\d+) total/) ?? 0 });
      return true;
    }
    // playwright: "  12 passed (1.2m)", "  1 failed", "  2 skipped", "  1 flaky"
    m = /^\s{2}(\d+) (passed|failed|skipped|flaky|did not run|interrupted)(\s|$)/.exec(line);
    if (m) {
      const k = Number(m[1]);
      const c: Counts = { passed: m[2] === "passed" || m[2] === "flaky" ? k : 0, failed: m[2] === "failed" || m[2] === "interrupted" ? k : 0, skipped: m[2] === "skipped" || m[2] === "did not run" ? k : 0, total: k };
      tests = add(tests, c);
      return true;
    }
    // node --test: "# tests 15", "# pass 12", "# fail 1", "# skipped 2", "# todo 0"
    m = /^[#ℹ]\s+(tests|pass|fail|skipped|todo)\s+(\d+)\s*$/.exec(line);
    if (m) {
      nodeTest ??= {};
      (nodeTest as any)[m[1]] = ((nodeTest as any)[m[1]] ?? 0) + Number(m[2]);
      return true;
    }
    // turbo: " Tasks:    5 successful, 6 total"
    m = /^\s*Tasks:\s+(\d+) successful, (\d+) total/.exec(line);
    if (m) {
      const ok = Number(m[1]), total = Number(m[2]);
      tasks = add(tasks, { passed: ok, failed: total - ok, skipped: 0, total });
      return true;
    }
    // nx: "Successfully ran target test for 4 projects (and 2 tasks they depend on)"
    m = /Successfully ran targets? .* for (\d+) projects?(?: \(and (\d+) tasks? they depend on\))?/.exec(line);
    if (m) {
      const total = Number(m[1]) + n(m[2]);
      tasks = add(tasks, { passed: total, failed: 0, skipped: 0, total });
      return true;
    }
    // nx: "Ran target test for 4 projects (and 2 tasks they depend on)" then "  ✖  1/6 failed" / "  ✔  5/6 succeeded"
    m = /^\s*✖\s+(\d+)\/(\d+) failed/.exec(line);
    if (m) {
      const failed = Number(m[1]), total = Number(m[2]);
      tasks = add(tasks, { passed: total - failed, failed, skipped: 0, total });
      return true;
    }
    return false;
  };
  // vitest prints its directory, then the "no test files" line, then on stderr the filter or project it was given.
  const feedNoTests = (line: string, source: string) => {
    const directory = /^\s*RUN\s+v\S+\s+(\S.*?)\s*$/.exec(line);
    if (directory) directories.set(source, directory[1]);
    if (/^\s*(filter|projects):\s+\S/.test(line)) named.add(source);
    if (!NO_TEST_FILES.test(line)) return false;
    noTests.push({ source, name: source || directories.get(source) || "a package the log does not name", line: line.trim() });
    return true;
  };
  const feed = (raw: string) => {
    const line = stripAnsi(raw);
    const source = PREFIX.exec(line)?.[1] ?? "";
    const empty = feedNoTests(line, "") || (source !== "" && feedNoTests(unprefix(line), source));
    if (!feedOne(line)) {
      const bare = unprefix(line);
      if (bare !== line) feedOne(bare);
    }
    if (/No projects matched the filters/i.test(line)) flag(`no projects matched: ${line.trim()}`);
    if (/File ignored (because of a matching ignore pattern|by default)/i.test(line)) flag(`lint target ignored: ${line.trim()}`);
    if (/No files matching the pattern .* were found/i.test(line)) flag(`lint target matched no files: ${line.trim()}`);
    if (!empty && /No tests? files? found|No tests found, exiting with code 0/i.test(line)) flag(`no tests found: ${line.trim()}`);
    if (/File ignored because no matching configuration was supplied/i.test(line)) flag(`lint target ignored: ${line.trim()}`);
  };
  const result = (): Parsed => {
    let all = tests;
    if (nodeTest) {
      const t = nodeTest as Record<string, number>;
      all = add(all, { passed: t.pass ?? 0, failed: t.fail ?? 0, skipped: (t.skipped ?? 0) + (t.todo ?? 0), total: t.tests ?? (t.pass ?? 0) + (t.fail ?? 0) });
    }
    return { tests: all, tasks, vitestPassed, falsePasses: [...falsePasses],
      noTests: noTests.map(({ source, name, line }) => ({ name: name.slice(0, 200), line, named: named.has(source) })) };
  };
  return { feed, result };
};

export const parseLog = (raw: string): Parsed => {
  const p = createParser();
  for (const line of raw.split(/\r?\n/)) p.feed(line);
  return p.result();
};

export type Verdict = "pass" | "fail" | "precondition";

// A pass needs a real exit code of 0, nothing in the log that makes a 0 meaningless, and no failed count.
export const verdictOf = (o: { exitCode: number | null; timedOut?: boolean; parsed: Parsed; sha?: string; headAfter?: string | null }): { verdict: Verdict; reasons: string[]; withoutTests: string[] } => {
  const reasons: string[] = [];
  if (o.timedOut) reasons.push("timed out: the deadline passed, the check's process group was stopped");
  if (o.sha !== undefined && o.headAfter !== o.sha) reasons.push(`HEAD after the run is ${o.headAfter ?? "unreadable"}, not ${o.sha}`);
  if (o.exitCode === null) reasons.push("missing exit code: the process did not end by itself");
  else if (o.exitCode !== 0) reasons.push(`exit code ${o.exitCode}`);
  reasons.push(...o.parsed.falsePasses);
  const { vitestPassed, noTests } = o.parsed;
  const checked = o.exitCode === 0 && vitestPassed;
  const withoutTests: string[] = [];
  for (const e of noTests) {
    const [list, text] = checked && !e.named ? [withoutTests, e.name] : [reasons, `no tests found: ${e.name}: ${e.line}`];
    if (!list.includes(text)) list.push(text);
  }
  if ((o.parsed.tests?.failed ?? 0) > 0) reasons.push(`${o.parsed.tests!.failed} failed tests in the log`);
  if ((o.parsed.tasks?.failed ?? 0) > 0) reasons.push(`${o.parsed.tasks!.failed} failed tasks in the log`);
  return { verdict: reasons.length === 0 ? "pass" : "fail", reasons, withoutTests };
};

// `git status --porcelain=v1 -z`: entries separated by NUL, a rename carries a second path.
export const dirtyPaths = (porcelainZ: string): string[] => {
  const parts = porcelainZ.split("\0").filter((p) => p !== "");
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    out.push(parts[i]);
    if (/^[RC]/.test(parts[i])) i++;
  }
  return out;
};

export const logTail = (raw: string, maxChars: number) => {
  const text = stripAnsi(raw);
  return text.length <= maxChars ? text : text.slice(text.length - maxChars);
};

export const slug = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "check";

// A command whose last step swallows the status (`|| true`, `; true`, `; exit 0`, `| cat; :`) would report the
// wrapper's exit code, not the check's. Such commands are refused before anything runs.
export const masksExit = (command: string) => /(\|\||;|\n)\s*(true|:|exit\s+0)\s*;?\s*$/.test(command.trim());
