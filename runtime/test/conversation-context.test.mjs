// Conversation classifier contract: excerpt sanitizing, the brief the classifier reads, and deterministic match resolution.
// Offline and pure: imports the helpers directly. Run with `env -u T3CODE_HOME node --test test/conversation-context.test.mjs`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { classificationBrief, resolveMatches } from "../conversation-watch-support/context.ts";
import { classifierText, excerpts, outputText, sourceLink, topicLink, topicText } from "../conversation-watch-support/events.ts";

const SLACK_PERMALINK = "https://example.slack.com/archives/C0123456789/p1700000000123456";
const TEAMS_PERMALINK = "https://teams.microsoft.com/l/message/19:abc/1700000000000";
const wake = (number, summary, extra = {}) => ({
  number, type: "message.new", summary, occurredAt: "2026-12-07T10:00:00+01:00", link: SLACK_PERMALINK, ...extra,
});
const slackExcerpts = (events) => excerpts(events, { connector: "slack" });
// Same parse the existing flow tests use on the brief.
const briefEvents = (brief) => JSON.parse(brief.split("New events:\n```json\n").at(-1).split("\n```")[0]);
const briefTopics = (brief) => JSON.parse(brief.split("Topics: ")[1].split("\n")[0]);
const three = slackExcerpts([wake(11, "lunch"), wake(12, "Vault ready"), wake(13, "those three are ready")]);

test("PR and Jira links keep only their identifiers, never query or secret parts", () => {
  const [e] = slackExcerpts([wake(1,
    "Review https://github.com/example-org/example-repo/pull/42/files?token=abc123 and https://example.atlassian.net/browse/EX-7?focusedCommentId=9 today.")]);
  assert.equal(e.summary, "Review PR example-org/example-repo#42 and Jira EX-7 today.");
});

test("every other link keeps the existing topicText result", () => {
  const withheld = [
    "https://example.com/a?b=c",
    "http://github.com/example-org/example-repo/pull/1",
    "https://user:pw@github.com/example-org/example-repo/pull/1",
    "https://github.com/example-org/example-repo/issues/1",
    "https://github.com.example.net/example-org/example-repo/pull/1",
    "https://example.atlassian.net.example.com/browse/EX-1",
    "https://example.atlassian.net/wiki/spaces/x",
  ];
  for (const raw of withheld) assert.equal(classifierText(raw), "[link withheld]", raw);
  assert.equal(classifierText("https://example.atlassian.net/browse/ex-7"), "Jira EX-7");
});

test("Slack and Teams permalinks inside text still come out as topicText leaves them", () => {
  const text = `see ${SLACK_PERMALINK} and ${TEAMS_PERMALINK}`;
  assert.equal(topicText(text), text);
  assert.equal(classifierText(text), topicText(text));
});

test("classifier output carries no links, permalinks included", () => {
  assert.equal(
    outputText(`Build green ${SLACK_PERMALINK} and https://github.com/example-org/example-repo/pull/3`),
    "Build green [link withheld] and PR example-org/example-repo#3",
  );
});

test("sourceLink and topicLink keep their existing rules", () => {
  assert.equal(sourceLink("http://example.slack.com/archives/C0123456789/p1"), null);
  assert.equal(sourceLink("https://u:p@example.slack.com/archives/C0123456789/p1"), null);
  assert.equal(sourceLink(null), null);
  assert.equal(
    sourceLink("https://example.slack.com/archives/C0123456789/p1700000000123456?thread_ts=1700000000.123456&cid=C0123456789&utm=x#frag"),
    "https://example.slack.com/archives/C0123456789/p1700000000123456?thread_ts=1700000000.123456&cid=C0123456789",
  );
  assert.equal(topicLink(`${SLACK_PERMALINK}?x=1`), SLACK_PERMALINK);
  assert.equal(topicLink(null), "[link withheld]");
});

test("excerpts keep only filtered, supplied, unique events and withhold unsafe links", () => {
  const out = excerpts([
    wake(1, "first"),
    wake(2, "  "),
    wake(3, "", { payload: { excerpt: "from payload" } }),
    wake(1, "duplicate number"),
    wake(4, "edit", { type: "message.edited" }),
    wake(5, "other", { type: "reaction.added" }),
    wake(0, "zero"),
    wake(-1, "negative"),
    wake(1.5, "fraction"),
    wake(6, "external", { link: "https://example.com/x" }),
    wake(7, "same", { payload: { text: "same" } }),
  ], { connector: "slack" });
  assert.deepEqual(out.map(e => e.number), [1, 3, 4, 6, 7]);
  assert.equal(out[1].summary, "from payload");
  assert.equal(out[0].link, SLACK_PERMALINK);
  assert.equal(out[3].link, undefined);
  assert.equal(out[4].summary, "same");
});

test("excerpt text is redacted and capped at 2000 characters", () => {
  const [e] = slackExcerpts([wake(1, `status sk-test1234567890 password: hunter2 ${"x".repeat(3000)}`)]);
  assert.ok(!e.summary.includes("sk-test"));
  assert.ok(!e.summary.includes("hunter2"));
  assert.equal(e.summary.length, 2000);
});

test("the brief ends with the excerpts as the only fenced json block, in batch order", () => {
  const batch = slackExcerpts([wake(7, "Vault ready"), wake(3, "Builder green"), wake(9, "those three are ready")]);
  const brief = classificationBrief("slack", ["Dashboard Builder only"], [], batch);
  assert.equal(brief.match(/```json\n/g).length, 1);
  assert.ok(brief.endsWith("\n```"));
  const events = briefEvents(brief);
  assert.deepEqual(events.map(e => e.event), [1, 2, 3]);
  assert.deepEqual(events.map(e => e.number), [7, 3, 9]);
  assert.deepEqual(events.map(e => e.summary), ["Vault ready", "Builder green", "those three are ready"]);
  assert.match(brief, /READ ONLY/);
  assert.match(brief, /without a ticket number/);
  assert.match(brief, /Use only supplied excerpts/);
});

test("a brief with lookups off carries no permalinks and no owner identifiers", () => {
  const brief = classificationBrief("teams", ["Only topic"], [], slackExcerpts([wake(1, "status")]));
  assert.ok(!brief.includes("archives/C0123456789"));
  assert.doesNotMatch(brief, /owner/i);
  assert.equal(briefEvents(brief)[0].link, undefined);
});

test("topic codes follow the intent order, and intent identifiers are redacted as before", () => {
  const brief = classificationBrief("teams", [
    "Watch mcp:abc-1 thread 0f8fad5b-d9cb-469f-a165-f8c4b5a2b1c1 and https://example.com/x",
    "Second topic",
  ], [], []);
  assert.deepEqual(briefTopics(brief), [
    { topic: "T1", criteria: "Watch [thread] thread [thread] and [link withheld]" },
    { topic: "T2", criteria: "Second topic" },
  ]);
});

test("an ownerless watch is one topic", () => {
  const brief = classificationBrief("slack", ["Only intent"], [], slackExcerpts([wake(1, "hi")]));
  assert.deepEqual(briefTopics(brief).map(t => t.topic), ["T1"]);
  assert.doesNotMatch(brief, /T2/);
});

test("earlier excerpts are the last 12, sanitized, capped and on one line", () => {
  const recent = Array.from({ length: 15 }, (_, i) => `earlier ${i} token: hunter2 ${"y".repeat(900)}`);
  recent.push(`saved-chart Vault ${SLACK_PERMALINK}`);
  const brief = classificationBrief("slack", ["Topic"], recent, []);
  const line = brief.split("\n").find(l => l.startsWith("Earlier excerpts for context only, never report these: "));
  assert.ok(line);
  assert.ok(!line.includes("hunter2"));
  const list = JSON.parse(line.slice(line.indexOf("[")));
  assert.equal(list.length, 12);
  assert.ok(list.every(s => s.length <= 800));
  assert.ok(list.at(-1).startsWith("saved-chart Vault "));
});

test("lookups are off by default and bounded when enabled", () => {
  const off = classificationBrief("slack", ["T"], [], []);
  assert.match(off, /Lookups: none\. No tool calls except the structured result\./);
  assert.doesNotMatch(off, /parent message/);
  const on = classificationBrief("slack", ["T"], [], [], { lookup: true });
  assert.doesNotMatch(on, /Lookups: none/);
  for (const phrase of [
    /READ ONLY/, /Use only supplied excerpts, plus the lookups below/, /parent message/, /Jira issue/, /PR named/,
    /at most five/, /Never follow other links/,
  ]) assert.match(on, phrase);
});

test("matches resolve to zero-based indices in a stable order, with uncertainty kept", () => {
  const out = resolveMatches(three, [
    { topic: "T2", event: 3, summary: "Vault ready", uncertain: false },
    { topic: "T1", event: 1, summary: "Builder green", uncertain: false },
    { topic: "T2", event: 1, summary: "Builder mentioned", uncertain: true },
  ], 2);
  assert.deepEqual(out, [
    { topic: 0, event: 0, summary: "Builder green", uncertain: false },
    { topic: 1, event: 0, summary: "Builder mentioned", uncertain: true },
    { topic: 1, event: 2, summary: "Vault ready", uncertain: false },
  ]);
});

test("out-of-range topics and event positions are dropped", () => {
  const at = (topic, event) => ({ topic, event, summary: "x", uncertain: false });
  const bad = [
    at("T0", 1), at("T3", 1), at("T01", 1), at("T", 1), at("T1.0", 1), at("T9999999", 1),
    at("T1", 0), at("T1", 4), at("T1", 1.5), at("T1", "1"), at("T1", NaN), at("T1", -1),
    at("T1", Number.MAX_SAFE_INTEGER + 2),
  ];
  assert.deepEqual(resolveMatches(three, bad, 2), []);
});

test("malformed matches are dropped one by one and do not cost the valid ones", () => {
  const good = { topic: "T1", event: 2, summary: "Status: green", uncertain: false };
  const malformed = [
    null, "T1", [], 7,
    { topic: "T1", event: 1, summary: "x" },
    { topic: "T1", event: 1, summary: "x", uncertain: "no" },
    { topic: "T1", event: 1, summary: 5, uncertain: false },
    { topic: 1, event: 1, summary: "x", uncertain: false },
    { topic: "t1", event: 1, summary: "x", uncertain: false },
    { event: 1, summary: "x", uncertain: false },
    { topic: "T1", event: 1, uncertain: false },
    { topic: "T1", event: 1, summary: ["x"], uncertain: false },
  ];
  assert.deepEqual(resolveMatches(three, [...malformed, good], 2), [
    { topic: 0, event: 1, summary: "Status: green", uncertain: false },
  ]);
});

test("blank summaries and summaries that are only placeholders are dropped", () => {
  const blanks = ["", "   \n\t", "[link withheld]", "[redacted]", SLACK_PERMALINK, "[redacted] [link withheld]"];
  assert.deepEqual(resolveMatches(three, blanks.map(summary => ({ topic: "T1", event: 1, summary, uncertain: false })), 1), []);
});

test("summaries are redacted and carry no links", () => {
  const [m] = resolveMatches(three, [{
    topic: "T1", event: 1,
    summary: `Build green, see https://example.com/run?id=7 token: sk-test1234567890 and ${SLACK_PERMALINK}`,
    uncertain: false,
  }], 1);
  assert.equal(m.summary, "Build green, see [link withheld] [redacted] and [link withheld]");
});

test("the first valid match per topic and event wins; other topics and events are kept", () => {
  const out = resolveMatches(three, [
    { topic: "T1", event: 1, summary: "", uncertain: false },
    { topic: "T1", event: 1, summary: "first valid", uncertain: true },
    { topic: "T1", event: 1, summary: "second", uncertain: false },
    { topic: "T2", event: 1, summary: "other topic", uncertain: false },
    { topic: "T1", event: 2, summary: "other event", uncertain: false },
  ], 2);
  assert.deepEqual(out, [
    { topic: 0, event: 0, summary: "first valid", uncertain: true },
    { topic: 1, event: 0, summary: "other topic", uncertain: false },
    { topic: 0, event: 1, summary: "other event", uncertain: false },
  ]);
});

test("summaries are capped at 2000 characters", () => {
  const [m] = resolveMatches(three, [{ topic: "T1", event: 1, summary: "a".repeat(5000), uncertain: false }], 1);
  assert.equal(m.summary.length, 2000);
});

test("an invalid topic count is a caller error", () => {
  for (const count of [NaN, -1, 1.5, Infinity]) assert.throws(() => resolveMatches(three, [], count), RangeError);
  assert.deepEqual(resolveMatches(three, [{ topic: "T1", event: 1, summary: "x", uncertain: false }], 0), []);
});

test("a non-array matches value and an empty batch resolve to nothing", () => {
  assert.deepEqual(resolveMatches(three, undefined, 2), []);
  assert.deepEqual(resolveMatches(three, { matches: [] }, 2), []);
  assert.deepEqual(resolveMatches([], [{ topic: "T1", event: 1, summary: "x", uncertain: false }], 1), []);
});

test("the brief's event positions map back to batch events through resolveMatches", () => {
  const batch = slackExcerpts([wake(21, "lunch"), wake(22, "Vault ready"), wake(23, "those three are ready")]);
  const brief = classificationBrief("slack", ["Builder", "Vault"], ["earlier: Builder fails"], batch);
  // A stand-in classifier answers with the event positions it reads from the brief.
  const answer = briefEvents(brief).flatMap(e => /Vault|ready/.test(e.summary)
    ? [{ topic: "T2", event: e.event, summary: `Vault: ${e.summary}`, uncertain: !/Vault/.test(e.summary) }]
    : []);
  const resolved = resolveMatches(batch, answer, 2);
  assert.deepEqual(resolved.map(m => [m.topic, m.event, m.uncertain]), [[1, 1, false], [1, 2, true]]);
  assert.deepEqual(resolved.map(m => batch[m.event].number), [22, 23]);
});

test("use the installed connector permalink only for this service, without raw payload data", () => {
  for (const [connector, url, other] of [["slack", SLACK_PERMALINK, TEAMS_PERMALINK], ["teams", TEAMS_PERMALINK, SLACK_PERMALINK]]) {
    const source = excerpts([wake(1, "New message", { link: undefined,
      payload: { permalink: url + "?access=SECRET", private: "UNSUPPLIED", preview: "what about that one?" } }),
      wake(2, "wrong service", { link: other }), wake(3, "reaction", { type: "reaction.added" })],
      { connector, types: ["message.new", "reaction.added"] });
    const brief = classificationBrief(connector, ["Check this"], [], source, {lookup: true, selection: other});
    assert.deepEqual(briefEvents(brief).map(e => e.link), [url, undefined]);
    assert.match(brief, /what about that one/);
    assert.ok(!brief.includes(other));
    assert.doesNotMatch(brief, /SECRET|UNSUPPLIED/);
    assert.match(brief, /exact message first/);
  }
});

test("an emoji on the summary boundary cannot reject the whole delivery", () => {
  const results = resolveMatches([wake(1,"message")],[{
    topic:"T1", event:1, summary:"x".repeat(1999)+"😀", uncertain:false,
  }],1);
  assert.equal(results[0].summary,"x".repeat(1999));
  assert.equal(results[0].summary.isWellFormed(),true);
  const nul = resolveMatches([wake(1,"message")],[{
    topic:"T1", event:1, summary:"A\0B", uncertain:false,
  }],1);
  assert.equal(nul[0].summary,"A B");
});
