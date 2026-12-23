import assert from "node:assert/strict";
import { checkNotes } from "./notes.mjs";

export function statusTrail(log) {
  checkNotes(log);
  let last;
  const records = [];
  const keys = new Set();
  for (const e of log) {
    if (e.kind === "step" && e.name.startsWith("status/")) {
      assert.ok(!keys.has(e.name), "duplicate " + e.name);
      keys.add(e.name);
      assert.equal(e.value.schema, "t3wf/status");
      assert.equal(e.value.v, 1);
      const { at, ...current } = e.value;
      assert.equal(new Date(at).toISOString(), at);
      assert.ok(current.about.trim() && current.now.trim());
      assert.doesNotMatch([current.about, current.now, ...(current.facts ?? []).flatMap(f=>[f.label,f.value])].join(" "),
        /[\r\n]|\b[\da-f]{32,64}\b|\bsub_[a-z\d]+\b|\b(?:wake|gather|status|standing|drain)-\d+\b/i);
      assert.ok(JSON.stringify(e.value).length < 6000);
      assert.notDeepEqual(current, last, "quiet work wrote a duplicate status at " + e.name);
      last = current;
      records.push({ name:e.name, value:e.value });
    }
    if (["wait", "sleep", "ask", "agent", "invoke"].includes(e.kind)) {
      assert.ok(last, "no status before " + e.name);
      assert.notEqual(last.state, "done", "stale final status at " + e.name);
    }
  }
  return records;
}
