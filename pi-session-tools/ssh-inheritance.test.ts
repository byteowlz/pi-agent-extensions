import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

for (const target of ["subagent", "pi", "agy"]) {
	test(`real parent grant reaches ${target} instead of daemon; TTL and revocation stay shared`, async () => {
		const home = mkdtempSync(join(realpathSync("/tmp"), "ssh-child-"));
		const bin = join(home, "bin");
		mkdirSync(bin);
		const daemonEnv = { HOME: home, PATH: process.env.PATH, SSH_AUTH_SOCK: join(home, "daemon.sock"), SSH_AGENT_PID: "999999" };
		const daemon = spawn("ssh-agent", ["-D", "-a", daemonEnv.SSH_AUTH_SOCK], { env: daemonEnv, stdio: "ignore" });
		try {
			for (let i = 0; i < 100; i++) {
				if (spawnSync("ssh-add", ["-l"], { env: daemonEnv }).status === 1) break;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			for (const [name, secret] of [
				["parent-key", "fixture-parent-passphrase"],
				["daemon-key", ""],
			]) {
				expect(
					spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-C", "fixture", "-N", secret, "-f", join(home, name)], {
						env: daemonEnv,
					}).status
				).toBe(0);
			}
			expect(spawnSync("ssh-add", [join(home, "daemon-key")], { env: daemonEnv }).status).toBe(0);
			writeFileSync(join(home, "daemon-env.json"), JSON.stringify(daemonEnv));
			writeFileSync(join(home, "challenge"), "Synthetic inheritance challenge\n");
			mkdirSync(join(home, ".pi/agent"), { recursive: true });
			writeFileSync(
				join(home, ".pi/agent/subagent-config.json"),
				JSON.stringify({ enabled: true, allowMode: "auto", maxSubagents: 0 })
			);
			writeFileSync(
				join(bin, "herdr"),
				`#!${process.execPath}
const fs=require('node:fs'),cp=require('node:child_process'),home=process.env.HOME,a=process.argv.slice(2);let result={};
if(a[0]==='agent'&&a[1]==='start'&&a[2]==='--help'){console.log('[possible values: pi, agy]');process.exit(0);}
if(a[0]==='pane')result={pane:{pane_id:'w:p1',workspace_id:'w'}};
if(a[0]==='agent'&&a[1]==='list')result={agents:[]};
if(a[0]==='tab'&&a[1]==='create'){
 const env=JSON.parse(fs.readFileSync(home+'/daemon-env.json','utf8'));
 for(let i=0;i<a.length;i++)if(a[i]==='--env'){const s=a[++i],at=s.indexOf('=');env[s.slice(0,at)]=s.slice(at+1);}
 fs.writeFileSync(home+'/tab-env.json',JSON.stringify(env));result={root_pane:{pane_id:'w:p2'},tab:{tab_id:'w:t2'}};
}
if(a[0]==='agent'&&a[1]==='start'){
 const env=JSON.parse(fs.readFileSync(home+'/tab-env.json','utf8'));
 const sign=cp.spawnSync('ssh-keygen',['-Y','sign','-n','fixture','-f',home+'/parent-key.pub','-U',home+'/challenge'],{env,encoding:'utf8'});
 const ids=cp.spawnSync('ssh-add',['-l'],{env,encoding:'utf8'});
 fs.writeFileSync(home+'/child-result.json',JSON.stringify({signStatus:sign.status,identities:ids.stdout}));
 result={agent:{name:a[2],pane_id:'w:p2'}};
}
if(a[0]==='agent'&&a[1]==='prompt')result={type:'agent_prompted'};
console.log(JSON.stringify({result}));
`,
				{ mode: 0o700 }
			);
			const result = spawnSync(process.execPath, [join(import.meta.dir, "ssh-inheritance.fixture.ts")], {
				cwd: home,
				env: {
					HOME: home,
					FIXTURE_HANDOFF: target === "subagent" ? "0" : target,
					TMPDIR: home,
					PATH: `${bin}:${process.env.PATH}`,
					PI_CODING_AGENT_DIR: join(home, ".pi/agent"),
					HERDR_ENV: "1",
					HERDR_PANE_ID: "w:p1",
					HERDR_SOCKET_PATH: join(home, "missing.sock"),
				},
				encoding: "utf8",
				timeout: 18000,
			});
			expect({ status: result.status, stdout: result.stdout, stderr: result.stderr }).toEqual({
				status: 0,
				stdout: "SSH inheritance verified\n",
				stderr: "",
			});
		} finally {
			daemon.kill("SIGTERM");
			await new Promise<void>((resolve) => {
				if (daemon.exitCode !== null) resolve();
				else daemon.once("exit", () => resolve());
			});
			rmSync(home, { recursive: true, force: true });
		}
	}, 25000);
}
