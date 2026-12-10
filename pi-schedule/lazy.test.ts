import { expect, test } from "bun:test";
import type { AgentBeforeSettleEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerLazy } from "./lazy.js";

type Boundary = Pick<AgentBeforeSettleEvent, "entries" | "continue" | "outcome"> & {
	context: { contextMessages: unknown[]; pendingMessages: unknown[] };
};
function fixture({ idle = true, mode = "rpc", kickoffFails = false } = {}) {
	let now = new Date(2026, 0, 10, 14, 0).getTime();
	let session = "initial";
	const messages: unknown[] = [];
	const notices: string[] = [];
	const handlers = new Map<string, (...args: never[]) => unknown>();
	let command: (...args: never[]) => unknown = () => undefined;
	const ctx = {
		mode,
		isIdle: () => idle,
		hasPendingMessages: () => false,
		sessionManager: { getSessionId: () => session },
		ui: { notify: (text: string) => notices.push(text) },
	} as unknown as ExtensionContext;
	registerLazy(
		{
			on: (name: string, fn: (...args: never[]) => unknown) => handlers.set(name, fn),
			registerCommand: (_name: string, c: { handler: typeof command }) => {
				command = c.handler;
			},
			sendMessage: (message: unknown, options: unknown) => {
				if (kickoffFails) throw Error("synthetic delivery error");
				messages.push({ message, options });
			},
		} as unknown as ExtensionAPI,
		() => now
	);
	const emit = async (name: string, event: unknown = {}) => handlers.get(name)?.(event as never, ctx as never);
	return {
		messages,
		notices,
		emit,
		command: async (args: string) => command(args as never, ctx as never),
		advance: (ms: number) => {
			now += ms;
		},
		switchSession: () => {
			session = "other";
		},
		settle: async (overrides: Partial<Boundary> = {}) =>
			emit("agent_before_settle", {
				entries: [],
				continue: false,
				outcome: "completed",
				context: { contextMessages: [{ role: "assistant", stopReason: "stop" }], pendingMessages: [] },
				...overrides,
			}),
	};
}

test("/lazy starts immediately when idle and adds a fresh countdown after each completed run", async () => {
	const h = fixture();
	await h.command("for 2h -- Keep working.\nUse the tests.");
	expect(h.messages).toEqual([
		{
			message: {
				customType: "pi-schedule:lazy",
				content: "You have 2 hours left.\n\nKeep working.\nUse the tests.",
				display: true,
			},
			options: { triggerTurn: true },
		},
	]);
	h.advance(25 * 60_000);
	expect(await h.settle()).toEqual({
		entries: [
			{
				type: "custom_message",
				customType: "pi-schedule:lazy",
				content: "You have 1 hour 35 minutes left.\n\nKeep working.\nUse the tests.",
				display: true,
			},
		],
		continue: true,
	});
	h.advance(95 * 60_000);
	expect(await h.settle()).toBeUndefined();
	await h.command("status");
	expect(h.notices.at(-1)).toBe("Lazy is inactive.");
});

test("local deadlines use today's clock; a busy run is not interrupted", async () => {
	const h = fixture({ idle: false });
	await h.command("until 14:01 -- /literal -- flag");
	expect(h.messages).toEqual([]);
	h.advance(30_000);
	expect(await h.settle()).toMatchObject({
		entries: [{ content: "You have less than a minute left.\n\n/literal -- flag" }],
		continue: true,
	});
	h.advance(30_000);
	expect(await h.settle()).toBeUndefined();
	expect(h.notices.at(-1)).toContain("deadline reached");
});

test("invalid plans and single-shot mode do not arm or emit", async () => {
	const h = fixture();
	for (const args of [
		"for 0s -- x",
		"for 25h -- x",
		"until 13:59 -- x",
		"until 18:99 -- x",
		"for 2h --",
		`for 2h -- ${"é".repeat(4097)}`,
		"for 2h -- x\0y",
	]) {
		await h.command(args);
		expect(h.messages).toHaveLength(0);
		expect(await h.settle()).toBeUndefined();
	}
	const print = fixture({ mode: "print" });
	await print.command("for 1h -- x");
	expect(print.messages).toHaveLength(0);
	expect(print.notices.at(-1)).toContain("TUI or RPC");
});

test("stop, real input and lifecycle changes prevent subsequent delivery", async () => {
	for (const cancel of [
		(h: ReturnType<typeof fixture>) => h.command("stop"),
		(h: ReturnType<typeof fixture>) => h.emit("input", { source: "rpc" }),
		(h: ReturnType<typeof fixture>) => h.emit("session_shutdown"),
		(h: ReturnType<typeof fixture>) => h.emit("session_start"),
		(h: ReturnType<typeof fixture>) => h.emit("session_tree"),
		(h: ReturnType<typeof fixture>) => h.switchSession(),
	]) {
		const h = fixture({ idle: false });
		await h.command("for 1h -- x");
		await cancel(h);
		expect(await h.settle()).toBeUndefined();
		expect(h.messages).toHaveLength(0);
	}
});

test("aborts, provider errors, and tool-terminated runs do not become automatic retries", async () => {
	for (const result of [
		{ outcome: "aborted", continue: true },
		{ outcome: "error" },
		{ context: { contextMessages: [{ role: "assistant", stopReason: "toolUse" }, { role: "toolResult" }], pendingMessages: [] } },
	] satisfies Partial<Boundary>[]) {
		const h = fixture();
		await h.command("for 1h -- x");
		expect(await h.settle(result)).toBeUndefined();
		expect(await h.settle()).toBeUndefined();
	}
});

test("queued work and earlier continuations take precedence; preserve earlier entries when posting", async () => {
	const h = fixture({ idle: false });
	await h.command("for 1.5h -- x");
	expect(await h.settle({ continue: true })).toBeUndefined();
	expect(await h.settle({ context: { contextMessages: [], pendingMessages: [{ role: "user" }] } })).toBeUndefined();
	const prior = { type: "custom", customType: "fixture" } as const;
	expect(await h.settle({ entries: [prior] })).toMatchObject({ entries: [prior, { customType: "pi-schedule:lazy" }] });
});

test("a failed kickoff disarms, and successful loops cap at 100 prompts", async () => {
	const failed = fixture({ kickoffFails: true });
	await failed.command("for 1h -- x");
	expect(await failed.settle()).toBeUndefined();
	const h = fixture();
	await h.command("for 1h -- x");
	let continued = 0;
	for (let i = 0; i < 101; i++) if (await h.settle()) continued++;
	expect(continued).toBe(99);
	expect(h.messages).toHaveLength(1);
});

test("an invalid replacement leaves the current plan intact; valid replacement resets prompt and deadline", async () => {
	const h = fixture({ idle: false });
	await h.command("for 1h -- original");
	await h.command("for 99h -- nope");
	expect(await h.settle()).toMatchObject({ entries: [{ content: "You have 1 hour left.\n\noriginal" }] });
	await h.command("for 30m -- replacement");
	expect(await h.settle()).toMatchObject({ entries: [{ content: "You have 30 minutes left.\n\nreplacement" }] });
});
