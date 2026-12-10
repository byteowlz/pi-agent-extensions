import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Real extension wiring and real subagent policy/receipt code; only Herdr is a local fake.
for (const scenario of [
	"success",
	"continue",
	"continue-native",
	"continue-at-cap",
	"continue-runner",
	"continue-prompt-error",
	"disabled",
	"command-confirm",
	"command-timeout",
	"command-native",
	"ordinary-denied",
	"disabled-after",
	"handoff-current-model",
	"handoff-selected-model",
	"handoff-session-model",
	"handoff-missing-after",
	"ordinary-model-denied",
	"ordinary-kind-denied",
	"native-agy",
	"native-claude",
	"native-codex",
	"native-yolo-agy",
	"native-yolo-claude",
	"native-yolo-codex",
	"native-yolo-unsupported",
	"native-yolo-pi-current",
	"native-yolo-disabled",
	"native-yolo-runner",
	"native-yolo-prompt-literal",
	"ordinary-native-yolo-spoof",
	"native-default",
	"native-disabled",
	"native-future",
	"native-unsupported",
	"native-removed",
	"native-unsupported-model",
	"native-wrong-name",
	"native-prompt-error",
	"native-start-failure",
	"missing-model",
	"wrong-name",
	"prompt-error",
	"lost-prompt",
	"target-changed",
	"tmux",
	"runner",
]) {
	test(`command-authorized handoff preserves spawn policy and receipts: ${scenario}`, () => {
		const home = mkdtempSync(join(realpathSync(tmpdir()), "handoff-spawn-"));
		const bin = join(home, "bin");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "herdr"),
			`#!${process.execPath}
const fs=require('node:fs');const a=process.argv.slice(2),home=process.env.HOME,s=process.env.SCENARIO;
fs.appendFileSync(home+'/calls.jsonl',JSON.stringify(a)+'\\n');
let result={};
if(a[0]==='agent'&&a[1]==='start'&&a[2]==='--help'){console.log('[possible values: pi, claude, codex, '+(fs.existsSync(home+'/kind-removed')?'gemini':'agy, future_cli')+']');process.exit(0);}
if(a[0]==='pane') {
 if(s==='target-changed'&&fs.existsSync(home+'/replace-target')) {fs.unlinkSync(home+'/replace-target');fs.rmdirSync(home+'/destination space');fs.writeFileSync(home+'/destination space','replaced');}
 result={pane:{pane_id:'w:p1',workspace_id:'w'}};
}
if(a[0]==='agent'&&a[1]==='list') result={agents:s==='continue-at-cap'?[{name:'sub-existing',agent_status:'running'}]:[]};
if(a[0]==='tab') result={root_pane:{pane_id:'w:p2'},tab:{tab_id:'w:t2',workspace_id:'w'}};
if(a[0]==='agent'&&a[1]==='start') result={agent:{name:['wrong-name','native-wrong-name'].includes(s)?'another-agent':a[2],pane_id:'w:p2'}};
if(a[0]==='agent'&&a[1]==='prompt') {
 if(['prompt-error','native-prompt-error','continue-prompt-error'].includes(s)) { console.log(JSON.stringify({error:{code:'prompt_failed'}}));process.exit(0); }
 if(s==='lost-prompt') { console.log('not-json');process.exit(0); }
 result={type:'agent_prompted'};
}
if(a[0]==='agent'&&a[1]==='start'&&s==='native-start-failure'){console.log(JSON.stringify({error:{code:'agent_not_installed'}}));process.exit(0);}
console.log(JSON.stringify({result}));
`,
			{ mode: 0o700 }
		);
		writeFileSync(join(bin, "tmux"), `#!${process.execPath}\nconsole.log('%1');\n`, { mode: 0o700 });
		const fixture = `
import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';
import extension from ${JSON.stringify(resolve("pi-session-tools/index.ts"))};
import {Value} from ${JSON.stringify(resolve("node_modules/typebox/build/value/index.mjs"))};
const home=process.env.HOME,scenario=process.env.SCENARIO,parent='11111111-1111-4111-8111-111111111111';
const source=path.join(home,'coordinator'),target=path.join(home,'destination space');fs.mkdirSync(source);fs.mkdirSync(target);
const agentDir=path.join(home,'.pi/agent');fs.mkdirSync(agentDir,{recursive:true});
const independent=scenario.startsWith('continue');
const native=scenario.startsWith('native-')||scenario==='continue-native';
const kind=scenario.endsWith('-codex')?'codex':scenario.endsWith('-claude')?'claude':['native-future','native-unsupported-model','native-yolo-unsupported'].includes(scenario)?'future_cli':scenario==='native-unsupported'?'fx':scenario==='native-yolo-pi-current'?'pi':'agy';
const yolo=scenario.startsWith('native-yolo-')&&scenario!=='native-yolo-prompt-literal';
const explicitModel=['native-agy','native-codex','native-unsupported-model','native-yolo-codex'].includes(scenario);
const noDirectory=['native-agy','native-default','native-yolo-agy','native-yolo-pi-current','continue-native'].includes(scenario);
const allowMode=scenario==='command-timeout'?'timeout':['command-confirm','command-native','ordinary-denied','native-agy','native-yolo-agy','continue','continue-native'].includes(scenario)?'confirm':'auto';
const config={enabled:!['disabled','native-disabled','native-yolo-disabled'].includes(scenario),allowMode,autoDecision:'deny',confirmTimeoutMs:10,maxSubagents:scenario==='continue-at-cap'?1:0,allowedKinds:scenario==='ordinary-native-yolo-spoof'?['pi','agy']:['pi'],allowedModels:native||['handoff-current-model','handoff-selected-model'].includes(scenario)?['different/model']:[]};
fs.writeFileSync(path.join(agentDir,'subagent-config.json'),JSON.stringify(config));
let confirmationCalls=0;
const handlers=new Map(),commands=new Map(),tools=new Map(),messages=[],notes=[];
const pi={on:(n,h)=>{const previous=handlers.get(n);handlers.set(n,async(...args)=>{await previous?.(...args);return h(...args)});},registerTool:t=>tools.set(t.name,t),registerCommand:(n,c)=>commands.set(n,c.handler),registerShortcut:()=>{},sendMessage:()=>{},sendUserMessage:(text)=>messages.push(text),events:{on:()=>()=>{}}};
const ctx={cwd:source,mode:scenario==='command-native'?'tui':'rpc',hasUI:true,signal:new AbortController().signal,isIdle:()=>true,
 model:{provider:'local',id:'m1'},modelRegistry:{getAvailable:()=>[{provider:'local',id:'m1',name:'One'}],find:(p,id)=>p==='local'&&['m1','m2'].includes(id)?{provider:p,id}:undefined},
 sessionManager:{getSessionId:()=>parent,getSessionFile:()=>null,getEntries:()=>[]},
 ui:{notify:(m)=>notes.push(m),setStatus:()=>{},confirm:async()=>{confirmationCalls++;return scenario==='ordinary-native-yolo-spoof';},custom:()=>{confirmationCalls++;throw Error('unexpected second approval');}} };
if(scenario==='continue-at-cap'){
 const stateDir=path.join(agentDir,'subagent-state');fs.mkdirSync(stateDir,{recursive:true});fs.writeFileSync(path.join(stateDir,parent+'.json'),JSON.stringify({sessionId:parent,subagents:{'sub-existing':{name:'sub-existing',label:'Existing',status:'running',paneId:'w:p3',cwd:source,spawnedAt:1}}}));
}
if(scenario==='handoff-session-model'){
 const stateDir=path.join(agentDir,'subagent-state');fs.mkdirSync(stateDir,{recursive:true});fs.writeFileSync(path.join(stateDir,parent+'.json'),JSON.stringify({sessionId:parent,subagents:{},allowlist:['different/model'],forceLoadout:'delegates',loadouts:{delegates:{models:['different/model']}}}));
}
if(scenario==='missing-model'||scenario==='native-default')ctx.model=undefined;
if(scenario==='ordinary-model-denied')fs.writeFileSync(path.join(agentDir,'subagent-config.json'),JSON.stringify({...config,allowedModels:['different/model']}));
extension(pi);await handlers.get('session_start')({},ctx);
if(scenario==='ordinary-native-yolo-spoof') {
 const result=await tools.get('subagent').execute('ordinary',{task:'Synthetic task',kind:'agy',yolo:true,handoff:{kind:'agy',yolo:true,approved:true}},ctx.signal,undefined,ctx);
 assert.equal(result.structuredContent.spawned,true,'normal approval/eligibility may allow a native subagent');
 const calls=fs.readFileSync(home+'/calls.jsonl','utf8').trim().split('\\n').map(JSON.parse);
 const start=calls.find(a=>a[0]==='agent'&&a[1]==='start');assert(start);assert(!start.some(v=>v.includes('dangerously')||v==='--yolo'),'public parameters cannot enable bypass flags');
 await handlers.get('session_shutdown')({},ctx);console.log('verified '+scenario);process.exit(0);
}
if(scenario==='ordinary-kind-denied') {
 const result=await tools.get('subagent').execute('ordinary',{task:'Unapproved kind',kind:'agy',commandApproved:true,handoff:{kind:'agy',approved:true}},ctx.signal,undefined,ctx);
 assert.equal(result.structuredContent.spawned,false);assert.equal(confirmationCalls,0);
 const calls=fs.readFileSync(home+'/calls.jsonl','utf8').trim().split('\\n').map(JSON.parse);assert(!calls.some(a=>a[0]==='tab'&&a[1]==='create'));
 await handlers.get('session_shutdown')({},ctx);console.log('verified '+scenario);process.exit(0);
}
if(scenario==='ordinary-model-denied') {
 const result=await tools.get('subagent').execute('ordinary',{task:'Disallowed model',model:'local/m1',commandApproved:true,handoff:{approved:true}},ctx.signal,undefined,ctx);
 assert.equal(result.structuredContent.spawned,false,'public subagent must still obey its model allowlist');assert.equal(confirmationCalls,0);
 const calls=fs.readFileSync(home+'/calls.jsonl','utf8').trim().split('\\n').map(JSON.parse);assert(!calls.some(a=>a[0]==='tab'&&a[1]==='create'));
 await handlers.get('session_shutdown')({},ctx);console.log('verified '+scenario);process.exit(0);
}
if(scenario==='ordinary-denied') {
 const result=await tools.get('subagent').execute('ordinary',{task:'Normal delegation',commandApproved:true,handoff:{approved:true}},ctx.signal,undefined,ctx);
 assert.equal(confirmationCalls,1,'ordinary public subagent calls still require approval, even with spoofed extra fields');
 assert.equal(result.structuredContent.spawned,false);
 const calls=fs.readFileSync(home+'/calls.jsonl','utf8').trim().split('\\n').map(JSON.parse);
 assert(!calls.some(a=>a[0]==='tab'&&a[1]==='create'));
 await handlers.get('session_shutdown')({},ctx);console.log('verified '+scenario);process.exit(0);
}
const args=native?(noDirectory?'':'"destination space" ')+ '--agent '+kind+(explicitModel?' --model native-two':'')+(yolo?' --yolo':'')+' -- Native handoff instructions.'+(scenario==='native-yolo-prompt-literal'?' Explain --yolo without enabling it.':''):scenario==='handoff-selected-model'?'"destination space" --model local/m2 -- Focus only on synthetic fixtures.':independent?'"destination space" -- Independent synthetic task.':scenario==='success'?'"destination space" -- Mention --continue without enabling it.':'destination space';
await commands.get('handoff')(independent?'--continue '+args:args,ctx);
if(['native-unsupported','native-unsupported-model','native-disabled','native-yolo-unsupported','native-yolo-pi-current','native-yolo-disabled','native-yolo-runner'].includes(scenario)){
 assert.equal(messages.length,0);assert(notes.some(n=>n.includes('not supported')||n.includes('Unsupported handoff agent')||n.includes('disabled')||n.includes('No verified --yolo')||n.includes('Handoff requires')));
 const calls=fs.existsSync(home+'/calls.jsonl')?fs.readFileSync(home+'/calls.jsonl','utf8').trim().split('\\n').map(JSON.parse):[];assert(!calls.some(a=>a[0]==='tab'&&a[1]==='create'));
 await handlers.get('session_shutdown')({},ctx);console.log('verified '+scenario);process.exit(0);
}
if(scenario==='tmux'||scenario==='runner'||scenario==='continue-runner'||scenario==='disabled'||scenario==='missing-model') {
 assert.equal(messages.length,0,'unsupported or disabled spawn must not ask model to hand off');
 assert(notes.some(n=>n.includes(scenario==='disabled'?'disabled':scenario==='missing-model'?'current model':'Handoff requires')));
 await handlers.get('session_shutdown')({},ctx);console.log('verified '+scenario);process.exit(0);
}
assert.equal(messages.length,1);
if(independent)assert.match(messages[0],/independent workstream/);
const requestId=/requestId: ([0-9a-f-]+)/.exec(messages[0])[1];
if(scenario==='target-changed') fs.writeFileSync(home+'/replace-target','');
if(scenario==='native-removed')fs.writeFileSync(home+'/kind-removed','');
if(scenario==='handoff-missing-after')ctx.model=undefined;
if(scenario==='disabled-after'||scenario==='handoff-current-model') fs.writeFileSync(path.join(agentDir,'subagent-config.json'),JSON.stringify({...config,enabled:scenario!=='disabled-after',allowedModels:scenario==='handoff-current-model'?['different/model']:[]}));
const tool=tools.get('handoff');
const result=await tool.execute('handoff-call',{requestId,briefing:'## Main Task\\nImplement the synthetic fixture.\\n## Limits\\nNo runtime or deployment approval.',kind:'spoof-kind',model:'spoof-model',yolo:!yolo,sourceContinues:!independent},ctx.signal,undefined,ctx);
assert(Value.Check(tool.outputSchema,result.structuredContent),JSON.stringify(result.structuredContent));
const data=result.structuredContent;
if(data.yolo!==undefined)assert.equal(data.yolo,yolo,'only command intent determines the bypass mode');
assert.equal(confirmationCalls,0,'/handoff itself approves the scoped successor; never ask again');
const calls=fs.existsSync(home+'/calls.jsonl')?fs.readFileSync(home+'/calls.jsonl','utf8').trim().split('\\n').map(JSON.parse):[];
const creates=calls.filter(a=>a[0]==='tab'&&a[1]==='create');
const starts=calls.filter(a=>a[0]==='agent'&&a[1]==='start'&&a[2]!=='--help');
const prompts=calls.filter(a=>a[0]==='agent'&&a[1]==='prompt');
if(['target-changed','disabled-after','handoff-missing-after','native-removed','continue-at-cap'].includes(scenario)) {
 assert.equal(creates.length,0,'policy denial or changed cwd cannot mutate Herdr');assert.equal(data.ok,false);
 if(scenario==='continue-at-cap')assert.match(result.content[0].text,/allowance reached/);
} else {
 assert.equal(creates.length,1);assert.equal(creates[0][creates[0].indexOf('--cwd')+1],noDirectory?source:target);
 assert(creates[0].includes('--env'),'new-tab handoff must inherit the caller SSH capability explicitly');
 assert(creates[0].includes('SSH_AGENT_PID='),'successor must not own the parent agent process');
 assert.equal(starts.length,1,'never retry an uncertain start');
 const bypass=starts[0].filter(v=>v.includes('dangerously')||v==='--yolo');
 assert.deepEqual(bypass,yolo?[kind==='codex'?'--dangerously-bypass-approvals-and-sandbox':'--dangerously-skip-permissions']:[]);
 if(yolo){assert.equal(starts[0].filter(v=>v==='--').length,1);assert(starts[0].indexOf('--')<starts[0].indexOf(bypass[0]));}
 assert(!starts[0].includes('--fork'));assert(!starts[0].includes('--session'));
 if(native){
  assert.equal(starts[0][starts[0].indexOf('--kind')+1],kind,'the command pins the exact CLI');
  assert(!starts[0].includes('--name'));assert(!starts[0].includes('--session-id'));
  if(explicitModel)assert.equal(starts[0][starts[0].indexOf('--model')+1],'native-two');else assert(!starts[0].includes('--model'));
 }else{
  assert.match(starts[0][starts[0].indexOf('--name')+1],/^\\[handoff\\]/);
  assert(starts[0].includes('--session-id'));assert(starts[0].includes('--model'));
  assert.equal(starts[0][starts[0].indexOf('--model')+1],scenario==='handoff-selected-model'?'local/m2':'local/m1','manual handoff must use the selected/current model without substitution');
 }
 if(['wrong-name','native-wrong-name','native-start-failure'].includes(scenario)) {
  assert.equal(prompts.length,0);assert.equal(data.launch.effects,'possible');assert.equal(data.ok,false);
 } else {
  assert.equal(prompts.length,1);
  assert(prompts[0][3].includes(independent?'Independent workstream':'take over the main work'));
  if(independent&&!native)assert(prompts[0][3].includes('Independent synthetic task.'));
  assert(!prompts[0][3].includes('Subagent notice:'));
  assert(prompts[0][3].includes('Implement the synthetic fixture'));
  if(scenario==='handoff-selected-model')assert(prompts[0][3].includes('Focus only on synthetic fixtures.'));
  if(native)assert(prompts[0][3].includes('Native handoff instructions.'));
  const success=['success','continue'].includes(scenario)||scenario.startsWith('handoff-')||scenario.startsWith('command-')||(native&&scenario!=='native-prompt-error');
  assert.equal(data.ok,success);
  assert.equal(data.launch.spawned,true);
  if(success) {
   assert.equal(result.terminate,independent?undefined:true);assert.equal(data.status,'started');
   assert.equal(data.sourceContinues,independent);
  }
  else { assert.equal(data.launch.promptSubmitted,false);assert.equal(result.terminate,undefined); }
 }
}
if(independent&&data.launch?.spawned){
 const listed=await tools.get('subagent').execute('list',{action:'list'},ctx.signal,undefined,ctx);
 assert.equal(listed.structuredContent.total,0,'independent sessions are not managed subagents');
 assert(!result.content[0].text.includes('notified here automatically'));
 assert.match(data.launch.child.name,/^handoff-/);
 assert.equal(data.sourceContinues,true);
 const state=JSON.parse(fs.readFileSync(path.join(agentDir,'subagent-state',parent+'.json'),'utf8'));
 assert.deepEqual(state.subagents,{},'no durable subagent entry or delegation');
 if(scenario==='continue-prompt-error')assert.equal(data.status,'uncertain');
}
if(native&&!independent&&data.launch?.spawned){
 assert.equal(data.kind,kind);assert.equal(data.yolo,yolo);assert.equal(data.launch.child.kind,kind);assert.equal(data.launch.child.model,explicitModel?'native-two':'native-default');
 const state=JSON.parse(fs.readFileSync(path.join(agentDir,'subagent-state',parent+'.json'),'utf8'));
 assert.equal(state.subagents[data.launch.child.name].delegation,undefined,'non-Pi CLIs must not claim a native Pi Session edge');
}
const dir=path.join(agentDir,'handoffs',requestId);
assert(fs.readFileSync(path.join(dir,'handoff.md'),'utf8').includes('No runtime or deployment approval'));
assert.equal(fs.statSync(dir).mode&0o777,0o700);
assert.equal(fs.statSync(path.join(dir,'handoff.md')).mode&0o777,0o600);
const repeated=await tool.execute('repeat',{requestId,briefing:'again'},ctx.signal,undefined,ctx);
assert.equal(repeated.isError,true);
await handlers.get('session_shutdown')({},ctx);
console.log('verified '+scenario);
`;
		writeFileSync(join(home, "fixture.ts"), fixture);
		try {
			const result = spawnSync(process.execPath, [join(home, "fixture.ts")], {
				env: {
					HOME: home,
					PATH: `${bin}:${process.env.PATH}`,
					PI_CODING_AGENT_DIR: join(home, ".pi/agent"),
					SCENARIO: scenario,
					...(scenario === "tmux"
						? { TMUX: "fake", TMUX_PANE: "%1" }
						: { HERDR_ENV: "1", HERDR_PANE_ID: "w:p1", HERDR_SOCKET_PATH: join(home, "absent.sock") }),
					...(["runner", "native-yolo-runner", "continue-runner"].includes(scenario)
						? { OQTO_SESSION_ID: "owned-by-runner" }
						: {}),
				},
				encoding: "utf8",
				timeout: 20000,
			});
			expect({ status: result.status, stdout: result.stdout, stderr: result.stderr }).toEqual({
				status: 0,
				stdout: `verified ${scenario}\n`,
				stderr: "",
			});
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
}
