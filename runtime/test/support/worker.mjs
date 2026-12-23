import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { budget, initialLedger } from "../../lib/model-budget-v1.ts";
import { digest } from "../../lib/worker-evidence-v1.ts";

const workAlone = "\n\nWork alone. Do not start subagents, reviewer threads, delegated tasks or other agents. If a skill or instruction asks for one, do that part yourself in this turn.";
export function workerFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "guard-"));
  const peer = "aa123456-1111-2222-3333-123456789abc";
  const worker = "workflow-worker/userdata";
  for (const p of ["workflow-safety", "userdata", "caches/delegation-quota",worker]) mkdirSync(join(root,p), {recursive:true, mode:0o700});
  const write = (p, value) => writeFileSync(join(root,p), typeof value === "string" ? value : JSON.stringify(value),{mode:0o600});
  const primary = new DatabaseSync(join(root,"userdata/statev2.sqlite"));
  const secondary = new DatabaseSync(join(root,worker,"statev2.sqlite"));
  t.after(() => {primary.close();secondary.close();rmSync(root,{recursive:true, force:true});});
  primary.exec(`CREATE TABLE peer_environment_links(environment_id,urls_json,access,fenced,expires_at);
    CREATE TABLE workflow_steps(run_id,name,status,result_json,kind,thread_id,turn_id,environment_id);
    CREATE TABLE workflow_runs(run_id,status,ended_at);
    CREATE TABLE projection_projects(project_id,workspace_root,deleted_at,archived_at);
    INSERT INTO projection_projects VALUES('project','/fixture',null,null);
    INSERT INTO peer_environment_links VALUES('${peer}','["http://127.0.0.1:31671"]','auto',1,'2099-12-31');
    INSERT INTO workflow_runs VALUES('run-a','waiting',NULL);`);
  secondary.exec(`CREATE TABLE projection_projects(project_id,workspace_root,deleted_at,archived_at);
    CREATE TABLE orchestration_v2_projection_threads(thread_id,payload_json,deleted_at,archived_at);
    CREATE TABLE orchestration_v2_projection_runs(run_id,thread_id,ordinal,status,completed_at);
    CREATE TABLE orchestration_v2_projection_turn_items(run_id,type,payload_json);
    CREATE TABLE orchestration_v2_projection_run_attempts(status,run_id,thread_id);
    CREATE TABLE orchestration_v2_effect_outbox(effect_type,status,thread_id,payload_json);
    CREATE TABLE scheduled_tasks(enabled);
    INSERT INTO projection_projects VALUES('other-project','/fixture',null,null);`);
  const model = {instanceId:"codex",model:"gpt-6.2-sol"};
  const task = {brief:"Classify these supplied excerpts.",project:"project",model};
  const state = "workflow-safety/budget.json";
  const config = worker+"/settings.json";
  const quota = "caches/delegation-quota/windows-v2.json";
  const now = 100000;
  let clock = now;
  const windows = { weekly:[80, now+60000, now], "5h":[70, now+600, now] };
  const publish = () => write(quota, {data:{Claude:windows, Codex:{weekly:windows.weekly}}});
  write("userdata/settings.json",{autoResumeLimitedThreads:true, defaultModelSelection:model});
  write("userdata/environment-id","primary");
  write("workflow-safety/worker.json",{port:31671,workerPort:31670,environment:peer});
  write(worker+"/environment-id",peer);
  write(worker+"/server-runtime.json",{origin:"http://127.0.0.1:31670",host:"127.0.0.1",port:31670,pid:process.pid,serverVersion:"0.1.16"});
  write(config,{autoResumeLimitedThreads:false,workflowsEnabled:false,idleCompaction:"off"});
  publish();
  const gate = budget(root, () => clock, async () => true, () => true, async () => ({ready:true}));
  const admit = (permit, run="run-a") => {
    primary.prepare("INSERT INTO workflow_steps VALUES(?,?,'completed',?,'step',NULL,NULL,NULL)").run(run,"budget/admit/"+permit.step,JSON.stringify(JSON.stringify(permit)));
    return {
      clientRequestId:"workflow:"+digest(run+"/"+permit.step+"/0"),
      // guardedAgent adds the no-subagent rule to the brief. A direct reserve() does not.
      message:[task.brief,task.brief+workAlone].map(b=>b+"\n\nWorkflow dispatch "+permit.nonce+". Do this task once. Do not monitor, schedule or delegate it.")
        .find((m,i)=>i || digest(m)===permit.digest),
      ...(permit.thread ? {threadId:permit.thread,mode:"queue"} :
        {workflowRun:{runId:run,step:permit.step,environmentId:"primary"}, modelSelection:permit.model, runtimeMode:"auto", projectId:"other-project"}),
    };
  };
  const failTurn = (permit, args, failure="usage_limit", at=now) => {
    primary.prepare("INSERT INTO workflow_steps VALUES('run-a',?,'failed',NULL,'agent','worker-a','turn-a',?)").run(permit.step,peer);
    secondary.prepare("INSERT INTO orchestration_v2_projection_threads VALUES('worker-a',?,NULL,NULL)").run(JSON.stringify({
      modelSelection:permit.model,runtimeMode:"auto",workflowRun:{runId:"run-a",environmentId:"primary",step:permit.step}}));
    secondary.prepare("INSERT INTO orchestration_v2_projection_runs VALUES('turn-a','worker-a',1,'failed',?)").run(new Date(at*1000).toISOString());
    const insert = secondary.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES('turn-a',?,?)");
    insert.run("user_message",JSON.stringify({text:args.message}));
    insert.run("error",JSON.stringify({failure:{class:failure,resetAt:new Date((now+100)*1000).toISOString()}}));
  };
  return {root,peer,gate,windows,config,quota,write,state,primary,secondary,task,model,admit,failTurn,publish,
    tick: n=>{clock+=n;},arm: (calls=[])=>write(state,{...initialLedger(calls),armed:true}),
    read:()=>JSON.parse(readFileSync(join(root,state)))};
}
