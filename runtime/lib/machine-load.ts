// Machine load gate: CPU share from a paired os.cpus() sample over a few seconds, so that a short peak doesn't decide, plus memory pressure.
// macOS: kernel level from `sysctl -n kern.memorystatus_vm_pressure_level` (read-only, no privilege).
// Linux: MemAvailable / MemTotal from /proc/meminfo. Other platforms report memory as unknown.
// Pure decision and parsing helpers are exported for deterministic tests; nothing is written.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";

export type Pressure = "normal" | "warning" | "critical" | "unknown";

export type MachineLoadPolicy = { maxCpuPercent?: number; minAvailablePercent?: number };

export type MachineLoadResult = {
  ready: boolean;
  reason: string;
  cpuPercent: number | null;
  pressure: Pressure;
  availablePercent: number | null;
};

export type CpuTimes = { user: number; nice: number; sys: number; idle: number; irq: number };

// Injectable readers. The live implementation is wired below; tests pass fakes.
export type MachineLoadDeps = {
  platform(): string;
  sampleCpus(): ReadonlyArray<CpuTimes>;
  sleep(ms: number): Promise<void>;
  readMacPressure(): Promise<string>;
  readMeminfo(): Promise<string>;
};

const DEFAULTS = { maxCpuPercent: 90, minAvailablePercent: 10 };
const CPU_SAMPLE_MS = 3000;
const SYSCTL = "/usr/sbin/sysctl";
const PRESSURE_KEY = "kern.memorystatus_vm_pressure_level";
const CPU_FIELDS: ReadonlyArray<keyof CpuTimes> = ["user", "nice", "sys", "irq", "idle"];

// Policy thresholds must be finite and in (0, 100]. Unknown keys are rejected so typos cannot silently fall back to defaults.
const checkThreshold = (name: string, value: unknown, fallback: number): number => {
  const threshold = value === undefined ? fallback : value;
  if (typeof threshold !== "number" || !Number.isFinite(threshold)) throw new TypeError(`${name} must be a finite number`);
  if (threshold <= 0 || threshold > 100) throw new RangeError(`${name} must be greater than 0 and at most 100`);
  return threshold;
};

export const resolvePolicy = (policy?: MachineLoadPolicy): Required<MachineLoadPolicy> => {
  if (policy === undefined) return { ...DEFAULTS };
  if (typeof policy !== "object" || policy === null || Array.isArray(policy)) throw new TypeError("machineLoad policy must be an object");
  const unknown = Object.keys(policy).filter((k) => k !== "maxCpuPercent" && k !== "minAvailablePercent");
  if (unknown.length > 0) throw new TypeError(`unknown machineLoad policy key: ${unknown.join(", ")}`);
  return {
    maxCpuPercent: checkThreshold("maxCpuPercent", policy.maxCpuPercent, DEFAULTS.maxCpuPercent),
    minAvailablePercent: checkThreshold("minAvailablePercent", policy.minAvailablePercent, DEFAULTS.minAvailablePercent),
  };
};

// Total busy share across all cores between two os.cpus() snapshots. Null for empty, mismatched,
// malformed, non-monotonic (counter reset) or zero-duration samples.
export const cpuPercentFromSamples = (before: ReadonlyArray<CpuTimes>, after: ReadonlyArray<CpuTimes>): number | null => {
  if (before.length === 0 || before.length !== after.length) return null;
  let total = 0;
  let idle = 0;
  for (let i = 0; i < before.length; i++) {
    const b = before[i];
    const a = after[i];
    if (!b || !a) return null;
    for (const field of CPU_FIELDS) {
      if (!Number.isFinite(a[field]) || !Number.isFinite(b[field]) || b[field] < 0) return null;
      const delta = a[field] - b[field];
      if (!Number.isFinite(delta) || delta < 0) return null;
      total += delta;
    }
    idle += a.idle - b.idle;
  }
  if (!Number.isFinite(total) || total <= 0) return null;
  return ((total - idle) / total) * 100;
};

// kern.memorystatus_vm_pressure_level: 1 normal, 2 warning, 4 critical. Anything else is unknown.
export const parseMacPressure = (text: string): Pressure => {
  const level = text.trim();
  if (level === "1") return "normal";
  if (level === "2") return "warning";
  if (level === "4") return "critical";
  return "unknown";
};

const meminfoKb = (meminfo: string, key: string): number | null => {
  const match = new RegExp(`^${key}:[ \\t]+(\\d+)[ \\t]+kB[ \\t]*$`, "m").exec(meminfo);
  return match && Number.isSafeInteger(Number(match[1])) ? Number(match[1]) : null;
};

// MemAvailable / MemTotal as a percentage. Null when either field is missing or the values are inconsistent.
export const parseLinuxAvailablePercent = (meminfo: string): number | null => {
  const totalKb = meminfoKb(meminfo, "MemTotal");
  const availableKb = meminfoKb(meminfo, "MemAvailable");
  if (totalKb === null || availableKb === null || totalKb <= 0 || availableKb > totalKb) return null;
  return (availableKb / totalKb) * 100;
};

// Pure verdict. Order: unavailable data, then available-memory floor, then pressure level, then CPU ceiling.
// Boundaries are inclusive: CPU equal to maxCpuPercent and available equal to minAvailablePercent are ready.
export const decideReadiness = (
  sample: { cpuPercent: number | null; pressure: Pressure; availablePercent: number | null },
  policy: Required<MachineLoadPolicy>,
): MachineLoadResult => {
  const { cpuPercent, pressure, availablePercent } = sample;
  const verdict = (ready: boolean, reason: string): MachineLoadResult => ({
    ready,
    reason,
    cpuPercent,
    pressure,
    availablePercent,
  });
  if (cpuPercent === null || !Number.isFinite(cpuPercent) || cpuPercent < 0 || cpuPercent > 100)
    return verdict(false, "cpu sample unavailable");
  if (pressure === "unknown" || (availablePercent !== null &&
      (!Number.isFinite(availablePercent) || availablePercent < 0 || availablePercent > 100)))
    return verdict(false, "memory pressure unavailable");
  if (availablePercent !== null && availablePercent < policy.minAvailablePercent)
    return verdict(false, `available memory ${availablePercent.toFixed(1)}% below ${policy.minAvailablePercent}%`);
  if (pressure !== "normal") return verdict(false, `memory pressure ${pressure}`);
  if (cpuPercent > policy.maxCpuPercent)
    return verdict(false, `cpu ${cpuPercent.toFixed(1)}% above ${policy.maxCpuPercent}%`);
  return verdict(true, "ready");
};

const sampleCpuPercent = async (deps: MachineLoadDeps): Promise<number | null> => {
  try {
    const before = deps.sampleCpus();
    await deps.sleep(CPU_SAMPLE_MS);
    return cpuPercentFromSamples(before, deps.sampleCpus());
  } catch {
    return null;
  }
};

const readMemory = async (
  deps: MachineLoadDeps,
  platform: string,
  minAvailablePercent: number,
): Promise<{ pressure: Pressure; availablePercent: number | null }> => {
  const unknown: { pressure: Pressure; availablePercent: number | null } = { pressure: "unknown", availablePercent: null };
  try {
    if (platform === "darwin") return { pressure: parseMacPressure(await deps.readMacPressure()), availablePercent: null };
    if (platform === "linux") {
      const availablePercent = parseLinuxAvailablePercent(await deps.readMeminfo());
      if (availablePercent === null) return unknown;
      return { pressure: availablePercent < minAvailablePercent ? "critical" : "normal", availablePercent };
    }
    return unknown;
  } catch {
    return unknown;
  }
};

// Dependency-injected core. Invalid policy rejects before any reading happens; failed readings become not-ready results.
export const machineLoadWith = async (deps: MachineLoadDeps, policy?: MachineLoadPolicy): Promise<MachineLoadResult> => {
  const resolved = resolvePolicy(policy);
  const platform = deps.platform();
  const [cpuPercent, memory] = await Promise.all([
    sampleCpuPercent(deps),
    readMemory(deps, platform, resolved.minAvailablePercent),
  ]);
  return decideReadiness({ cpuPercent, ...memory }, resolved);
};

const execReadOnly = (file: string, args: string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 2000 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });

const liveDeps: MachineLoadDeps = {
  platform: () => os.platform(),
  sampleCpus: () => os.cpus().map((cpu) => cpu.times),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  readMacPressure: () => execReadOnly(SYSCTL, ["-n", PRESSURE_KEY]),
  readMeminfo: () => readFile("/proc/meminfo", "utf8"),
};

// Gate work on actual machine load. Defaults: total CPU <= 90% over a paired sample of 3 seconds,
// and memory pressure normal (macOS) or MemAvailable >= 10% of MemTotal (Linux).
export async function machineLoad(policy?: MachineLoadPolicy): Promise<MachineLoadResult> {
  return machineLoadWith(liveDeps, policy);
}
