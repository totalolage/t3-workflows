import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { budget, guardedAgent } from "../lib/model-budget-v1.ts";
import { install, makeWorld, routeExec, runWorkflow, wake, names } from "./support/mock.mjs";

install();
Schema.Record ??= () => ({});
T3.within = (_name,_opts,body) => body;
T3.step.try = (name,opts,body) => Effect.promise(async () => {
  try { return {outcome:"done",value:await T3.step(name,opts,body).run()}; }
  catch (error) { return {outcome:"failed",reason:error.message}; }
});
const now = Date.parse("2026-12-10T10:00:00Z");
test("closed admission after delivery retains the complete reply before ack and cleanup", async t => {
  const root = mkdtempSync(join(tmpdir(),"blocked-watch-"));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  T3.agent = guardedAgent({...T3},budget(root));
  for (const [file, version] of [["conversation-watch",""],["conversation-watch-v3-compat","V2"],
    ["conversation-watch-v5-compat","V2"],["conversation-watch-v2","V13"],["conversation-watch-v2","V14"]]) {
    const world=makeWorld({threads:{owner:[]}});
    const reply=wake(1,"thread.reply",{payload:{text:"test reply",id:"msg-22"}});
    const another=wake(2,"thread.reply",{payload:{text:"second reply",id:"msg-23"}});
    const atAck=[];
    world.onExec=(_,args)=>{
      if(args[0]==="ack") atAck.push(__LOG.filter(l=>l.name.startsWith("pending/")).at(-1)?.value);
    };
    routeExec(world);
    const result=await runWorkflow(new URL("../"+file+".ts",import.meta.url).href,"conversationWatch"+version,{
      connector:"slack",selection:"https://example.slack.com/archives/D1/p1",
      intent:"Report the selected conversation",ownerThread:"owner",until:new Date(now+1800000).toISOString(),
      hours:{days:[1,2,3,4,5],start:"10:05",end:"18:00",timeZone:"UTC"},
    },{now,wakes:[{at:now+60000,wake:reply},{at:now+90000,wake:another}]});
    assert.equal(result.error,null,file+" "+result.error);
    assert.match(result.stopped?.reason??"",/budget closed/,file);
    const expected=[reply,another].slice(0, version==="V14" ? 2 : 1);
    assert.deepEqual(atAck.slice(0,expected.length),expected.map(w=>({subscription:"sub_1",through:w.through,events:w.events})),file);
    for(const segment of atAck) assert.ok(result.log.some(l=>l.name.startsWith("pending/") && l.value===segment));
    assert.deepEqual(names(result,"agent"),[]);
    assert.equal(world.sendCount,0);
  }
});

test("an oversized batch is recoverable in full before advancing a connector cursor", async t => {
  const root = mkdtempSync(join(tmpdir(),"large-batch-"));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  T3.agent = guardedAgent({...T3},budget(root));
  const world = makeWorld({threads:{owner:[]}});
  const payload = {text:'🌳\\"'.repeat(5000),id:"msg-22"};
  const reply = wake(1,"thread.reply",{payload});
  let restored;
  world.onExec=(_,args)=>{
    if(args[0]!=="ack") return;
    const commit = __LOG.filter(l=>l.name.startsWith("pending/")).at(-1);
    const {parts,sha256} = commit.value;
    const key = commit.name.substring("pending/".length);
    const chunks = Array.from({length:parts},(_,i)=>__LOG.find(l=>l.name==="pending-part/"+key+"/"+i).value);
    assert.ok(parts>1 && chunks.every(item=>JSON.stringify(item).length<8000));
    const data=Buffer.from(chunks.join(""),"base64");
    assert.equal(createHash("sha256").update(data).digest("hex"),sha256);
    restored = JSON.parse(data);
  };
  routeExec(world);
  const result=await runWorkflow(new URL("../conversation-watch-v2.ts",import.meta.url).href,"conversationWatchV14",{
    connector:"slack",selection:"https://example.slack.com/archives/D1/p1",
    intent:"Report the selected conversation",ownerThread:"owner",until:new Date(now+1800000).toISOString(),
  },{now,wakes:[{at:now+60000,wake:reply}]});
  assert.equal(result.error,null,String(result.error));
  assert.equal(restored?.events[0].payload.text.length,payload.text.length);
  assert.deepEqual(restored,{subscription:"sub_1",through:1,events:reply.events});
  assert.deepEqual(names(result,"agent"),[]);
  assert.equal(world.sendCount,0);
});
