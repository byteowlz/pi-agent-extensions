import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import extension from "./index.js";
import { privacyCommand } from "./privacy-command.js";
import { sessionPrivateSetting } from "./visibility.js";
const roots: string[] = [];
const saved = { state: process.env.XDG_STATE_HOME, config: process.env.XDG_CONFIG_HOME, id: process.env.PI_PRIVATE_SESSION_ID };
afterEach(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
	process.env.XDG_STATE_HOME = saved.state;
	process.env.XDG_CONFIG_HOME = saved.config;
	process.env.PI_PRIVATE_SESSION_ID = saved.id;
});
function setup() {
	const root = mkdtempSync(join(tmpdir(), "privacy-command-"));
	roots.push(root);
	const cwd = join(root, "repo");
	mkdirSync(join(cwd, ".git"), { recursive: true });
	process.env.XDG_STATE_HOME = join(root, "state");
	process.env.XDG_CONFIG_HOME = join(root, "config");
	return { root, cwd, sessionId: "current" };
}
test("extension exposes repo/session/status without age setup or encryption marker", async () => {
	const p = setup();
	const commands = new Map();
	const events = new Map();
	const notices: string[] = [];
	extension({
		on: (n: string, h: unknown) => events.set(n, h),
		registerCommand: (n: string, c: unknown) => commands.set(n, c),
	} as never);
	const ctx = {
		cwd: p.cwd,
		sessionManager: { getSessionId: () => p.sessionId, getSessionFile: () => null },
		ui: { notify: (m: string) => notices.push(m) },
	};
	await events.get("session_start")({}, ctx);
	expect(process.env.PI_PRIVATE_SESSION_ID).toBe("current");
	const run = commands.get("private").handler;
	await run("repo on", ctx);
	expect(existsSync(join(p.cwd, ".pi-private"))).toBe(true);
	await run("session on", ctx);
	expect(sessionPrivateSetting(p.sessionId)).toBe(true);
	await run("status", ctx);
	expect(notices.at(-1)).toContain("repo on; session on");
	await run("session off", ctx);
	expect(sessionPrivateSetting(p.sessionId)).toBe(false);
	expect(readFileSync(join(p.cwd, ".pi-private"), "utf8")).toBe("");
	await run("repo off", ctx);
	expect(existsSync(join(p.cwd, ".pi-private"))).toBe(false);
	expect(existsSync(join(p.cwd, ".private"))).toBe(false);
	expect(existsSync(join(p.root, "config"))).toBe(false);
	expect(notices.some((m) => m.includes("configure age"))).toBe(false);
});
test("CLI equivalent writes identical session state without launching Pi or requiring age", () => {
	const p = setup();
	const result = spawnSync(process.execPath, [resolve("pi-private/cli.ts"), "session", "on", "selected"], {
		cwd: p.cwd,
		env: {
			PATH: process.env.PATH,
			XDG_STATE_HOME: process.env.XDG_STATE_HOME,
			XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
			HOME: p.root,
		},
		encoding: "utf8",
		timeout: 5000,
	});
	expect(result.status).toBe(0);
	expect(result.stdout).toContain("search privacy on");
	expect(sessionPrivateSetting("selected")).toBe(true);
	expect(() => privacyCommand("repo maybe", p)).toThrow("Usage");
	expect(() => privacyCommand("session on", { cwd: p.cwd, sessionId: null })).toThrow("session ID");
});
