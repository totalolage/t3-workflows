import { readFileSync } from "node:fs";
import { join } from "node:path";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class OldObservation extends Error {}

export function checkQuota(root: string, providers: string[], now: number, newerThan = -1): void {
  if (!Number.isFinite(newerThan) || !Number.isFinite(now) || now < 0 || providers.length === 0)
    throw Error("Invalid quota check");

  let snapshot: unknown;
  try {
    snapshot = JSON.parse(readFileSync(join(root, "caches/delegation-quota/windows-v2.json"), "utf8"));
  } catch {
    throw Error("Quota cache unavailable or invalid");
  }
  if (!isRecord(snapshot) || !isRecord(snapshot.data))
    throw Error("Invalid quota cache");

  let stale: string | undefined;
  for (const provider of providers) {
    if (provider !== "Claude" && provider !== "Codex")
      throw Error("Unsupported quota provider");
    const windows = snapshot.data[provider];
    if (!isRecord(windows)) throw Error(`Missing ${provider} quota`);

    // Codex may report weekly quota alone. Validate every reported window below.
    if (!Object.hasOwn(windows, "weekly") || (provider === "Claude" && !Object.hasOwn(windows, "5h")))
      throw Error(`Missing ${provider} quota window`);

    for (const row of Object.values(windows)) {
      if (!Array.isArray(row) || row.length !== 3 || !row.every(Number.isFinite))
        throw Error(`Invalid ${provider} quota window`);
      const [remaining, reset, observed] = row;
      if (remaining <= 20 || remaining > 100 || reset <= observed || observed < 0 ||
          observed <= newerThan || observed > now)
        throw Error(`Low, expired or stale ${provider} quota window`);
      if (now - observed > 600 || reset <= now) stale = provider;
    }
  }
  // Check all rows before classifying a boot-time cache as merely old.
  if (stale) throw new OldObservation(`Low, expired or stale ${stale} quota window`);
}
