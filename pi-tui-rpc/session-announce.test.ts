import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { type Server, type Socket, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type SessionAnnounceAckV1,
	type SessionAnnounceV1,
	announceSessionStart,
	announceSocketPath,
	buildSessionAnnounce,
	cancelSessionAnnounceWatch,
	reasonFromSessionStart,
	sendSessionAnnounce,
} from "./session-announce.js";

const dir = mkdtempSync(join(tmpdir(), "announce-test-"));
const sessionFile = join(dir, "session.jsonl");
writeFileSync(sessionFile, '{"type":"session"}\n', { mode: 0o600 });

function socketPath(name: string): string {
	return join(dir, name);
}

async function withServer<T>(
	name: string,
	onLine: (value: SessionAnnounceV1, socket: Socket) => void,
	body: (path: string) => Promise<T>
): Promise<T> {
	const path = socketPath(name);
	const server: Server = createServer((socket) => {
		let buffer = "";
		socket.on("data", (chunk) => {
			buffer += chunk.toString();
			const newline = buffer.indexOf("\n");
			if (newline === -1) return;
			const line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			onLine(JSON.parse(line) as SessionAnnounceV1, socket);
		});
	});
	await new Promise<void>((resolve) => server.listen(path, resolve));
	try {
		return await body(path);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

function ack(socket: Socket, value: SessionAnnounceAckV1) {
	socket.write(`${JSON.stringify(value)}\n`);
}

function payload(over: Partial<SessionAnnounceV1> = {}): SessionAnnounceV1 {
	return {
		v: 1,
		kind: "session_announce",
		reason: "start",
		session_file: realpathSync.native(sessionFile),
		session_id: "native-1",
		cwd: realpathSync.native(dir),
		pid: 4242,
		live_socket: join(dir, "live.sock"),
		previous_session_file: null,
		...over,
	};
}

function ctx(session: string | null = sessionFile): ExtensionContext {
	return {
		cwd: dir,
		sessionManager: {
			getSessionFile: () => session,
			getSessionId: () => "native-1",
			getCwd: () => dir,
		},
	} as unknown as ExtensionContext;
}

test("v1 payload is one JSONL line with the pinned keys and returns the ack", async () => {
	const received: SessionAnnounceV1[] = [];
	const result = await withServer(
		"ok.sock",
		(message, socket) => {
			received.push(message);
			ack(socket, { v: 1, ok: true, result: "listed", detail: "queued" });
		},
		(path) => sendSessionAnnounce(payload(), { socketPath: path })
	);
	expect(result).toEqual({ v: 1, ok: true, result: "listed", detail: "queued" });
	expect(received).toHaveLength(1);
	expect(Object.keys(received[0]).sort()).toEqual(
		["cwd", "kind", "live_socket", "pid", "previous_session_file", "reason", "session_file", "session_id", "v"].sort()
	);
	expect(received[0]).toEqual(payload());
});

test("a missing Runner is silent and bounded, and the call never blocks the caller", async () => {
	const missing = socketPath("missing.sock");
	const started = performance.now();
	const pending = sendSessionAnnounce(payload(), { socketPath: missing, retryDelaysMs: [0, 20, 20] });
	const elapsedMs = performance.now() - started;
	expect(elapsedMs).toBeLessThan(30); // async; no synchronous wait on Pi
	expect(await pending).toBeUndefined();
});

test("session_start reasons map to start/new/switch/fork/resume and reload is skipped", () => {
	expect(reasonFromSessionStart("startup")).toBe("start");
	expect(reasonFromSessionStart("new", "/old.jsonl")).toBe("new");
	expect(reasonFromSessionStart("fork", "/old.jsonl")).toBe("fork");
	expect(reasonFromSessionStart("resume")).toBe("resume");
	expect(reasonFromSessionStart("resume", "/old.jsonl")).toBe("switch");
	expect(reasonFromSessionStart("reload")).toBeUndefined();
});

test("announces are emitted on start and on switch with canonical paths", async () => {
	const received: SessionAnnounceV1[] = [];
	await withServer(
		"emit.sock",
		(message, socket) => {
			received.push(message);
			ack(socket, { v: 1, ok: true, result: "listed" });
		},
		async (path) => {
			announceSessionStart({ reason: "startup" }, ctx(), join(dir, "live.sock"), { socketPath: path });
			announceSessionStart({ reason: "resume", previousSessionFile: "/old.jsonl" }, ctx(), join(dir, "live.sock"), {
				socketPath: path,
			});
			// Wait for the detached sends.
			for (let i = 0; i < 50 && received.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 20));
		}
	);
	expect(received.map((message) => message.reason)).toEqual(["start", "switch"]);
	expect(received[0].session_file).toBe(realpathSync.native(sessionFile));
	expect(received[0].cwd).toBe(realpathSync.native(dir));
});

test("a fresh session with no JSONL announces when the first prompt creates it", async () => {
	let file: string | null = null;
	const fake = {
		cwd: dir,
		sessionManager: {
			getSessionFile: () => file,
			getSessionId: () => "native-1",
			getCwd: () => dir,
		},
	} as unknown as ExtensionContext;
	const received: SessionAnnounceV1[] = [];
	await withServer(
		"lazy.sock",
		(message, socket) => {
			received.push(message);
			ack(socket, { v: 1, ok: true, result: "listed" });
		},
		async (path) => {
			announceSessionStart({ reason: "startup" }, fake, join(dir, "live.sock"), {
				socketPath: path,
				timeoutMs: 2000,
				intervalMs: 50,
			});
			// No announce while the file is missing.
			await new Promise((resolve) => setTimeout(resolve, 150));
			expect(received).toHaveLength(0);
			// Pi creates the file on the first prompt.
			file = sessionFile;
			for (let i = 0; i < 50 && received.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
			// Wait past a couple of intervals to prove the watcher stops after one announce.
			await new Promise((resolve) => setTimeout(resolve, 200));
		}
	);
	expect(received).toHaveLength(1);
	expect(received[0]).toMatchObject({ reason: "start", session_file: realpathSync.native(sessionFile) });
});

test("the lazy watcher announces even if Pi assigns the real id after creation", async () => {
	let file: string | null = null;
	let id = "pending-tmp";
	const fake = {
		cwd: dir,
		sessionManager: {
			getSessionFile: () => file,
			getSessionId: () => id,
			getCwd: () => dir,
		},
	} as unknown as ExtensionContext;
	const received: SessionAnnounceV1[] = [];
	await withServer(
		"lazy-id.sock",
		(message, socket) => {
			received.push(message);
			ack(socket, { v: 1, ok: true, result: "listed" });
		},
		async (path) => {
			announceSessionStart({ reason: "startup" }, fake, join(dir, "live.sock"), {
				socketPath: path,
				timeoutMs: 2000,
				intervalMs: 50,
			});
			file = sessionFile;
			id = "01a1aa63-aff4-7086-b283-e23ec8f2a99e";
			for (let i = 0; i < 50 && received.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
		}
	);
	expect(received).toHaveLength(1);
	expect(received[0].session_id).toBe("01a1aa63-aff4-7086-b283-e23ec8f2a99e");
});

test("the lazy watcher stops when canceled or timed out", async () => {
	let file: string | null = null;
	const id = "native-1";
	const fake = {
		cwd: dir,
		sessionManager: {
			getSessionFile: () => file,
			getSessionId: () => id,
			getCwd: () => dir,
		},
	} as unknown as ExtensionContext;
	let calls = 0;
	await withServer(
		"lazy-skip.sock",
		(_message, socket) => {
			calls += 1;
			ack(socket, { v: 1, ok: true, result: "listed" });
		},
		async (path) => {
			announceSessionStart({ reason: "startup" }, fake, join(dir, "live.sock"), {
				socketPath: path,
				timeoutMs: 500,
				intervalMs: 50,
			});
			cancelSessionAnnounceWatch();
			file = sessionFile;
			await new Promise((resolve) => setTimeout(resolve, 300));
		}
	);
	expect(calls).toBe(0);
});

test("reload and missing session files emit nothing", async () => {
	let calls = 0;
	await withServer(
		"skip.sock",
		(_message, socket) => {
			calls += 1;
			ack(socket, { v: 1, ok: true, result: "listed" });
		},
		async (path) => {
			announceSessionStart({ reason: "reload" }, ctx(), join(dir, "live.sock"), { socketPath: path });
			announceSessionStart({ reason: "startup" }, ctx(null), join(dir, "live.sock"), { socketPath: path });
			await new Promise((resolve) => setTimeout(resolve, 300));
		}
	);
	expect(calls).toBe(0);
});

test("fork carries an optional canonical previous_session_file, others are null", () => {
	const previous = join(dir, "previous.jsonl");
	writeFileSync(previous, "{}\n", { mode: 0o600 });
	const fork = buildSessionAnnounce("fork", sessionFile, "id", dir, join(dir, "live.sock"), 1, previous);
	expect(fork?.previous_session_file).toBe(realpathSync.native(previous));
	const start = buildSessionAnnounce("start", sessionFile, "id", dir, join(dir, "live.sock"), 1, previous);
	expect(start?.previous_session_file).toBeNull();
	const missing = buildSessionAnnounce("fork", sessionFile, "id", dir, join(dir, "live.sock"), 1, join(dir, "absent.jsonl"));
	expect(missing?.previous_session_file).toBeNull();
});

test("the Runner pointer file is used once when the primary socket is missing", async () => {
	const received: SessionAnnounceV1[] = [];
	const pointerDir = mkdtempSync(join(tmpdir(), "announce-pointer-"));
	const pointerSocket = join(pointerDir, "runner.sock");
	const server = createServer((socket) => {
		let buffer = "";
		socket.on("data", (chunk) => {
			buffer += chunk.toString();
			if (!buffer.includes("\n")) return;
			received.push(JSON.parse(buffer.slice(0, buffer.indexOf("\n"))) as SessionAnnounceV1);
			ack(socket, { v: 1, ok: true, result: "listed" });
		});
	});
	await new Promise<void>((resolve) => server.listen(pointerSocket, resolve));
	try {
		writeFileSync(join(pointerDir, "oqto-session-announce.path"), `${pointerSocket}\n`, { mode: 0o600 });
		const result = await sendSessionAnnounce(payload(), {
			socketPath: join(dir, "missing.sock"),
			socketDirectory: pointerDir,
			retryDelaysMs: [0],
		});
		expect(result).toMatchObject({ v: 1, ok: true, result: "listed" });
		expect(received).toHaveLength(1);

		// An unsafe pointer (not 0600) is ignored.
		chmodSync(join(pointerDir, "oqto-session-announce.path"), 0o644);
		const ignored = await sendSessionAnnounce(payload(), {
			socketPath: join(dir, "missing.sock"),
			socketDirectory: pointerDir,
			retryDelaysMs: [0],
		});
		expect(ignored).toBeUndefined();
		expect(received).toHaveLength(1);
	} finally {
		server.close();
		rmSync(pointerDir, { recursive: true, force: true });
	}
});

test("the socket path honours OQTO_SESSION_ANNOUNCE_SOCKET and falls back to the private socket dir", () => {
	const override = "/tmp/announce-override.sock";
	expect(announceSocketPath({ OQTO_SESSION_ANNOUNCE_SOCKET: override }, "darwin")).toBe(override);
	expect(announceSocketPath({ OQTO_SESSION_ANNOUNCE_SOCKET: "relative.sock" }, "darwin")).toEndWith("pi-session-announce.sock");
	expect(announceSocketPath({}, "darwin")).toEndWith("pi-session-announce.sock");
});

test("non-canonical input is rejected instead of announced", () => {
	expect(buildSessionAnnounce("start", "relative.jsonl", "id", dir, join(dir, "live.sock"))).toBeUndefined();
	const relativeLive = buildSessionAnnounce("start", sessionFile, "id", dir, "relative.sock");
	expect(relativeLive).toBeDefined();
	expect(relativeLive?.live_socket).toBeUndefined();
	expect(buildSessionAnnounce("start", join(dir, "absent.jsonl"), "id", dir, join(dir, "live.sock"))).toBeUndefined();
});

test("symlinked paths are announced as their canonical targets", () => {
	const link = join(dir, "link.jsonl");
	symlinkSync(sessionFile, link);
	const built = buildSessionAnnounce("start", link, "id", dir, join(dir, "live.sock"));
	expect(built?.session_file).toBe(realpathSync.native(sessionFile));
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("index wires the announce onto session_start after the hub starts", () => {
	const source = readFileSync(join(import.meta.dir, "index.ts"), "utf8");
	expect(source).toMatch(/await startHub\(\);\n(?:\s*\/\/[^\n]*\n)+\s*announceSessionStart\(event, ctx, socketPath\);/);
});
