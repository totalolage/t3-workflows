import { test } from "node:test";
import assert from "node:assert/strict";
import { install } from "./support/mock.mjs";

install();
const raw = T3.step;
let journal, used;
T3.step = (name, opts, body) => Effect.promise(async () => {
  assert.ok(!used.includes(name), "duplicate key " + name);
  used.push(name);
  if (!journal.has(name)) journal.set(name, await raw(name, opts, body).run());
  return journal.get(name);
});
const { createStatus } = await import("../lib/status1.ts");
const now = Date.parse("2026-01-15T12:00:00Z");
const watch = { channel: "events-1", controls: true, monitorOnly: true, cancelStopsRun: true, connector: "sample" };
const facts = [{label:"Checks", value:"Passed", ok:true}, {label:"Review", value:"Unknown", ok:null}];
function reset() {
  used = [];
  journal = new Map();
  globalThis.__SC = { now, wakes: [] };
  globalThis.__LOG = [];
}

test("a complete, passive snapshot changes only with its meaning", async () => {
  reset();
  const status = createStatus("PR #1");
  await status("waiting", "Waiting for review", { facts, watch }).run();
  assert.deepEqual(journal.get("status/1"), {
    schema: "t3wf/status", v: 1, about: "PR #1", now:"Waiting for review",
    facts, watch, state:"waiting", at: new Date(now).toISOString(),
  });
  __SC.now += 3_600_000;
  await status("waiting"," Waiting for\nreview ", {watch:{connector:"sample", ...watch},
    facts:facts.map(({label,value,ok})=>({value,ok,label}))}).run();
  assert.equal(used.length,1);
  await status("waiting","Waiting for review", {watch,facts:[facts[0],{...facts[1],ok:false}]}).run();
  await status("waiting","Waiting for review", {watch,facts}).run();
  await status("waiting","Waiting for review", {watch:{...watch,controls:false},facts}).run();
  await status("waiting","Waiting for review", {facts}).run();
  await status("waiting","Waiting for review").run();
  await status("working","Waiting for review").run();
  await status("working","Reading comments").run();
  await status("working","Reading comments",{about:"PR #2"}).run();
  assert.equal(used.length,9);
  assert.equal(journal.get("status/3").at, new Date(now+3_600_000).toISOString());
  assert.equal(journal.get("status/4").watch.controls,false);
  assert.ok(!("watch" in journal.get("status/5")));
  assert.ok(!("facts" in journal.get("status/6")));
  assert.equal(journal.get("status/9").about,"PR #2");
  assert.ok(__LOG.every(l=>l.kind==="step" && l.name.startsWith("status/")));
});

test("replay reconstructs change detection and reuses the recorded time, then continues", async () => {
  reset();
  const drive = async end => {
    const status = createStatus("Build");
    await status("working", "Checking the build").run();
    await status("waiting", "Waiting for the build").run();
    await status("waiting", "Waiting for the build").run();
    if (end) await status("done","Build passed").run();
  };
  await drive(false);
  const old = structuredClone(journal);
  __SC.now += 86_400_000;
  used = [];
  __LOG.length = 0;
  await drive(true);
  assert.deepEqual(used, ["status/1","status/2","status/3"]);
  assert.deepEqual(new Map([...journal].slice(0,2)), old);
  assert.deepEqual(__LOG.map(x=>x.name), ["status/3"]);
  assert.equal(journal.get("status/3").at, new Date(__SC.now).toISOString());
});

test("parallel branches keep their own stable names when replay order is reversed", async () => {
  reset();
  const branch = async name => {
    const status = createStatus("Build", name);
    await status("working", "Checking " + name).run();
    await status("working", "Checking " + name).run();
    await status("done", "Finished " + name).run();
  };
  await Promise.all(["lint","unit"].map(branch));
  const keys = ["status/lint-1","status/lint-2","status/unit-1","status/unit-2"];
  assert.deepEqual([...journal.keys()].sort(), keys);
  assert.equal(journal.get("status/lint-2").now, "Finished lint");
  used = [];
  __LOG.length = 0;
  await Promise.all(["unit","lint"].map(branch));
  assert.deepEqual(used.sort(),keys);
  assert.equal(__LOG.length,0);
  assert.throws(()=>createStatus("Task","nested/branch"));
});

test("long input fits the step limit even after escaping, without truncating a control channel", async () => {
  reset();
  const hostile = '\u0001\\\"\n'.repeat(10000);
  const status = createStatus("Build " + hostile);
  await status("waiting","Reading " + hostile,{facts:Array(40).fill({label:"Check"+hostile,value:"Long"+hostile,ok:null}),
    watch:{...watch,channel:"s".repeat(9000)}}).run();
  const v=journal.get("status/1");
  assert.ok(JSON.stringify(v).length < 6000);
  assert.ok(!("watch" in v));
  assert.doesNotMatch(v.about + v.now + v.facts.map(f=>f.label+f.value).join(""), /[\x00-\x1f]/);
});

test("an outage keeps facts and binding, records one wait and restores the previous phase on replay", async()=>{
  reset();
  async function run(){
    const status=createStatus("PR #1");
    await status("working","Checking a PR",{facts,watch}).run();
    await status.hold("Waiting for the connection to recover").run();
    await status.hold("Waiting for the connection to recover").run();
    await status.restore().run();
    await status.restore().run();
    await status("working","Checking a PR",{facts,watch}).run();
  }
  await run();
  assert.deepEqual(used,["status/1","status/2","status/3"]);
  assert.deepEqual(journal.get("status/2").watch,watch);
  assert.deepEqual(journal.get("status/2").facts,facts);
  assert.equal(journal.get("status/2").state,"waiting");
  assert.equal(journal.get("status/3").now,"Checking a PR");
  const before=structuredClone([...journal]);
  used=[];
  __SC.now+=3*86400000;
  await run();
  assert.deepEqual(used,["status/1","status/2","status/3"]);
  assert.deepEqual([...journal],before);
});

test("labels and refs cannot display raw run or subscription identifiers", async()=>{
  reset();
  const sha="dc731e0127".repeat(4);
  const run="9".repeat(32);
  const channel="wake-"+run;
  const status=createStatus("Upcoming release "+sha);
  await status("waiting","Checking sub_fixture on "+run,{facts:[
    {label:"Release",value:"v1-"+sha,ok:null},
    {label:"Event",value:"sub_event01",ok:true},
  ],watch:{...watch,channel}}).run();
  const {watch:link,...display}=journal.get("status/1");
  assert.doesNotMatch(JSON.stringify(display),/dc731e|999999|sub_(fixture|event)/);
  assert.equal(link.channel,channel);
  assert.equal(link.controls,true);
  await status("waiting","Checking sub_duplicate on "+run,{facts:[
    {label:"Release",value:"v1-"+sha,ok:null},
    {label:"Event",value:"sub_event02",ok:true},
  ],watch:{...watch,channel}}).run();
  assert.equal(used.length,1);
});

test("needsPerson is on record only while it is true, and any other status looks as before", async()=>{
  reset();
  const status=createStatus("PR #1");
  await status("waiting","Waiting for you",{facts,watch,needsPerson:true}).run();
  await status("waiting","Waiting for you",{facts,watch,needsPerson:true}).run();
  await status("waiting","Waiting for you",{facts,watch,needsPerson:false}).run();
  await status("waiting","Waiting for you",{facts,watch}).run();
  await status("waiting","Waiting for a review",{facts,watch,needsPerson:undefined}).run();
  assert.deepEqual(used,["status/1","status/2","status/3"]);
  assert.equal(journal.get("status/1").needsPerson,true);
  assert.deepEqual(Object.entries(journal.get("status/2")),Object.entries({
    schema:"t3wf/status",v:1,about:"PR #1",now:"Waiting for you",state:"waiting",facts,watch,at:new Date(now).toISOString()}));
  assert.ok(!("needsPerson" in journal.get("status/3")));
});

test("a retry needs nobody, and the phase it interrupted needs its person again", async()=>{
  reset();
  async function run(){
    const status=createStatus("PR #1");
    await status("waiting","Waiting for you",{facts,watch,needsPerson:true}).run();
    await status.hold("Waiting for quota").run();
    await status.hold("Waiting for the connection to recover").run();
    await status.restore().run();
    await status.hold("Waiting for quota").run();
    await status("working","Merging").run();
    await status.restore().run();
  }
  await run();
  assert.deepEqual([...journal.values()].map(x=>[x.now,x.needsPerson]),[["Waiting for you",true],["Waiting for quota",undefined],
    ["Waiting for the connection to recover",undefined],["Waiting for you",true],["Waiting for quota",undefined],["Merging",undefined]]);
  assert.ok(!("needsPerson" in journal.get("status/2")));
  assert.deepEqual(journal.get("status/2").facts,facts);
  const before=structuredClone([...journal]);
  used=[];
  await run();
  assert.deepEqual([...journal],before);
});
