// Real route and receipt reads with a test-only transport. No server, provider or installed home.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { registerHooks } from "node:module";

const hooks = registerHooks({ resolve(specifier, context, next) {
  if (specifier === "./owner-queue.ts") return {
    shortCircuit: true,
    url: "data:text/javascript,export const queueOwner=(...args)=>globalThis.transport(...args)",
  };
  return next(specifier, context);
}});
const { deliverMatch, deliveryKey } = await import("../conversation-watch-support/delivery.ts");
hooks.deregister();

function fixture(t) {
  const prior = process.env.T3CODE_HOME;
  const root = mkdtempSync(join(tmpdir(), "conversation-route-"));
  process.env.T3CODE_HOME = root;
  mkdirSync(join(root, "userdata"));
  const db = new DatabaseSync(join(root, "userdata", "statev2.sqlite"));
  t.after(() => {
    db.close();
    if (prior === undefined) delete process.env.T3CODE_HOME;
    else process.env.T3CODE_HOME = prior;
    delete globalThis.transport;
    rmSync(root, { recursive:true, force:true });
  });
  const d = { run:"watch", subject:"slack:scope", owner:"subscriber", intent:"Issue 'A'", service:"Slack",
    sources:["message:1","message:2"], summary:"An update on issue A." };
  db.exec(`
    CREATE TABLE workflow_runs (run_id TEXT,workflow TEXT,status TEXT,ended_at TEXT,tags_json TEXT);
    INSERT INTO workflow_runs VALUES ('watch','conversation-watch','running',NULL,'["conv:slack:scope"]');
    CREATE TABLE workflow_store (key TEXT PRIMARY KEY, value_json TEXT);
    INSERT INTO workflow_store VALUES ('conversation-watch/lease/slack:scope','{"runId":"watch"}');
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT,archived_at TEXT,deleted_at TEXT,payload_json TEXT);
    INSERT INTO orchestration_v2_projection_threads VALUES ('subscriber',NULL,NULL,'{"lineage":{"rootThreadId":"subscriber"}}');
    CREATE TABLE orchestration_command_receipts (command_id TEXT PRIMARY KEY, aggregate_kind TEXT, aggregate_id TEXT, command_type TEXT, status TEXT);
  `);
  const topic = (v) => db.prepare("INSERT OR REPLACE INTO workflow_store VALUES (?,?)")
    .run("conversation-watch/topics/watch/subscriber",JSON.stringify(v));
  topic({enabled:true,intent:d.intent});
  const record = (owner, key, status = "accepted") => db.prepare("INSERT INTO orchestration_command_receipts VALUES (?,'thread',?,'message.dispatch',?)")
    .run("command:conversation-watch:" + key, owner, status);
  const sends = [];
  globalThis.transport = async (owner,key,text,confirm) => {
    confirm();
    sends.push({owner,key,text});
    record(owner,key);
  };
  return {d, db, sends, topic, record};
}

test("a confirmed receipt survives replay, a changed summary and event reordering",async t=>{
  const {d,sends} = fixture(t);
  assert.equal(await deliverMatch(d),"queued");
  assert.equal(await deliverMatch({...d,summary:"alternate",sources:[...d.sources].reverse()}),"queued");
  assert.equal(sends.length,1);
  assert.equal(sends[0].owner,d.owner);
  assert.match(sends[0].text,/^\[Automated Slack/);
  assert.match(sends[0].text,/no permission to post/);
  assert.ok(sends[0].text.endsWith(d.summary));
  assert.ok(!sends[0].text.includes(d.intent));
  for (const change of [{owner:"second"}, {sources:["another"]}, {run:"different"}, {subject:"other"}])
    assert.notEqual(deliveryKey(d),deliveryKey({...d,...change}));
});

for (const [label,statement,expected] of [
  ["cancelled", "INSERT INTO workflow_store VALUES ('monitor-control/conversation-watch/watch','{}')","changed"],
  ["ended","UPDATE workflow_runs SET ended_at='end'","changed"],
  ["paused","UPDATE workflow_runs SET status='paused'","changed"],
  ["other subject","UPDATE workflow_runs SET tags_json='[]'","changed"],
  ["other handler","UPDATE workflow_runs SET workflow='other'","changed"],
  ["lease moved","UPDATE workflow_store SET value_json='{}' WHERE key LIKE '%/lease/%'","changed"],
  ["disabled","UPDATE workflow_store SET value_json=json_set(value_json,'$.enabled',0)","changed"],
  ["intent changed","UPDATE workflow_store SET value_json=json_set(value_json,'$.intent','B')","reworded"],
  ["blank intent","UPDATE workflow_store SET value_json=json_set(value_json,'$.intent','   ')","changed"],
  ["intent missing","UPDATE workflow_store SET value_json=json_remove(value_json,'$.intent')","changed"],
  ["disabled and edited","UPDATE workflow_store SET value_json=json_set(value_json,'$.intent','B','$.enabled',json('false'))","changed"],
  ["cancelled and edited","UPDATE workflow_store SET value_json=json_set(value_json,'$.intent','B'); INSERT INTO workflow_store VALUES ('monitor-control/conversation-watch/watch','{}')","changed"],
  ["lease moved and edited","UPDATE workflow_store SET value_json=json_set(value_json,'$.intent','B','$.runId','next')","changed"],
  ["archived","UPDATE orchestration_v2_projection_threads SET archived_at='now'","unavailable"],
  ["deleted","UPDATE orchestration_v2_projection_threads SET deleted_at='now'","unavailable"],
  ["subagent","UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.lineage.parentThreadId','parent')","unavailable"],
  ["unlinked","UPDATE orchestration_v2_projection_threads SET payload_json='{}'","unavailable"],
  ["worker","UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.workflowRun','workflow')","unavailable"],
  ["unreadable route","DROP TABLE workflow_store","unconfirmed"],
]) test("skip before even opening a connection when " + label,async t=>{
  const {db,d,sends}=fixture(t);
  db.exec(statement);
  assert.equal(await deliverMatch(d),expected);
  assert.deepEqual(sends,[]);
});

test("topic removal during authentication prevents the send",async t=>{
  const {topic,d}=fixture(t);
  let dispatches=0;
  globalThis.transport=async (_owner,_key,_text,confirm)=>{
    topic({enabled:false,intent:d.intent});
    confirm();
    dispatches++;
  };
  assert.equal(await deliverMatch(d),"changed");
  assert.equal(dispatches,0);
});

for (const status of ["accepted","rejected","missing","wrong target"])
  test("lost reply with receipt " + status,async t=>{
    const {d,record}=fixture(t);
    let attempts=0;
    globalThis.transport=async(owner,key,_text,confirm)=>{
      confirm();
      attempts++;
      if (status!=="missing") record(status==="wrong target"?"stranger":owner,key,status==="rejected"?status:"accepted");
      throw Error("Reply lost");
    };
    assert.equal(await deliverMatch(d),status==="accepted"?"queued":"unconfirmed");
    assert.equal(attempts,1);
  });

test("a recorded receipt wins if a replay falls outside working hours", async t => {
  const {d,sends} = fixture(t);
  const closed = {days:[], start:"09:00",end:"17:00",timeZone:"UTC"};
  assert.equal(await deliverMatch({...d,hours:closed}),"closed");
  assert.equal(sends.length,0);
  assert.equal(await deliverMatch(d),"queued");
  assert.equal(await deliverMatch({...d,hours:closed}),"queued");
  assert.equal(sends.length,1);
});

test("if the window closes during authentication, no command is issued", async t => {
  const {d} = fixture(t);
  const hours = {days:[1], start:"09:00", end:"17:00", timeZone:"UTC"};
  const previous = Date.now;
  const start = Date.parse("2026-12-07T16:59:59Z");
  let sent = false;
  try {
    Date.now = () => start;
    globalThis.transport = async (owner,key,text,confirm) => {
      Date.now = () => start + 2000;
      confirm();
      sent = true;
    };
    assert.equal(await deliverMatch({...d,hours}),"closed");
    assert.equal(sent,false);
  } finally { Date.now = previous; }
});

for (const accepted of [false,true]) {
  test("lost reply after closing, accepted receipt: "+accepted, async t => {
    const {d,record} = fixture(t);
    const previous = Date.now;
    const start = Date.parse("2026-12-07T16:59:59Z");
    const hours = {days:[1], start:"09:00", end:"17:00", timeZone:"UTC"};
    let attempts = 0;
    try {
      Date.now = () => start;
      globalThis.transport = async (owner,key,text,confirm) => {
        confirm();
        attempts++;
        if (accepted) record(owner,key);
        Date.now = () => start+3000;
        throw Error("Reply lost at closing");
      };
      assert.equal(await deliverMatch({...d,hours}),accepted ? "queued" : "unconfirmed");
      assert.equal(attempts,1);
    } finally { Date.now=previous; }
  });
}

for (const state of ["reworded","unsubscribed","ended","cancelled","moved","received"]) {
  test("topic edit during authentication: "+state, async t => {
    const {d,topic,db,record} = fixture(t);
    let issued = 0;
    globalThis.transport = async (owner,key,text,confirm) => {
      topic({enabled:state!=="unsubscribed",intent:"Updated criteria"});
      if (state==="ended") db.exec("UPDATE workflow_runs SET ended_at='end'");
      if (state==="cancelled") db.exec("INSERT INTO workflow_store VALUES ('monitor-control/conversation-watch/watch','{}')");
      if (state==="moved") db.exec("UPDATE workflow_store SET value_json='{}' WHERE key LIKE '%/lease/%'");
      if (state==="received") record(owner,key);
      confirm();
      issued++;
    };
    const expected = state==="reworded" ? "reworded" : state==="received" ? "queued" : "changed";
    assert.equal(await deliverMatch(d),expected);
    assert.equal(issued,0);
  });
}

// What can change while a request is on its way, or before a step runs again.
const CHANGES = {
  reworded: f => f.topic({enabled:true,intent:"Updated criteria"}),
  unsubscribed: f => f.topic({enabled:false,intent:f.d.intent}),
  ended: f => f.db.exec("UPDATE workflow_runs SET ended_at='end'"),
  "lease moved": f => f.db.exec("UPDATE workflow_store SET value_json='{}' WHERE key LIKE '%/lease/%'"),
  archived: f => f.db.exec("UPDATE orchestration_v2_projection_threads SET archived_at='now'"),
  deleted: f => f.db.exec("UPDATE orchestration_v2_projection_threads SET deleted_at='now'"),
};
for (const [change,apply] of Object.entries(CHANGES)) {
  for (const accepted of [false,true]) test(`${change} after dispatch with a lost reply, accepted receipt: ${accepted}`, async t => {
    const f = fixture(t);
    let attempts = 0;
    globalThis.transport = async (owner,key,text,confirm) => {
      confirm();
      attempts++;
      apply(f);
      if (accepted) f.record(owner,key);
      throw Error("Reply lost after dispatch");
    };
    assert.equal(await deliverMatch(f.d),accepted ? "queued" : "unconfirmed");
    assert.equal(attempts,1);
  });

  test(`a step that runs again finds the receipt first: ${change}`, async t => {
    const f = fixture(t);
    assert.equal(await deliverMatch(f.d),"queued");
    apply(f);
    assert.equal(await deliverMatch(f.d),"queued");
    assert.equal(f.sends.length,1);
  });
}
