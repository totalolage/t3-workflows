import { homedir } from "node:os";
import { join } from "node:path";
import type { WakeEvent } from "../lib/exangelos.ts";
import { defaultTypes } from "../lib/v2h-pure.ts";

export const scratchProject = () => join(process.env.T3CODE_HOME || join(homedir(), ".t3"), "scratch");

export { acceptsWake, segmentAtCutoff } from "../lib/v2h-pure.ts";

// The classifier sees the supplied excerpt and navigation metadata, never raw connector payloads.
export const excerpts = (events: ReadonlyArray<WakeEvent>, p: {
  connector: "slack" | "teams"; scope?: string; types?: ReadonlyArray<string>;
}) => {
  const messages = new Set(defaultTypes(p.connector));
  const types = new Set(p.types ?? defaultTypes(p.connector, p.scope));
  const seen = new Set<number>();
  return events.flatMap(({ number, type, summary, link, occurredAt, payload }) => {
    if (!messages.has(type) || !types.has(type) || !Number.isSafeInteger(number) || number <= 0 || seen.has(number)) return [];
    const detail = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    const supplied = [summary, detail.excerpt, detail.text, detail.preview]
      .flatMap(value => typeof value === "string" && value.trim() ? [classifierText(value.trim())] : []);
    if (!supplied.length) return [];
    seen.add(number);
    const cleanLink = [detail.permalink, link].flatMap(raw =>
      typeof raw === "string" ? [connectorLink(p.connector, raw)] : []).find(Boolean);
    const message = p.connector === "slack" && typeof detail.messageTs === "string" && /^\d{10}\.\d{6}$/.test(detail.messageTs)
      ? detail.messageTs : cleanLink?.split("?")[0];
    // Slack can supply additional details for an earlier arrival. Edits are distinct messages for routing.
    const identity = message && type !== "message.edited" ? message : undefined;
    return [{
      number, type, summary: [...new Set(supplied)].join("\n").slice(0, 2000),
      link: cleanLink, occurredAt, identity,
    }];
  });
};

export type Excerpt = ReturnType<typeof excerpts>[number];

// Defense in depth for agent output. Never use a raw quote as a fallback.
export const redact = (text: string) => text
  // Consume the delimited value in the same match as its label. A value may itself end in "token".
  .replace(/(?:(\*{1,2}|_{1,2}|`{1,3}|~~)([^\n*_`~]{0,64}?(?:bearer|password|token|secret|credential|api[ _-]?key))\s*[:=]?\1|\b(bearer|password|token|secret|credential|api[ _-]?key)\b)\s*(?:(?:[:=]|is\b)\s*)?(`{1,3}|\*{1,2}|_{1,2}|"|')[^\n]+?\4/gi, "$2$3 [redacted]")
  .replace(/(\*{1,2}|_{1,2}|`{1,3}|~~)([^\n*_`~]{0,64}?(?:bearer|password|token|secret|credential|api[ _-]?key))(?:(?:\s*[:=]\1|\1\s*(?:[:=]|is\b))\s*\S+|\1\s+\S+)/gi, "$2 [redacted]")
  .replace(/\b(?:bearer\s+|(?:password|token|secret|credential|api[ _-]?key)\s*(?:[:=]|is\b)\s*)[^\s]+/gi, "[redacted]")
  .replace(/\b(?:token|secret|credential|password|api[ _-]?key)\s+[\w./+=-]{12,}/gi, "[redacted]")
  .replace(/\b(?:xox[baprs]-|gh[pousr]_|github_pat_|sk-)[\w-]+/g, "[redacted]");
export const sourceLink = (link: string | null) => {
  if (!link) return null;
  try {
    const url = new URL(link);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
    const timestamp = url.searchParams.get("thread_ts");
    const channel = url.searchParams.get("cid");
    url.hash = "";
    url.search = "";
    if (timestamp && /^\d{10}\.\d{6}$/.test(timestamp)) url.searchParams.set("thread_ts", timestamp);
    if (channel && /^[CDG][A-Z0-9]{8,12}$/.test(channel)) url.searchParams.set("cid", channel);
    return url.href;
  } catch { return null; }
};

export const topicLink = (raw: string | null) => {
  const clean = sourceLink(raw);
  if (!clean) return "[link withheld]";
  const u = new URL(clean);
  if (/^[a-z0-9-]+\.slack\.com$/i.test(u.hostname) && /^\/archives\/[CDG][A-Z0-9]+\/p\d+$/.test(u.pathname)) return clean;
  if (/^teams\.(microsoft\.com|cloud\.microsoft)$/i.test(u.hostname) && /^\/l\/message\/[^/]+\/\d+$/.test(u.pathname)) return clean;
  return "[link withheld]";
};
export const connectorLink = (connector: "slack" | "teams", raw: string) => {
  const clean = topicLink(raw);
  if (clean === "[link withheld]") return undefined;
  const slack = new URL(clean).hostname.endsWith(".slack.com");
  return slack === (connector === "slack") ? clean : undefined;
};
const LINK = /(?:https?:\/\/|(?:[\w-]+\.)+[a-z]{2,}\/)[^\s<>]+/gi;
export const topicText = (s: string) => redact(s).replace(LINK, topicLink);

// A directly referenced PR or Jira issue keeps only its identifier: never its query, hash, userinfo or other path parts.
const PR_PATH = /^\/([\w.-]+)\/([\w.-]+)\/pull\/(\d{1,9})(?:\/(?:files|checks|commits))?\/?$/;
const JIRA_PATH = /^\/browse\/([A-Z][A-Z0-9]+-\d{1,9})\/?$/i;
const handleOf = (raw: string): string | null => {
  let url: URL;
  try { url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  if (url.hostname === "github.com") {
    const pr = PR_PATH.exec(url.pathname);
    return pr ? `PR ${pr[1]}/${pr[2]}#${pr[3]}` : null;
  }
  if (/^[a-z0-9-]+\.atlassian\.net$/.test(url.hostname)) {
    const jira = JIRA_PATH.exec(url.pathname);
    return jira ? `Jira ${jira[1].toUpperCase()}` : null;
  }
  return null;
};
const TRAILING = /[)\]}>.,;:!?'"*_`]+$/;
// Classifier input: a PR or Jira link becomes its handle; every other link keeps the topicText result.
export const classifierText = (s: string) => redact(s).replace(LINK, raw => {
  const core = raw.replace(TRAILING, "");
  return handleOf(core) ?? topicLink(raw);
});
// Classifier output carries no links at all. The caller attaches the original permalink itself.
export const outputText = (s: string) => classifierText(s).replace(LINK, "[link withheld]");
