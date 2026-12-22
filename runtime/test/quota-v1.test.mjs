import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkQuota } from "../lib/quota-v1.ts";

const now = 100_000;
const weekly = [80, now + 60_000, now];
const fiveHours = [70, now + 600, now];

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

test("enforces more than 20 percent, a future reset and an observation at most 600 seconds old", t => {
  const { root, write } = fixture(t);
  write({ Codex: { "5h": fiveHours, weekly: [20.001, now + 1, now - 600] } });
  assert.doesNotThrow(() => checkQuota(root, ["Codex"], now));

  for (const row of [
    [20, now + 1, now],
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
