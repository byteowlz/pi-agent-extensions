import { expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { PRIVATE_UI_EVENT, type PrivateUiCall } from "../runtime-interactions/private-ui";
import extension from "./index";

/**
 * Owner 2026-12-06: a sudo, SSH, kyz or approval prompt must be findable wherever the
 * reader is. The real bridge reports open protected prompts on get_state, for any
 * extension using the protected flow, with kind, title and expiry only.
 */
type Frame = Record<string, unknown>;
type Handler = (event: Frame, ctx: unknown) => Promise<unknown>;
const CANARY = "pending_prompt_synthetic_canary_51d3";

function client(socketPath: string) {
	const socket = net.connect(socketPath);
	const frames: Frame[] = [];
	let buffer = "";
	socket.setEncoding("utf8");
	socket.on("data", (chunk: string) => {
		buffer += chunk;
		for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
			frames.push(JSON.parse(buffer.slice(0, at)) as Frame);
			buffer = buffer.slice(at + 1);
		}
	});
	const wait = async (predicate: (frame: Frame) => boolean): Promise<Frame> => {
		const deadline = Date.now() + 2000;
		for (;;) {
			const frame = frames.find(predicate);
			if (frame) return frame;
			if (Date.now() >= deadline) throw new Error("synthetic socket deadline");
			await Bun.sleep(1);
		}
	};
	let seq = 0;
	return {
		socket,
		frames,
		wait,
		async state() {
			const id = `s${++seq}`;
			socket.write(`${JSON.stringify({ id, type: "get_state" })}\n`);
			return (await wait((frame) => frame.type === "response" && frame.id === id)).data as Frame;
		},
	};
}

test("get_state names open protected prompts without message or value, and drops them when they close", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pending-prompts-"));
	const socketPath = path.join(root, "pending.sock");
	const previous = process.env.PI_TUI_RPC_SOCKET;
	process.env.PI_TUI_RPC_SOCKET = socketPath;
	const handlers = new Map<string, Handler>();
	const bus = new Map<string, Array<(value: unknown) => void>>();
	const events = {
		on: (name: string, handler: (value: unknown) => void) => {
			bus.set(name, [...(bus.get(name) ?? []), handler]);
			return () => {
				/* Discarded with the fixture. */
			};
		},
		emit: (name: string, value: unknown) => {
			for (const handler of bus.get(name) ?? []) handler(value);
		},
	};
	const ctx = {
		cwd: root,
		hasUI: true,
		isIdle: () => true,
		getContextUsage: () => undefined,
		model: undefined,
		ui: {
			setStatus() {
				/* Not part of this fixture. */
			},
		},
		sessionManager: {
			getSessionFile: () => path.join(root, "native.jsonl"),
			getSessionId: () => "synthetic-native",
			getLeafId: () => null,
			getBranch: () => [],
			getEntries: () => [],
		},
	};
	const pi = {
		events,
		on: (name: string, handler: Handler) => {
			handlers.set(name, handler);
			return () => {
				/* Discarded with the fixture. */
			};
		},
		getSessionName: () => "synthetic",
		getThinkingLevel: () => "off",
		sendUserMessage() {
			/* Nothing is sent here. */
		},
		registerCommand() {
			/* Commands are exercised elsewhere. */
		},
	};
	let reader: ReturnType<typeof client> | undefined;
	const abort = new AbortController();
	try {
		extension(pi as unknown as ExtensionAPI);
		await handlers.get("session_start")?.({}, ctx);
		reader = client(socketPath);
		await reader.wait((f) => f.type === "hello");
		expect((await reader.state()).pendingPrompts).toBeUndefined();

		// What pi-sudo, pi-ssh-key or pi-kyz do through presentPrivateUi; the terminal holds input.
		const call: PrivateUiCall = {
			prompt: {
				kind: "secret",
				title: "sudo password for build-box",
				message: `Run ${CANARY}`,
				timeoutMs: 60_000,
				maxBytes: 256,
			},
			signal: abort.signal,
			local: () => new Promise(() => undefined),
		};
		const before = Date.now();
		events.emit(PRIVATE_UI_EVENT, call);
		expect(call.response).toBeDefined();
		const waiting = (await reader.state()).pendingPrompts as Frame[];
		expect(waiting).toEqual([{ kind: "secret", title: "sudo password for build-box", expiresAt: expect.any(Number) }]);
		expect(waiting[0].expiresAt as number).toBeGreaterThanOrEqual(before + 60_000);
		expect(JSON.stringify(reader.frames)).not.toContain(CANARY);

		abort.abort();
		expect(await call.response).toEqual({ kind: "cancel" });
		expect((await reader.state()).pendingPrompts).toBeUndefined();
	} finally {
		abort.abort();
		reader?.socket.destroy();
		await handlers.get("session_shutdown")?.({}, ctx);
		if (previous === undefined) Reflect.deleteProperty(process.env, "PI_TUI_RPC_SOCKET");
		else process.env.PI_TUI_RPC_SOCKET = previous;
		fs.rmSync(root, { recursive: true, force: true });
	}
});
