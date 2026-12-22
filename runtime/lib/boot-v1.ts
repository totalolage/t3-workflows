// Process IDs are unique only within a boot. Uptime estimates and wall-clock
// offsets change during sleep. Use the OS identity, never a timestamp.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

let boot: string | undefined;
export function bootId(): string | null {
  if (boot) return boot;
  try {
    const value = (process.platform === "darwin"
      ? execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8", timeout: 5000 })
      : readFileSync("/proc/sys/kernel/random/boot_id", "utf8")).trim().toLowerCase();
    if (/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value)) return boot = value;
  } catch {}
  return null;
}
