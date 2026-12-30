// Whether a provider has too little quota for another agent, from the shared cache and the newest local readings in stock T3's
// provider logs.
// Reads bounded tails of recent events.*.log files. Observation time is the timestamp
// on the log line itself; file times only choose which recent files to read.
// Only trust decoded incoming protocol envelopes from the provider adapter.
import { closeSync, fstatSync, openSync, readFileSync, readSync, readdirSync, lstatSync } from "node:fs";
import { join } from "node:path";

export const RESERVE_PERCENT = 5;
export const NO_RESET = 60 * 60_000; // a limit whose end the provider does not tell is tried again after this long
export type Reading = { remaining: number; reset: number | null; observed: number };
export type LocalReadings = Map<string, Map<string, Reading>>;

const LOGS = "userdata/logs/provider";
const GLOBAL_LOG = "events._global.log";
const MAX_AGE_SECONDS = 6 * 3600;
const MAX_FILES = 8;
const TAIL_BYTES = 256 * 1024;
const TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_LINE_BYTES = 64 * 1024;
const LINE_RE = /^\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\] NTIVE: (\{[\s\S]*\})$/;
const CLAUDE_WINDOWS: Record<string, string> = { seven_day: "weekly", five_hour: "5h" };
const CODEX_WINDOWS = new Map([[10080, "weekly"], [300, "5h"]]);

type Found = [provider: string, window: string, reading: Reading];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const finite = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
const percent = (value: number) => Math.round(value * 1e6) / 1e6;
function claudeFound(payload: Record<string, unknown>, observed: number, now: number): Found[] {
  if (payload.type !== "rate_limit_event" || !isRecord(payload.rate_limit_info)) return [];
  const info = payload.rate_limit_info;
  const unified: Record<string, unknown> = isRecord(info.unifiedWindows) ? info.unifiedWindows : {};
  const found: Found[] = [];
  for (const [key, name] of Object.entries(CLAUDE_WINDOWS)) {
    const seen = new Map<string, Reading>();
    for (const entry of [unified[key], info.rateLimitType === key ? info : undefined]) {
      if (!isRecord(entry)) continue;
      const reset = finite(entry.resetsAt);
      if (reset !== undefined && reset <= now) continue;
      // A rejection wins over any positive balance in the same message, even one that
      // omits utilization. Without a reset, only the normal age limit applies.
      if (entry.status === "rejected") {
        seen.set(name, { remaining: 0, reset: reset ?? null, observed });
        break;
      }
      const util = finite(entry.utilization);
      if (reset !== undefined && util !== undefined && util >= 0 && util <= 1 && !seen.has(name))
        seen.set(name, { remaining: percent((1 - util) * 100), reset, observed });
    }
    for (const [window, reading] of seen) found.push(["Claude", window, reading]);
  }
  return found;
}

function codexFound(payload: Record<string, unknown>, observed: number, now: number): Found[] {
  if (payload.method !== "account/rateLimits/updated" || !isRecord(payload.params)) return [];
  const limits = payload.params.rateLimits;
  if (!isRecord(limits) || (limits.limitId != null && limits.limitId !== "codex")) return [];
  const found: Found[] = [];
  // Rolling updates are sparse. A missing flag never clears a reported stop.
  // Keep the two account signals separate from each other and from balances.
  if (limits.rateLimitReachedType != null)
    found.push(["Codex", "stop:rate", { remaining: 0, reset: null, observed }]);
  if (limits.spendControlReached != null && (limits.limitId === "codex" || limits.spendControlReached === true)) {
    const cleared = limits.spendControlReached === false;
    found.push(["Codex", "stop:spend", { remaining: cleared ? 100 : 0, reset: null, observed }]);
  }
  for (const slot of ["primary", "secondary"]) {
    const entry = limits[slot];
    if (!isRecord(entry)) continue;
    const duration = finite(entry.windowDurationMins);
    const used = finite(entry.usedPercent);
    const reset = finite(entry.resetsAt);
    if (reset !== undefined && reset <= now) continue;
    if (used === undefined || used < 0) continue;
    const remaining = percent(Math.max(0, 100 - used));
    // A partial reading can restrict admission. It cannot certify headroom
    // or replace a complete observation with an undated healthy balance.
    if (duration === undefined || !Number.isSafeInteger(duration) || duration <= 0 ||
        reset === undefined || limits.limitId !== "codex") {
      if (remaining <= RESERVE_PERCENT)
        found.push(["Codex", "partial:" + slot, { remaining, reset: reset ?? null, observed }]);
      continue;
    }
    const window = CODEX_WINDOWS.get(duration) ?? "minutes:" + duration;
    found.push(["Codex", window, { remaining, reset, observed }]);
  }
  return found;
}

function parseLine(line: string, now: number): Found[] {
  if (!line.startsWith("[") || !line.slice(0, 64).includes("] NTIVE: {")) return [];
  if (!line.includes("rate_limit_event") && !line.includes("rateLimits/updated") && !line.includes("rateLimits\\/updated"))
    return [];
  if (Buffer.byteLength(line) > MAX_LINE_BYTES) return [];
  const match = LINE_RE.exec(line);
  if (!match) return [];
  const observed = Date.parse(match[1]) / 1000;
  if (!Number.isFinite(observed) || now - observed < 0 || now - observed > MAX_AGE_SECONDS) return [];
  let envelope: unknown;
  try {
    envelope = JSON.parse(match[2]);
  } catch {
    return [];
  }
  if (!isRecord(envelope) || envelope.kind !== "protocol" || !isRecord(envelope.event)) return [];
  const event = envelope.event;
  if (event.direction !== "incoming" || event.stage !== "decoded" || !isRecord(event.payload)) return [];
  if (envelope.provider === "claudeAgent" && envelope.protocol === "claude-agent-sdk.query")
    return claudeFound(event.payload, observed, now);
  if (envelope.provider === "codex" && envelope.protocol === "codex.app-server")
    return codexFound(event.payload, observed, now);
  return [];
}

function keep(best: LocalReadings, [provider, window, reading]: Found) {
  let windows = best.get(provider);
  if (!windows) best.set(provider, (windows = new Map()));
  const prev = windows.get(window);
  // Newest observation wins. At the same instant, the more restrictive reading wins.
  if (!prev || reading.observed > prev.observed || (reading.observed === prev.observed && reading.remaining < prev.remaining))
    windows.set(window, reading);
}

function recentLogs(dir: string, now: number): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  // A file last written before the trust window cannot hold a reading inside it.
  const cutoff = (now - MAX_AGE_SECONDS - 60) * 1000;
  const global: string[] = [];
  const recent: [number, string][] = [];
  for (const name of names) {
    if (!name.startsWith("events.") || !name.endsWith(".log")) continue;
    try {
      const stat = lstatSync(join(dir, name));
      if (!stat.isFile() || stat.mtimeMs < cutoff) continue;
      if (name === GLOBAL_LOG) global.push(name);
      else recent.push([stat.mtimeMs, name]);
    } catch {
      continue;
    }
  }
  recent.sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return [...global, ...recent.slice(0, MAX_FILES).map(([, name]) => name)].map(name => join(dir, name));
}

// Returns bytes consumed. Only the tail is read; a partial first line is dropped.
function scanTail(path: string, limit: number, now: number, best: LocalReadings): number {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const length = Math.min(size, limit);
    if (length <= 0) return 0;
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, size - length);
    let text = buffer.toString("utf8", 0, read);
    if (length < size) {
      const cut = text.indexOf("\n");
      text = cut === -1 ? "" : text.slice(cut + 1);
    }
    for (const raw of text.split("\n")) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      for (const found of parseLine(line, now)) keep(best, found);
    }
    return read;
  } catch {
    return 0;
  } finally {
    try {
      if (fd !== undefined) closeSync(fd);
    } catch {
      /* already closed */
    }
  }
}

// Newest trusted reading per provider and window. Missing or unreadable
// logs contribute nothing. Never throws.
export function readLocalReadings(root: string, now: number): LocalReadings {
  const best: LocalReadings = new Map();
  let budget = TOTAL_BYTES;
  for (const path of recentLogs(join(root, LOGS), now)) {
    if (budget <= 0) return best;
    budget -= scanTail(path, Math.min(budget, TAIL_BYTES), now, best);
  }
  return best;
}

function cached(root: string, provider: string): Record<string, unknown> {
  try { return JSON.parse(readFileSync(join(root, "caches/delegation-quota/windows-v2.json"), "utf8"))?.data?.[provider] ?? {}; } catch { return {}; }
}

// Whether a reading that still counts shows too little quota: the newest one of a window whose reset has not passed. One
// without a reset counts for an hour. Everything else lets the agent start, because a limit it meets is taken care of.
// `since`: the end of a limit that was just waited for, which a window that ended by then no longer tells anything about.
export function quotaLow(root: string, provider: string, now = Date.now() / 1000, since = 0): boolean {
  const windows = new Map<string, Reading>(readLocalReadings(root, now).get(provider) ?? []);
  for (const [name, row] of Object.entries(cached(root, provider))) {
    if (!Array.isArray(row)) continue;
    const [remaining, reset, observed] = row as any[];
    if (typeof remaining === "number" && !(windows.get(name)?.observed! > observed)) windows.set(name, { remaining, reset, observed });
  }
  return [...windows.values()].some(w => w.remaining <= RESERVE_PERCENT && (w.reset ?? w.observed) > since && (w.reset ?? w.observed + NO_RESET / 1000) > now);
}
