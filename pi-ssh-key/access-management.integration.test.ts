import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("actual extension loads two encrypted synthetic keys via immutable stdin and removes only selected public identity", async () => {
	const root = mkdtempSync(join(tmpdir(), "ssh-access-native-"));
	const env = { HOME: root, PATH: "/usr/bin:/bin:/usr/sbin", TMPDIR: root };
	let agentPid: number | undefined;
	try {
		mkdirSync(join(root, ".ssh"), { mode: 0o700 });
		mkdirSync(join(root, "work"));
		for (const name of ["a", "b"])
			execFileSync(
				"/usr/bin/ssh-keygen",
				[
					"-q",
					"-t",
					"ed25519",
					"-a",
					"1",
					"-N",
					"synthetic-management-passphrase",
					"-C",
					"synthetic-fixture",
					"-f",
					join(root, ".ssh", name),
				],
				{ env, stdio: "pipe" }
			);
		const socket = join(root, "agent.sock");
		const agent = execFileSync("/usr/bin/ssh-agent", ["-a", socket, "-s"], { env, encoding: "utf8" });
		agentPid = Number(agent.match(/SSH_AGENT_PID=(\d+)/)?.[1]);
		if (!agentPid) throw Error("Synthetic agent did not start");
		const child = Bun.spawn([process.execPath, join(import.meta.dir, "access-management.fixture.ts")], {
			cwd: join(root, "work"),
			env: { ...env, SSH_AUTH_SOCK: socket, SSH_AGENT_PID: String(agentPid) },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
		const code = await child.exited;
		expect(stderr).not.toContain("synthetic-management-passphrase");
		if (code !== 0) throw Error(stderr.replaceAll("synthetic-management-passphrase", "[redacted]"));
		expect(code).toBe(0);
		const result = JSON.parse(stdout);
		expect(result).toMatchObject({ status: "passed", keys: 2, loaded: 2, removed: 1, secretInMetadata: false });
		expect(result.privatePrompts).toBeGreaterThanOrEqual(4);
	} finally {
		if (agentPid)
			try {
				process.kill(agentPid, "SIGTERM");
			} catch {}
		rmSync(root, { recursive: true, force: true });
	}
}, 30_000);
