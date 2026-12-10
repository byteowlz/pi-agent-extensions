import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("sleeping child remains pending through wake delivery and only finishes after resumed work settles", () => {
	const home = mkdtempSync(join(tmpdir(), "subagent-sleep-"));
	mkdirSync(join(home, "bin"));
	writeFileSync(
		join(home, "bin", "herdr"),
		`#!${process.execPath}\nconst result=process.argv[2]==='pane'?{pane:{pane_id:'w:p1',workspace_id:'w'}}:{agents:[{name:'child',agent_status:require('node:fs').readFileSync(process.env.HOME+'/status','utf8')}]};console.log(JSON.stringify(result.agents?.[0]?.agent_status==='invalid'?{error:{code:'temporarily_unavailable'}}:{result}));\n`,
		{ mode: 0o700 }
	);
	const script = `
import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';
import extension from ${JSON.stringify(resolve("pi-session-tools/index.ts"))};
const home=process.env.HOME,parent='11111111-1111-4111-8111-111111111111',child='22222222-2222-4222-8222-222222222222';
const root=path.join(home,'.pi/agent'),states=path.join(root,'subagent-state'),wakes=path.join(root,'schedule/wakes');
fs.mkdirSync(states,{recursive:true});fs.mkdirSync(wakes,{recursive:true});fs.writeFileSync(home+'/status','done');
const tracked={name:'child',paneId:'w:p2',model:'fixture/m',kind:'pi',label:'fixture',cwd:home,spawnedAt:Date.now(),status:'working',delegation:{kind:'delegation',parent_session_id:parent,child_session_id:child,evidence:'launch',confirmed_at_ms:Date.now()}};
fs.writeFileSync(path.join(states,parent+'.json'),JSON.stringify({sessionId:parent,subagents:{child:tracked}}));
const wake={id:'sleep-1',durationMs:480000,note:'synthetic resume cue',createdAt:new Date().toISOString(),fireAt:new Date(Date.now()+480000).toISOString()};
const wakeFile=path.join(wakes,child+'.json');fs.writeFileSync(wakeFile,JSON.stringify({version:1,wakes:[wake]}));
let tick;const original=setInterval;globalThis.setInterval=(callback,ms,...args)=>{if(ms===4000){tick=callback;return original(()=>{},86400000);}return original(callback,ms,...args)};
let subagent;const handlers=new Map(),messages=[],notices=[];let draft='unfinished human draft';const pi={on:(n,h)=>{const prior=handlers.get(n);handlers.set(n,async(...args)=>{await prior?.(...args);return h(...args)})},registerCommand:()=>{},registerTool:t=>{if(t.name==='subagent')subagent=t},registerShortcut:()=>{},sendMessage:m=>messages.push(m),sendUserMessage:m=>messages.push(m),events:{on:()=>()=>{}}};
let activeSession=parent;const ctx={cwd:home,hasUI:true,mode:'tui',model:{provider:'fixture',id:'m'},sessionManager:{getSessionId:()=>activeSession,getSessionFile:()=>null,getEntries:()=>[]},ui:{notify:(text,level)=>notices.push({text,level}),setEditorText:text=>{draft=text;},setStatus:()=>{}}};
const state=()=>JSON.parse(fs.readFileSync(path.join(states,parent+'.json')));
const runTick=async()=>{await tick();for(let i=0;i<100&&state().subagents.child.status==='working';i++)await new Promise(r=>setTimeout(r,10));};
try{
 extension(pi);await handlers.get('session_start')({},ctx);assert(tick);
 await runTick();assert.equal(state().subagents.child.status,'waiting','sleep is not a completed task');assert.equal(messages.length,0);assert(!state().history?.length);
 fs.writeFileSync(path.join(root,'subagent-config.json'),JSON.stringify({enabled:true,allowMode:'auto',maxSubagents:1}));
 const capped=await subagent.execute('cap',{task:'another child'},undefined,undefined,ctx);assert.equal(capped.structuredContent.spawned,false);assert(capped.content[0].text.includes('allowance reached'),'sleeping children still occupy allowance');
 fs.writeFileSync(home+'/status','invalid');await tick();assert(!state().subagents.child.gone,'bad inventory is not a closed child');assert.equal(messages.length,0);fs.writeFileSync(home+'/status','done');
 // Due timestamps are still pending until the scheduler consumes the wake.
 wake.fireAt=new Date(Date.now()-1000).toISOString();fs.writeFileSync(wakeFile,JSON.stringify({version:1,wakes:[wake]}));await tick();assert.equal(messages.length,0);
 // Removing the wake means delivered/cancelled, not that resumed work completed.
 fs.unlinkSync(wakeFile);await tick();assert.equal(state().subagents.child.status,'waiting');assert.equal(messages.length,0);
 const childState={sessionId:child,subagents:{},work:{version:1,sessionId:child,instance:'33333333-3333-4333-8333-333333333333',pid:process.pid,phase:'working'}};
 fs.writeFileSync(path.join(states,child+'.json'),JSON.stringify(childState));await tick();assert.equal(messages.length,0);
 childState.work.phase='settled';fs.writeFileSync(path.join(states,child+'.json'),JSON.stringify(childState));await tick();assert.equal(messages.length,0,'completion never sends a user or model message');assert.equal(draft,'unfinished human draft');assert.equal(state().subagents.child.done,true);assert.equal(state().history.length,1);
 assert.deepEqual(notices,[{text:'Subagent · fixture (child) — finished. See /subagent history.',level:'info'}]);
 await tick();assert.equal(notices.length,1,'finish notification is one-shot');
 assert.equal(state().work.phase,'unknown');
 await handlers.get('agent_start')({},ctx);assert.equal(state().work.phase,'working');
 const ownWake=path.join(wakes,parent+'.json');fs.writeFileSync(ownWake,JSON.stringify({version:1,wakes:[wake]}));
 await handlers.get('agent_settled')({},ctx);assert.equal(state().work.phase,'waiting');
 fs.unlinkSync(ownWake);assert.equal(state().work.phase,'waiting','consuming a wake does not publish completion');
 await handlers.get('agent_start')({},ctx);await handlers.get('agent_settled')({},ctx);assert.equal(state().work.phase,'settled');
 await handlers.get('agent_settled')({aborted:true},ctx);assert.equal(state().work.phase,'unknown');
 const previous=state();previous.subagents.child={...tracked,status:'working'};fs.writeFileSync(path.join(states,parent+'.json'),JSON.stringify(previous));
 await handlers.get('session_start')({},ctx);
 const other='44444444-4444-4444-8444-444444444444';fs.writeFileSync(path.join(states,other+'.json'),JSON.stringify({sessionId:other,subagents:{child:{...tracked,delegation:undefined,status:'working'}}}));
 const oldPoll=tick();activeSession=other;await handlers.get('session_start')({},ctx);await oldPoll;
 const next=JSON.parse(fs.readFileSync(path.join(states,other+'.json')));assert(!next.subagents.child.done,'old poll must not complete a different parent session');assert.equal(messages.length,0);assert.equal(notices.length,1);
 console.log('sleep lifecycle verified');
}finally{await handlers.get('session_shutdown')?.({},ctx);}
`;
	writeFileSync(join(home, "fixture.ts"), script);
	try {
		const result = spawnSync(process.execPath, [join(home, "fixture.ts")], {
			env: {
				HOME: home,
				PATH: `${join(home, "bin")}:${process.env.PATH}`,
				PI_CODING_AGENT_DIR: join(home, ".pi/agent"),
				HERDR_ENV: "1",
				HERDR_SOCKET_PATH: join(home, "missing.sock"),
				HERDR_PANE_ID: "w:p1",
			},
			encoding: "utf8",
			timeout: 15000,
		});
		expect({ status: result.status, stdout: result.stdout, stderr: result.stderr }).toEqual({
			status: 0,
			stdout: "sleep lifecycle verified\n",
			stderr: "",
		});
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
