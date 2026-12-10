import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("real encrypted-key request closes stale UI, loads only the approved key and expires it", async () => {
	const home = mkdtempSync(join(tmpdir(), "pi-ssh-request-"));
	const socket = join(home, "agent.sock");
	// Never inherit the user's agent, HOME, proxy policy or prompt credentials.
	const env = { HOME: home, TMPDIR: home, PATH: process.env.PATH, SSH_AUTH_SOCK: socket };
	const agent = spawn("ssh-agent", ["-D", "-a", socket], { env, stdio: "ignore" });
	try {
		for (let i = 0; i < 100; i++) {
			if (spawnSync("ssh-add", ["-l"], { env }).status === 1) break;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(spawnSync("ssh-add", ["-l"], { env }).status).toBe(1);
		mkdirSync(join(home, ".ssh"), { mode: 0o700 });
		for (const [path, password] of [
			[join(home, ".ssh", "requested"), "fixture-only-passphrase"],
			[join(home, "ssh-add"), ""],
		]) {
			expect(spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-C", "fixture", "-N", password, "-f", path], { env }).status).toBe(
				0
			);
		}
		for (const scenario of [
			"deny",
			"wrong-passphrase",
			"approval-expiry",
			"approval-cancel",
			"passphrase-expiry",
			"passphrase-cancel",
			"picker-expiry",
			"success",
			"host-request",
		]) {
			const result = spawnSync(process.execPath, [join(import.meta.dir, "request.fixture.ts")], {
				cwd: home,
				env: { ...env, FIXTURE_CASE: scenario },
				encoding: "utf8",
				timeout: 12000,
			});
			expect({ scenario, status: result.status, stderr: result.stderr }).toEqual({ scenario, status: 0, stderr: "" });
			expect(JSON.parse(result.stdout)).toEqual({ scenario, ok: true });
		}
	} finally {
		agent.kill("SIGTERM");
		await new Promise<void>((resolve) => {
			if (agent.exitCode !== null) resolve();
			else agent.once("exit", () => resolve());
		});
		rmSync(home, { recursive: true, force: true });
	}
}, 30000);
