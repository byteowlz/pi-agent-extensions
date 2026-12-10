import { expect, test } from "bun:test";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG, type RecoveryConfig, registerRecovery } from "./index.js";
import type { RecoveryWakeRequest } from "./wake.js";

function harness(options: { restored?: number; refuseWake?: boolean } = {}) {
	const handlers = new Map<string, ((event: unknown, ctx: ExtensionContext) => unknown)[]>();
	const entries: { type: "custom"; customType: string; data: unknown }[] = [];
	const commands = new Map<string, (args: string, ctx: ExtensionContext) => unknown>();
	let wakePending = true;
	const id = "00000000-0000-4000-8000-000000000001";
	if (options.restored)
		entries.push({ type: "custom", customType: "pi-error-recovery-state", data: { v: 1, session: id, used: options.restored } });
	let level: ThinkingLevel = "minimal";
	let leaf = "original";
	let session = id;
	let clock = Date.parse("2026-11-10T10:00:00Z");
	let idle = true;
	let config: RecoveryConfig = structuredClone(DEFAULT_CONFIG);
	const sent: string[] = [];
	const notices: string[] = [];
	const requests: Omit<RecoveryWakeRequest, "token" | "handle">[] = [];
	let cancelled = 0;
	let adviceCalls = 0;
	const ctx = {
		cwd: "/synthetic-fixture",
		hasUI: true,
		mode: "tui",
		model: { provider: "fixture", id: "model" },
		isIdle: () => idle,
		sessionManager: { getSessionId: () => session, getLeafId: () => leaf, getBranch: () => entries },
		ui: { notify: (text: string) => notices.push(text) },
	} as unknown as ExtensionContext;
	const emit = async (name: string, event: unknown = {}) => {
		let result: unknown;
		for (const handler of handlers.get(name) ?? []) {
			const value = await handler(event, ctx);
			if (value !== undefined) result = value;
		}
		return result;
	};
	const pi = {
		on: (name: string, handler: (e: unknown, c: ExtensionContext) => unknown) => {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionContext) => unknown }) =>
			commands.set(name, command.handler),
		getThinkingLevel: () => level,
		setThinkingLevel: (next: ThinkingLevel) => {
			level = next;
			leaf += "t";
			void emit("thinking_level_select", { level: next });
		},
		appendEntry: (customType: string, data: unknown) => {
			entries.push({ type: "custom", customType, data });
			leaf += "j";
		},
		sendMessage: (message: { content: string; customType: string }) => {
			expect(message.customType).toBe("pi-error-recovery-retry");
			sent.push(message.content);
			void emit("agent_start");
		},
	} as unknown as ExtensionAPI;
	registerRecovery(pi, {
		config: () => config,
		now: () => clock,
		wake: async (_pi, request) => {
			wakePending = true;
			requests.push(request);
			return options.refuseWake
				? null
				: {
						isPending: () => wakePending,
						cancel: () => {
							cancelled++;
							wakePending = false;
						},
					};
		},
		advisor: async () => {
			adviceCalls++;
			return "usage_limit";
		},
	});
	return {
		emit,
		ctx,
		sent,
		notices,
		requests,
		entries,
		level: () => level,
		cancelled: () => cancelled,
		cancelExternally: () => {
			wakePending = false;
		},
		status: () => commands.get("error-recovery")?.("status", ctx),
		adviceCalls: () => adviceCalls,
		setLevel: (value: ThinkingLevel) => {
			level = value;
		},
		setLeaf: () => {
			leaf += "u";
		},
		setSession: () => {
			session = "new-session";
		},
		advance: () => {
			clock += 120_000;
		},
		setConfig: (value: Partial<RecoveryConfig>) => {
			config = { ...config, ...value };
		},
		setIdle: (value: boolean) => {
			idle = value;
		},
		error: async (error: string) => {
			leaf += "e";
			await emit("agent_end", {
				messages: [{ role: "assistant", stopReason: "error", errorMessage: error, provider: "fixture", model: "model" }],
			});
		},
		fire: (index = requests.length - 1) => requests[index].resume(),
	};
}
const thinking = "Unsupported value: 'minimal' is not supported. Supported values are: 'low', 'medium'.";

test("reasoning fix waits for native settlement and does not preemptively override later user choices", async () => {
	const h = harness();
	await h.emit("session_start");
	await h.error(thinking);
	expect(h.sent).toHaveLength(0);
	await h.emit("agent_settled");
	expect(h.level()).toBe("low");
	expect(h.sent).toEqual(["continue"]);
	h.setLevel("high");
	await h.emit("thinking_level_select");
	await h.emit("before_provider_request", {});
	expect(h.level()).toBe("high");
});
test("slow retries do not reset budget; reload restores spent attempts", async () => {
	const h = harness();
	await h.emit("session_start");
	for (let i = 0; i < 4; i++) {
		await h.error("Connection error.");
		await h.emit("agent_settled");
		if (i < 3) {
			h.advance();
			h.fire();
		}
	}
	expect(h.sent).toHaveLength(3);
	expect(h.requests).toHaveLength(3);
	expect((h.entries.at(-1)?.data as { used: number }).used).toBe(3);
	expect(h.notices.at(-1)).toContain("exhausted");
	const restored = harness({ restored: 3 });
	await restored.emit("session_start");
	await restored.error("Connection error.");
	await restored.emit("agent_settled");
	expect(restored.requests).toHaveLength(0);
});
test("user input, even identical retry text, cancels sleep and restores a fresh explicit budget", async () => {
	const h = harness();
	await h.emit("session_start");
	await h.error("Usage limit reached. Try again in 3600 seconds.");
	await h.emit("agent_settled");
	await h.emit("input", { source: "interactive", text: "continue" });
	h.fire();
	expect(h.sent).toHaveLength(0);
	expect(h.cancelled()).toBe(1);
	await h.error(thinking);
	await h.emit("agent_settled");
	expect(h.sent).toHaveLength(1);
});
test.each(["session", "model", "model-configuration", "thinking", "leaf", "configuration", "busy", "shutdown", "tree"])(
	"stale %s prevents delayed retry",
	async (kind) => {
		const h = harness();
		await h.emit("session_start");
		await h.error("Usage limit reached. Try again in 3600 seconds.");
		await h.emit("agent_settled");
		if (kind === "session") h.setSession();
		if (kind === "model") {
			(h.ctx.model as { id: string }).id = "other";
			await h.emit("model_select");
		}
		if (kind === "model-configuration") (h.ctx.model as { baseUrl: string }).baseUrl = "https://changed.invalid";
		if (kind === "thinking") {
			h.setLevel("high");
			await h.emit("thinking_level_select");
		}
		if (kind === "leaf") h.setLeaf();
		if (kind === "configuration") h.setConfig({ enabled: false });
		if (kind === "busy") h.setIdle(false);
		if (kind === "shutdown") await h.emit("session_shutdown");
		if (kind === "tree") await h.emit("session_tree");
		h.fire();
		expect(h.sent).toHaveLength(0);
	}
);
test("missing scheduler/denied sleep does not fall back to immediate retry", async () => {
	const h = harness({ refuseWake: true });
	await h.emit("session_start");
	await h.error("Connection error.");
	await h.emit("agent_settled");
	expect(h.sent).toHaveLength(0);
	expect(h.notices.at(-1)).toContain("no immediate retry");
});
test("classifier cannot authorize quota sleeps without reset evidence, auth repair or unknown actions", async () => {
	const h = harness();
	await h.emit("session_start");
	for (const error of ["Usage limit reached", "401 Unauthorized", "Unrecognized failure"]) {
		await h.error(error);
		await h.emit("agent_settled");
	}
	expect(h.adviceCalls()).toBe(3);
	expect(h.sent).toHaveLength(0);
	expect(h.requests).toHaveLength(0);
});
test("status queries live ownership after /sleep cancels a recovery wait", async () => {
	const h = harness();
	await h.emit("session_start");
	await h.error("Connection error.");
	await h.emit("agent_settled");
	h.cancelExternally();
	await h.status();
	expect(h.notices.at(-1)).toContain("waiting=false");
	expect(h.sent).toHaveLength(0);
});

test("delayed callback is one-shot even if a sender replays it", async () => {
	const h = harness();
	await h.emit("session_start");
	await h.error("Connection error.");
	await h.emit("agent_settled");
	h.fire();
	h.fire();
	expect(h.sent).toHaveLength(1);
});

test("configuration changes disable pending image/context mutation", async () => {
	const h = harness();
	await h.emit("session_start");
	await h.error("image input is not supported");
	await h.emit("agent_settled");
	h.setConfig({ enabled: false });
	expect(await h.emit("context", { messages: [] })).toBeUndefined();
});

test("image and triggering error are filtered together once; repeated image failure stops", async () => {
	const h = harness();
	await h.emit("session_start");
	const error = "image input is not supported";
	await h.error(error);
	await h.emit("agent_settled");
	const messages = [
		{ role: "assistant", stopReason: "error", errorMessage: error },
		{
			role: "user",
			content: [
				{ type: "text", text: "retain text" },
				{ type: "image", data: "fixture", mimeType: "image/png" },
			],
		},
		{ role: "assistant", stopReason: "error", errorMessage: error },
		{ role: "assistant", stopReason: "error", errorMessage: "unrelated old error" },
	] as unknown as AgentMessage[];
	const filtered = (await h.emit("context", { messages })) as { messages: AgentMessage[] };
	expect(filtered.messages).toHaveLength(3);
	expect(JSON.stringify(filtered)).toContain("retain text");
	expect(JSON.stringify(filtered)).not.toContain('"type":"image"');
	expect(JSON.stringify(filtered)).toContain("unrelated old error");
	await h.error(error);
	await h.emit("agent_settled");
	expect(h.sent).toHaveLength(1);
});
