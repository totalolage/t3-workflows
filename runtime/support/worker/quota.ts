import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readLocalReadings, RESERVE_PERCENT, type Reading } from "./quota-events.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Cache rows are [remaining, reset, observed]. Malformed rows yield null.
function cachedRow(raw: unknown): Reading | null {
  if (!Array.isArray(raw) || raw.length !== 3) return null;
  const [remaining, reset, observed]: unknown[] = raw;
  if (typeof remaining !== "number" || typeof reset !== "number" || typeof observed !== "number") return null;
  if (!Number.isFinite(remaining) || !Number.isFinite(reset) || !Number.isFinite(observed)) return null;
  return { remaining, reset, observed };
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
  const data = snapshot.data;

  // Only a valid cache is overlaid. Local logs never replace a missing cache.
  const local = readLocalReadings(root, now);
  let stale: string | undefined;
  for (const provider of providers) {
    if (provider !== "Claude" && provider !== "Codex")
      throw Error("Unsupported quota provider");
    const cached = data[provider];
    if (cached !== undefined && !isRecord(cached)) throw Error(`Missing ${provider} quota`);
    const rows: Record<string, unknown> = isRecord(cached) ? cached : {};

    // Malformed cache rows stay null so that no local reading can replace them.
    const windows = new Map<string, Reading | null>();
    for (const [name, raw] of Object.entries(rows)) windows.set(name, cachedRow(raw));
    for (const [name, reading] of local.get(provider) ?? []) {
      // Explicit stops and low unidentifiable balances are independent of
      // the timestamp of any weekly snapshot, even during manual recovery.
      if (name.startsWith("stop:") || name.startsWith("partial:")) {
        if (reading.remaining <= RESERVE_PERCENT) throw Error(`Low, expired or stale ${provider} quota window`);
        continue;
      }
      // Readings at or before the last failure do not count, as with cache rows.
      if (reading.observed <= newerThan && Object.hasOwn(rows,name)) continue;
      const current = windows.get(name);
      if (current === null || (current && (current.remaining < 0 || current.remaining > 100 ||
          current.observed < 0 || current.reset === null || current.reset <= current.observed))) continue;
      // Newer observations overlay the cache in both directions, including low balances.
      // A future cache row is never older than a valid local reading, so it stays.
      if (current && (current.observed > reading.observed ||
          (current.observed === reading.observed && current.remaining <= reading.remaining))) continue;
      windows.set(name, reading);
    }
    if (cached === undefined && windows.size === 0) throw Error(`Missing ${provider} quota`);

    // Codex may report weekly quota alone. Validate every reported window below.
    if (!windows.has("weekly") || (provider === "Claude" && !windows.has("5h")))
      throw Error(`Missing ${provider} quota window`);

    for (const [name, row] of windows) {
      if (row === null) throw Error(`Invalid ${provider} quota window`);
      const { remaining, reset, observed } = row;
      if (remaining <= RESERVE_PERCENT || remaining > 100 || (reset !== null && reset <= observed) || observed < 0 ||
          observed <= newerThan || observed > now)
        throw Error(`Low, expired or stale ${provider} quota window`);
      if (now - observed > 600 || (reset !== null && reset <= now)) {
        // A window seen only in provider events may have no cache writer.
        // Surface a decision instead of waiting indefinitely for that writer.
        if (provider === "Codex" && name !== "weekly" && !Object.hasOwn(rows,name))
          throw Error(`Low, expired or stale ${provider} quota window`);
        stale = provider;
      }
    }
  }
  // Check all rows before classifying a boot-time cache as merely old.
  if (stale) throw new OldObservation(`Low, expired or stale ${stale} quota window`);
}
