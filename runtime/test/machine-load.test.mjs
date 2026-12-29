// Deterministic tests for lib/machine-load.ts: pure helpers, injected readers, policy validation, and one live smoke run.
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { readFile } from "node:fs/promises";
import {
  cpuPercentFromSamples,
  decideReadiness,
  machineLoad,
  machineLoadWith,
  parseLinuxAvailablePercent,
  parseMacPressure,
  resolvePolicy,
} from "../lib/machine-load.ts";

const DEFAULT_POLICY = { maxCpuPercent: 90, minAvailablePercent: 10 };
const core = (user, idle) => ({ user, nice: 0, sys: 0, irq: 0, idle });
const START = [core(0, 0), core(0, 0)];
const HALF = [core(50, 50), core(50, 50)]; // 50% busy across both cores
const IDLE = [core(0, 100), core(0, 100)]; // 0% busy from START
const LINUX_20 = "MemTotal:       1000 kB\nMemFree:         50 kB\nMemAvailable:    200 kB\n";
const LINUX_5 = "MemTotal:       1000 kB\nMemAvailable:     50 kB\n";
const sample = (over) => ({ cpuPercent: 50, pressure: "normal", availablePercent: null, ...over });

// Fake readers with recorded calls. Snapshots are consumed in order; running out throws, like a failed os.cpus().
const fakeDeps = ({
  platform = "darwin",
  snapshots = [START, HALF],
  pressure = "1\n",
  meminfo = LINUX_20,
  failPressure = false,
  failMeminfo = false,
} = {}) => {
  const calls = [];
  const queue = [...snapshots];
  return {
    calls,
    deps: {
      platform: () => platform,
      sampleCpus: () => {
        calls.push("cpus");
        if (queue.length === 0) throw new Error("no snapshot");
        return queue.shift();
      },
      sleep: async (ms) => {
        calls.push(`sleep:${ms}`);
      },
      readMacPressure: async () => {
        calls.push("sysctl");
        if (failPressure) throw new Error("sysctl failed");
        return pressure;
      },
      readMeminfo: async () => {
        calls.push("meminfo");
        if (failMeminfo) throw new Error("read failed");
        return meminfo;
      },
    },
  };
};

test("cpu percent is the busy share across all cores between paired snapshots", () => {
  assert.equal(cpuPercentFromSamples(START, HALF), 50);
  const fourZero = [core(0, 0), core(0, 0), core(0, 0), core(0, 0)];
  assert.equal(cpuPercentFromSamples(fourZero, [core(100, 0), core(0, 100), core(0, 100), core(0, 100)]), 25);
  assert.equal(cpuPercentFromSamples([core(0, 0)], [core(90, 10)]), 90);
  assert.equal(cpuPercentFromSamples(START, IDLE), 0);
});

test("cpu sample is null for empty, mismatched, malformed, reset or zero-length input", () => {
  assert.equal(cpuPercentFromSamples([], []), null);
  assert.equal(cpuPercentFromSamples(START, [core(50, 50)]), null); // core count changed
  assert.equal(cpuPercentFromSamples([core(0, 0)], [core(0, 0)]), null); // zero total duration
  assert.equal(cpuPercentFromSamples([core(50, 50)], [core(10, 60)]), null); // user counter went backwards
  assert.equal(cpuPercentFromSamples([core(0, 50)], [core(10, 40)]), null); // idle counter went backwards
  assert.equal(cpuPercentFromSamples([core(0, 0)], [{ ...core(10, 10), user: Number.NaN }]), null);
  assert.equal(cpuPercentFromSamples([core(0, 0)], [undefined]), null);
  assert.equal(cpuPercentFromSamples([core(0, 0)], [{ user: 1, nice: 0, sys: 0, irq: 0 }]), null); // missing idle
});

test("pure helpers do not mutate frozen inputs", () => {
  const before = Object.freeze([Object.freeze(core(0, 0))]);
  const after = Object.freeze([Object.freeze(core(30, 70))]);
  assert.equal(cpuPercentFromSamples(before, after), 30);
  const policy = Object.freeze({ maxCpuPercent: 90, minAvailablePercent: 10 });
  assert.deepEqual(resolvePolicy(policy), DEFAULT_POLICY);
});

test("macOS pressure level maps only the documented kernel values", () => {
  assert.equal(parseMacPressure("1\n"), "normal");
  assert.equal(parseMacPressure("2"), "warning");
  assert.equal(parseMacPressure(" 4 \n"), "critical");
  for (const text of ["", "0", "3", "1.0", "0x1", "abc", "-1", "1 2"]) {
    assert.equal(parseMacPressure(text), "unknown", JSON.stringify(text));
  }
});

test("linux available percent is MemAvailable over MemTotal and rejects inconsistent meminfo", () => {
  assert.equal(parseLinuxAvailablePercent(LINUX_20), 20);
  assert.equal(parseLinuxAvailablePercent("MemTotal: 1000 kB\nMemAvailable: 100 kB\n"), 10); // boundary
  assert.equal(parseLinuxAvailablePercent("MemTotal: 1000 kB\nMemAvailable: 0 kB\n"), 0);
  assert.equal(parseLinuxAvailablePercent("MemTotal: 1000 kB\nMemAvailable: 1001 kB\n"), null);
  assert.equal(parseLinuxAvailablePercent("MemTotal: 1000 kB\nMemFree: 100 kB\n"), null);
  assert.equal(parseLinuxAvailablePercent("MemTotal: 0 kB\nMemAvailable: 0 kB\n"), null);
  assert.equal(parseLinuxAvailablePercent("MemTotal: 1000 MB\nMemAvailable: 100 MB\n"), null);
  assert.equal(parseLinuxAvailablePercent("MemTotal: 1000 kB\nMemAvailable: -5 kB\n"), null);
  assert.equal(parseLinuxAvailablePercent(""), null);
});

test("CPU and available-memory boundaries are inclusive", () => {
  assert.equal(decideReadiness(sample({ cpuPercent: 90 }), DEFAULT_POLICY).ready, true);
  assert.equal(decideReadiness(sample({ cpuPercent: 90.1 }), DEFAULT_POLICY).reason, "cpu 90.1% above 90%");
  assert.equal(decideReadiness(sample({ availablePercent: 10 }), DEFAULT_POLICY).ready, true);
  assert.equal(decideReadiness(sample({ availablePercent: 9.5, pressure: "critical" }), DEFAULT_POLICY).reason, "available memory 9.5% below 10%");
});

test("each unavailable or blocking condition yields a structured not-ready result", () => {
  const cases = [
    [sample({ cpuPercent: null }), "cpu sample unavailable"],
    [sample({ pressure: "unknown" }), "memory pressure unavailable"],
    [sample({ pressure: "warning" }), "memory pressure warning"],
    [sample({ pressure: "critical" }), "memory pressure critical"],
    [sample({ cpuPercent: 95 }), "cpu 95.0% above 90%"],
    [sample({ availablePercent: 5, pressure: "critical" }), "available memory 5.0% below 10%"],
  ];
  for (const [input, reason] of cases) {
    assert.deepEqual(decideReadiness(input, DEFAULT_POLICY), { ready: false, reason, ...input }, reason);
  }
});

test("ready result carries the sampled values unchanged", () => {
  assert.deepEqual(decideReadiness(sample({ cpuPercent: 12.5, availablePercent: 42 }), DEFAULT_POLICY), {
    ready: true,
    reason: "ready",
    cpuPercent: 12.5,
    pressure: "normal",
    availablePercent: 42,
  });
});

test("policy defaults and overrides resolve; invalid thresholds and unknown keys are rejected", () => {
  assert.deepEqual(resolvePolicy(), DEFAULT_POLICY);
  assert.deepEqual(resolvePolicy({}), DEFAULT_POLICY);
  assert.deepEqual(resolvePolicy({ maxCpuPercent: 75 }), { maxCpuPercent: 75, minAvailablePercent: 10 });
  assert.deepEqual(resolvePolicy({ minAvailablePercent: 20 }), { maxCpuPercent: 90, minAvailablePercent: 20 });
  assert.deepEqual(resolvePolicy({ maxCpuPercent: 100, minAvailablePercent: 0.5 }), { maxCpuPercent: 100, minAvailablePercent: 0.5 });
  for (const bad of [{ maxCpuPercent: 0 }, { maxCpuPercent: 100.5 }, { maxCpuPercent: -1 }, { minAvailablePercent: 0 }, { minAvailablePercent: 101 }]) {
    assert.throws(() => resolvePolicy(bad), RangeError);
  }
  for (const bad of [{ maxCpuPercent: NaN }, { maxCpuPercent: Infinity }, { maxCpuPercent: "90" }, { maxCpuPercent: null }, null, "90", { maxCPU: 50 }]) {
    assert.throws(() => resolvePolicy(bad), TypeError);
  }
});

test("darwin: normal pressure and CPU under the ceiling is ready after one paired sample", async () => {
  const { deps, calls } = fakeDeps();
  const result = await machineLoadWith(deps);
  assert.deepEqual(result, { ready: true, reason: "ready", cpuPercent: 50, pressure: "normal", availablePercent: null });
  assert.deepEqual([...calls].sort(), ["cpus", "cpus", "sleep:3000", "sysctl"]);
});

test("darwin: warning and critical pressure block even when CPU is idle", async () => {
  for (const [level, pressure] of [["2", "warning"], ["4", "critical"]]) {
    const result = await machineLoadWith(fakeDeps({ pressure: level, snapshots: [START, IDLE] }).deps);
    assert.equal(result.ready, false);
    assert.equal(result.reason, `memory pressure ${pressure}`);
    assert.equal(result.pressure, pressure);
    assert.equal(result.cpuPercent, 0);
  }
});

test("darwin: unreadable or unknown pressure is not-ready and never assumed normal", async () => {
  const failed = await machineLoadWith(fakeDeps({ failPressure: true }).deps);
  assert.deepEqual(failed, { ready: false, reason: "memory pressure unavailable", cpuPercent: 50, pressure: "unknown", availablePercent: null });
  const odd = await machineLoadWith(fakeDeps({ pressure: "3" }).deps);
  assert.equal(odd.ready, false);
  assert.equal(odd.pressure, "unknown");
});

test("failed or invalid CPU sampling is not-ready with cpuPercent null", async () => {
  const missing = await machineLoadWith(fakeDeps({ snapshots: [START] }).deps); // second os.cpus() throws
  assert.deepEqual(missing, { ready: false, reason: "cpu sample unavailable", cpuPercent: null, pressure: "normal", availablePercent: null });
  const reset = await machineLoadWith(fakeDeps({ snapshots: [HALF, START] }).deps); // counters went backwards
  assert.equal(reset.ready, false);
  assert.equal(reset.cpuPercent, null);
});

test("CPU above the ceiling blocks, and a custom ceiling applies", async () => {
  const busy = [core(95, 5), core(95, 5)];
  const busyResult = await machineLoadWith(fakeDeps({ snapshots: [START, busy] }).deps);
  assert.equal(busyResult.ready, false);
  assert.equal(busyResult.reason, "cpu 95.0% above 90%");
  const custom = await machineLoadWith(fakeDeps().deps, { maxCpuPercent: 40 });
  assert.equal(custom.ready, false);
  assert.equal(custom.reason, "cpu 50.0% above 40%");
});

test("linux: MemAvailable above the floor is ready and reports availablePercent", async () => {
  const { deps, calls } = fakeDeps({ platform: "linux", meminfo: LINUX_20 });
  const result = await machineLoadWith(deps);
  assert.deepEqual(result, { ready: true, reason: "ready", cpuPercent: 50, pressure: "normal", availablePercent: 20 });
  assert.equal(calls.includes("sysctl"), false);
});

test("linux: MemAvailable below the floor is critical and blocks", async () => {
  const result = await machineLoadWith(fakeDeps({ platform: "linux", meminfo: LINUX_5 }).deps);
  assert.deepEqual(result, { ready: false, reason: "available memory 5.0% below 10%", cpuPercent: 50, pressure: "critical", availablePercent: 5 });
});

test("linux: a custom floor applies, and unreadable meminfo is unknown", async () => {
  const raised = await machineLoadWith(fakeDeps({ platform: "linux", meminfo: LINUX_20 }).deps, { minAvailablePercent: 25 });
  assert.equal(raised.ready, false);
  assert.equal(raised.pressure, "critical");
  const unreadable = await machineLoadWith(fakeDeps({ platform: "linux", failMeminfo: true }).deps);
  assert.deepEqual(unreadable, { ready: false, reason: "memory pressure unavailable", cpuPercent: 50, pressure: "unknown", availablePercent: null });
});

test("unsupported platform reports memory unknown and reads no memory source", async () => {
  const { deps, calls } = fakeDeps({ platform: "win32" });
  const result = await machineLoadWith(deps);
  assert.deepEqual(result, { ready: false, reason: "memory pressure unavailable", cpuPercent: 50, pressure: "unknown", availablePercent: null });
  assert.equal(calls.includes("sysctl") || calls.includes("meminfo"), false);
});

test("invalid policy rejects before any reading happens", async () => {
  const { deps, calls } = fakeDeps();
  await assert.rejects(machineLoadWith(deps, { maxCpuPercent: 0 }), RangeError);
  await assert.rejects(machineLoadWith(deps, { maxCPU: 50 }), TypeError);
  assert.deepEqual(calls, []);
});

test("live machineLoad returns a well-formed result on this machine", async () => {
  const result = await machineLoad();
  assert.equal(typeof result.ready, "boolean");
  assert.equal(typeof result.reason, "string");
  assert.ok(["normal", "warning", "critical", "unknown"].includes(result.pressure));
  if (os.cpus().length > 0) assert.notEqual(result.cpuPercent, null, "live os.cpus() must yield a CPU sample");
  if (result.cpuPercent !== null) assert.ok(result.cpuPercent >= 0 && result.cpuPercent <= 100);
  if (result.availablePercent !== null) assert.ok(result.availablePercent >= 0 && result.availablePercent <= 100);
  if (result.ready) assert.ok(result.cpuPercent !== null && result.pressure === "normal");
  if (os.platform() === "darwin") assert.equal(result.availablePercent, null);
  if (os.platform() === "linux" && result.pressure !== "unknown") assert.notEqual(result.availablePercent, null);
});

test("live machineLoad rejects invalid policy", async () => {
  await assert.rejects(machineLoad({ maxCpuPercent: 0 }), RangeError);
  await assert.rejects(machineLoad({ maxCPU: 50 }), TypeError);
});

test("module imports only allowed builtins and has no write, network, sudo or spawn calls", async () => {
  const source = await readFile(new URL("../lib/machine-load.ts", import.meta.url), "utf8");
  const specifiers = [...source.matchAll(/^import\s[^;]*?from\s+"([^"]+)";/gm)].map((m) => m[1]).sort();
  assert.deepEqual(specifiers, ["node:child_process", "node:fs/promises", "node:os"]);
  assert.doesNotMatch(source, /writeFile|appendFile|mkdir|unlink|\brm\(|rename|copyFile|symlink|mkdtemp|createWriteStream|fetch\(|node:https?|node:net|node:dns|sudo|spawn\(|sysctl\s+-w/);
});

test("corrupt counters, numeric overflow and malformed policies cannot report ready", () => {
  for (const n of [-1, "1", null, Infinity]) {
    assert.equal(cpuPercentFromSamples([core(n, 0)], [core(10, 10)]), null);
  }
  assert.equal(parseLinuxAvailablePercent("MemTotal: " + "9".repeat(350) + " kB\nMemAvailable: 45 kB"), null);
  assert.throws(() => resolvePolicy([]));
  for (const n of [NaN, Infinity, -1, 101]) {
    assert.equal(decideReadiness({cpuPercent:n,pressure:"normal",availablePercent:null}, DEFAULT_POLICY).ready,false);
    assert.equal(decideReadiness({cpuPercent:1,pressure:"normal",availablePercent:n}, DEFAULT_POLICY).ready,false);
  }
});
