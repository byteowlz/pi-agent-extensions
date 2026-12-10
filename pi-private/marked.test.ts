import { afterEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension from "./index.js";
import { resolveAgeIdentity, restoreSessionFile, sealSessionFile } from "./marked.js";
import { defaultProjectDir, projectSlug, readMarker } from "./marker.js";

const dirs: string[] = [];
const savedEnv = {
	PATH: process.env.PATH,
	XDG_STATE_HOME: process.env.XDG_STATE_HOME,
	XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
};
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	process.env.PATH = savedEnv.PATH;
	if (savedEnv.XDG_STATE_HOME === undefined) process.env.XDG_STATE_HOME = undefined;
	else process.env.XDG_STATE_HOME = savedEnv.XDG_STATE_HOME;
	if (savedEnv.XDG_CONFIG_HOME === undefined) process.env.XDG_CONFIG_HOME = undefined;
	else process.env.XDG_CONFIG_HOME = savedEnv.XDG_CONFIG_HOME;
});

const parent = "11111111-1111-4111-8111-111111111111";

/** Reversible fake age: `-r` prefixes payloads, `-d` strips the prefix. */
function fakeAge(): string {
	const bin = mkdtempSync(join(realpathSync(tmpdir()), "pi-private-marked-bin-"));
	dirs.push(bin);
	writeFileSync(
		join(bin, "age"),
		'#!/usr/bin/env bash\nif [[ "$1" == "--version" ]]; then echo age-fixture; exit 0; fi\nif [[ "$1" == "-r" ]]; then printf "SEALED:"; cat; exit 0; fi\nif [[ "$1" == "-d" ]]; then f="${!#}"; tail -c +8 "$f"; exit 0; fi\nexit 2\n',
		{ mode: 0o700 }
	);
	return bin;
}

function project() {
	const root = mkdtempSync(join(realpathSync(tmpdir()), "pi-private-marked-"));
	dirs.push(root);
	const cwd = join(root, "work");
	const store = join(root, "store");
	mkdirSync(cwd, { mode: 0o700 });
	mkdirSync(store, { mode: 0o700 });
	writeFileSync(join(cwd, ".private"), "");
	const sessionDir = join(root, "sessions");
	mkdirSync(sessionDir, { mode: 0o700 });
	const sessionFile = join(sessionDir, `2026-01-02T03-04-05-678Z_${parent}.jsonl`);
	writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: parent })}\n`);
	const identity = join(root, "identity.txt");
	writeFileSync(identity, "AGE-SECRET-KEY-FIXTURE\n", { mode: 0o600 });
	return { root, cwd, store, sessionDir, sessionFile, identity, recipient: "age1fixturekey" };
}

function markAs(p: ReturnType<typeof project>, body = ""): void {
	writeFileSync(join(p.cwd, ".private"), body);
}

describe("marker discovery", () => {
	test("an unmarked directory is left alone", () => {
		const p = project();
		rmSync(join(p.cwd, ".private"));
		expect(readMarker(p.cwd, { XDG_STATE_HOME: join(p.root, "state") })).toEqual({ marked: false, present: false });
	});

	test("an empty marker selects the default owner-only store", () => {
		const p = project();
		const env = { XDG_STATE_HOME: join(p.root, "state") };
		const state = readMarker(p.cwd, env);
		expect(state.marked).toBe(true);
		if (!state.marked) throw new Error("expected marked");
		expect(state.project.dir).toBe(defaultProjectDir(p.cwd, env));
		expect(state.project.dir.startsWith(join(p.root, "state"))).toBe(true);
		expect(state.project.dir).toContain(projectSlug(p.cwd));
		expect(state.project.remove).toBe(false);
	});

	test("a JSON marker can move the store and opt into removal", () => {
		const p = project();
		markAs(p, JSON.stringify({ dir: p.store, remove: true }));
		const state = readMarker(p.cwd);
		expect(state.marked).toBe(true);
		if (!state.marked) throw new Error("expected marked");
		expect(state.project.dir).toBe(p.store);
		expect(state.project.remove).toBe(true);
	});

	test("unsafe or malformed markers are refused, never silently honoured", () => {
		const p = project();
		const symlink = symlinkSync(join(p.cwd, ".private"), join(p.cwd, ".private-link"));
		expect(symlink).toBeUndefined();
		rmSync(join(p.cwd, ".private"));
		symlinkSync(join(p.cwd, ".private-link"), join(p.cwd, ".private"));
		expect(readMarker(p.cwd)).toMatchObject({ marked: false, present: true });
		rmSync(join(p.cwd, ".private"));
		writeFileSync(join(p.cwd, ".private"), "");
		chmodSync(join(p.cwd, ".private"), 0o666);
		expect(readMarker(p.cwd)).toMatchObject({ marked: false, present: true });
		chmodSync(join(p.cwd, ".private"), 0o600);
		for (const body of ['{"dir":"relative/store"}', '{"dir":"/"}', '{"extra":true}', "not json", '{"remove":"yes"}']) {
			markAs(p, body);
			const state = readMarker(p.cwd);
			expect(state.marked).toBe(false);
			expect(state.present).toBe(true);
			if (state.marked) throw new Error("unsafe marker accepted");
			expect(state.error.length).toBeGreaterThan(0);
		}
	});
});

describe("session sealing", () => {
	test("verified seal keeps the plaintext by default and is idempotent", () => {
		process.env.PATH = `${fakeAge()}:${savedEnv.PATH}`;
		const p = project();
		const marked = readMarker(p.cwd);
		if (!marked.marked) throw new Error("expected marked");
		const identity = { recipient: p.recipient, identityFile: p.identity };
		const first = sealSessionFile({ sourceFile: p.sessionFile, project: marked.project, identity });
		expect(first).toMatchObject({ ok: true, removed: false, already: false });
		if (!first.ok || "skipped" in first) throw new Error("expected seal");
		expect(statSync(first.archive).mode & 0o777).toBe(0o600);
		expect(existsSync(p.sessionFile)).toBe(true);
		const again = sealSessionFile({ sourceFile: p.sessionFile, project: marked.project, identity });
		expect(again).toMatchObject({ ok: true, already: true, removed: false });
	});

	test("an opted-in project removes the plaintext only after the archive verifies", () => {
		process.env.PATH = `${fakeAge()}:${savedEnv.PATH}`;
		const p = project();
		markAs(p, JSON.stringify({ dir: p.store, remove: true }));
		const marked = readMarker(p.cwd);
		if (!marked.marked) throw new Error("expected marked");
		const identity = { recipient: p.recipient, identityFile: p.identity };
		const outcome = sealSessionFile({ sourceFile: p.sessionFile, project: marked.project, identity });
		expect(outcome).toMatchObject({ ok: true, removed: true });
		expect(existsSync(p.sessionFile)).toBe(false);
	});

	test("a mismatched archive is reported and the plaintext is kept", () => {
		process.env.PATH = `${fakeAge()}:${savedEnv.PATH}`;
		const p = project();
		markAs(p, JSON.stringify({ dir: p.store, remove: true }));
		const marked = readMarker(p.cwd);
		if (!marked.marked) throw new Error("expected marked");
		const identity = { recipient: p.recipient, identityFile: p.identity };
		mkdirSync(p.store, { recursive: true, mode: 0o700 });
		writeFileSync(join(p.store, `${p.sessionFile.split("/").pop()}.age`), "SEALED:different bytes");
		expect(sealSessionFile({ sourceFile: p.sessionFile, project: marked.project, identity }).ok).toBe(false);
		expect(existsSync(p.sessionFile)).toBe(true);
	});

	test("missing age fails closed and writes nothing", () => {
		process.env.PATH = "/nonexistent";
		const p = project();
		const marked = readMarker(p.cwd);
		if (!marked.marked) throw new Error("expected marked");
		const outcome = sealSessionFile({
			sourceFile: p.sessionFile,
			project: marked.project,
			identity: { recipient: p.recipient, identityFile: p.identity },
		});
		expect(outcome.ok).toBe(false);
		expect(existsSync(join(p.store, `${p.sessionFile.split("/").pop()}.age`))).toBe(false);
		expect(existsSync(p.sessionFile)).toBe(true);
	});

	test("a session that was never persisted is skipped, not an error", () => {
		const p = project();
		const marked = readMarker(p.cwd);
		if (!marked.marked) throw new Error("expected marked");
		const identity = { recipient: p.recipient, identityFile: p.identity };
		expect(sealSessionFile({ sourceFile: null, project: marked.project, identity })).toMatchObject({ ok: true, skipped: true });
		expect(sealSessionFile({ sourceFile: join(p.root, "absent.jsonl"), project: marked.project, identity })).toMatchObject({
			ok: true,
			skipped: true,
		});
	});

	test("age identity configuration is validated before any sealing", () => {
		const p = project();
		expect(typeof resolveAgeIdentity(undefined)).toBe("string");
		expect(typeof resolveAgeIdentity({ recipient: "not-a-key", identityFile: p.identity })).toBe("string");
		chmodSync(p.identity, 0o644);
		expect(typeof resolveAgeIdentity({ recipient: p.recipient, identityFile: p.identity })).toBe("string");
		chmodSync(p.identity, 0o600);
		expect(resolveAgeIdentity({ recipient: p.recipient, identityFile: p.identity })).toEqual({
			recipient: p.recipient,
			identityFile: p.identity,
		});
	});

	test("restore refuses traversal, overwrites and unverifiable input", () => {
		process.env.PATH = `${fakeAge()}:${savedEnv.PATH}`;
		const p = project();
		const marked = readMarker(p.cwd);
		if (!marked.marked) throw new Error("expected marked");
		const identity = { recipient: p.recipient, identityFile: p.identity };
		const sealed = sealSessionFile({ sourceFile: p.sessionFile, project: { ...marked.project, remove: false }, identity });
		if (!sealed.ok || "skipped" in sealed) throw new Error("expected seal");
		const name = sealed.archive.split("/").pop() ?? "";
		expect(
			restoreSessionFile({ name: "../evil.jsonl.age", project: marked.project, identity, destinationDir: p.sessionDir }).ok
		).toBe(false);
		expect(restoreSessionFile({ name, project: marked.project, identity, destinationDir: p.sessionDir }).ok).toBe(false);
		const fresh = join(p.root, "restore");
		mkdirSync(fresh, { mode: 0o700 });
		const restored = restoreSessionFile({ name, project: marked.project, identity, destinationDir: fresh });
		expect(restored).toMatchObject({ ok: true });
		expect(readFileSync(p.sessionFile, "utf8")).toBe(readFileSync(join(fresh, name.replace(/\.age$/, "")), "utf8"));
	});
});

describe("extension wiring", () => {
	function fakePi() {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
		const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
		const notes: { message: string; level?: string }[] = [];
		const pi = {
			on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<void>) => handlers.set(name, handler),
			registerCommand: (name: string, definition: { handler: (args: string, ctx: unknown) => Promise<void> }) =>
				commands.set(name, definition.handler),
			registerTool: () => {},
			registerShortcut: () => {},
			sendMessage: () => {},
			events: { on: () => () => {} },
		};
		const ctx = {
			cwd: "",
			mode: "tui",
			hasUI: true,
			ui: { notify: (message: string, level?: string) => notes.push({ message, level }), setStatus: () => {} },
			sessionManager: { getSessionFile: () => null as string | null, getSessionId: () => parent, getEntries: () => [] },
			modelRegistry: { getAvailable: () => [] },
			signal: new AbortController().signal,
		};
		return { pi, handlers, commands, notes, ctx };
	}

	function configuredHome(p: ReturnType<typeof project>): void {
		const config = join(p.root, "config", "pi-private");
		mkdirSync(config, { recursive: true, mode: 0o700 });
		const path = join(config, "config.json");
		writeFileSync(path, JSON.stringify({ age: { recipient: p.recipient, identityFile: p.identity } }), { mode: 0o600 });
		process.env.XDG_CONFIG_HOME = join(p.root, "config");
	}

	test("starts quiet without a marker and seals a marked session only on quit", async () => {
		const bin = fakeAge();
		process.env.PATH = `${bin}:${savedEnv.PATH}`;
		const p = project();
		configuredHome(p);
		markAs(p, JSON.stringify({ dir: p.store, remove: true }));
		const { pi, handlers, notes, ctx } = fakePi();
		extension(pi as never);
		const withCwd = { ...ctx, cwd: p.cwd, sessionManager: { ...ctx.sessionManager, getSessionFile: () => p.sessionFile } };
		await handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, withCwd);
		expect(notes.some((note) => note.message.includes(p.store))).toBe(true);
		await handlers.get("session_shutdown")?.({ type: "shutdown", reason: "reload" }, withCwd);
		expect(existsSync(p.sessionFile)).toBe(true);
		await handlers.get("session_shutdown")?.({ type: "shutdown", reason: "quit" }, withCwd);
		expect(existsSync(p.sessionFile)).toBe(false);
	});

	test("an unmarked session never seals and says nothing", async () => {
		const p = project();
		rmSync(join(p.cwd, ".private"));
		configuredHome(p);
		const { pi, handlers, notes, ctx } = fakePi();
		extension(pi as never);
		const withCwd = { ...ctx, cwd: p.cwd, sessionManager: { ...ctx.sessionManager, getSessionFile: () => p.sessionFile } };
		await handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, withCwd);
		expect(notes).toEqual([]);
		await handlers.get("session_shutdown")?.({ type: "shutdown", reason: "quit" }, withCwd);
		expect(existsSync(p.sessionFile)).toBe(true);
	});

	test("status and seal report the store and the marker's policy", async () => {
		const bin = fakeAge();
		process.env.PATH = `${bin}:${savedEnv.PATH}`;
		const p = project();
		configuredHome(p);
		markAs(p, JSON.stringify({ dir: p.store }));
		const { pi, handlers, commands, notes, ctx } = fakePi();
		extension(pi as never);
		const withCwd = { ...ctx, cwd: p.cwd, sessionManager: { ...ctx.sessionManager, getSessionFile: () => p.sessionFile } };
		await handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, withCwd);
		await commands.get("private")?.("status", withCwd);
		expect(notes.at(-1)?.message).toContain(p.store);
		expect(notes.at(-1)?.message).toContain("keeps the plaintext");
		await commands.get("private")?.("seal", withCwd);
		expect(existsSync(p.sessionFile)).toBe(true);
		expect(existsSync(join(p.store, `${p.sessionFile.split("/").pop()}.age`))).toBe(true);
	});

	test("an unsafe marker is reported and never seals", async () => {
		const p = project();
		configuredHome(p);
		markAs(p, "{not json}");
		const { pi, handlers, notes, ctx } = fakePi();
		extension(pi as never);
		const withCwd = { ...ctx, cwd: p.cwd, sessionManager: { ...ctx.sessionManager, getSessionFile: () => p.sessionFile } };
		await handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, withCwd);
		expect(notes.at(-1)?.message).toContain("will not be sealed");
		await handlers.get("session_shutdown")?.({ type: "shutdown", reason: "quit" }, withCwd);
		expect(existsSync(p.sessionFile)).toBe(true);
	});
});
