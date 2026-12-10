/**
 * pi-ssh-key — load an SSH private key into an ssh-agent scoped to the pi
 * process, so every command the agent shells out to (bash tool, git, scp,
 * sub-agents) can authenticate with it.
 *
 * What this does:
 *   - `/ssh-key-load [path] [timeout]`  pick a private key from ~/.ssh (or a
 *     given path) and add it to a running ssh-agent. If the key is
 *     passphrase-protected, the passphrase is prompted through pi's masked TUI
 *     (never a GUI askpass). An optional `timeout` (seconds) bounds the key's
 *     lifetime in the agent (0 = never expires).
 *   - `/ssh-key-unload [path]`  remove one key, or (with no argument) remove all
 *     loaded keys and tear down the agent + restore the env.
 *   - `/ssh-key-timeout [seconds]`  set the lifetime of the currently loaded
 *     key(s) (0 = no expiry) and remember it as the default for future loads.
 *   - `/ssh-key-status`  show the agent socket, ownership, and loaded keys.
 *
 * Agent strategy:
 *   - If pi's process already has a live `SSH_AUTH_SOCK` (e.g. the user's own
 *     agent), we add the key to it and track only the keys we added, so unload
 *     removes just ours — the user's other identities stay untouched.
 *   - Only when SSH_AUTH_SOCK is unset do we start a dedicated, pi-owned
 *     `ssh-agent -a <sock>` with a
 *     private socket, set `SSH_AUTH_SOCK` / `SSH_AGENT_PID` into `process.env`,
 *     and restore the previous values on unload/shutdown. Unavailable inherited
 *     agents fail closed instead of bypassing govnr/forwarded/host restrictions.
 *
 * Passphrases are held only in module memory (never written to disk), cached
 * while a protected key is loaded so timeout refreshes don't re-prompt, and
 * cleared on unload and on session shutdown.
 */

import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, fuzzyFilter, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { PrivateUiFlow, privatePromptText } from "../runtime-interactions/private-ui-flow.js";
import { PRIVATE_CONTROL_EVENT, type PrivateControlCall } from "../runtime-interactions/private-ui.js";
import { type KeyReference, type PreparedKeyLoad, sshManagement } from "./access-management.js";
import { keyInventory, keyMaterial, keyStamp, publicIdentity, sshMachineInventory } from "./access-metadata.js";
import {
	ACCESS_TTL_SECONDS,
	APPROVAL_TIMEOUT_SECONDS,
	SSHApprovalError,
	bindDialogAbort,
	findExistingGrant,
	sshAccessError,
	withApprovalDeadline,
} from "./access-request.js";
import { probeAgent, socketIdentity } from "./agent-connection.js";

// ---------------------------------------------------------------------------
// herdr blocked-state reporting (best-effort; only inside a herdr pane)
// ---------------------------------------------------------------------------

const HERDR_SOURCE = "pi-ssh-key";
let herdrSeq = 0;

function herdrReport(state: "blocked" | "working", message?: string): void {
	const pane = process.env.HERDR_PANE_ID;
	if (process.env.HERDR_ENV !== "1" || !pane) return;
	herdrSeq += 1;
	const args = [
		"pane",
		"report-agent",
		pane,
		"--source",
		HERDR_SOURCE,
		"--agent",
		"pi",
		"--state",
		state,
		"--seq",
		String(herdrSeq),
	];
	if (message) args.push("--message", message);
	execFile("herdr", args, () => {}); // fire-and-forget
}

/** Hand lifecycle authority back to herdr's own detection after a prompt. */
function herdrRelease(): void {
	const pane = process.env.HERDR_PANE_ID;
	if (process.env.HERDR_ENV !== "1" || !pane) return;
	execFile("herdr", ["pane", "release-agent", pane, "--source", HERDR_SOURCE, "--agent", "pi"], () => {});
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

interface LoadedKey {
	keyPath: string;
	name: string;
	fingerprint?: string;
	protected: boolean;
	passphrase?: string; // in-memory only, cleared on unload/shutdown
	publicIdentity?: string; // public agent identity for exact removal, never key-file inference
	/** Wall-clock expiry in the agent, when a timeout was requested. */
	expiresAt?: number;
}

interface PiAgent {
	/** Socket path we tell ssh/client programs to use. */
	authSock: string;
	/** Clear tracked keys when an endpoint is replaced. */
	socketIdentity?: string;
	/** The ssh-agent process pid (undefined when reusing the user's agent). */
	pid?: number;
	/** True when we started this agent and therefore own its lifetime. */
	owned: boolean;
	loadedKeys: Map<string, LoadedKey>; // keyed by absolute key path
	// Only set when `owned`: the env values to restore on teardown.
	prevAuthSock?: string;
	prevAgentPid?: string;
}

const DEFAULT_TIMEOUT_SECS = 0; // no expiry by default

let agent: PiAgent | undefined;
let agentEpoch = 0;
let agentResolution: Promise<PiAgent> | undefined;
/** Explicit per-session override set by `/ssh-key-timeout` or an explicit load timeout. */
let sessionTimeoutOverride: number | undefined;
const MAX_PROMPT_ATTEMPTS = 3;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

interface SshKeyConfig {
	keyDir: string;
	defaultTimeout: number; // seconds
}

function loadConfig(cwd: string): SshKeyConfig {
	const config: SshKeyConfig = {
		keyDir: join(homedir(), ".ssh"),
		defaultTimeout: DEFAULT_TIMEOUT_SECS,
	};
	for (const path of [join(homedir(), ".pi", "agent", "ssh-key.json"), join(cwd, ".pi", "ssh-key.json")]) {
		if (!existsSync(path)) continue;
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<SshKeyConfig>;
			if (typeof parsed.keyDir === "string") config.keyDir = parsed.keyDir;
			if (typeof parsed.defaultTimeout === "number") config.defaultTimeout = parsed.defaultTimeout;
		} catch {
			// ignore malformed config, fall back to defaults
		}
	}
	return config;
}

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

interface RunResult {
	code: number;
	stdout: string;
	stderr: string;
	timedOut?: boolean;
}

function runProcess(program: string, args: string[], env?: NodeJS.ProcessEnv): Promise<RunResult> {
	return new Promise((resolve) => {
		const child = spawn(program, args, {
			stdio: ["pipe", "pipe", "pipe"],
			env: env ?? process.env,
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d: Buffer) => {
			stdout += d.toString("utf8");
		});
		child.stderr.on("data", (d: Buffer) => {
			stderr += d.toString("utf8");
		});
		child.on("error", () => resolve({ code: -1, stdout, stderr }));
		child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
	});
}

/** Like `runProcess`, but writes `input` to the child's stdin, and (when
 * `timeoutMs` is given) kills the child and reports `timedOut` if it does not
 * exit within that window. */
function runProcessInput(
	program: string,
	args: string[],
	input: string | Buffer,
	env?: NodeJS.ProcessEnv,
	timeoutMs?: number
): Promise<RunResult> {
	return new Promise((resolve) => {
		const child = spawn(program, args, {
			stdio: ["pipe", "pipe", "pipe"],
			env: env ?? process.env,
		});
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let settled = false;
		child.stdout.on("data", (d: Buffer) => {
			stdout += d.toString("utf8");
		});
		child.stderr.on("data", (d: Buffer) => {
			stderr += d.toString("utf8");
		});
		child.stdin.on("error", () => {
			/* swallow EPIPE if the child exits before reading stdin */
		});
		const killTimer = timeoutMs
			? setTimeout(() => {
					timedOut = true;
					child.kill("SIGTERM");
					setTimeout(() => {
						if (!child.killed) child.kill("SIGKILL");
					}, 2000).unref();
				}, timeoutMs)
			: undefined;
		const finish = (code: number): void => {
			if (settled) return;
			settled = true;
			if (killTimer) clearTimeout(killTimer);
			resolve({ code: code ?? -1, stdout, stderr, timedOut });
		};
		child.stdin.write(input);
		child.stdin.end();
		child.on("error", () => finish(-1));
		child.on("close", (code) => finish(code ?? -1));
	});
}

function execResult(program: string, args: string[]): Promise<RunResult> {
	return new Promise((resolve) => {
		execFile(program, args, (error, stdout, stderr) => {
			resolve({
				code: error ? ((error as NodeJS.ErrnoException & { code?: number }).code ?? -1) : 0,
				stdout: stdout ?? "",
				stderr: stderr ?? "",
			});
		});
	});
}

function expandPath(p: string, cwd: string): string {
	const expanded = p.startsWith("~") ? join(homedir(), p.slice(1)) : p;
	return resolve(cwd, expanded);
}

// ---------------------------------------------------------------------------
// Key discovery & inspection
// ---------------------------------------------------------------------------

const PRIVATE_KEY_HEADER = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

function isPrivateKeyFile(path: string): boolean {
	try {
		const st = statSync(path);
		if (!st.isFile()) return false;
		const head = readFileSync(path, "utf8").slice(0, 256);
		return PRIVATE_KEY_HEADER.test(head);
	} catch {
		return false;
	}
}

function discoverKeys(dir: string): string[] {
	const skip = new Set(["known_hosts", "known_hosts.old", "config", "authorized_keys", "authorized_keys2", "authorized_keys"]);
	const paths: string[] = [];
	if (!existsSync(dir)) return paths;
	for (const name of readdirSync(dir)) {
		if (name.endsWith(".pub")) continue;
		if (name.startsWith(".")) continue;
		if (skip.has(name)) continue;
		const full = join(dir, name);
		if (isPrivateKeyFile(full)) paths.push(full);
	}
	return paths;
}

function readComment(keyPath: string): string | undefined {
	const pubPath = `${keyPath}.pub`;
	if (!existsSync(pubPath)) return undefined;
	try {
		const line = readFileSync(pubPath, "utf8").trim().split("\n")[0] ?? "";
		const parts = line.split(/\s+/);
		if (parts.length >= 3) return parts.slice(2).join(" ");
		return undefined;
	} catch {
		return undefined;
	}
}

/** True if the key requires a passphrase. Uses `ssh-keygen -y -P ""` which fails
 * only with a "wrong passphrase" error for an encrypted key. */
async function isPassphraseProtected(keyPath: string): Promise<boolean> {
	const res = await runProcess("ssh-keygen", ["-y", "-P", "", "-f", keyPath]);
	if (res.code === 0) return false;
	return /incorrect passphrase|decrypt private key/i.test(res.stderr);
}

async function fingerprint(keyPath: string): Promise<string | undefined> {
	const res = await execResult("ssh-keygen", ["-lf", keyPath]);
	if (res.code !== 0) return undefined;
	const match = /SHA256:[A-Za-z0-9+/=]+/.exec(res.stdout);
	return match?.[0];
}

// ---------------------------------------------------------------------------
// oqto SSH proxy integration
//
// The env vars below are OWNED by oqto-runner. pi-ssh-key only CONSUMES them
// (the pi-env-ctx ownership pattern):
//   OQTO_SSH_AGENT="proxy"     signals an oqto proxy-gated session, in which
//                             the agent socket is NOT a real ssh-agent (it
//                             blocks add-identity) and keys stay on the host.
//   OQTO_SSH_GRANT_CMD=<path>  optional trusted executable to request a key
//                             grant (blocking with opt-in async polling).
//
// Grant command contract
//   Reads one JSON object on stdin, writes one JSON object on stdout.
//   Input:
//     { "op": "request", "key_path", "fingerprint", "comment", "timeout_secs" }
//     { "op": "status", "request_id" }        // poll a pending request
//   Output (always a JSON object; exit code 0 means the responder processed it):
//     { "ok": true, "status": "granted|denied|pending|timed_out|error",
//       "message": "...", "request_id": "..." }
//   Semantics:
//     - The command should block only as long as it takes to reach a status.
//       Return quickly with "pending" + request_id for genuinely async
//       approval (e.g. a phone prompt); an unknown period must not block.
//     - "pending" is non-terminal: pi-ssh-key re-polls `op:"status"` until a
//       terminal status (granted/denied/timed_out/error) or its budget runs out.
//     - Non-zero exit code = the grant pipeline itself failed, NOT a denial.
//       The decision lives in `status`; the exit code is pipeline health.
//     - If the call does not return within timeout_secs, pi-ssh-key kills it and
//       reports "timed_out" (also kills the poll loop after its own budget).
// ---------------------------------------------------------------------------

const OQ_GRANT_CALL_TIMEOUT_MS = 60_000; // per-call wait before we kill it
const OQ_GRANT_POLL_INTERVAL_MS = 2_000;
const OQ_GRANT_POLL_BUDGET_MS = 120_000; // total async wait before giving up

function isOqtoProxySession(): boolean {
	return process.env.OQTO_SSH_AGENT === "proxy";
}

interface GrantOutcome {
	status: string;
	message: string;
	requestId?: string;
}

async function requestGrant(cmd: string, input: string, timeoutMs: number): Promise<GrantOutcome> {
	const res = await runProcessInput(cmd, [], input, { ...process.env }, timeoutMs);
	if (res.timedOut) {
		return { status: "timed_out", message: `no response from the grant command within ${Math.round(timeoutMs / 1000)}s` };
	}
	if (res.code !== 0) {
		return {
			status: "error",
			message: res.stderr.trim() || res.stdout.trim() || `grant command exited ${res.code}`,
		};
	}
	let parsed: { status?: string; granted?: boolean; message?: string; request_id?: string };
	try {
		parsed = JSON.parse(res.stdout || "{}");
	} catch {
		return { status: "error", message: res.stdout.trim() || "grant command returned invalid JSON" };
	}
	const status = typeof parsed.status === "string" ? parsed.status : parsed.granted ? "granted" : "denied";
	return {
		status,
		message: typeof parsed.message === "string" ? parsed.message : "",
		requestId: typeof parsed.request_id === "string" ? parsed.request_id : undefined,
	};
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function oqtoProxyLoad(keyPath: string, ctx: ExtensionContext): Promise<void> {
	const name = basename(keyPath);
	const fp = await fingerprint(keyPath);
	const comment = readComment(keyPath);
	const grantCmd = process.env.OQTO_SSH_GRANT_CMD;
	const grantLine = `[ssh]\nallowed_keys = ["${keyPath}"]`;

	if (!grantCmd) {
		ctx.ui.notify(
			`this is an oqto SSH proxy session: keys stay in your host agent and only granted keys are usable. Load ${name} on the host, then grant it in the workdir's sandbox.toml:\n${grantLine}`,
			"warning"
		);
		return;
	}

	const requestInput = JSON.stringify({
		op: "request",
		key_path: keyPath,
		fingerprint: fp ?? null,
		comment: comment ?? null,
		timeout_secs: Math.round(OQ_GRANT_CALL_TIMEOUT_MS / 1000),
	});
	let outcome = await requestGrant(grantCmd, requestInput, OQ_GRANT_CALL_TIMEOUT_MS);

	// Async completion signal: a "pending" status + request_id is re-polled until
	// a terminal status or the poll budget runs out.
	if (outcome.status === "pending" && outcome.requestId) {
		const deadline = Date.now() + OQ_GRANT_POLL_BUDGET_MS;
		while (Date.now() < deadline && outcome.status === "pending") {
			await sleep(OQ_GRANT_POLL_INTERVAL_MS);
			const pollInput = JSON.stringify({ op: "status", request_id: outcome.requestId });
			outcome = await requestGrant(grantCmd, pollInput, OQ_GRANT_CALL_TIMEOUT_MS);
		}
		if (outcome.status === "pending") {
			outcome = { ...outcome, status: "timed_out", message: outcome.message || "approval did not resolve in time" };
		}
	}

	switch (outcome.status) {
		case "granted":
			ctx.ui.notify(`granted ssh key ${name}${outcome.message ? ` — ${outcome.message}` : ""}`, "info");
			break;
		case "denied":
			ctx.ui.notify(outcome.message ? `grant for ${name} denied: ${outcome.message}` : `grant for ${name} denied`, "warning");
			break;
		case "timed_out":
			ctx.ui.notify(`grant for ${name} did not resolve in time${outcome.message ? `: ${outcome.message}` : ""}`, "warning");
			break;
		case "error":
			ctx.ui.notify(`grant request failed for ${name} (${outcome.message || "error"})`, "error");
			break;
		default:
			ctx.ui.notify(`grant requested for ${name}${outcome.message ? `: ${outcome.message}` : ""}`, "warning");
	}
}

// ---------------------------------------------------------------------------
// ssh-agent lifecycle
// ---------------------------------------------------------------------------

async function ensureAgent(): Promise<PiAgent> {
	if (agentResolution) return agentResolution;
	const pending = resolveAgent(agentEpoch);
	agentResolution = pending;
	try {
		return await pending;
	} finally {
		if (agentResolution === pending) agentResolution = undefined;
	}
}

function checkAgentEpoch(epoch: number): void {
	if (epoch !== agentEpoch) throw new Error("SSH agent operation cancelled by session shutdown");
}

async function resolveAgent(epoch: number, attempts = 0): Promise<PiAgent> {
	if (attempts > 3) throw new Error("SSH agent authority keeps changing; retry after it stabilizes");
	const previous = agent;
	const inherited = process.env.SSH_AUTH_SOCK;
	if (previous && inherited === previous.authSock && previous.socketIdentity === socketIdentity(previous.authSock)) {
		const alive = await probeAgent(previous.authSock);
		checkAgentEpoch(epoch);
		if (alive && process.env.SSH_AUTH_SOCK === previous.authSock && previous.socketIdentity === socketIdentity(previous.authSock))
			return previous;
	}
	checkAgentEpoch(epoch);
	if (previous) {
		clearPassphrases();
		// Cleanup only a verified owned endpoint; dead PIDs may be recycled.
		// Do not overwrite authority supplied externally while probing/cleaning up.
		if (previous.owned) {
			await stopOwnedAgent(previous);
			checkAgentEpoch(epoch);
			if (process.env.SSH_AUTH_SOCK === previous.authSock) restoreEnv();
		}
		agent = undefined;
	}
	const existingSock = process.env.SSH_AUTH_SOCK;
	if (existingSock) {
		const alive = await probeAgent(existingSock);
		checkAgentEpoch(epoch);
		if (process.env.SSH_AUTH_SOCK !== existingSock) return resolveAgent(epoch, attempts + 1);
		if (!alive)
			throw new Error(
				"Inherited SSH agent is unavailable. Reconnect/restart the govnr, forwarded or host agent and retry; refusing a private-agent fallback."
			);
		agent = {
			authSock: existingSock,
			socketIdentity: socketIdentity(existingSock),
			pid: Number.parseInt(process.env.SSH_AGENT_PID ?? "", 10) || undefined,
			owned: false,
			loadedKeys: new Map(),
		};
		return agent;
	}
	return createOwnedAgent(epoch, attempts);
}

async function createOwnedAgent(epoch: number, attempts: number): Promise<PiAgent> {
	const existingSock = process.env.SSH_AUTH_SOCK;
	if (existingSock) return resolveAgent(epoch, attempts + 1);
	// No inherited authority: create a dedicated, keyless pi-owned agent.
	const previousPid = process.env.SSH_AGENT_PID;
	const sock = join(tmpdir(), `pi-ssh-agent-${process.pid}-${randomUUID().slice(0, 8)}.sock`);
	const res = await runProcessInput("ssh-agent", ["-a", sock], "", process.env, 5000);
	const parsedSock = /SSH_AUTH_SOCK=([^;]+)/.exec(res.stdout)?.[1]?.trim() ?? sock;
	const parsedPid = Number.parseInt(/SSH_AGENT_PID=(\d+)/.exec(res.stdout)?.[1] ?? "", 10) || undefined;
	const created: PiAgent = {
		authSock: parsedSock,
		socketIdentity: socketIdentity(parsedSock),
		pid: parsedPid,
		owned: true,
		loadedKeys: new Map(),
		prevAuthSock: existingSock,
		prevAgentPid: previousPid,
	};
	const alive = res.code === 0 && (await probeAgent(parsedSock));
	if (!alive || epoch !== agentEpoch) {
		if (alive) await stopOwnedAgent(created);
		checkAgentEpoch(epoch);
		throw new Error(`failed to start responsive ssh-agent: ${res.stderr.trim() || "agent unavailable"}`);
	}
	if (process.env.SSH_AUTH_SOCK !== existingSock) {
		await stopOwnedAgent(created);
		checkAgentEpoch(epoch);
		return resolveAgent(epoch, attempts + 1);
	}
	agent = created;
	process.env.SSH_AUTH_SOCK = parsedSock;
	if (parsedPid) process.env.SSH_AGENT_PID = String(parsedPid);
	else delete process.env.SSH_AGENT_PID;
	return created;
}

function restoreEnv(): void {
	if (!agent?.owned) return;
	if (agent.prevAuthSock) process.env.SSH_AUTH_SOCK = agent.prevAuthSock;
	else delete process.env.SSH_AUTH_SOCK;
	if (agent.prevAgentPid) process.env.SSH_AGENT_PID = agent.prevAgentPid;
	else delete process.env.SSH_AGENT_PID;
}

async function stopOwnedAgent(owned = agent): Promise<void> {
	if (!owned?.owned || !owned.socketIdentity || owned.socketIdentity !== socketIdentity(owned.authSock)) return;
	if (owned.pid && (await probeAgent(owned.authSock)) && owned.socketIdentity === socketIdentity(owned.authSock)) {
		try {
			process.kill(owned.pid, "SIGTERM");
		} catch {
			// already gone
		}
	}
	if (owned.socketIdentity === socketIdentity(owned.authSock)) {
		try {
			unlinkSync(owned.authSock);
		} catch {
			// ignore
		}
	}
}

function clearPassphrases(): void {
	for (const key of agent?.loadedKeys.values() ?? []) {
		key.passphrase = undefined;
	}
}

// ---------------------------------------------------------------------------
// Askpass (feed the passphrase to ssh-add without a TTY)
// ---------------------------------------------------------------------------

function writeAskPass(): { path: string; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "pi-ssh-key-"));
	const askPath = join(dir, "askpass.sh");
	// Supply the secret once. Refuse retries instead of feeding a wrong cached
	// passphrase forever. The private marker directory contains no secret.
	writeFileSync(askPath, '#!/bin/sh\n/bin/mkdir "$0.used" 2>/dev/null || exit 1\nprintf \'%s\' "$PI_SSH_KEY_PASS"\n');
	chmodSync(askPath, 0o700);
	const cleanup = (): void => {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// best effort
		}
	};
	return { path: askPath, cleanup };
}

async function addKeyToAgent(
	a: PiAgent,
	keyPath: string,
	passphrase: string | undefined,
	timeoutSecs: number,
	keyData?: Buffer
): Promise<RunResult> {
	const args: string[] = [];
	if (timeoutSecs > 0) args.push("-t", String(Math.floor(timeoutSecs)));
	args.push(keyData ? "-" : keyPath);

	const env: NodeJS.ProcessEnv = {
		...process.env,
		SSH_AUTH_SOCK: a.authSock,
	};
	if (a.pid) env.SSH_AGENT_PID = String(a.pid);

	let askPass: ReturnType<typeof writeAskPass> | undefined;
	if (passphrase) {
		askPass = writeAskPass();
		env.SSH_ASKPASS = askPass.path;
		env.SSH_ASKPASS_REQUIRE = "force";
		env.DISPLAY = env.DISPLAY || ":0";
		env.PI_SSH_KEY_PASS = passphrase;
	}

	try {
		return keyData ? await runProcessInput("ssh-add", args, keyData, env, 60_000) : await runProcess("ssh-add", args, env);
	} finally {
		askPass?.cleanup();
	}
}

async function removeKeyFromAgent(a: PiAgent, keyPath: string): Promise<RunResult> {
	const env: NodeJS.ProcessEnv = { ...process.env, SSH_AUTH_SOCK: a.authSock };
	if (a.pid) env.SSH_AGENT_PID = String(a.pid);
	const identity = a.loadedKeys.get(keyPath)?.publicIdentity;
	return identity ? runProcessInput("ssh-add", ["-d", "-"], identity, env, 5000) : runProcess("ssh-add", ["-d", keyPath], env);
}

/** Confirm the add result, with identity text for partial CLI success. */
function addSucceeded(res: RunResult): boolean {
	return res.code === 0 || /identity added|identity already/i.test(`${res.stdout}\n${res.stderr}`);
}

// ---------------------------------------------------------------------------
// Masked passphrase prompt (adapted from pi-sudo)
// ---------------------------------------------------------------------------

function createPassphraseInput(
	tui: { requestRender(): void },
	theme: ExtensionContext["ui"]["theme"],
	done: (value: string | null) => void,
	{ title, subtitle, signal }: { title: string; subtitle?: string; signal?: AbortSignal }
) {
	let buf = "";
	let cachedLines: string[] | undefined;
	const dialog = bindDialogAbort<string | null>(
		signal,
		(value) => {
			buf = "";
			cachedLines = undefined;
			done(value);
		},
		null
	);

	const refresh = (): void => {
		cachedLines = undefined;
		tui.requestRender();
	};

	const handle = (data: string): void => {
		if (signal?.aborted) return;
		if (matchesKey(data, Key.escape)) {
			dialog.finish(null);
			return;
		}
		if (matchesKey(data, Key.enter)) {
			dialog.finish(buf);
			return;
		}
		if (matchesKey(data, Key.backspace)) {
			buf = buf.slice(0, -1);
			refresh();
			return;
		}
		for (const ch of data) {
			const code = ch.charCodeAt(0);
			if (code >= 0x20 && code !== 0x7f) buf += ch;
		}
		refresh();
	};

	const render = (width: number): string[] => {
		if (cachedLines) return cachedLines;
		const lines: string[] = [];
		const add = (s: string): void => {
			lines.push(truncateToWidth(s, width));
		};
		add(theme.fg("accent", "─".repeat(width)));
		add(theme.fg("text", ` ${title}`));
		if (subtitle) add(theme.fg("muted", ` ${subtitle}`));
		lines.push("");
		const dots = "•".repeat(buf.length);
		add(` ${theme.fg("muted", "passphrase:")} ${theme.fg("accent", dots)}${theme.fg("dim", "▏")}`);
		lines.push("");
		add(theme.fg("dim", " Enter to submit • Esc to cancel"));
		add(theme.fg("accent", "─".repeat(width)));
		cachedLines = lines;
		return lines;
	};

	return {
		render,
		invalidate: (): void => {
			cachedLines = undefined;
		},
		handleInput: handle,
		dispose: () => {
			buf = "";
			cachedLines = undefined;
			dialog.dispose();
		},
	};
}

async function promptPassphrase(
	ctx: ExtensionContext,
	title: string,
	subtitle?: string,
	signal?: AbortSignal
): Promise<string | null> {
	if (ctx.mode !== "tui" || signal?.aborted) return null;
	// Keep native rendering separate from Herdr ownership and request lifetime.
	herdrReport("blocked", "ssh key passphrase prompt");
	try {
		return await ctx.ui.custom<string | null>((tui, theme, _kb, done) =>
			createPassphraseInput(tui, theme, done, { title, subtitle, signal })
		);
	} finally {
		herdrReport("working");
		herdrRelease();
	}
}

// ---------------------------------------------------------------------------
// Load / unload logic
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Status bar publishing (at-a-glance loaded-key state)
// ---------------------------------------------------------------------------

const SSH_STATUS_KEY = "ssh-key";
const STATUS_REFRESH_MS = 5_000;
let statusContext: ExtensionContext | undefined;
let statusTimer: ReturnType<typeof setInterval> | undefined;
let statusPublished: string | undefined;

function formatRemaining(ms: number): string {
	const total = Math.max(0, Math.ceil(ms / 1000));
	const minutes = Math.floor(total / 60);
	const seconds = total % 60;
	return minutes > 0 ? `${minutes}m${String(seconds).padStart(2, "0")}s` : `${seconds}s`;
}

function stopStatusTimer(): void {
	if (!statusTimer) return;
	clearInterval(statusTimer);
	statusTimer = undefined;
}

export interface SshStatus {
	text: string;
	/** True while a timeout is counting down (keeps the refresh timer alive). */
	expiring: boolean;
}

/** Pure status decision: undefined when no keys are loaded. */
export function describeSshStatus(keys: ReadonlyArray<{ expiresAt?: number }>, now = Date.now()): SshStatus | undefined {
	if (keys.length === 0) return undefined;
	const expiries = keys.map((key) => key.expiresAt).filter((value): value is number => typeof value === "number");
	const soonest = expiries.length > 0 ? Math.min(...expiries) - now : undefined;
	const noun = keys.length === 1 ? "key" : "keys";
	if (soonest !== undefined && soonest > 0) {
		return { text: `${keys.length} ${noun} · ${formatRemaining(soonest)}`, expiring: true };
	}
	return { text: `${keys.length} ${noun}`, expiring: false };
}

function publishSshStatus(): void {
	const ctx = statusContext;
	if (!ctx) return;
	const now = Date.now();
	for (const [path, key] of [...(agent?.loadedKeys.entries() ?? [])]) {
		if (typeof key.expiresAt === "number" && key.expiresAt <= now) agent?.loadedKeys.delete(path);
	}
	const keys = [...(agent?.loadedKeys.values() ?? [])];
	const status = describeSshStatus(keys, now);
	if (!status) {
		if (statusPublished !== undefined) {
			statusPublished = undefined;
			try {
				ctx.ui.setStatus(SSH_STATUS_KEY, undefined);
			} catch {
				/* stale context */
			}
		}
		stopStatusTimer();
		return;
	}
	const text = status.text;
	if (text !== statusPublished) {
		try {
			ctx.ui.setStatus(SSH_STATUS_KEY, text);
			statusPublished = text;
		} catch {
			/* stale context */
		}
	}
	if (status.expiring) {
		if (!statusTimer) {
			statusTimer = setInterval(publishSshStatus, STATUS_REFRESH_MS);
			statusTimer.unref?.();
		}
	} else stopStatusTimer();
}

function bindStatusContext(ctx: ExtensionContext): void {
	statusContext = ctx;
	publishSshStatus();
}

async function protectedPassphrase(
	flow: PrivateUiFlow,
	ctx: ExtensionContext,
	keyPath: string,
	title: string
): Promise<string | null> {
	const answer = await flow.ask(
		{
			kind: "secret",
			title: privatePromptText(title),
			message: privatePromptText(`Load only ${keyPath}`),
			timeoutMs: 120_000,
			maxBytes: 16_384,
		},
		async (ownedSignal) => {
			const value = await promptPassphrase(ctx, title, "Enter passphrase to load it into the agent", ownedSignal);
			return value === null ? { kind: "cancel" } : { kind: "secret", value };
		}
	);
	return answer.kind === "secret" ? answer.value : null;
}

async function getPassphraseForKey(
	keyPath: string,
	keyName: string,
	ctx: ExtensionContext,
	signal?: AbortSignal,
	flow?: PrivateUiFlow
): Promise<string | undefined> {
	const cached = agent?.loadedKeys.get(keyPath)?.passphrase;
	if (cached) return cached;

	const protectedKey = await isPassphraseProtected(keyPath);
	if (!protectedKey) return undefined;

	if (!ctx.hasUI && !flow) {
		throw new Error(`key ${keyName} is passphrase-protected but there is no interactive UI to prompt for it`);
	}

	for (let attempt = 0; attempt < MAX_PROMPT_ATTEMPTS; attempt++) {
		const title = `ssh key: ${keyName} is passphrase-protected`;
		const pass = flow
			? await protectedPassphrase(flow, ctx, keyPath, title)
			: await promptPassphrase(ctx, title, "Enter passphrase to load it into the agent", signal);
		if (pass === null) throw new Error("cancelled passphrase prompt");
		if (pass.length > 0) return pass;
	}
	throw new Error("empty passphrase supplied");
}

/** Fingerprints currently held by this session's agent (bounded, best-effort). */
async function listLoadedFingerprints(): Promise<Set<string>> {
	const socket = agent?.authSock ?? process.env.SSH_AUTH_SOCK;
	if (!socket) return new Set();
	if (!(await probeAgent(socket, 800))) return new Set();
	const env: NodeJS.ProcessEnv = { ...process.env, SSH_AUTH_SOCK: socket };
	if (agent?.pid) env.SSH_AGENT_PID = String(agent.pid);
	const listing = await Promise.race([
		runProcess("ssh-add", ["-l"], env),
		new Promise<RunResult>((resolve) => {
			const timer = setTimeout(() => resolve({ code: -1, stdout: "", stderr: "" }), 1500);
			timer.unref?.();
		}),
	]);
	const fingerprints = new Set<string>();
	for (const match of `${listing.stdout}\n${listing.stderr}`.matchAll(/SHA256:[A-Za-z0-9+/=]+/g)) fingerprints.add(match[0]);
	return fingerprints;
}

async function agentIdentities(a: PiAgent): Promise<string> {
	const env: NodeJS.ProcessEnv = { ...process.env, SSH_AUTH_SOCK: a.authSock };
	if (a.pid) env.SSH_AGENT_PID = String(a.pid);
	const res = await runProcess("ssh-add", ["-l"], env);
	return `${res.stdout}\n${res.stderr}`;
}

async function loadKey(
	keyPath: string,
	timeoutSecs: number,
	ctx: ExtensionContext,
	authorization?: { passphrase?: string; signal?: AbortSignal; deadline: number; keyData?: Buffer; expectedFingerprint?: string }
): Promise<LoadedKey> {
	const epoch = agentEpoch;
	const name = basename(keyPath);
	const a = await ensureAgent();
	checkAgentEpoch(epoch);
	const passphrase = authorization ? authorization.passphrase : await getPassphraseForKey(keyPath, name, ctx);
	checkAgentEpoch(epoch);
	const fp = authorization?.expectedFingerprint ?? (await fingerprint(keyPath));
	checkAgentEpoch(epoch);
	if (agent !== a || process.env.SSH_AUTH_SOCK !== a.authSock || a.socketIdentity !== socketIdentity(a.authSock))
		throw new Error("SSH agent authority changed during key loading; retry against the current agent");
	if (authorization && (authorization.signal?.aborted || Date.now() >= authorization.deadline))
		throw new SSHApprovalError(authorization.signal?.aborted ? "cancelled" : "expired");
	const res = await addKeyToAgent(a, keyPath, passphrase, timeoutSecs, authorization?.keyData);
	const publicListing = await runProcess("ssh-add", ["-L"], { ...process.env, SSH_AUTH_SOCK: a.authSock });
	const identity = fp ? publicIdentity(publicListing.stdout, fp) : undefined;
	if (authorization?.signal?.aborted) {
		if (identity && agent === a && a.socketIdentity === socketIdentity(a.authSock)) {
			await runProcessInput("ssh-add", ["-d", "-"], identity, { ...process.env, SSH_AUTH_SOCK: a.authSock }, 5000);
		}
		throw new Error("SSH request cancelled; effects may be uncertain");
	}

	// Verify the identity is actually present rather than trusting CLI output
	// or an exit code alone. When we have no fingerprint (e.g. the
	// key file could not be read), fall back to the add tool's own success text.
	const listed = await agentIdentities(a);
	const present = fp ? listed.includes(fp) : /identity added|identity already/i.test(`${res.stdout}\n${res.stderr}`);
	if (!present || !addSucceeded(res)) {
		const msg = res.stderr.trim() || res.stdout.trim() || "ssh-add failed";
		if (/(?:incorrect|bad) passphrase/i.test(msg)) {
			// cached passphrase was wrong; clear it so a next load re-prompts
			const cached = a.loadedKeys.get(keyPath);
			if (cached) cached.passphrase = undefined;
		}
		throw new Error(`failed to add key ${name}: ${msg}`);
	}

	checkAgentEpoch(epoch);
	const loaded: LoadedKey = {
		keyPath,
		name,
		fingerprint: fp,
		protected: Boolean(passphrase),
		passphrase,
		publicIdentity: identity,
		expiresAt: timeoutSecs > 0 ? Date.now() + timeoutSecs * 1000 : undefined,
	};
	a.loadedKeys.set(keyPath, loaded);
	publishSshStatus();
	return loaded;
}

async function trackedAgent(): Promise<PiAgent> {
	const epoch = agentEpoch;
	const a = agent;
	if (!a) throw new Error("No tracked SSH agent");
	const matches = () =>
		agent === a && process.env.SSH_AUTH_SOCK === a.authSock && a.socketIdentity === socketIdentity(a.authSock);
	const alive = matches() && (await probeAgent(a.authSock));
	checkAgentEpoch(epoch);
	if (!alive || !matches()) {
		for (const key of a.loadedKeys.values()) key.passphrase = undefined;
		a.loadedKeys.clear();
		throw new Error(
			"Tracked SSH agent is unavailable or changed. Reload keys against the current agent; refusing stale identity operations."
		);
	}
	return a;
}

async function unloadKey(keyPath: string): Promise<string> {
	if (!agent) return "no ssh key is loaded";
	const a = await trackedAgent();
	if (!a.loadedKeys.has(keyPath)) return `key ${basename(keyPath)} is not loaded`;
	const res = await removeKeyFromAgent(a, keyPath);
	a.loadedKeys.delete(keyPath);
	publishSshStatus();
	if (res.code !== 0) {
		const msg = res.stderr.trim() || "ssh-add -d failed";
		throw new Error(`failed to unload ${basename(keyPath)}: ${msg}`);
	}
	// If that was the last key and we own the agent, tear it down too.
	if (a.loadedKeys.size === 0 && a.owned) {
		await stopOwnedAgent();
		restoreEnv();
		agent = undefined;
	}
	return `unloaded ${basename(keyPath)}`;
}

async function unloadAll(): Promise<string> {
	if (!agent) return "no ssh key is loaded";
	const a = await trackedAgent();
	const removed: string[] = [];
	for (const path of [...a.loadedKeys.keys()]) {
		const res = await runProcess("ssh-add", ["-d", path], { ...process.env, SSH_AUTH_SOCK: a.authSock });
		a.loadedKeys.delete(path);
		if (res.code === 0) removed.push(basename(path));
	}
	clearPassphrases();
	publishSshStatus();
	if (a.owned) {
		await stopOwnedAgent();
		restoreEnv();
		agent = undefined;
		return `unloaded ${removed.length} key(s) and stopped the agent`;
	}
	return `unloaded ${removed.length} key(s) from the existing agent`;
}

/**
 * Effective default lifetime: explicit session override, then the configured
 * `defaultTimeout`, then no expiry.
 */
function effectiveDefaultTimeout(config: SshKeyConfig): number {
	return sessionTimeoutOverride ?? config.defaultTimeout;
}

async function setTimeouts(timeoutSecs: number): Promise<string> {
	const a = agent;
	if (!a || a.loadedKeys.size === 0) {
		sessionTimeoutOverride = timeoutSecs;
		return `no keys loaded; default timeout set to ${timeoutSecs > 0 ? `${timeoutSecs}s` : "no expiry"}`;
	}
	await trackedAgent();
	const results: string[] = [];
	for (const [path, key] of a.loadedKeys) {
		const res = await addKeyToAgent(a, path, key.passphrase, timeoutSecs);
		if (addSucceeded(res)) {
			key.expiresAt = timeoutSecs > 0 ? Date.now() + timeoutSecs * 1000 : undefined;
			results.push(`${key.name} → ${timeoutSecs > 0 ? `${timeoutSecs}s` : "no expiry"}`);
		} else {
			results.push(`${key.name} → failed (${res.stderr.trim() || "error"})`);
		}
	}
	sessionTimeoutOverride = timeoutSecs;
	return results.join("\n");
}

// ---------------------------------------------------------------------------
// Key picker overlay (fuzzy search + multi-select)
// ---------------------------------------------------------------------------

interface KeyItem {
	path: string;
	name: string;
	/** Passphrase-protected (needs a prompt to load). */
	protected: boolean;
	/** Already present in this session's agent. */
	loaded: boolean;
	comment?: string;
}

export async function pickKeys(ctx: ExtensionContext, keyDir: string, signal?: AbortSignal): Promise<KeyItem[] | undefined> {
	if (signal?.aborted) return undefined;
	const paths = discoverKeys(keyDir);
	const loadedFingerprints = await listLoadedFingerprints();
	const items: KeyItem[] = [];
	for (const path of paths) {
		const protectedKey = await isPassphraseProtected(path);
		// Only pay for ssh-keygen when the agent actually holds something.
		let loaded = false;
		if (loadedFingerprints.size > 0) {
			const fp = await fingerprint(path);
			loaded = fp !== undefined && loadedFingerprints.has(fp);
		}
		if (signal?.aborted) return undefined;
		items.push({ path, name: basename(path), protected: protectedKey, loaded, comment: readComment(path) });
	}
	if (signal?.aborted) return undefined;
	if (items.length === 0) {
		ctx.ui.notify(`no private keys found in ${keyDir}`, "warning");
		return undefined;
	}

	interface Row {
		item: KeyItem;
		match: string;
	}
	const all: Row[] = items.map((item) => ({
		item,
		match: `${item.name} ${item.comment ?? ""} ${item.path} ${item.loaded ? "loaded" : ""} ${item.protected ? "locked" : ""}`,
	}));

	return await ctx.ui.custom<KeyItem[] | undefined>((tui, theme, _kb, done) => {
		let query = "";
		let visible: Row[] = all;
		let selected = 0;
		const chosen = new Set<string>(); // key paths
		const maxVisible = 14;
		const loadedCount = all.filter((row) => row.item.loaded).length;
		let cachedLines: string[] | undefined;
		const dialog = bindDialogAbort<KeyItem[] | undefined>(signal, done, undefined);

		const finish = (result: KeyItem[] | undefined): void => {
			if (chosen.size > 0) {
				dialog.finish(items.filter((it) => chosen.has(it.path)));
				return;
			}
			dialog.finish(result);
		};

		const refresh = (): void => {
			cachedLines = undefined;
			tui.requestRender();
		};

		function recompute(): void {
			const q = query.trim();
			visible = q ? fuzzyFilter(all, q, (r) => r.match) : all;
			if (selected >= visible.length) selected = Math.max(0, visible.length - 1);
			if (selected < 0) selected = 0;
		}

		function toggleSelected(): void {
			const row = visible[selected];
			if (!row) return;
			if (chosen.has(row.item.path)) chosen.delete(row.item.path);
			else chosen.add(row.item.path);
		}

		function toggleAll(): void {
			if (visible.every((r) => chosen.has(r.item.path))) {
				for (const r of visible) chosen.delete(r.item.path);
			} else {
				for (const r of visible) chosen.add(r.item.path);
			}
		}

		function handleInput(data: string): void {
			if (matchesKey(data, Key.escape)) {
				finish(undefined);
				return;
			}
			if (matchesKey(data, Key.enter) || matchesKey(data, "return")) {
				if (chosen.size === 0) {
					const row = visible[selected];
					if (row) chosen.add(row.item.path);
				}
				if (chosen.size > 0) finish(items.filter((it) => chosen.has(it.path)));
				return;
			}
			if (matchesKey(data, Key.space)) {
				toggleSelected();
				refresh();
				return;
			}
			if (matchesKey(data, Key.ctrl("a"))) {
				toggleAll();
				refresh();
				return;
			}
			if (matchesKey(data, Key.up)) {
				if (visible.length > 0) selected = (selected - 1 + visible.length) % visible.length;
				refresh();
				return;
			}
			if (matchesKey(data, Key.down)) {
				if (visible.length > 0) selected = (selected + 1) % visible.length;
				refresh();
				return;
			}
			if (matchesKey(data, Key.backspace)) {
				query = query.slice(0, -1);
				recompute();
				refresh();
				return;
			}
			for (const ch of data) {
				const code = ch.charCodeAt(0);
				if (code >= 0x20 && code !== 0x7f) query += ch;
			}
			recompute();
			refresh();
		}

		function render(width: number): string[] {
			if (cachedLines) return cachedLines;
			const rw = Math.max(1, width);
			const lines: string[] = [];
			lines.push(theme.fg("accent", "─".repeat(rw)));
			lines.push(
				...wrapTextWithAnsi(
					theme.fg(
						"accent",
						`Load ssh key(s): ${chosen.size} selected • ${all.length} found${loadedCount > 0 ? ` • ${loadedCount} loaded` : ""}`
					),
					rw
				)
			);
			lines.push("");
			lines.push(` ${theme.fg("muted", "filter:")} ${theme.fg("text", query)}${theme.fg("dim", "▏")}`);
			lines.push("");
			if (visible.length === 0) {
				lines.push(theme.fg("warning", "  No matching keys"));
			} else {
				const start = Math.max(0, Math.min(selected - Math.floor(maxVisible / 2), visible.length - maxVisible));
				const end = Math.min(start + maxVisible, visible.length);
				for (let i = start; i < end; i++) {
					const row = visible[i];
					const isSelectedRow = i === selected;
					const checked = chosen.has(row.item.path);
					const prefix = isSelectedRow ? theme.fg("accent", "→ ") : "  ";
					const box = theme.fg(checked ? "success" : "muted", checked ? "☑ " : "☐ ");
					const loadedBadge = row.item.loaded ? theme.fg("success", "[loaded] ") : "";
					const lock = row.item.protected ? theme.fg("dim", "[locked] ") : "";
					const comment = row.item.comment ? theme.fg("dim", `  ${row.item.comment}`) : "";
					const label = `${prefix}${box}${loadedBadge}${lock}${row.item.name}${comment}`;
					lines.push(truncateToWidth(label, rw));
				}
				if (start > 0 || end < visible.length) lines.push(theme.fg("dim", `  (${selected + 1}/${visible.length})`));
			}
			lines.push("");
			lines.push(
				...wrapTextWithAnsi(
					theme.fg(
						"dim",
						"Type to filter • space select • Ctrl+A select all • Enter load selected (or highlighted) • Esc cancel"
					),
					rw
				)
			);
			lines.push(theme.fg("accent", "─".repeat(rw)));
			cachedLines = lines;
			return lines;
		}

		return {
			render,
			invalidate: (): void => {
				cachedLines = undefined;
			},
			handleInput,
			dispose: dialog.dispose,
		};
	});
}

// ---------------------------------------------------------------------------
// Arg parsing helpers
// ---------------------------------------------------------------------------

function stripQuotes(s: string): string {
	if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
		return s.slice(1, -1);
	}
	return s;
}

function parseArgs(args: string): { path?: string; timeout?: number } {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	const path = tokens[0] ? stripQuotes(tokens[0]) : undefined;
	const timeout = tokens[1] !== undefined ? Number.parseInt(tokens[1], 10) : undefined;
	return { path, timeout: Number.isFinite(timeout as number) ? timeout : undefined };
}

function formatTimeout(secs: number): string {
	return secs > 0 ? `${secs}s` : "no expiry";
}

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------

/** One-key tool approval has a portable bounded picker; the manual fuzzy/multi picker is unchanged. */
async function pickRequestKey(
	ctx: ExtensionContext,
	directory: string,
	flow: PrivateUiFlow,
	signal: AbortSignal,
	deadline: number
): Promise<string | undefined> {
	const paths = discoverKeys(directory);
	let page = 0;
	while (paths.length > 0 && !signal.aborted) {
		flow.check();
		const offset = page * 6;
		const keys = paths.slice(offset, offset + 6);
		const options = keys.map((path, index) => ({ id: `key_${index}`, label: privatePromptText(basename(path)).slice(0, 110) }));
		if (page > 0) options.push({ id: "previous", label: "Previous keys" });
		if (offset + keys.length < paths.length) options.push({ id: "next", label: "More keys" });
		const answer = await flow.ask(
			{
				kind: "choice",
				title: "Choose an SSH key",
				message: privatePromptText(`Key folder: ${directory}; page ${page + 1}. Selection does not load a key.`),
				timeoutMs: Math.min(120_000, Math.max(1, deadline - Date.now())),
				options,
			},
			async (ownedSignal) => {
				if (ctx.mode !== "tui" || !ctx.hasUI) return { kind: "unavailable" };
				const label = await ctx.ui.select(
					"Choose an SSH key",
					options.map((option) => option.label),
					{ signal: AbortSignal.any([ownedSignal, signal]), timeout: Math.max(1, deadline - Date.now()) }
				);
				const option = options.find((item) => item.label === label);
				return option ? { kind: "choice", id: option.id } : { kind: "cancel" };
			}
		);
		if (signal.aborted || answer.kind !== "choice") return undefined;
		if (answer.id === "previous") {
			page--;
			continue;
		}
		if (answer.id === "next") {
			page++;
			continue;
		}
		return keys.find((_path, index) => answer.id === `key_${index}`);
	}
	return undefined;
}

interface AccessRequestParameters {
	reason: string;
	key_path?: string;
	approval_timeout_seconds?: number;
	access_ttl_seconds?: number;
}
async function approveRequestedKey(
	params: AccessRequestParameters,
	ctx: ExtensionContext,
	flow: PrivateUiFlow,
	ttl: number
): Promise<string> {
	const approved = await withApprovalDeadline(
		params.approval_timeout_seconds ?? APPROVAL_TIMEOUT_SECONDS,
		flow.signal,
		async (check, dialogSignal, deadline) => {
			const config = loadConfig(ctx.cwd);
			const path = params.key_path
				? expandPath(params.key_path, ctx.cwd)
				: await pickRequestKey(ctx, config.keyDir, flow, dialogSignal, deadline);
			check();
			if (!path || !isPrivateKeyFile(path)) throw new Error("No valid SSH key selected");
			const answer = await flow.ask(
				{
					kind: "choice",
					title: "Approve SSH access?",
					message: privatePromptText(`${params.reason} | Key: ${path} | Access TTL: ${ttl}s`),
					timeoutMs: Math.min(120_000, Math.max(1, deadline - Date.now())),
					options: [
						{ id: "allow", label: "Allow this key for the stated lifetime" },
						{ id: "deny", label: "Deny" },
					],
				},
				async (ownedSignal) => {
					if (ctx.mode !== "tui" || !ctx.hasUI) return { kind: "unavailable" };
					const allowed = await ctx.ui.confirm("Approve SSH access?", `${params.reason}\nKey: ${path}\nAccess TTL: ${ttl}s`, {
						signal: AbortSignal.any([ownedSignal, dialogSignal]),
						timeout: Math.max(1, deadline - Date.now()),
					});
					return { kind: "choice", id: allowed ? "allow" : "deny" };
				}
			);
			check();
			if (answer.kind !== "choice" || answer.id !== "allow") throw new Error("SSH access denied");
			const passphrase = await getPassphraseForKey(path, basename(path), ctx, dialogSignal, flow);
			check();
			return { path, passphrase, deadline };
		}
	);
	flow.check();
	await loadKey(approved.path, ttl, ctx, {
		passphrase: approved.passphrase,
		signal: flow.signal,
		deadline: approved.deadline,
	});
	return approved.path;
}

async function prepareManagedKey(
	reference: KeyReference,
	ttl: number,
	ctx: ExtensionContext,
	flow: PrivateUiFlow
): Promise<PreparedKeyLoad> {
	const material = keyMaterial(reference);
	let passphrase: string | undefined;
	try {
		// ssh-keygen cannot fingerprint private-key stdin. Bind the bounded
		// immutable capture to the unchanged file identity and its public fingerprint.
		if (
			keyStamp(reference.path) !== reference.stamp ||
			(await fingerprint(reference.path)) !== reference.fingerprint ||
			keyStamp(reference.path) !== reference.stamp
		)
			throw Error("Selected key material changed");
		flow.check();
		passphrase = await getPassphraseForKey(reference.path, basename(reference.path), ctx, flow.signal, flow);
		flow.check();
		return {
			apply: async () => {
				flow.check();
				await loadKey(reference.path, ttl, ctx, {
					passphrase,
					signal: flow.signal,
					deadline: Date.now() + 120_000,
					keyData: material.bytes,
					expectedFingerprint: reference.fingerprint,
				});
			},
			close: () => {
				passphrase = undefined;
				material.close();
			},
		};
	} catch (error) {
		passphrase = undefined;
		material.close();
		throw error;
	}
}

export default function piSshKey(pi: ExtensionAPI): void {
	let requesting = false;
	let humanLifetime = new AbortController();
	const stopHumanRequests = () => {
		humanLifetime.abort();
		humanLifetime = new AbortController();
	};
	pi.on("session_start", stopHumanRequests);
	pi.on("session_before_switch", stopHumanRequests);
	pi.on("session_before_fork", stopHumanRequests);
	pi.on("session_tree", stopHumanRequests);
	const management = sshManagement<ExtensionContext>(pi.events, () => humanLifetime.signal, {
		inspect: async (ctx) => {
			const socket = agent?.authSock ?? process.env.SSH_AUTH_SOCK;
			if (socket && !(await probeAgent(socket))) throw Error("SSH agent unavailable");
			const config = loadConfig(ctx.cwd);
			const loaded = await listLoadedFingerprints();
			const inventory = await keyInventory(
				discoverKeys(config.keyDir),
				async (path) => ({
					fingerprint: await fingerprint(path),
					locked: await isPassphraseProtected(path),
					comment: readComment(path),
				}),
				loaded,
				agent?.loadedKeys ?? new Map()
			);
			return {
				snapshot: {
					kind: "keys",
					keys: inventory.keys,
					default_ttl_seconds: effectiveDefaultTimeout(config),
					writable: !isOqtoProxySession(),
				},
				references: inventory.references,
				source: `${agentEpoch}:${socket ?? "none"}:${socket ? socketIdentity(socket) : "none"}`,
			};
		},
		machines: async () => sshMachineInventory(),
		validate: async (reference) =>
			keyStamp(reference.path) === reference.stamp && (await fingerprint(reference.path)) === reference.fingerprint,
		prepare: prepareManagedKey,
		unload: async (reference) => {
			await unloadKey(reference.path);
		},
		busy: () => requesting,
		begin: () => {
			requesting = true;
		},
		end: () => {
			requesting = false;
		},
	});
	pi.events?.on?.(PRIVATE_CONTROL_EVENT, (value) => {
		if (value && typeof value === "object") management(value as PrivateControlCall<ExtensionContext>);
	});
	async function requestNewKey(params: AccessRequestParameters, ctx: ExtensionContext, signal?: AbortSignal) {
		if (requesting) throw new Error("An SSH approval request is already active");
		if (isOqtoProxySession())
			throw new Error(
				"Proxy grant protocol lacks guaranteed TTL and cancellation; request SSH access from the host administrator"
			);
		requesting = true;
		herdrReport("blocked", "waiting for human SSH access approval");
		const ttl = params.access_ttl_seconds ?? ACCESS_TTL_SECONDS;
		const flow = new PrivateUiFlow(pi.events, signal, humanLifetime.signal);
		try {
			const keyPath = await approveRequestedKey(params, ctx, flow, ttl);
			return {
				content: [{ type: "text" as const, text: `SSH access approved; key lifetime ${ttl} seconds.` }],
				details: { ok: true, keyPath, ttlSeconds: ttl },
				structuredContent: { ok: true, keyPath, ttlSeconds: ttl },
			};
		} catch (error) {
			throw sshAccessError(error);
		} finally {
			flow.close();
			requesting = false;
			herdrRelease();
		}
	}
	// Trusted sibling commands may ask for the same protected picker. The caller
	// receives only success/failure, never a path, fingerprint or passphrase.
	pi.events?.on?.("pi-ssh-key:request-for-host/v1", (raw) => {
		const request = raw as { host?: string; ctx?: ExtensionContext; accept?: (result: Promise<boolean>) => void } | undefined;
		if (
			!request ||
			typeof request.host !== "string" ||
			!/^[a-zA-Z0-9_][a-zA-Z0-9_.@-]{0,120}$/.test(request.host) ||
			!request.ctx?.hasUI ||
			typeof request.accept !== "function"
		)
			return;
		request.accept(
			requestNewKey({ reason: `Authenticate SSH to ${request.host}` }, request.ctx).then(
				() => true,
				() => false
			)
		);
	});
	pi.registerTool({
		name: "request_ssh_access",
		label: "Request SSH Access",
		description:
			"Request human approval to load an SSH key. Never supplies passphrases. Approval expiry and key access TTL are separate. New key grants are unavailable in proxy sessions.",
		outputSchema: Type.Object({
			ok: Type.Literal(true),
			keyPath: Type.String(),
			ttlSeconds: Type.Number(),
		}),
		parameters: Type.Object({
			reason: Type.String({ minLength: 1, maxLength: 1000 }),
			key_path: Type.Optional(Type.String({ minLength: 1 })),
			approval_timeout_seconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 300 })),
			access_ttl_seconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 3600 })),
		}),
		async execute(_id, params, signal, _update, ctx) {
			const granted = findExistingGrant(
				agent?.loadedKeys.values() ?? [],
				await listLoadedFingerprints(),
				params.key_path ? expandPath(params.key_path, ctx.cwd) : undefined
			);
			if (granted) {
				// Already approved and still live: auto-approve without extending its lifetime.
				const remaining = granted.expiresAt === undefined ? 0 : Math.ceil((granted.expiresAt - Date.now()) / 1000);
				const lifetime = remaining > 0 ? `${remaining} seconds remaining` : "no expiry";
				return {
					content: [{ type: "text", text: `SSH key ${basename(granted.keyPath)} already granted (${lifetime}).` }],
					details: { ok: true, keyPath: granted.keyPath, ttlSeconds: remaining },
					structuredContent: { ok: true, keyPath: granted.keyPath, ttlSeconds: remaining },
				};
			}
			return requestNewKey(params, ctx, signal);
		},
	});

	pi.on("session_shutdown", async () => {
		stopHumanRequests();
		agentEpoch++;
		stopStatusTimer();
		if (statusContext) {
			try {
				statusContext.ui.setStatus(SSH_STATUS_KEY, undefined);
			} catch {
				/* ignore */
			}
		}
		statusPublished = undefined;
		statusContext = undefined;
		const a = agent;
		if (a?.owned) {
			await stopOwnedAgent();
			restoreEnv();
		}
		clearPassphrases();
		agent = undefined;
	});

	pi.registerCommand("ssh-key-load", {
		description:
			"Pick one or more SSH private keys (fuzzy search, multi-select) and load them into an ssh-agent for this process",
		handler: async (args: string, ctx: ExtensionContext) => {
			const epoch = agentEpoch;
			const cwd = process.cwd();
			bindStatusContext(ctx);
			const config = loadConfig(cwd);
			const { path: argPath, timeout } = parseArgs(args);
			const timeoutSecs = timeout ?? effectiveDefaultTimeout(config);

			let keyPaths: string[] | undefined;
			const oqto = isOqtoProxySession();
			if (argPath) {
				const resolved = expandPath(argPath, cwd);
				if (!oqto && !isPrivateKeyFile(resolved)) {
					ctx.ui.notify(`not a recognized private key: ${resolved}`, "error");
					return;
				}
				keyPaths = [resolved];
			} else {
				if (ctx.mode !== "tui") {
					ctx.ui.notify("The key picker requires Pi TUI; use /ssh-key-load <path> in this mode", "error");
					return;
				}
				const picked = await pickKeys(ctx, config.keyDir);
				if (!picked || picked.length === 0) return;
				keyPaths = picked.map((k) => k.path);
			}

			// Keys are loaded one at a time so passphrase prompts appear
			// sequentially, one per key, in picker order.
			const results: string[] = [];
			let loadedAny = false;
			for (const keyPath of keyPaths) {
				if (epoch !== agentEpoch) return;
				const keyName = basename(keyPath);
				// In an oqto proxy session the agent socket is not a real ssh-agent
				// (it blocks add-identity) and keys live on the host, so a load
				// becomes a grant request rather than an add.
				if (oqto) {
					await oqtoProxyLoad(keyPath, ctx);
					continue;
				}
				try {
					const loaded = await loadKey(keyPath, timeoutSecs, ctx);
					loadedAny = true;
					const fp = loaded.fingerprint ? ` ${loaded.fingerprint}` : "";
					const lock = loaded.protected ? " (passphrase-protected)" : "";
					results.push(`loaded ${loaded.name}${fp}${lock}`);
				} catch (error) {
					results.push(`failed ${keyName}: ${error instanceof Error ? error.message : "error"}`);
				}
			}
			if (epoch !== agentEpoch) return;
			if (loadedAny) sessionTimeoutOverride = timeoutSecs;
			if (results.length > 0)
				ctx.ui.notify(
					results.join("\n"),
					loadedAny ? (results.some((row) => row.startsWith("failed ")) ? "warning" : "info") : "error"
				);
		},
	});

	pi.registerCommand("ssh-key-unload", {
		description: "Remove a loaded SSH key (or all keys and the agent) from this process",
		handler: async (args: string, ctx: ExtensionContext) => {
			bindStatusContext(ctx);
			try {
				if (!agent) {
					ctx.ui.notify("no ssh key is loaded", "info");
					return;
				}
				const { path: argPath } = parseArgs(args);
				if (argPath) {
					const msg = await unloadKey(expandPath(argPath, process.cwd()));
					ctx.ui.notify(msg, "info");
				} else {
					const msg = await unloadAll();
					ctx.ui.notify(msg, "info");
				}
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : "failed to unload", "error");
			}
		},
	});

	pi.registerCommand("ssh-key-timeout", {
		description: "Set the lifetime (seconds) of the loaded SSH key(s); 0 means no expiry",
		handler: async (args: string, ctx: ExtensionContext) => {
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			if (tokens.length === 0) {
				const config = loadConfig(process.cwd());
				const source = sessionTimeoutOverride !== undefined ? "session" : "config";
				ctx.ui.notify(`current default timeout: ${formatTimeout(effectiveDefaultTimeout(config))} (${source})`, "info");
				return;
			}
			const secs = Number.parseInt(tokens[0], 10);
			if (!Number.isFinite(secs) || secs < 0) {
				ctx.ui.notify("timeout must be a non-negative number of seconds", "error");
				return;
			}
			try {
				const msg = await setTimeouts(secs);
				ctx.ui.notify(msg, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : "failed to set timeout", "error");
			}
		},
	});

	pi.registerCommand("ssh-key-status", {
		description: "Show the loaded SSH key(s) and agent state",
		handler: async (_args: string, ctx: ExtensionContext) => {
			bindStatusContext(ctx);
			const a = agent;
			if (!a) {
				ctx.ui.notify("ssh-key: no agent / no keys loaded", "info");
				return;
			}
			const lines = [`agent: ${a.authSock}${a.owned ? " (owned by pi)" : " (reused existing)"}`];
			if (a.loadedKeys.size === 0) {
				lines.push("no keys loaded");
			} else {
				for (const key of a.loadedKeys.values()) {
					const fp = key.fingerprint ? ` ${key.fingerprint}` : "";
					const lock = key.protected ? " 🔒" : "";
					lines.push(`  ${key.name}${fp}${lock}`);
				}
			}
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
