import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { quotaLow, readLocalReadings } from "../support/worker/quota-events.ts";

const now = 100_000;
const weekly = [80, now + 60_000, now];

const ROOT_LOGS = "userdata/logs/provider";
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

test("only a reading that still counts and shows five percent or less is too low", t => {
  const { root, write, writeRaw } = fixture(t);
  assert.equal(quotaLow(root, "Codex", now), false, "no cache");
  for (const text of ["{", "null", "[]", '{"data":{"Codex":5}}', '{"data":{"Codex":{"weekly":null}}}', '{"data":{"Codex":{"weekly":["0",200000,100000]}}}']) {
    writeRaw(text);
    assert.equal(quotaLow(root, "Codex", now), false, text);
  }
  for (const provider of ["Codex", "Claude"]) for (const window of ["5h", "weekly"]) for (const [row, low] of [
    [[0, now + 600, now], true], [[5, now + 600, now], true], [[5.001, now + 600, now], false],
    [[0, now + 600, now - 90_000], true], // an old reading of a window that has not been reset
    [[0, now, now - 60], false], [[0, null, now - 3599], true], [[0, null, now - 3600], false],
  ]) {
    write({ [provider]: { weekly, "5h": weekly, [window]: row } });
    assert.equal(quotaLow(root, provider, now), low, `${provider} ${window} ${row}`);
    assert.equal(quotaLow(root, provider === "Codex" ? "Claude" : "Codex", now), false, "the other provider");
  }
});

test("a window that ended with the limit that was just waited for says nothing any more", t => {
  const { root, write } = fixture(t);
  write({ Codex: { weekly: [0, now + 600, now] } });
  assert.equal(quotaLow(root, "Codex", now, now + 599), true);
  assert.equal(quotaLow(root, "Codex", now, now + 600), false);
});

test("a local reading counts without a cache", t => {
  const { root } = fixture(t);
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 5, CODEX, codexPayload({ primary: codexWindow(10080, 96, now + 60_000) }))] });
  assert.equal(quotaLow(root, "Codex", now), true);
  assert.equal(quotaLow(root, "Claude", now), false);
});

test("a rejection without a reset counts for an hour", t => {
  const { root, write } = fixture(t);
  write({ Claude: healthyCache() });
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 10, CLAUDE, claude({ seven_day: { status: "rejected" } }))] });
  assert.equal(quotaLow(root, "Claude", now + 3589), true);
  assert.equal(quotaLow(root, "Claude", now + 3590), false);
});

test("a local reading counts for six hours after its own time, whatever the time of its file", t => {
  const { root } = fixture(t);
  for (const [age, low] of [[6 * 3600 + 1, false], [6 * 3600 - 1, true]]) {
    const dir = fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - age, CLAUDE, claude({ seven_day: rejected(now + 3600) }))] });
    utimesSync(join(dir, "events.synthetic.log"), now, now);
    assert.equal(quotaLow(root, "Claude", now), low);
  }
});

test("the logs of the second server that earlier releases used do not count", t => {
  const { root } = fixture(t);
  fixtureLogs(root, "workflow-worker/userdata/logs/provider", { "events.synthetic.log": [record(now - 5, CLAUDE, claude({ seven_day: rejected(now + 3600) }))] });
  assert.equal(quotaLow(root, "Claude", now), false);
});

test("Codex stops outlast later balances, and only the spend stop can be cleared", t => {
  for (const flag of [{ spendControlReached: true }, { rateLimitReachedType: "rate_limit_reached" }]) {
    const { root } = fixture(t), fresh = { primary: codexWindow(10080, 25, now + 6000) };
    fixtureLogs(root, ROOT_LOGS, {
      "events.hit.log": [record(now - 25, CODEX, codexPayload({}, flag))],
      "events.sparse.log": [
        record(now - 15, CODEX, codexPayload(fresh, { spendControlReached: null })),
        record(now - 10, CODEX, codexPayload({ limitId: null, spendControlReached: false })),
        record(now - 5, CODEX, { method: "account/rateLimits/updated", params: { rateLimits: { limitId: "codex", ...fresh } } }),
      ],
    });
    assert.equal(quotaLow(root, "Codex", now), true);
    fixtureLogs(root, ROOT_LOGS, { "events.clear.log": [record(now - 1, CODEX, codexPayload(fresh, { spendControlReached: false }))] });
    assert.equal(quotaLow(root, "Codex", now), !flag.spendControlReached);
  }
});

test("other Codex windows keep their own identity", t => {
  const { root, write } = fixture(t);
  write({ Codex: { weekly } });
  fixtureLogs(root, ROOT_LOGS, { "events.monthly.log": [record(now - 2, CODEX, codexPayload({ secondary: codexWindow(43200, 93, now + 6000) }))] });
  assert.equal(readLocalReadings(root, now).get("Codex").get("minutes:43200").remaining, 7);
  assert.equal(quotaLow(root, "Codex", now), false);
  fixtureLogs(root, ROOT_LOGS, { "events.new.log": [record(now - 1, CODEX, codexPayload({ secondary: codexWindow(43200, 99, now + 6000) }))] });
  assert.equal(quotaLow(root, "Codex", now), true);
});

test("a newer low local balance denies a healthy cache rather than reading as stale", t => {
  const { root, write } = fixture(t);
  write({ Codex: { weekly: [80, now + 60_000, now - 100] } });
  assert.equal(quotaLow(root, "Codex", now), false);
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 5, CODEX, codexPayload({ primary: codexWindow(10080, 96, now + 60_000) }))] });
  assert.equal(quotaLow(root, "Codex", now), true);
});

test("an older local reading never replaces a newer cache row", t => {
  const { root, write } = fixture(t);
  write({ Codex: { weekly: [80, now + 60_000, now - 10] } });
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 50, CODEX, codexPayload({ primary: codexWindow(10080, 95, now + 60_000) }))] });
  assert.equal(quotaLow(root, "Codex", now), false);
});

test("a rejection in fresh local logs denies even when the cache is healthy", t => {
  const { root, write } = fixture(t);
  write({ Claude: { weekly: [80, now + 60_000, now - 60], "5h": [70, now + 600, now - 60] } });
  assert.equal(quotaLow(root, "Claude", now), false);

  // Unified rejection beats the cache.
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 10, CLAUDE, claude({ seven_day: rejected(now + 3600) }))] });
  assert.equal(quotaLow(root, "Claude", now), true);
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
  assert.equal(quotaLow(root, "Claude", now), true);
});

test("an expired rejection is ignored and the cache stands", t => {
  const { root, write } = fixture(t);
  write({ Claude: { weekly: [80, now + 60_000, now - 60], "5h": [70, now + 600, now - 60] } });
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 10, CLAUDE, claude({ seven_day: rejected(now - 1) }))] });
  assert.equal(quotaLow(root, "Claude", now), false);
});

test("a newer positive reading in another log supersedes an older rejection", t => {
  const { root, write } = fixture(t);
  write({ Claude: { weekly: [80, now + 60_000, now - 700], "5h": [70, now + 600, now - 700] } });
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 300, CLAUDE, claude({ seven_day: rejected(now + 3600) }))] });
  assert.equal(quotaLow(root, "Claude", now), true);

  fixtureLogs(root, ROOT_LOGS, {
    "events.synthetic-b.log": [
      record(now - 10, CLAUDE, claude({ seven_day: claudeWindow(0.1, now + 60_000), five_hour: claudeWindow(0.3, now + 600) })),
    ],
  });
  assert.equal(quotaLow(root, "Claude", now), false);
});

test("a Codex limit reported as reached denies even with a healthy percentage", t => {
  const { root, write } = fixture(t);
  write({ Codex: { weekly: [80, now + 60_000, now - 60] } });
  fixtureLogs(root, ROOT_LOGS, {
    "events.synthetic.log": [record(now - 10, CODEX, codexPayload({ primary: codexWindow(10080, 10, now + 60_000) }, { rateLimitReachedType: "synthetic_limit" }))],
  });
  assert.equal(quotaLow(root, "Codex", now), true);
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

test("a partial trailing line is ignored without losing complete lines", t => {
  const { root, write } = fixture(t);
  write({ Claude: healthyCache() });
  fixtureLogs(root, ROOT_LOGS, {
    "events.synthetic.log": `${record(now - 10, CLAUDE, claude({ seven_day: rejected(now + 3600) }))}\n[${at(now - 5)}] NTIVE: {"kind":"protocol"`,
  });
  assert.equal(quotaLow(root, "Claude", now), true);
});

test("only the tail of a large log is read", t => {
  const { root, write } = fixture(t);
  write({ Claude: healthyCache() });
  const filler = Array.from({ length: 400 }, () => `[${at(now - 5)}] filler ${"x".repeat(1024)}`);
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 10, CLAUDE, claude({ seven_day: rejected(now + 3600) })), ...filler] });
  assert.equal(quotaLow(root, "Claude", now), false);

  const near = Array.from({ length: 100 }, () => `[${at(now - 5)}] filler ${"x".repeat(1024)}`);
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 10, CLAUDE, claude({ seven_day: rejected(now + 3600) })), ...near] });
  assert.equal(quotaLow(root, "Claude", now), true);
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
  assert.equal(quotaLow(root, "Claude", now), true);
});

test("only the eight most recent logs are read", t => {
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
  assert.equal(quotaLow(scenario(now - 20).root, "Claude", now), false);
  assert.equal(quotaLow(scenario(now - 5).root, "Claude", now), true);
});

test("an unreadable log directory is ignored", t => {
  const { root, write } = fixture(t);
  write({ Claude: healthyCache() });
  mkdirSync(join(root, "userdata/logs"), { recursive: true });
  writeFileSync(join(root, ROOT_LOGS), "not a directory");
  assert.equal(quotaLow(root, "Claude", now), false);
});

test("readings at the same instant resolve to the more restrictive balance across logs", t => {
  const { root, write } = fixture(t);
  write({ Claude: { weekly: [80, now + 60_000, now - 700], "5h": healthyCache()["5h"] } });
  const log = used => [record(now - 5, CLAUDE, claude({ seven_day: claudeWindow(used, now + 60_000) }))];
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic-a.log": log(0.1), "events.synthetic-b.log": log(0.95), "events.synthetic-c.log": log(0.1) });
  assert.equal(quotaLow(root, "Claude", now), true);
});

test("a newer low five-hour Codex window denies a weekly-only cache", t => {
  const { root, write } = fixture(t);
  write({ Codex: { weekly } });
  fixtureLogs(root, ROOT_LOGS, { "events.synthetic.log": [record(now - 5, CODEX, codexPayload({ primary: codexWindow(300, 95, now + 600) }))] });
  assert.equal(quotaLow(root, "Codex", now), true);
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

test("incomplete and additional Codex windows cannot hide the reserve", t => {
  for (const [minutes,reset,used=95] of [[null,now+600],[10080,null],[null,null],[300,null],[43200,now+600],[60,now+600],[10080,now+600,101]]) {
    const {root,write}=fixture(t);
    write({Codex:{weekly:[60,now+6000,now-60]}});
    fixtureLogs(root,ROOT_LOGS,{"events.low.log":[record(now-5,CODEX,codexPayload({secondary:codexWindow(minutes,used,reset)}))]});
    assert.equal(quotaLow(root, "Codex", now), true);
  }
});

test("Codex sparse stops are independent of balances, provider selection and each other", t => {
  const {root,write}=fixture(t);
  write({Codex:{weekly},Claude:healthyCache()});
  fixtureLogs(root,ROOT_LOGS,{"events.low.log":[
    record(now-10,CODEX,codexPayload({primary:codexWindow(10080,20,now+600)}, {rateLimitReachedType:"rate_limit_reached",spendControlReached:true})),
    record(now-5,CODEX,codexPayload({primary:codexWindow(10080,20,now+600)}, {spendControlReached:false})),
  ]});
  assert.equal(quotaLow(root, "Codex", now), true);
  assert.equal(quotaLow(root, "Claude", now), false);
});
