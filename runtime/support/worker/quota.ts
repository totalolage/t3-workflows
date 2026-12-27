import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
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

// Optional host policy. Without the file every value keeps its original default.
export type QuotaPolicy = {
  maxAgeSeconds: number; requireClaude5h: boolean; allowGemini: boolean;
};
export const DEFAULT_POLICY: Readonly<QuotaPolicy> =
  Object.freeze({ maxAgeSeconds: 600, requireClaude5h: true, allowGemini: false });
const MAX_POLICY_AGE = 6 * 3600;

// The file must be a private regular file owned by this user. Any other
// state, unknown key or invalid value is an error, never a silent default.
export function quotaPolicy(root: string): QuotaPolicy {
  const path = join(root, "workflow-safety", "quota-policy.json");
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...DEFAULT_POLICY };
    throw Error("Quota policy unavailable or not a private file");
  }
  let raw: unknown;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0)
      throw Error("Quota policy must be a private file owned by this user");
    try { raw = JSON.parse(readFileSync(fd, "utf8")); }
    catch { throw Error("Invalid quota policy"); }
  } finally { closeSync(fd); }
  if (!isRecord(raw)) throw Error("Invalid quota policy");
  const policy: QuotaPolicy = { ...DEFAULT_POLICY };
  for (const [key, value] of Object.entries(raw)) {
    if (key === "maxAgeSeconds" && typeof value === "number" && Number.isFinite(value) && value > 0 && value <= MAX_POLICY_AGE)
      policy.maxAgeSeconds = value;
    else if ((key === "requireClaude5h" || key === "allowGemini") && typeof value === "boolean")
      policy[key] = value;
    // Only agents on the second server of earlier releases used it. A file that still has it stays valid.
    else if (key === "staleAction" && (value === "wait" || value === "ask")) continue;
    else throw Error("Invalid quota policy " + JSON.stringify(key).slice(0, 80));
  }
  return policy;
}

export function checkQuota(
  root: string,
  providers: string[],
  now: number,
  newerThan = -1,
): void {
  if (!Number.isFinite(newerThan) || !Number.isFinite(now) || now < 0 || providers.length === 0)
    throw Error("Invalid quota check");
  const policy = quotaPolicy(root);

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
    if (provider !== "Claude" && provider !== "Codex" && !(provider === "Gemini" && policy.allowGemini))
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
    // A host policy may accept weekly-only Claude, but a reported 5h window still counts.
    if (!windows.has("weekly") || (provider === "Claude" && policy.requireClaude5h && !windows.has("5h")) ||
        (provider === "Gemini" && !windows.has("5h")))
      throw Error(`Missing ${provider} quota window`);

    for (const [name, row] of windows) {
      if (row === null) throw Error(`Invalid ${provider} quota window`);
      const { remaining, reset, observed } = row;
      if (remaining <= RESERVE_PERCENT || remaining > 100 || (reset !== null && reset <= observed) || observed < 0 ||
          observed <= newerThan || observed > now)
        throw Error(`Low, expired or stale ${provider} quota window`);
      if (now - observed > policy.maxAgeSeconds || (reset !== null && reset <= now)) {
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
