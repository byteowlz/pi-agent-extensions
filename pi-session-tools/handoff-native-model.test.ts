import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

for (const override of [true, false]) {
	test(`native same-tab replacement ${override ? "selects override" : "retains current model"} through fresh API`, async () => {
		const root = mkdtempSync(join(realpathSync(tmpdir()), "handoff-native-model-"));
		const agent = join(root, "agent");
		const sessions = join(root, "sessions");
		const out = join(root, "proof.json");
		const extension = join(root, "probe.ts");
		mkdirSync(agent);
		mkdirSync(sessions);
		writeFileSync(
			join(agent, "models.json"),
			JSON.stringify({
				providers: {
					fixture: {
						baseUrl: "http://127.0.0.1:9",
						api: "openai-completions",
						apiKey: "synthetic",
						models: ["one", "two"].map((id) => ({
							id,
							name: id,
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 32000,
							maxTokens: 1024,
						})),
					},
				},
			})
		);
		writeFileSync(
			extension,
			`
import fs from 'node:fs';import{registerHandoff}from ${JSON.stringify(resolve("pi-session-tools/handoff.ts"))};
export default function(pi){
 let active;let tool;let composition='';const commands=new Map();
 const facade={...pi,registerCommand:(name,command)=>{commands.set(name,command.handler);pi.registerCommand(name,command);},registerTool:t=>{tool=t;},sendUserMessage:text=>{
  if(text.startsWith('The user requested a handoff'))composition=text;
  else fs.writeFileSync(${JSON.stringify(out)},JSON.stringify({model:active.model?.id,session:active.sessionManager.getSessionId(),header:active.sessionManager.getHeader(),task:text,entries:active.sessionManager.getBranch().map(e=>e.type)}));
 }};
 registerHandoff(facade,{storeRoot:${JSON.stringify(join(root, "briefs"))},preflight:async()=>{},spawn:async()=>{throw Error('No subagent/backend for current-tab handoff');}});
 pi.on('session_start',(_event,ctx)=>{active=ctx;});
 pi.registerCommand('probe-handoff',{description:'synthetic non-inference handoff probe',handler:async(_args,ctx)=>{
  try{
   const original=ctx.sessionManager.getSessionId();
   if(!${override})await pi.setModel(ctx.modelRegistry.find('fixture','two'));
   await commands.get('handoff')(${JSON.stringify(override ? "--model fixture/two -- Only synthetic model fixtures." : "-- Only synthetic model fixtures.")},ctx);
   const requestId=/requestId: ([0-9a-f-]+)/.exec(composition)[1];
   const result=await tool.execute('fixture',{requestId,briefing:'Synthetic approved handoff.'},undefined,undefined,ctx);
   if(result.structuredContent.status!=='queued')throw Error('Handoff not queued');
   fs.writeFileSync(${JSON.stringify(join(root, "original.json"))},JSON.stringify({session:original,model:ctx.model?.id}));
   await commands.get('handoff-apply')(requestId,ctx);
  }catch(e){fs.writeFileSync(${JSON.stringify(out)},JSON.stringify({error:String(e)}));}
 }});
}`
		);
		const child = spawn(
			"pi",
			[
				"--mode",
				"rpc",
				"--offline",
				"--no-extensions",
				"--no-tools",
				"--no-skills",
				"--no-prompt-templates",
				"--no-context-files",
				"--no-themes",
				"--session-dir",
				sessions,
				"--model",
				"fixture/one",
				"-e",
				extension,
			],
			{ cwd: root, env: { ...process.env, PI_CODING_AGENT_DIR: agent }, stdio: ["pipe", "pipe", "pipe"] }
		);
		let output = "";
		child.stdout.on("data", (x) => {
			output += x;
		});
		child.stderr.on("data", (x) => {
			output += x;
		});
		child.stdin.write('{"id":"probe","type":"prompt","message":"/probe-handoff"}\n');
		try {
			const deadline = Date.now() + 10000;
			while (!existsSync(out) && child.exitCode === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
			expect(existsSync(out), output).toBe(true);
			const proof = JSON.parse(readFileSync(out, "utf8"));
			expect(proof.error, output).toBeUndefined();
			const original = JSON.parse(readFileSync(join(root, "original.json"), "utf8"));
			expect(proof.model).toBe("two");
			expect(original.model).toBe(override ? "one" : "two");
			expect(proof.session).not.toBe(original.session);
			expect(proof.header.parentSession).toBeUndefined();
			expect(proof.task).toContain("Only synthetic model fixtures.");
			expect(proof.task).toContain("Synthetic approved handoff.");
		} finally {
			child.stdin.end();
			child.kill();
			if (child.exitCode === null) await new Promise((r) => child.once("close", r));
			rmSync(root, { recursive: true, force: true });
		}
	}, 15000);
}
