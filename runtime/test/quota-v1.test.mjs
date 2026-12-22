import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkQuota, OldObservation } from "../lib/quota-v1.ts";
import { readLocalReadings } from "../lib/quota-events.ts";

const now = 100_000;
const weekly = [80, now + 60_000, now];
const fiveHours = [70, now + 600, now];

const ROOT_LOGS = "userdata/logs/provider";
const WORKER_LOGS = "workflow-worker/userdata/logs/provider";
const CLAUDE = { provider: "claudeAgent", protocol: "claude-agent-sdk.query" };
const CODEX = { provider: "codex", protocol: "codex.app-server" };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "workflow-quota-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "caches/delegation-quota");
  mkdirSync(dir, { recursive: true });
  const cache = join(dir, "windows-v2.json");
  return {
    root,
    write: data => writeFileSync(cache, JSON.stringify({ at: now, data })),
    writeRaw: text => writeFileSync(cache, text),
  };
}

const at = sec => new Date(sec * 1000).toISOString();
// One NTIVE line. The stamp is passed in so tests can build malformed ones.
function line(stamp, source, payload, { direction = "incoming", stage = "decoded", kind = "protocol", extra = {} } = {}) {
  return `[${stamp}] NTIVE: ${JSON.stringify({ kind, ...source, event: { direction, stage, payload }, ...extra })}`;
}
const record = (sec, source, payload, options) => line(at(sec), source, payload, options);
const claude = (unifiedWindows) => ({ type: "rate_limit_event", rate_limit_info: { unifiedWindows } });
const claudeWindow = (utilization, resetsAt, status = "allowed") => ({ utilization, resetsAt, status });
const rejected = resetsAt => claudeWindow(1, resetsAt, "rejected");
const codexWindow = (windowDurationMins, usedPercent, resetsAt) => ({ windowDurationMins, usedPercent, resetsAt });
const codexPayload = (windows, extra = {}) => ({
  method: "account/rateLimits/updated",
  params: { rateLimits: { limitId: "codex", primary: null, secondary: null, rateLimitReachedType: null, ...windows, ...extra } },
});
const deny = (fn, pattern) =>
  assert.throws(fn, error => !(error instanceof OldObservation) && pattern.test(error.message));
const stale = fn => assert.throws(fn, OldObservation);

test("weekly-only Codex and both Claude windows satisfy a shared check", t => {
  const { root, write } = fixture(t);
  write({ Codex: { weekly }, Claude: { weekly, "5h": fiveHours } });
  assert.doesNotThrow(() => checkQuota(root, ["Claude", "Codex"], now));
  write({ Codex: { weekly } });
  assert.doesNotThrow(() => checkQuota(root, ["Codex"], now));
});

test("requires every selected provider and its expected windows", t => {
  const { root, write } = fixture(t);
  write({ Codex: { weekly, "5h": fiveHours } });
  assert.doesNotThrow(() => checkQuota(root, ["Codex"], now));
  assert.throws(() => checkQuota(root, ["Codex", "Claude"], now), /Missing Claude quota/);
  assert.throws(() => checkQuota(root, ["Gemini"], now), /Unsupported quota provider/);
  assert.throws(() => checkQuota(root, [], now), /Invalid quota check/);

  write({ Claude: { weekly }, Codex: { "5h": fiveHours } });
  assert.throws(() => checkQuota(root, ["Claude"], now), /Missing Claude quota window/);
  assert.throws(() => checkQuota(root, ["Codex"], now), /Missing Codex quota window/);
});

test("enforces more than 5 percent, a future reset and an observation at most 600 seconds old", t => {
  const { root, write } = fixture(t);
  write({ Codex: { "5h": fiveHours, weekly: [5.001, now + 1, now - 600] } });
  assert.doesNotThrow(() => checkQuota(root, ["Codex"], now));

  for (const row of [
    [5, now + 1, now],
    [100.001, now + 1, now],
    [80, now, now - 1],
    [80, now + 1, now - 600.001],
    [80, now + 1, now + 0.001],
    [80, now + 1, -1],
  ]) {
    write({ Codex: { weekly: row, "5h": fiveHours } });
    assert.throws(() => checkQuota(root, ["Codex"], now), /Low, expired or stale Codex quota/);
  }
  assert.throws(() => checkQuota(root, ["Codex"], NaN), /Invalid quota check/);
});

test("validates a five-hour Codex window when the cache reports one", t => {
  const { root, write } = fixture(t);
  write({ Codex: { weekly, "5h": fiveHours } });
  assert.doesNotThrow(() => checkQuota(root, ["Codex"], now));

  write({ Codex: { weekly, "5h": [0, now + 600, now] } });
  assert.throws(() => checkQuota(root, ["Codex"], now), /Low, expired or stale Codex quota/);
});

test("denies missing or malformed cache contents", t => {
  const { root, write, writeRaw } = fixture(t);
  assert.throws(() => checkQuota(root, ["Codex"], now), /Quota cache unavailable or invalid/);
  writeRaw('{"data": malformed');
  assert.throws(() => checkQuota(root, ["Codex"], now), /Quota cache unavailable or invalid/);

  write([]);
  assert.throws(() => checkQuota(root, ["Codex"], now), /Invalid quota cache/);
  for (const row of [null, [80, null, now], ["80", now + 1, now], [80, now + 1], [...weekly, 1]]) {
    write({ Codex: { weekly: row, "5h": fiveHours } });
    assert.throws(() => checkQuota(root, ["Codex"], now), /Invalid Codex quota window/);
  }
  writeRaw('{"data":{"Codex":{"weekly":[80,1e309,100000],"5h":[70,100001,100000]}}}');
  assert.throws(() => checkQuota(root, ["Codex"], now), /Invalid Codex quota window/);
});

test("a fresh local reading overlays a stale cache from either home", t => {
  const { root, write } = fixture(t);
  write({ Claude: { weekly: [80, now + 60_000, now - 700], "5h": [70, now + 600, now - 700] } });
  stale(() => checkQuota(root, ["Claude"], now));

  fixtureLogs(root, ROOT_LOGS, { "events.synthetic-a.log": [record(now - 30, CLAUDE, claude({ seven_day: claudeWindow(0.1, now + 60_000) }))] });
  fixtureLogs(root, WORKER_LOGS, { "events.synthetic-b.log": [record(now - 20, CLAUDE, claude({ five_hour: claudeWindow(0.3, now + 600) }))] });
  assert.doesNotThrow(() => checkQuota(root, ["Claude"], now));
});

test("an overlay refreshes only the windows it reports", t => {
  const { root, write } = fixture(t);
  write({ Claude: { weekly: [80, now + 60_000, now - 700], "5h": [70, now + 600, now - 700] } });
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 30, CLAUDE, claude({ seven_day: claudeWindow(0.1, now + 60_000) }))] });
  stale(() => checkQuota(root, ["Claude"], now));
});

test("a newer low local balance denies a healthy cache rather than reading as stale", t => {
  const { root, write } = fixture(t);
  write({ Codex: { weekly: [80, now + 60_000, now - 100] } });
  assert.doesNotThrow(() => checkQuota(root, ["Codex"], now));
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 5, CODEX, codexPayload({ primary: codexWindow(10080, 96, now + 60_000) }))] });
  deny(() => checkQuota(root, ["Codex"], now), /Low, expired or stale Codex quota window/);
});

test("an older local reading never replaces a newer cache row", t => {
  const { root, write } = fixture(t);
  write({ Codex: { weekly: [80, now + 60_000, now - 10] } });
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 50, CODEX, codexPayload({ primary: codexWindow(10080, 95, now + 60_000) }))] });
  assert.doesNotThrow(() => checkQuota(root, ["Codex"], now));
});

test("newer-than-failure: only readings after the failure can satisfy a check", t => {
  const { root, write } = fixture(t);
  write({ Codex: { weekly: [80, now + 60_000, now - 100] } });
  deny(() => checkQuota(root, ["Codex"], now, now - 50), /Low, expired or stale Codex quota window/);

  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 60, CODEX, codexPayload({ primary: codexWindow(10080, 10, now + 60_000) }))] });
  deny(() => checkQuota(root, ["Codex"], now, now - 50), /Low, expired or stale Codex quota window/);

  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 40, CODEX, codexPayload({ primary: codexWindow(10080, 10, now + 60_000) }))] });
  assert.doesNotThrow(() => checkQuota(root, ["Codex"], now, now - 50));
});

test("a rejection in fresh local logs denies even when the cache is healthy", t => {
  const { root, write } = fixture(t);
  write({ Claude: { weekly: [80, now + 60_000, now - 60], "5h": [70, now + 600, now - 60] } });
  assert.doesNotThrow(() => checkQuota(root, ["Claude"], now));

  // Unified rejection beats the cache.
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 10, CLAUDE, claude({ seven_day: rejected(now + 3600) }))] });
  deny(() => checkQuota(root, ["Claude"], now), /Low, expired or stale Claude quota window/);
});

test("a flat rejection beats a positive unified balance in the same message", t => {
  const { root, write } = fixture(t);
  write({ Claude: { weekly: [80, now + 60_000, now - 60], "5h": [70, now + 600, now - 60] } });
  const payload = {
    type: "rate_limit_event",
    rate_limit_info: {
      rateLimitType: "seven_day",
      status: "rejected",
      resetsAt: now + 3600,
      unifiedWindows: { seven_day: claudeWindow(0.1, now + 60_000) },
    },
  };
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 10, CLAUDE, payload)] });
  deny(() => checkQuota(root, ["Claude"], now), /Low, expired or stale Claude quota window/);
});

test("an expired rejection is ignored and the cache stands", t => {
  const { root, write } = fixture(t);
  write({ Claude: { weekly: [80, now + 60_000, now - 60], "5h": [70, now + 600, now - 60] } });
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 10, CLAUDE, claude({ seven_day: rejected(now - 1) }))] });
  assert.doesNotThrow(() => checkQuota(root, ["Claude"], now));
});

test("a newer positive reading in either home supersedes an older rejection", t => {
  const { root, write } = fixture(t);
  write({ Claude: { weekly: [80, now + 60_000, now - 700], "5h": [70, now + 600, now - 700] } });
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 300, CLAUDE, claude({ seven_day: rejected(now + 3600) }))] });
  deny(() => checkQuota(root, ["Claude"], now), /Low, expired or stale Claude quota window/);

  fixtureLogs(root, WORKER_LOGS, {
    "events.synthetic.log": [
      record(now - 10, CLAUDE, claude({ seven_day: claudeWindow(0.1, now + 60_000), five_hour: claudeWindow(0.3, now + 600) })),
    ],
  });
  assert.doesNotThrow(() => checkQuota(root, ["Claude"], now));
});

test("a rejection without a reset keeps denying until a newer reading replaces it", t => {
  const { root, write } = fixture(t);
  write({ Claude: { weekly: [80, now + 60_000, now - 60], "5h": [70, now + 600, now - 60] } });
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 10, CLAUDE, claude({ seven_day: { status: "rejected" } }))] });
  deny(() => checkQuota(root, ["Claude"], now), /Low, expired or stale Claude quota window/);
  deny(() => checkQuota(root, ["Claude"], now + 700), /Low, expired or stale Claude quota window/);
});

test("a Codex limit reported as reached denies even with a healthy percentage", t => {
  const { root, write } = fixture(t);
  write({ Codex: { weekly: [80, now + 60_000, now - 60] } });
  fixtureLogs(root, ROOT_LOGS, {
    "events.synthetic.log": [record(now - 10, CODEX, codexPayload({ primary: codexWindow(10080, 10, now + 60_000) }, { rateLimitReachedType: "synthetic_limit" }))],
  });
  deny(() => checkQuota(root, ["Codex"], now), /Low, expired or stale Codex quota window/);
});

test("a stale local reading is not refreshed by a fresh file time", t => {
  const { root, write } = fixture(t);
  write({ Claude: { weekly: [80, now + 60_000, now - 700], "5h": [70, now + 600, now - 700] } });
  const dir = fixtureLogs(root, ROOT_LOGS, {
    "events.synthetic.log": [
      record(now - 900, CLAUDE, claude({ seven_day: claudeWindow(0.1, now + 60_000), five_hour: claudeWindow(0.3, now + 600) })),
    ],
  });
  utimesSync(join(dir, "events.synthetic.log"), now, now);
  stale(() => checkQuota(root, ["Claude"], now));
});

test("spoofed, unparseable, out-of-scope and oversized lines never count", t => {
  const rejection = claude({ seven_day: rejected(now + 3600) });
  const variants = {
    "text inside another message": record(now - 10, CLAUDE, { type: "user", text: record(now - 10, CLAUDE, rejection) }),
    "physical line not at the start": `[${at(now - 10)}] stdout: ${record(now - 10, CLAUDE, rejection)}`,
    "short bracketed prefix": `[log] ${record(now - 10, CLAUDE, rejection)}`,
    "non-protocol envelope": record(now - 10, CLAUDE, rejection, { kind: "log" }),
    "outgoing direction": record(now - 10, CLAUDE, rejection, { direction: "outgoing" }),
    "raw stage": record(now - 10, CLAUDE, rejection, { stage: "raw" }),
    "payload under the other provider": record(now - 10, { provider: "codex", protocol: "claude-agent-sdk.query" }, rejection),
    "non-standard JSON constant": `[${at(now - 10)}] NTIVE: {"kind":"protocol","provider":"claudeAgent","protocol":"claude-agent-sdk.query","event":{"direction":"incoming","stage":"decoded","payload":{"type":"rate_limit_event","rate_limit_info":{"unifiedWindows":{"seven_day":{"status":"rejected","resetsAt":NaN}}}}}}`,
    "trailing text after the envelope": record(now - 10, CLAUDE, rejection) + " trailing",
    "timestamp in the future": record(now + 60, CLAUDE, rejection),
    "timestamp without a zone": line(at(now - 10).slice(0, -1), CLAUDE, rejection),
    "oversized line": record(now - 10, CLAUDE, rejection, { extra: { pad: "x".repeat(70 * 1024) } }),
    "Claude utilization out of range": record(now - 10, CLAUDE, claude({ seven_day: claudeWindow(1.5, now + 3600) })),
    "Codex limit id other than codex": record(now - 10, CODEX, codexPayload({ primary: codexWindow(10080, 100, now + 3600) }, { limitId: "other" })),
  };
  // Checked at the reader: a zone-less or spoofed reading can be superseded by a cache row
  // newer than it, which would hide the defect from an end-to-end check.
  for (const [name, text] of Object.entries(variants)) {
    const { root } = fixture(t);
    fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [text] });
    assert.deepEqual(readLocalReadings(root, now), new Map(), name);
  }

  // Controls: the same messages, unspoofed, are read.
  const { root } = fixture(t);
  fixtureLogs(root, ROOT_LOGS, {
    "events.synthetic.log": [
      record(now - 10, CLAUDE, rejection),
      record(now - 10, CODEX, codexPayload({ primary: codexWindow(10080, 10, now + 3600) })),
    ],
  });
  const readings = readLocalReadings(root, now);
  assert.deepEqual(readings.get("Claude")?.get("weekly"), { remaining: 0, reset: now + 3600, observed: now - 10 });
  assert.deepEqual(readings.get("Codex")?.get("weekly"), { remaining: 90, reset: now + 3600, observed: now - 10 });
});

test("at the same instant a cache row is never softened by a local reading", t => {
  const { root, write } = fixture(t);
  write({ Codex: { weekly: [5, now + 60_000, now - 5] } });
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 5, CODEX, codexPayload({ primary: codexWindow(10080, 0, now + 60_000) }))] });
  deny(() => checkQuota(root, ["Codex"], now), /Low, expired or stale Codex quota window/);

  write({ Codex: { weekly: [80, now + 60_000, now - 5] } });
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 5, CODEX, codexPayload({ primary: codexWindow(10080, 95, now + 60_000) }))] });
  deny(() => checkQuota(root, ["Codex"], now), /Low, expired or stale Codex quota window/);
});

test("a partial trailing line is ignored without losing complete lines", t => {
  const { root, write } = fixture(t);
  write({ Claude: healthyCache() });
  fixtureLogs(root, ROOT_LOGS, {
    "events.synthetic.log": `${record(now - 10, CLAUDE, claude({ seven_day: rejected(now + 3600) }))}\n[${at(now - 5)}] NTIVE: {"kind":"protocol"`,
  });
  deny(() => checkQuota(root, ["Claude"], now), /Low, expired or stale Claude quota window/);
});

test("only the tail of a large log is read", t => {
  const { root, write } = fixture(t);
  write({ Claude: healthyCache() });
  const filler = Array.from({ length: 400 }, () => `[${at(now - 5)}] filler ${"x".repeat(1024)}`);
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 10, CLAUDE, claude({ seven_day: rejected(now + 3600) })), ...filler] });
  assert.doesNotThrow(() => checkQuota(root, ["Claude"], now));

  const near = Array.from({ length: 100 }, () => `[${at(now - 5)}] filler ${"x".repeat(1024)}`);
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 10, CLAUDE, claude({ seven_day: rejected(now + 3600) })), ...near] });
  deny(() => checkQuota(root, ["Claude"], now), /Low, expired or stale Claude quota window/);
});

test("readings older than six hours are not read, even when the cache is older still", t => {
  const { root, write } = fixture(t);
  write({ Claude: { weekly: [80, now + 60_000, now - 30_000], "5h": [70, now + 600, now - 30_000] } });
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 6 * 3600 - 1, CLAUDE, claude({ seven_day: rejected(now + 3600) }))] });
  stale(() => checkQuota(root, ["Claude"], now));

  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 6 * 3600 + 1, CLAUDE, claude({ seven_day: rejected(now + 3600) }))] });
  deny(() => checkQuota(root, ["Claude"], now), /Low, expired or stale Claude quota window/);
});

test("the global log is read even when it is older than the eight most recent", t => {
  const { root, write } = fixture(t);
  write({ Claude: healthyCache() });
  const dir = fixtureLogs(root, ROOT_LOGS, {
    "events._global.log": [record(now - 15, CLAUDE, claude({ seven_day: rejected(now + 3600) }))],
    ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`events.synthetic-${i}.log`, [`[${at(now - 1)}] filler`]])),
  });
  utimesSync(join(dir, "events._global.log"), now - 20, now - 20);
  for (let i = 0; i < 8; i++) utimesSync(join(dir, `events.synthetic-${i}.log`), now - 10, now - 10);
  deny(() => checkQuota(root, ["Claude"], now), /Low, expired or stale Claude quota window/);
});

test("only the eight most recent logs per home are read", t => {
  const rejectionLine = record(now - 15, CLAUDE, claude({ seven_day: rejected(now + 3600) }));
  const scenario = (rejectionMtime) => {
    const { root, write } = fixture(t);
    write({ Claude: healthyCache() });
    const dir = fixtureLogs(root, ROOT_LOGS, {
      "events.synthetic-oldest.log": [rejectionLine],
      ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`events.synthetic-${i}.log`, [`[${at(now - 1)}] filler`]])),
    });
    utimesSync(join(dir, "events.synthetic-oldest.log"), rejectionMtime, rejectionMtime);
    for (let i = 0; i < 8; i++) utimesSync(join(dir, `events.synthetic-${i}.log`), now - 10, now - 10);
    return { root };
  };
  assert.doesNotThrow(() => checkQuota(scenario(now - 20).root, ["Claude"], now));
  deny(() => checkQuota(scenario(now - 5).root, ["Claude"], now), /Low, expired or stale Claude quota window/);
});

test("an unreadable log directory and a missing home are ignored", t => {
  const { root, write } = fixture(t);
  write({ Claude: healthyCache() });
  mkdirSync(join(root, "userdata/logs"), { recursive: true });
  writeFileSync(join(root, ROOT_LOGS), "not a directory");
  assert.doesNotThrow(() => checkQuota(root, ["Claude"], now));
});

test("a newer reading in the worker home beats an older one in the primary home", t => {
  const { root, write } = fixture(t);
  write({ Claude: { weekly: [80, now + 60_000, now - 700], "5h": [70, now + 600, now - 700] } });
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 50, CLAUDE, claude({ seven_day: rejected(now + 3600) }))] });
  fixtureLogs(root, WORKER_LOGS, {
    "events.synthetic.log": [record(now - 5, CLAUDE, claude({ seven_day: claudeWindow(0.1, now + 60_000), five_hour: claudeWindow(0.3, now + 600) }))],
  });
  assert.doesNotThrow(() => checkQuota(root, ["Claude"], now));
});

test("readings at the same instant resolve to the more restrictive balance across homes", t => {
  const { root, write } = fixture(t);
  write({ Claude: { weekly: [80, now + 60_000, now - 700], "5h": healthyCache()["5h"] } });
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 5, CLAUDE, claude({ seven_day: claudeWindow(0.1, now + 60_000) }))] });
  fixtureLogs(root, WORKER_LOGS, { "events.synthetic.log": [record(now - 5, CLAUDE, claude({ seven_day: claudeWindow(0.95, now + 60_000) }))] });
  deny(() => checkQuota(root, ["Claude"], now), /Low, expired or stale Claude quota window/);
});

test("a malformed cache row is never replaced by a local reading", t => {
  const { root, write } = fixture(t);
  write({ Codex: { weekly: [80, now + 60_000] } });
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 5, CODEX, codexPayload({ primary: codexWindow(10080, 10, now + 60_000) }))] });
  assert.throws(() => checkQuota(root, ["Codex"], now), /Invalid Codex quota window/);
});

test("a future cache row is never replaced by a local reading", t => {
  const { root, write } = fixture(t);
  write({ Codex: { weekly: [80, now + 60_000, now + 5] } });
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 1, CODEX, codexPayload({ primary: codexWindow(10080, 10, now + 60_000) }))] });
  deny(() => checkQuota(root, ["Codex"], now), /Low, expired or stale Codex quota window/);
});

test("local readings never create a cache, and a missing cache stays denied", t => {
  const { root } = fixture(t);
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 5, CODEX, codexPayload({ primary: codexWindow(10080, 10, now + 60_000) }))] });
  assert.throws(() => checkQuota(root, ["Codex"], now), /Quota cache unavailable or invalid/);
});

test("a provider absent from the cache is filled only by fresh local windows", t => {
  const { root, write } = fixture(t);
  write({ Codex: { weekly } });
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 5, CLAUDE, claude({ seven_day: claudeWindow(0.1, now + 60_000) }))] });
  assert.throws(() => checkQuota(root, ["Claude"], now), /Missing Claude quota window/);
  fixtureLogs(root, WORKER_LOGS, { "events.synthetic.log": [record(now - 5, CLAUDE, claude({ five_hour: claudeWindow(0.3, now + 600) }))] });
  assert.doesNotThrow(() => checkQuota(root, ["Claude"], now));
});

test("a cache provider entry that is not an object is denied before any overlay", t => {
  const { root, write } = fixture(t);
  write({ Claude: 5 });
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 5, CLAUDE, claude({ seven_day: claudeWindow(0.1, now + 60_000), five_hour: claudeWindow(0.3, now + 600) }))] });
  assert.throws(() => checkQuota(root, ["Claude"], now), /Missing Claude quota/);
});

test("a local reading for one provider never satisfies another", t => {
  const { root, write } = fixture(t);
  write({ Claude: { weekly: [80, now + 60_000, now - 700], "5h": [70, now + 600, now - 700] }, Codex: healthyCache() });
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 5, CODEX, codexPayload({ primary: codexWindow(10080, 10, now + 60_000) }))] });
  stale(() => checkQuota(root, ["Claude"], now));
  assert.doesNotThrow(() => checkQuota(root, ["Codex"], now));
});

test("a newer low five-hour Codex window denies a weekly-only cache", t => {
  const { root, write } = fixture(t);
  write({ Codex: { weekly } });
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 5, CODEX, codexPayload({ primary: codexWindow(300, 95, now + 600) }))] });
  deny(() => checkQuota(root, ["Codex"], now), /Low, expired or stale Codex quota window/);
});

function healthyCache() {
  return { weekly: [80, now + 60_000, now - 60], "5h": [70, now + 600, now - 60] };
}

function fixtureLogs(root, home, files) {
  const dir = join(root, home);
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files))
    writeFileSync(join(dir, name), typeof body === "string" ? body : body.join("\n") + "\n");
  return dir;
}

test("an impossible numeric cache row cannot become valid by overlay", t => {
  const { root, write } = fixture(t);
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 1, CODEX, codexPayload({primary:codexWindow(10080, 5, now + 600)}))] });
  for (const row of [[111, now+600, now-60], [-1,now+600,now-60],[80,now-90,now-60],[80,now+600,-1]]) {
    write({Codex:{weekly:row}});
    deny(() => checkQuota(root, ["Codex"], now), /Low, expired or stale Codex quota window/);
  }
});

test("every reported provider window stops at five percent and admits just above", t => {
  const {root,write}=fixture(t);
  for(const provider of ["Codex","Claude"]) {
    for(const window of ["5h","weekly"]) {
      for(const value of [0,4.999,5,5.001,10,20]) {
        write({[provider]:{weekly, "5h":fiveHours, [window]:[value,now+600,now]}});
        const check=()=>checkQuota(root,[provider],now);
        if(value<=5) deny(check,/Low, expired or stale/);
        else assert.doesNotThrow(check);
      }
    }
  }
});

test("Codex sparse limit flags survive missing windows and later null metadata", t => {
  for (const flag of [{spendControlReached:true},{rateLimitReachedType:"rate_limit_reached"}]) {
    const {root,write}=fixture(t);
    write({Codex:{weekly:[75,now+6000,now-90]}});
    const low=record(now-25,CODEX,codexPayload({},flag));
    fixtureLogs(root,WORKER_LOGS,{"events.hit.log":[low]});
    const check=()=>checkQuota(root,["Codex"],now);
    deny(check,/Low, expired or stale Codex/);
    const fresh={primary:codexWindow(10080,25,now+6000)};
    fixtureLogs(root,ROOT_LOGS,{"events.sparse.log":[
      record(now-15,CODEX,codexPayload(fresh,{spendControlReached:null})),
      record(now-5,CODEX,{method:"account/rateLimits/updated",params:{rateLimits:{limitId:"codex",...fresh}}}),
    ]});
    deny(check,/Low, expired or stale Codex/);
    write({Codex:{weekly:[75,now+6000,now]}});
    deny(()=>checkQuota(root,["Codex"],now,now-10),/Low, expired or stale Codex/);
    fixtureLogs(root,ROOT_LOGS,{"events.clear.log":[record(now-1,CODEX,codexPayload(fresh,{spendControlReached:false}))]});
    if (flag.spendControlReached) assert.doesNotThrow(check);
    else deny(check,/Low, expired or stale Codex/);
  }
});

test("incomplete and additional Codex windows cannot hide the reserve", t => {
  for (const [minutes,reset,used=95] of [[null,now+600],[10080,null],[null,null],[300,null],[43200,now+600],[60,now+600],[10080,now+600,101]]) {
    const {root,write}=fixture(t);
    write({Codex:{weekly:[60,now+6000,now-60]}});
    fixtureLogs(root,ROOT_LOGS,{"events.low.log":[record(now-5,CODEX,codexPayload({secondary:codexWindow(minutes,used,reset)}))]});
    deny(()=>checkQuota(root,["Codex"],now),/Low, expired or stale Codex/);
  }
});

test("extra Codex windows keep their own identity and a stale extra cannot cause indefinite waits", t => {
  const {root,write}=fixture(t);
  write({Codex:{weekly}});
  const report=record(now-2,CODEX,codexPayload({secondary:codexWindow(43200,93,now+6000)}));
  fixtureLogs(root,ROOT_LOGS,{"events.monthly.log":[report]});
  assert.equal(readLocalReadings(root,now).get("Codex").get("minutes:43200").remaining,7);
  assert.doesNotThrow(()=>checkQuota(root,["Codex"],now));
  write({Codex:{weekly:[75,now+6000,now+700]}});
  deny(()=>checkQuota(root,["Codex"],now+700),/Low, expired or stale Codex/);
  fixtureLogs(root,ROOT_LOGS,{"events.new.log":[record(now+700,CODEX,codexPayload({primary:codexWindow(43200,90,now+6000)}))]});
  assert.doesNotThrow(()=>checkQuota(root,["Codex"],now+700));
});

test("Codex sparse stops are independent of balances, provider selection and each other", t => {
  const {root,write}=fixture(t);
  write({Codex:{weekly},Claude:healthyCache()});
  fixtureLogs(root,ROOT_LOGS,{"events.low.log":[
    record(now-10,CODEX,codexPayload({primary:codexWindow(10080,20,now+600)}, {rateLimitReachedType:"rate_limit_reached",spendControlReached:true})),
    record(now-5,CODEX,codexPayload({primary:codexWindow(10080,20,now+600)}, {spendControlReached:false})),
  ]});
  deny(()=>checkQuota(root,["Codex"],now),/Low, expired or stale Codex/);
  assert.doesNotThrow(()=>checkQuota(root,["Claude"],now));
});

test("a missing Codex limit ID cannot authorize a turn or clear a spend stop", t => {
  const {root,write}=fixture(t);
  write({Codex:{weekly}});
  const check=()=>checkQuota(root,["Codex"],now);
  const sparse={limitId:null,spendControlReached:false,primary:codexWindow(10080,0,now+600)};
  fixtureLogs(root,ROOT_LOGS,{"events.unspecified.log":[record(now-5,CODEX,codexPayload(sparse))]});
  assert.doesNotThrow(check);
  fixtureLogs(root,WORKER_LOGS,{"events.stop.log":[record(now-10,CODEX,codexPayload({limitId:null,spendControlReached:true}))]});
  deny(check,/Low, expired or stale Codex/);
  write({Codex:{}});
  assert.throws(check);
});

test("a local-only low window cannot be bypassed by confirming a later retry", t => {
  const {root,write}=fixture(t);
  write({Codex:{weekly:[90,now+6000,now]}});
  fixtureLogs(root,ROOT_LOGS,{"events.monthly.log":[
    record(now-25,CODEX,codexPayload({secondary:codexWindow(43200,99,now+6000)})),
  ]});
  deny(()=>checkQuota(root,["Codex"],now,now-10),/Low, expired or stale Codex/);
});
