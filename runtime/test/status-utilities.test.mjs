import test from "node:test";
import assert from "node:assert/strict";
import { install, Effect } from "./support/mock.mjs";
import { statusTrail } from "./support/status.mjs";

install();
globalThis.T3.webhook = () => ({});
const start = Date.parse("2026-01-19T13:00:00Z");
const base = { requestId: "abcabcab-abcd-1234-abcd-abcabcabcabc", id: "sub_fixture", action: "pause",
  expectedTarget: { harness: "t3", sessionId: "owner" }, expectedRevision: "r1-0123456789abcdef", issuedAt: start };
const step = T3.step;
let fixture;
const journal = new Map();
// Never execute the action. Record exactly one synthetic receipt, then reuse it on replay.
T3.step = (name, opts, effect) => step(name, opts, Effect.promise(async () => {
  if (journal.has(name)) return journal.get(name);
  if (fixture.replay) assert.fail("extra step on replay " + name);
  let result;
  if (name.startsWith("status/")) result = await effect.run();
  else {
    assert.equal(name,"apply");
    fixture.applied++;
    result = fixture.result;
  }
  journal.set(name,result);
  return result;
}));
const { subscriptionControl } = await import("../subscription-control.ts");
for (const [action, result, text] of [
  ["pause", {ok:true}, "Pause request confirmed"],
  ["resume", {ok:true}, "Resume request confirmed"],
  ["cancel", {ok:false,error:"outcome_unknown"}, "Could not confirm the change"],
  ["pause", {ok:false,error:"stale_request"}, "Request expired"],
  ["resume", {ok:false,error:"revision_mismatch"}, "Subscription changed before the request"],
]) test("controls report the receipt only, including replay of " + (result.error ?? action), async () => {
  const request = { method:"POST", body:JSON.stringify({...base,action}) };
  journal.clear();
  fixture = {applied:0, result:{requestId:base.requestId,...result}};
  let first;
  for (const replay of [false,true]) {
    fixture.replay = replay;
    globalThis.__SC = {now: start + (replay ? 600_000 : 0)};
    globalThis.__LOG = [];
    assert.deepEqual(await subscriptionControl.body(request).run(),fixture.result);
    assert.deepEqual(__LOG.map(e=>e.name),["apply","status/1"]);
    assert.equal(fixture.applied,1);
    const trail = statusTrail(__LOG);
    assert.equal(trail[0].value.now,text);
    assert.equal(trail[0].value.watch,undefined);
    assert.equal(trail[0].value.state,result.ok ? "done" : "blocked");
    if (replay) assert.deepEqual(trail,first);
    first = structuredClone(trail);
  }
});
test("unusable control input creates no action or status",async()=>{
  globalThis.__SC = {now:start};
  globalThis.__LOG = [];
  await assert.rejects(subscriptionControl.body({method:"POST",body:"!"}).run(),e=>e.kind==="stop");
  assert.deepEqual(__LOG,[]);
});
