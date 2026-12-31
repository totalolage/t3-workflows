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

test("waitsFor is on record only while the run waits, and each word is accepted", async()=>{
  reset();
  const status=createStatus("PR #1"), words=["review","approval","checks","pull-request","dependency","release","qa","reply","meeting","machine","other"];
  for (const waitsFor of words) await status("waiting","Waiting",{facts,watch,waitsFor}).run();
  assert.deepEqual([...journal.values()].map(x=>x.waitsFor),words);
  await status("waiting","Waiting",{facts,watch,waitsFor:"other"}).run();
  assert.equal(used.length,words.length);
  for (const [state,details] of [["waiting",{}],["working",{waitsFor:"review"}],["blocked",{waitsFor:"review"}],["done",{waitsFor:"review"}],["waiting",{waitsFor:"tea"}]]) {
    await status(state,"Next",details).run();
    assert.deepEqual(Object.keys(journal.get(used.at(-1))).sort(),["about","at",...(state==="working"?["icon"]:[]),"now","schema","state","v"]);
  }
});

test("a retry waits for something of its own, and the phase it interrupted gets its word back", async()=>{
  reset();
  async function run(){
    const status=createStatus("PR #1");
    await status("waiting","Waiting for a review",{facts,watch,needsPerson:true,waitsFor:"review"}).run();
    await status.hold("Waiting for quota",{waitsFor:"machine"}).run();
    await status.hold("Waiting for the connection to recover").run();
    await status.restore().run();
    await status.hold("Waiting for quota",{waitsFor:"machine"}).run();
    await status("working","Merging").run();
    await status.hold("Waiting for quota",{waitsFor:"machine"}).run();
    await status.restore().run();
  }
  await run();
  assert.deepEqual([...journal.values()].map(x=>[x.state,x.waitsFor,x.needsPerson]),[["waiting","review",true],["waiting","machine",undefined],
    ["waiting",undefined,undefined],["waiting","review",true],["waiting","machine",undefined],["working",undefined,undefined],["waiting","machine",undefined],["working",undefined,undefined]]);
  const before=structuredClone([...journal]);
  used=[];
  await run();
  assert.deepEqual([...journal],before);
});

test("a run whose earlier records have no waitsFor and no icon goes on without writing them again", async()=>{
  reset();
  await createStatus("PR #1")("waiting","Waiting for a review",{facts,watch}).run();
  assert.ok(!("icon" in journal.get("status/1")));
  const old=structuredClone([...journal]);
  used=[];
  __LOG.length=0;
  const status=createStatus("PR #1");
  await status("waiting","Waiting for a review",{facts,watch,waitsFor:"review"}).run();
  await status("waiting","Waiting for checks",{facts,watch,waitsFor:"checks"}).run();
  assert.deepEqual([...journal].slice(0,1),old);
  assert.deepEqual(__LOG.map(x=>x.name),["status/2"]);
  assert.equal(journal.get("status/2").waitsFor,"checks");
});

test("the record carries the icon of its word or of the state working, and a caller passes nothing for it", async()=>{
  reset();
  const status=createStatus("PR #1"), icons={review:"eye",approval:"thumbs-up",checks:"list-checks","pull-request":"git-pull-request-arrow",dependency:"link",release:"tag",
    qa:"flask-conical",reply:"message-circle",meeting:"calendar",machine:"cpu",other:"hourglass"};
  for (const waitsFor of Object.keys(icons)) await status("waiting","Waiting",{waitsFor}).run();
  assert.deepEqual(Object.fromEntries([...journal.values()].map(x=>[x.waitsFor,x.icon])),Object.fromEntries(Object.entries(icons).map(([word,name])=>[word,{kind:"lucide",name}])));
  await status("working","Merging").run();
  assert.deepEqual(journal.get(used.at(-1)).icon,{kind:"lucide",name:"pickaxe"});
  for (const [state,details] of [["waiting",{}],["waiting",{waitsFor:"constructor"}],["blocked",{waitsFor:"review"}],["done",{}]]) {
    await status(state,"Next",details).run();
    assert.ok(!("icon" in journal.get(used.at(-1))),state);
  }
});

test("a workflow's own icon comes first, and one that cannot be a Lucide name is left out", async()=>{
  reset();
  const status=createStatus("PR #1"), icon=async(...args)=>{ await status(...args).run(); return journal.get(used.at(-1)).icon?.name; };
  for (const name of ["rocket","chart-no-axes-column","clock-12","a-arrow-down"]) for (const state of ["working","waiting","blocked","done"]) assert.equal(await icon(state,name,{icon:name,waitsFor:"review"}),name);
  for (const name of ["Rocket","rocket-","a b","<svg>","https://example.test/a.svg","","a".repeat(65),7,null,{kind:"lucide",name:"rocket"}]) {
    assert.equal(await icon("waiting",String(name),{icon:name,waitsFor:"review"}),"eye");
    assert.equal(await icon("blocked",String(name),{icon:name}),undefined);
  }
  const count=used.length;
  await status("waiting","Same",{waitsFor:"other"}).run();
  await status("waiting","Same",{waitsFor:"other",icon:"hourglass"}).run();
  assert.equal(used.length,count+1);
  await status("waiting","Same",{waitsFor:"other",icon:"rocket"}).run();
  assert.equal(used.length,count+2);
});

test("a retry has its own icon, and the phase it interrupted gets its icon back, also on replay", async()=>{
  reset();
  async function run(){
    const status=createStatus("PR #1");
    await status("waiting","Waiting for a review",{waitsFor:"review",icon:"rocket"}).run();
    await status.hold("Waiting for quota",{waitsFor:"machine"}).run();
    await status.hold("Waiting for the connection to recover").run();
    await status.hold("Waiting for a slot",{waitsFor:"machine",icon:"timer"}).run();
    await status.restore().run();
    await status("working","Merging").run();
    await status.hold("Waiting").run();
    await status.restore().run();
  }
  await run();
  assert.deepEqual([...journal.values()].map(x=>x.icon?.name),["rocket","cpu",undefined,"timer","rocket","pickaxe",undefined,"pickaxe"]);
  const before=structuredClone([...journal]);
  used=[];
  await run();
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

const MIN=60_000, iso=ms=>new Date(now+ms).toISOString();
// Writes [minute, state, text, details] one after the other, and gives when each wait began, in minutes.
const told=async(list,{earlier,after=0}={})=>{
  reset();
  const run=async()=>{
    const status=createStatus("PR #1");
    let i=0;
    for (const [minute,...args] of list) {
      if (i++===after && earlier!==undefined) status.continues(earlier);
      __SC.now=now+minute*MIN;
      await (args[0]==="hold" ? status.hold(...args.slice(1)) : args[0]==="restore" ? status.restore() : status(...args)).run();
    }
  };
  await run();
  const records=[...journal.values()], before=structuredClone(records);
  used=[];
  await run();
  assert.deepEqual([...journal.values()],before,"a replay writes the same");
  assert.deepEqual(records.map(x=>x.at),[...records.map(x=>x.at)].sort());
  return records.map(x=>x.state==="waiting" ? (Date.parse(x.since??x.at)-now)/MIN : x.since===undefined ? x.state : assert.fail("only a wait has a start"));
};
const DRAFT=["waiting","Waiting for the draft",{waitsFor:"approval",needsPerson:true}], REVIEW=["waiting","Waiting for a review",{waitsFor:"review"}], DEEP=["waiting","Waiting for the deep review",{waitsFor:"review"}];
const LOOK=["working","Checking"], BUSY=["hold","Waiting because the machine is busy",{waitsFor:"machine"}];

test("a regular check, changed facts and a busy machine do not begin a wait anew, also over many hours", async()=>{
  assert.deepEqual(await told([[0,...DRAFT],[30,...LOOK],[30.1,...DRAFT],[60,...LOOK],[60.1,...DRAFT],[600,...LOOK],[600.1,...DRAFT]]),[0,"working",0,"working",0,"working",0]);
  assert.deepEqual(await told([[0,"waiting","A",{waitsFor:"review",facts}],[300,"waiting","A",{waitsFor:"review"}],[301,...LOOK],[302,"waiting","B",{waitsFor:"review"}]]),[0,0,"working",0]);
  assert.deepEqual(await told([[0,...REVIEW],[60,...BUSY],[70,"restore"],[80,...LOOK],[81,...BUSY],[82,"restore"],[83,...REVIEW]]),[0,60,0,"working",60,"working",0]);
  assert.ok(!("since" in journal.get("status/1")));
  assert.deepEqual([journal.get("status/3").at,journal.get("status/3").since],[iso(70*MIN),iso(0)]);
});

test("after more than 15 minutes the same wait begins anew", async()=>{
  for (const [minutes,since] of [[15,0],[15.01,75.01]]) {
    assert.deepEqual(await told([[0,...REVIEW],[60,...LOOK],[60+minutes,...REVIEW]]),[0,"working",since]);
    assert.deepEqual(await told([[0,...REVIEW],[60,...BUSY],[60+minutes,"restore"]]),[0,60,since]);
  }
  // Several short interruptions in a row are one when the wait was not there in between.
  assert.deepEqual(await told([[0,...REVIEW],[60,...LOOK],[68,...DRAFT],[76,...REVIEW]]),[0,"working",68,76]);
});

test("another reason, a question and a wait that needs somebody else are not the same wait", async()=>{
  const twice=(a,b)=>told([[0,...a],[5,...b]]).then(x=>x[1]);
  assert.equal(await twice(REVIEW,["waiting","Waiting for a review",{waitsFor:"checks"}]),5);
  assert.equal(await twice(REVIEW,["waiting","Waiting for a review",{waitsFor:"review",needsPerson:true}]),5);
  assert.equal(await twice(REVIEW,["waiting","Waiting for a review"]),5);
  assert.equal(await twice(["waiting","A",{waitsFor:"other"}],["waiting","B",{waitsFor:"other"}]),5);
  assert.equal(await twice(["waiting","A",{waitsFor:"other"}],["waiting","A",{waitsFor:"other",facts}]),0);
  assert.equal(await twice(["waiting","A"],["waiting","B"]),5);
  for (const word of ["review","checks"]) for (const pair of [["other",word],[word,"other"]]) assert.equal(await twice(...pair.map(waitsFor=>["waiting","A",{waitsFor}])),5,pair.join());
  // Without a word the run may have a question open. A wait that needs somebody has none open.
  assert.equal(await twice(["waiting","A"],["waiting","A",{waitsFor:"review"}]),5);
  assert.equal(await twice(["waiting","A",{waitsFor:"review"}],["waiting","A"]),5);
  assert.equal(await twice(["waiting","A"],["waiting","A",{facts}]),5);
  assert.deepEqual(await told([[0,"waiting","Draft ready"],[1,...LOOK],[2,"waiting","Draft ready"]]),[0,"working",2]);
  assert.deepEqual(await told([[0,"waiting","Draft ready",{needsPerson:true}],[30,...LOOK],[31,"waiting","Draft ready",{needsPerson:true}],[32,...LOOK],[33,"waiting","Changed",{needsPerson:true}]]),[0,"working",0,"working",33]);
  assert.deepEqual(await told([[0,"blocked","Question"],[1,...LOOK],[2,"blocked","Question"],[3,"waiting","Question"],[4,"blocked","Question"]]),["blocked","working","blocked",3,"blocked"]);
});

test("a run that takes over keeps the time of the same wait, also after a short first wait with the same word", async()=>{
  const earlier={schema:"t3wf/status",v:1,about:"PR #1",now:"Waiting for a review, in older words",state:"waiting",waitsFor:"review",at:iso(-60*MIN),since:iso(-3000*MIN)};
  for (const after of [0,1,2,3]) {
    const said=await told([[0,...LOOK],[0.1,...DEEP],[0.2,...LOOK],[1,...REVIEW],[40,...LOOK],[41,...REVIEW]],{earlier,after});
    assert.deepEqual(said,["working",after<2?-3000:0.1,"working",-3000,"working",-3000],String(after));
  }
  // Its own time counts when nothing earlier is on record, and an older version without a word is known by its text.
  const {since,waitsFor,...plain}=earlier;
  assert.deepEqual(await told([[0,...LOOK],[1,...REVIEW]],{earlier:{...plain,waitsFor}}),["working",-60]);
  assert.deepEqual(await told([[0,...LOOK],[1,...REVIEW]],{earlier:plain}),["working",1]);
  assert.deepEqual(await told([[0,...LOOK],[1,...REVIEW]],{earlier:{...plain,now:REVIEW[1]}}),["working",-60]);
  // A question of the new run has nothing earlier, and neither has another wait with the text of an "other" one.
  assert.deepEqual(await told([[0,...LOOK],[1,"waiting",REVIEW[1]]],{earlier:{...plain,now:REVIEW[1]}}),["working",1]);
  assert.deepEqual(await told([[0,...LOOK],[1,...REVIEW]],{earlier:{...plain,now:REVIEW[1],waitsFor:"other"}}),["working",1]);
  // The deep review of a draft that waits for its owner has another reason.
  assert.deepEqual(await told([[0,...LOOK],[0.1,...DEEP],[0.2,...LOOK],[1,...DRAFT]],{earlier:{...earlier,now:DRAFT[1],waitsFor:"approval",needsPerson:true}}),["working",0.1,"working",-3000]);
  // The 15 minutes count from the first status of the run, whenever the earlier one was read.
  for (const [minute,start] of [[15,-3000],[15.01,15.01]]) for (const after of [0,1]) assert.deepEqual(await told([[0,...LOOK],[minute,...REVIEW]],{earlier,after}),["working",start]);
  assert.deepEqual(await told([[0,...LOOK],[10,"working","Reading comments"],[20,...REVIEW]],{earlier}),["working","working",20]);
});

test("a wait on record gets the earlier time with its next report, once", async()=>{
  const earlier={now:"x",state:"waiting",waitsFor:"review",at:iso(-60*MIN)};
  assert.deepEqual(await told([[0,...REVIEW],[1,...REVIEW],[2,...REVIEW]],{earlier,after:1}),[0,-60]);
  assert.deepEqual(await told([[0,...REVIEW],[1,...REVIEW]],{earlier:{...earlier,at:iso(MIN)},after:1}),[0]);
  assert.deepEqual(await told([[0,...REVIEW],[1,...REVIEW]],{earlier:{...earlier,waitsFor:"checks"},after:1}),[0]);
});

test("an earlier status that is missing, unreadable, of another state or from the future changes nothing", async()=>{
  const good={now:"Waiting for a review",state:"waiting",waitsFor:"review",at:iso(-MIN)};
  for (const earlier of [null,"cut off…",7,[],{},{...good,at:"yesterday"},{...good,at:undefined},{...good,at:1},{...good,at:"1"},{...good,at:{toString:null}},{...good,at:"2025-99-99T00:00:00.000Z"},{...good,at:"2025-02-29T00:00:00.000Z"},{...good,since:{toString:null}},{...good,now:null},{...good,state:"blocked"},{...good,state:"working"},{...good,state:"done"},{...good,at:iso(9*MIN)},{...good,needsPerson:true}])
    assert.deepEqual(await told([[0,...LOOK],[1,...REVIEW]],{earlier}),["working",1],JSON.stringify(earlier));
});
