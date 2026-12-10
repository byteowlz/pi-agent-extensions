import { expect, test } from "bun:test";
import {
	SSH_NONINTERACTIVE,
	checkSudoPassword,
	classifySshFailure,
	runPrivileged,
	sshPreflight,
	sshReachMessage,
} from "./index.js";

test("privileged runner seam bounds both streams and strips fake password (no privilege used)", async () => {
	const password = "fake-password-fixture";
	const result = await runPrivileged(
		process.execPath,
		[
			"-e",
			`process.stdin.resume();process.stdin.on('end',()=>{process.stdout.write(${JSON.stringify(password)}+'x'.repeat(40000));process.stderr.write('y'.repeat(40000));});`,
		],
		password,
		undefined,
		5000
	);
	expect(result.exitCode).toBe(0);
	expect(result.stdout).not.toContain(password);
	expect(result.stdout.length).toBeLessThanOrEqual(32000);
	expect(result.stderr.length).toBeLessThanOrEqual(32000);
	expect(result.omittedStdoutChars).toBeGreaterThan(0);
	expect(result.omittedStderrChars).toBeGreaterThan(0);
});

test("pre-aborted runner never attempts a process", async () => {
	const controller = new AbortController();
	controller.abort();
	const result = await runPrivileged("must-not-spawn-fixture", [], "fake", controller.signal, 100);
	expect(result.cancelled).toBe(true);
	expect(result.exitCode).toBe(-1);
});

test("timeout settles once and kills a fixture which ignores SIGTERM", async () => {
	const result = await runPrivileged(
		process.execPath,
		["-e", "process.stdin.resume();process.on('SIGTERM',()=>{});setInterval(()=>{},1000);"],
		"fake",
		undefined,
		200
	);
	expect(result.timedOut).toBe(true);
	expect(result.exitCode).toBe(-1);
}, 5000);

test("abort settles a pending nonprivileged fixture", async () => {
	const controller = new AbortController();
	const pending = runPrivileged(
		process.execPath,
		["-e", "process.stdin.resume();setInterval(()=>{},1000);"],
		"fake",
		controller.signal,
		5000
	);
	setTimeout(() => controller.abort(), 100);
	const result = await pending;
	expect(result.cancelled).toBe(true);
}, 5000);

test("a grant check accepts, reports sudo's refusal, and never calls another failure a denial", async () => {
	const node = (script: string) => ["-e", `process.stdin.resume();process.stdin.on('end',()=>{${script}});`];
	expect(await checkSudoPassword(process.execPath, node("process.exit(0)"), "fake", undefined)).toBe("accepted");
	expect(
		await checkSudoPassword(
			process.execPath,
			node("process.stderr.write('Sorry, try again.\\nsudo: 1 incorrect password attempt\\n');process.exit(1)"),
			"fake",
			undefined
		)
	).toBe("rejected");
	expect(
		await checkSudoPassword(
			process.execPath,
			node("process.stderr.write('fixture is not in the sudoers file.\\n');process.exit(1)"),
			"fake",
			undefined
		)
	).toBe("failed");
	expect(await checkSudoPassword(process.execPath, ["-e", "setInterval(()=>{},1000)"], "fake", undefined, 200)).toBe("failed");
	const aborted = new AbortController();
	aborted.abort();
	expect(await checkSudoPassword("must-not-spawn-fixture", [], "fake", aborted.signal)).toBe("failed");
}, 8000);

test("remote sudo reaches the host non-interactively before anyone is asked for a password", async () => {
	// Reported 2026-11-22: the host's key had a passphrase, so the tool's fresh
	// connection hung after the sudo password had already been typed.
	// The fixture ignores the ssh-style arguments appended after its script.
	expect(await sshPreflight([], "fixture-host", undefined, 5000, "true")).toBe("ok");
	expect(await sshPreflight([], "fixture-host", undefined, 5000, "false")).toBe("failed");
	expect(await sshPreflight([], "fixture-host", undefined, 5000, "must-not-exist-fixture")).toBe("failed");
	// A connection that never finishes is ended and reported, never left hanging.
	const started = Date.now();
	expect(await sshPreflight([], "fixture-host", undefined, 300, "yes")).toBe("unreachable");
	expect(Date.now() - started).toBeLessThan(3000);
	const aborted = new AbortController();
	aborted.abort();
	expect(await sshPreflight([], "fixture-host", aborted.signal, 5000, "must-not-spawn-fixture")).toBe("failed");
	expect(SSH_NONINTERACTIVE).toContain("BatchMode=yes");
}, 10000);

test("ssh's own failures are named as such and never read as a sudo password verdict", () => {
	expect(classifySshFailure("fixture@fixture.invalid: Permission denied (publickey).")).toBe("auth");
	expect(classifySshFailure("sign_and_send_pubkey: signing failed for ED25519: agent refused operation")).toBe("auth");
	expect(classifySshFailure("Host key verification failed.")).toBe("host_key");
	expect(classifySshFailure("ssh: Could not resolve hostname fixture.invalid: nodename nor servname provided")).toBe(
		"unreachable"
	);
	expect(classifySshFailure("ssh: connect to host fixture.invalid port 22: Connection refused")).toBe("unreachable");
	expect(classifySshFailure("something else")).toBe("failed");
	const message = sshReachMessage("auth", "fixture-host");
	expect(message).toContain("fixture-host");
	expect(message).toContain("request_ssh_access");
	expect(message).toContain("No sudo password was requested or sent.");
	expect(sshReachMessage("host_key", "line\nbreak")).not.toMatch(/\n/);
});
