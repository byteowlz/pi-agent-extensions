import { expect, test } from "bun:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { handoffModel, registerHandoffStart, seedHandoffModel } from "./handoff-model.js";
function fixture() {
	const manager = SessionManager.inMemory("/synthetic");
	const notes: string[] = [];
	const prompts: string[] = [];
	const models: string[] = [];
	let accepted = true;
	let fail = false;
	let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
	const events = new Map<string, (...args: unknown[]) => void>();
	const pi = {
		on: (name: string, fn: (...args: unknown[]) => void) => events.set(name, fn),
		registerCommand: (_name: string, c: { handler: typeof handler }) => {
			handler = c.handler;
		},
		appendEntry: (type: string, data: unknown) => manager.appendCustomEntry(type, data),
		setModel: async (model: { provider: string; id: string }) => {
			models.push(`${model.provider}/${model.id}`);
			if (fail) throw Error("Synthetic model rejection");
			return accepted;
		},
		sendUserMessage: (text: string) => prompts.push(text),
	};
	registerHandoffStart(pi as never);
	const ctx = {
		sessionManager: manager,
		modelRegistry: {
			find: (provider: string, id: string) => (provider === "fixture" && id === "two" ? { provider, id } : undefined),
		},
		ui: { notify: (text: string) => notes.push(text) },
	};
	events.get("session_start")?.({ reason: "new" }, ctx);
	return {
		invalidate: () => events.get("session_start")?.({ reason: "resume" }, ctx),
		manager,
		notes,
		prompts,
		models,
		ctx,
		run: async (id: string) => handler?.(id, ctx),
		deny: () => {
			accepted = false;
		},
		reject: () => {
			fail = true;
		},
	};
}
test("fresh instance selects only the pinned model before one kickoff, without delegation gates", async () => {
	const h = fixture();
	seedHandoffModel(h.manager, "request", "fixture/two", "Approved task.");
	await h.run("wrong");
	expect(h.models).toEqual([]);
	await h.run("request");
	expect(h.models).toEqual(["fixture/two"]);
	expect(h.prompts).toEqual(["Approved task."]);
	await h.run("request");
	expect(h.models).toHaveLength(1);
	expect(h.prompts).toHaveLength(1);
});
test("failed model selection never falls back or sends the task and cannot be replayed", async () => {
	for (const rejected of [false, true]) {
		const h = fixture();
		seedHandoffModel(h.manager, "request", "fixture/two", "Do not send.");
		if (rejected) h.reject();
		else h.deny();
		await h.run("request");
		expect(h.prompts).toEqual([]);
		expect(h.models).toEqual(["fixture/two"]);
		await h.run("request");
		expect(h.models).toHaveLength(1);
	}
});
test("wrong-session, already-used and populated plans are not fresh launch intent", async () => {
	const h = fixture();
	seedHandoffModel(h.manager, "request", "fixture/two", "Task");
	h.manager.appendMessage({ role: "user", content: "New input", timestamp: 1 });
	await h.run("request");
	expect(h.models).toEqual([]);
	expect(h.prompts).toEqual([]);
	const other = fixture();
	seedHandoffModel(other.manager, "request", "fixture/two", "Task");
	other.ctx.sessionManager.getSessionId = () => "other-session";
	await other.run("request");
	expect(other.models).toEqual([]);
});
test("persisted metadata is not replay permission after reload/resume", async () => {
	const h = fixture();
	seedHandoffModel(h.manager, "request", "fixture/two", "Task");
	h.invalidate();
	await h.run("request");
	expect(h.models).toEqual([]);
	expect(h.prompts).toEqual([]);
});

test("model lookup uses exact registry identity, not fuzzy patterns or fallback", () => {
	const h = fixture();
	expect(handoffModel("fixture/two", h.ctx as never)).toEqual({ provider: "fixture", id: "two" });
	for (const bad of ["two", "fixture/*", "missing/model", "/two", "fixture/"])
		expect(() => handoffModel(bad, h.ctx as never)).toThrow();
});
