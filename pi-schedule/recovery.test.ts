import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

test("guarded recovery uses real scheduler storage/permissions; cancellation cannot touch a reused ordinary wake", () => {
	const home = mkdtempSync(`${tmpdir()}/recovery-schedule-`);
	const script = `
import schedule from ${JSON.stringify(resolve(import.meta.dir, "index.ts"))};
import {requestRecoveryWake} from ${JSON.stringify(resolve(import.meta.dir, "../pi-error-recovery/wake.ts"))};
import {readWakes} from ${JSON.stringify(resolve(import.meta.dir, "sleep.ts"))};
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
const project=path.join(process.env.HOME,"project");fs.mkdirSync(project,{recursive:true});
const config=path.join(project,"pi-schedule.json");
const mode=value=>fs.writeFileSync(config,JSON.stringify({sleep:{mode:value}}));mode("allow");
const handlers=new Map(),bus=new Map(),commands=new Map(),tools=new Map(),timers=new Map(),messages=[];
globalThis.setTimeout=(fn,delay)=>{const timer={unref(){}};timers.set(timer,{fn,delay});return timer;};
globalThis.clearTimeout=timer=>timers.delete(timer);
const fire=()=>{assert.equal(timers.size,1);const [timer,{fn}]=[...timers][0];timers.delete(timer);fn();};
let key="session-a",valid=true,resumed=0,approved=false,confirms=0;
const ctx={cwd:project,mode:"tui",hasUI:true,isIdle:()=>true,sessionManager:{getSessionId:()=>key,getSessionName:()=>"fixture",getSessionFile:()=>"fixture.jsonl",getBranch:()=>[],getEntries:()=>[]},ui:{setStatus(){},notify(){},confirm:async()=>{confirms++;return approved;}}};
const pi={on:(name,fn)=>handlers.set(name,[...(handlers.get(name)??[]),fn]),registerTool:tool=>tools.set(tool.name,tool),registerCommand:(name,cmd)=>commands.set(name,cmd.handler),registerShortcut(){},registerMessageRenderer(){},appendEntry(){},sendUserMessage:msg=>messages.push(msg),sendMessage:msg=>messages.push(msg),getActiveTools:()=>["sleep"],setActiveTools(){},events:{on:(name,fn)=>{bus.set(name,[...(bus.get(name)??[]),fn]);return ()=>{};},emit:(name,data)=>{for(const fn of bus.get(name)??[])fn(data);}}};
const emit=async(name,event={})=>{for(const fn of handlers.get(name)??[])await fn(event,ctx);};
schedule(pi);await emit("session_start");
const request=()=>requestRecoveryWake(pi,{sessionId:key,due:Date.now()+60_000,guard:()=>valid,resume:()=>resumed++});
const first=await request();assert.ok(first);assert.ok(first.isPending());assert.ok(readWakes(key)[0].recoveryToken);fire();assert.equal(resumed,1);assert.equal(readWakes(key).length,0);assert.equal(first.isPending(),false);
const old=await request();await commands.get("sleep")("cancel 1",ctx);assert.equal(timers.size,0);assert.equal(old.isPending(),false,"cancelled handle is not a pending wake");
await tools.get("sleep").execute("fixture",{duration:"20m"},undefined,undefined,ctx);assert.equal(timers.size,1);old.cancel();assert.equal(timers.size,1,"old recovery cancellation must not disarm reused normal ID");assert.equal(readWakes(key)[0].recoveryToken,undefined);fire();assert.equal(messages.length,1);
await request();valid=false;fire();assert.equal(resumed,1);valid=true;
mode("off");assert.equal(await request(),null);assert.equal(readWakes(key).length,0);
mode("ask");assert.equal(await request(),null);assert.equal(confirms,1);approved=true;assert.ok(await request());mode("allow");fire();assert.equal(resumed,1,"changed approval policy invalidates wake");
fs.writeFileSync(config,"{broken");assert.equal(await request(),null,"malformed policy is not permission");mode("allow");
assert.ok(await request());await tools.get("sleep").execute("fixture",{duration:"20m"},undefined,undefined,ctx);assert.equal(readWakes(key).length,2);
await emit("session_start",{reason:"reload"});assert.equal(readWakes(key).length,1);assert.equal(readWakes(key)[0].recoveryToken,undefined);fire();assert.equal(resumed,1,"recovery never replays after reload");
mode("ask");let approve;ctx.ui.confirm=()=>new Promise(resolve=>approve=resolve);const pending=request();key="session-b";approve(true);assert.equal(await pending,null,"session changed during approval");key="session-a";
const authorizeTool=()=>handlers.get("tool_call")[0]({toolName:"sleep",input:{duration:"20m"}},ctx);
mode("ask");ctx.ui.confirm=async()=>{throw Error("synthetic presentation error");};
assert.equal((await authorizeTool()).block,true,"failed UI is not sleep approval");
ctx.ui.confirm=async()=>{mode("off");return true;};
assert.equal((await authorizeTool()).block,true,"changed policy cannot apply stale approval");
fs.writeFileSync(config,"{broken");
assert.equal((await authorizeTool()).block,true,"malformed current policy does not enable sleep");
mode("allow");assert.equal(await authorizeTool(),undefined,"ordinary allow remains usable");
for(let i=0;i<3;i++)assert.ok(await request());assert.equal(await request(),null,"pending cap remains enforced");await commands.get("sleep")("clear",ctx);
ctx.hasUI=false;ctx.mode="print";await emit("session_start");assert.equal(await request(),null,"headless sessions cannot arm recovery");
await emit("session_shutdown");assert.equal(timers.size,0);console.log("guarded scheduler contract passed");
`;
	try {
		const result = spawnSync(process.execPath, ["-e", script], {
			env: { ...process.env, HOME: home, PI_CODING_AGENT_DIR: `${home}/.pi/agent`, HERDR_ENV: "" },
			encoding: "utf8",
			timeout: 15_000,
		});
		expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
		expect(result.stdout).toContain("guarded scheduler contract passed");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
