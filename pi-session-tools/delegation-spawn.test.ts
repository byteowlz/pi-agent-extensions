import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isConfirmedAgentStart } from "./index";

/**
 * End-to-end proof over the real spawn path: the delegation edge is written only
 * from a confirmed launcher receipt, survives a Session reload, is carried into
 * finished history, and is never invented for cancelled, failed, ambiguous or
 * non-Pi launches. Legacy and foreign-author records keep their original shape.
 */
test("confirmed launches persist durable delegation evidence; nothing else claims an edge", () => {
	const home = mkdtempSync(join(tmpdir(), "delegation-spawn-"));
	mkdirSync(join(home, "bin"));
	const fake = `#!${process.execPath}
const fs=require('node:fs');const path=require('node:path');
const a=process.argv.slice(2);const home=process.env.HOME;
fs.appendFileSync(path.join(home,'calls.jsonl'),JSON.stringify(a)+'\\n');
const stateFile=path.join(home,'.pi/agent/subagent-state',process.env.TEST_PARENT+'.json');
const tracked=()=>{try{const s=JSON.parse(fs.readFileSync(stateFile,'utf8'));return Object.entries(s.subagents||{}).map(([name,t])=>({name,agent_status:t.done?'done':'idle'}));}catch{return [];}};
let result={};
if(a[0]==='pane'&&a[1]==='get') result={pane:{pane_id:'wParent:p1',workspace_id:'wParent'}};
if(a[0]==='agent'&&a[1]==='list') result={agents:tracked()};
if(a[0]==='agent'&&a[1]==='get') result={tab_id:'wParent:t2'};
if(a[0]==='tab'&&a[1]==='create') {
  if(fs.existsSync(path.join(home,'fail-tab'))) { console.log(JSON.stringify({error:{code:'tab_create_failed',message:'no'}})); process.exit(0); }
  result={root_pane:{pane_id:'wParent:p2'},tab:{tab_id:'wParent:t2',workspace_id:'wParent'}};
}
if(a[0]==='tab'&&a[1]==='close') result={};
const mark=(name)=>fs.existsSync(path.join(home,name));
if(a[0]==='agent'&&a[1]==='start') {
  if(mark('fail-start')) { console.log(JSON.stringify({error:{code:'agent_start_failed',message:'boom'}})); process.exit(0); }
  if(mark('start-lost')) { process.stdout.write('not a json envelope\\n'); process.exit(3); }
  if(mark('start-empty')) { result={}; }
  else if(mark('start-malformed')) { result={agent:{}}; }
  else if(mark('start-wrong-name')) { result={agent:{name:'not-our-agent'}}; }
  else if(mark('start-pane-mismatch')) { result={agent:{name:a[2],pane_id:'wOther:p9'}}; }
  else { result={agent:{name:a[2]}}; }
}
if(a[0]==='agent'&&a[1]==='prompt') {
  if(fs.existsSync(path.join(home,'fail-prompt'))) { console.log(JSON.stringify({error:{code:'agent_prompt_failed',message:'nope'}})); process.exit(0); }
  result={ok:true};
}
console.log(JSON.stringify({result}));
`;
	writeFileSync(join(home, "bin/herdr"), fake);
	chmodSync(join(home, "bin/herdr"), 0o755);

	const parent = "11111111-1111-4111-8111-111111111111";
	const legacyChild = "bbbbbbbb-2222-4222-8222-222222222222";
	const foreignParent = "33333333-3333-4333-8333-333333333333";
	const foreignChild = "cccccccc-4444-4444-8444-444444444444";
	const sessionFile = join(home, `.pi/agent/sessions/--tmp-fixture--/2026-01-01T00-00-00-000Z_${parent}.jsonl`);

	const fixture = `
import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';
import extension from ${JSON.stringify(resolve("pi-session-tools/index.ts"))};
const home=process.env.HOME,parent=${JSON.stringify(parent)};
const handlers=new Map(),tools=new Map(),commands=new Map();
const pi={on:(n,h)=>{const previous=handlers.get(n);handlers.set(n,async(...args)=>{await previous?.(...args);return h(...args)});},registerTool:t=>tools.set(t.name,t),registerCommand:(n,c)=>commands.set(n,c.handler),registerShortcut:()=>{},sendMessage:()=>{},events:{on:()=>()=>{}}};
fs.mkdirSync(path.join(home,'.pi/agent'),{recursive:true});
const configPath=path.join(home,'.pi/agent/subagent-config.json');
const writeConfig=(extra)=>fs.writeFileSync(configPath,JSON.stringify({enabled:true,allowMode:'auto',maxSubagents:0,...extra}));
writeConfig({});
const notes=[];const ui={notify:(message,level)=>notes.push({message,level}),setStatus:()=>{},confirm:async()=>false};
const ctx={mode:'print',hasUI:false,cwd:home,signal:new AbortController().signal,
  sessionManager:{getSessionId:()=>parent,getSessionFile:()=>${JSON.stringify(sessionFile)},getEntries:()=>[]},
  modelRegistry:{getAvailable:()=>[{provider:'local',id:'m1',name:'One'}]},ui};
const ledgerPath=path.join(home,'.pi/agent/subagent-state',parent+'.json');
const sidecar=${JSON.stringify(sessionFile)}+'.relations.json';
const ledger=()=>JSON.parse(fs.readFileSync(ledgerPath,'utf8'));
const side=()=>JSON.parse(fs.readFileSync(sidecar,'utf8'));
const spawn=(params)=>tools.get('subagent').execute('call-'+Math.random(),{model:'local/m1',...params},ctx.signal,undefined,ctx);

extension(pi);
await handlers.get('session_start')({},ctx);

// --- legacy and foreign-author records already on disk ------------------
const seeded=ledger();
assert.equal(seeded.subagents['sub-legacy'].delegation,undefined,'legacy row must not gain an edge');
assert.deepEqual(seeded.subagents['sub-foreign'].delegation,{kind:'delegation',parent_session_id:${JSON.stringify(foreignParent)},child_session_id:${JSON.stringify(foreignChild)},evidence:'launch',confirmed_at_ms:7},'foreign author must be preserved verbatim');

// --- 1. confirmed launch -------------------------------------------------
const first=await spawn({task:'Do the first thing',tabLabel:'First Thing'});
assert.equal(first.structuredContent.spawned,true,JSON.stringify(first));
const firstChild=first.structuredContent.child;
const firstName=firstChild.name;
const firstEdge=ledger().subagents[firstName].delegation;
assert.ok(firstEdge,'confirmed launch must persist a delegation edge');
assert.equal(firstEdge.kind,'delegation');
assert.equal(firstEdge.evidence,'launch');
assert.equal(firstEdge.parent_session_id,parent);
assert.match(firstEdge.child_session_id,/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
assert.equal(typeof firstEdge.confirmed_at_ms,'number');
const calls=fs.readFileSync(path.join(home,'calls.jsonl'),'utf8').trim().split('\\n').map(JSON.parse);
const startCall=calls.find(a=>a[0]==='agent'&&a[1]==='start');
assert.equal(startCall[startCall.indexOf('--session-id')+1],firstEdge.child_session_id,'the persisted child id must be the exact id passed to the launcher');
let projected=side();
assert.equal(projected.v,1);assert.equal(projected.kind,'pi_session_relations');assert.equal(projected.parent_session_id,parent);assert.equal(projected.complete,false);
assert.deepEqual(projected.relations.map(r=>r.child_session_id).sort(),[firstEdge.child_session_id],'legacy and foreign edges must never be projected as this parent\\'s delegation');
assert.equal(fs.statSync(sidecar).mode&0o777,0o600,'sidecar must stay owner-only');

// --- 2. reload: durable across a Session restart ------------------------
await handlers.get('session_start')({},ctx);
const reloaded=ledger().subagents[firstName].delegation;
assert.deepEqual(reloaded,firstEdge,'a confirmed edge survives reload unchanged');
assert.deepEqual(side().relations.map(r=>r.child_session_id),[firstEdge.child_session_id]);

// --- 3. finished history keeps the receipt ------------------------------
await commands.get('subagent')('close '+firstName,ctx);
const history=ledger().history||[];
const closed=history.find(e=>e.name===firstName);
assert.ok(closed,'close must record finished history');
assert.deepEqual(closed.delegation,firstEdge,'finished history must retain the original receipt');
const durable=fs.readFileSync(path.join(home,'.pi/agent/subagent-history.jsonl'),'utf8').trim().split('\\n').map(JSON.parse).find(e=>e.name===firstName);
assert.deepEqual(durable.delegation,firstEdge,'the node-local durable ledger must retain the receipt');

// --- 4. task-submit failure after a confirmed launch keeps the edge ------
fs.writeFileSync(path.join(home,'fail-prompt'),'1');
const promptFail=await spawn({task:'Prompt will fail',tabLabel:'Prompt Fail'});
fs.rmSync(path.join(home,'fail-prompt'));
assert.equal(promptFail.structuredContent.spawned,true,JSON.stringify(promptFail));
assert.equal(promptFail.structuredContent.promptSubmitted,false);
const promptFailEdge=ledger().subagents[promptFail.structuredContent.child.name].delegation;
assert.ok(promptFailEdge,'a confirmed launch is not erased by a later prompt failure');

// --- 5. failed / ambiguous / unconfirmed launches write nothing ---------
const before=Object.keys(ledger().subagents).length;
const projectedBefore=side().relations.length;
const startCalls=()=>fs.readFileSync(path.join(home,'calls.jsonl'),'utf8').trim().split('\\n').map(JSON.parse).filter(a=>a[0]==='agent'&&a[1]==='start').length;
const expectUnconfirmed=async(marker,label)=>{
  fs.writeFileSync(path.join(home,marker),'1');
  const startsBefore=startCalls();
  const result=await spawn({task:label,tabLabel:label});
  fs.rmSync(path.join(home,marker));
  assert.equal(result.structuredContent.spawned,false,marker+': '+JSON.stringify(result.structuredContent));
  assert.equal(result.structuredContent.effects,'possible',marker+' must report possible effects, never none');
  assert.equal(Object.keys(ledger().subagents).length,before,marker+' must not track a subagent');
  assert.equal(side().relations.length,projectedBefore,marker+' must not claim a delegation edge');
  assert.equal(startCalls()-startsBefore,1,marker+' must not blind-retry the launch');
};
await expectUnconfirmed('fail-start','Start will fail');
await expectUnconfirmed('start-lost','Start response lost');
await expectUnconfirmed('start-empty','Start response empty');
await expectUnconfirmed('start-malformed','Start response malformed');
await expectUnconfirmed('start-wrong-name','Start returned another agent');
await expectUnconfirmed('start-pane-mismatch','Start returned another pane');
// A tab-create failure never dispatches an agent at all.
fs.writeFileSync(path.join(home,'fail-tab'),'1');
const startsBeforeTab=startCalls();
const tabFailed=await spawn({task:'Tab will fail',tabLabel:'Tab Fail'});
fs.rmSync(path.join(home,'fail-tab'));
assert.equal(tabFailed.structuredContent.spawned,false,JSON.stringify(tabFailed));
assert.equal(tabFailed.structuredContent.effects,'possible','a dispatched tab request is never effects none');
assert.equal(startCalls()-startsBeforeTab,0,'a failed tab create must not attempt an agent start');
assert.equal(Object.keys(ledger().subagents).length,before,'a failed tab create must not track a subagent');
assert.equal(side().relations.length,projectedBefore,'a failed tab create must not claim an edge');

// --- 6. cancelled approval writes nothing -------------------------------
writeConfig({allowMode:'confirm'});
const cancelled=await spawn({task:'Will be cancelled',tabLabel:'Cancelled'});
writeConfig({});
assert.equal(cancelled.structuredContent.spawned,false,JSON.stringify(cancelled));
assert.equal(Object.keys(ledger().subagents).length,before,'a cancelled spawn must not be tracked');

// --- 7. non-Pi children never claim a native Session edge ---------------
writeConfig({allowedKinds:['claude']});
const claude=await spawn({task:'Claude child',tabLabel:'Claude Child',kind:'claude'});
writeConfig({});
assert.equal(claude.structuredContent.spawned,true,JSON.stringify(claude));
const claudeRecord=ledger().subagents[claude.structuredContent.child.name];
assert.equal(claudeRecord.kind,'claude');
assert.equal(claudeRecord.delegation,undefined,'a non-Pi child has no native Session to relate');

// --- 8. the projection never lists a relation it cannot vouch for ------
const finalProjection=side();
assert.equal(finalProjection.parent_session_id,parent);
assert.equal(finalProjection.complete,false);
const childIds=finalProjection.relations.map(r=>r.child_session_id);
assert.equal(new Set(childIds).size,childIds.length,'relations must be deduplicated by child id');
assert.ok(!childIds.includes(${JSON.stringify(legacyChild)})&&!childIds.includes(${JSON.stringify(foreignChild)}),'no invented or foreign edge may be projected');
for (const relation of finalProjection.relations) {
  assert.equal(relation.kind,'delegation');
  assert.equal(relation.evidence,'launch');
  assert.equal(relation.parent_session_id,parent);
}
await handlers.get('session_shutdown')({},ctx);
console.log('delegation evidence verified');
`;
	writeFileSync(join(home, "fixture.ts"), fixture);

	const stateDir = join(home, ".pi/agent/subagent-state");
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(join(home, ".pi/agent/sessions/--tmp-fixture--"), { recursive: true });
	writeFileSync(
		sessionFile,
		`${JSON.stringify({ type: "session", version: 3, id: parent, timestamp: "2026-01-01T00:00:00.000Z", cwd: home })}\n`
	);
	writeFileSync(
		join(stateDir, `${parent}.json`),
		JSON.stringify({
			sessionId: parent,
			subagents: {
				"sub-legacy": {
					name: "sub-legacy",
					paneId: "wParent:p3",
					model: "local/m1",
					kind: "pi",
					label: "Legacy Thing",
					cwd: home,
					spawnedAt: 1,
					outcome: "done",
					endedAt: 2,
				},
				"sub-foreign": {
					name: "sub-foreign",
					paneId: "wParent:p4",
					model: "local/m1",
					kind: "pi",
					label: "Foreign Thing",
					cwd: home,
					spawnedAt: 1,
					outcome: "done",
					endedAt: 2,
					delegation: {
						kind: "delegation",
						parent_session_id: foreignParent,
						child_session_id: foreignChild,
						evidence: "launch",
						confirmed_at_ms: 7,
					},
				},
			},
		})
	);

	try {
		const result = spawnSync(process.execPath, [join(home, "fixture.ts")], {
			env: {
				HOME: home,
				PATH: `${join(home, "bin")}:${process.env.PATH}`,
				PI_CODING_AGENT_DIR: join(home, ".pi/agent"),
				HERDR_ENV: "1",
				HERDR_PANE_ID: "wParent:p1",
				HERDR_WORKSPACE_ID: "wParent",
				HERDR_SOCKET_PATH: join(home, "absent.sock"),
				TEST_PARENT: parent,
			},
			encoding: "utf8",
			timeout: 30000,
		});
		expect({ status: result.status, stderr: result.stderr, stdout: result.stdout }).toEqual({
			status: 0,
			stderr: "",
			stdout: "delegation evidence verified\n",
		});
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("launch confirmation requires the exact requested agent identity", () => {
	const name = "sub-abc";
	const pane = "w:p2";
	expect(isConfirmedAgentStart({ result: { agent: { name } } }, name, pane)).toBe(true);
	expect(isConfirmedAgentStart({ result: { agent: { name, pane_id: pane } } }, name, pane)).toBe(true);
	expect(isConfirmedAgentStart({ result: { agent: { name: "sub-other" } } }, name, pane)).toBe(false);
	expect(isConfirmedAgentStart({ result: { agent: { name, pane_id: "w:p9" } } }, name, pane)).toBe(false);
	expect(isConfirmedAgentStart({ result: { agent: {} } }, name, pane)).toBe(false);
	expect(isConfirmedAgentStart({ result: {} }, name, pane)).toBe(false);
	expect(isConfirmedAgentStart({}, name, pane)).toBe(false);
	expect(isConfirmedAgentStart(null, name, pane)).toBe(false);
	expect(isConfirmedAgentStart("ok", name, pane)).toBe(false);
	expect(isConfirmedAgentStart({ error: { code: "x" }, result: { agent: { name } } }, name, pane)).toBe(false);
});
