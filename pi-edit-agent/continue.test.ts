import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager, convertToLlm } from "@earendil-works/pi-coding-agent";
import extension, { CONTINUE_MESSAGE_TYPE, type EditAgentConfig, sendContinuation } from "./index.js";

const legacy = "I edited your previous message. Continue from there.";
const base: EditAgentConfig = { continuePrompt: "Continue.", defaultAction: "continue", hideContinuePrompt: true };
function recorder() {
	const calls: { kind: "message" | "user"; payload: unknown; options?: unknown }[] = [];
	return {
		calls,
		sctx: {
			sendMessage: async (message: unknown, options: unknown) => {
				calls.push({ kind: "message", payload: message, options });
			},
			sendUserMessage: async (content: unknown) => {
				calls.push({ kind: "user", payload: content });
			},
		} as never,
	};
}
for (const hidden of [true, false]) {
	test(`continuation is extension-owned and neutral, display=${!hidden}`, async () => {
		const r = recorder();
		await sendContinuation(r.sctx, { ...base, hideContinuePrompt: hidden });
		expect(r.calls).toEqual([
			{
				kind: "message",
				payload: { customType: CONTINUE_MESSAGE_TYPE, content: [{ type: "text", text: "Continue." }], display: !hidden },
				options: { triggerTurn: true },
			},
		]);
	});
	test(`old shipped prompt is neutralized without rewriting config, display=${!hidden}`, async () => {
		const r = recorder();
		const config = { ...base, continuePrompt: legacy, hideContinuePrompt: hidden };
		await sendContinuation(r.sctx, config);
		expect(JSON.stringify(r.calls)).not.toContain("edited");
		expect(config.continuePrompt).toBe(legacy);
	});
}
test("explicit custom continuation text is preserved as extension text", async () => {
	const r = recorder();
	await sendContinuation(r.sctx, { ...base, continuePrompt: "Continue with the next calculation." });
	expect(r.calls).toEqual([
		{
			kind: "message",
			payload: {
				customType: CONTINUE_MESSAGE_TYPE,
				content: [{ type: "text", text: "Continue with the next calculation." }],
				display: false,
			},
			options: { triggerTurn: true },
		},
	]);
});

for (const config of [{}, { hideContinuePrompt: false }, { continuePrompt: legacy }]) {
	test(`real edit command projects edited assistant plus neutral continuation: ${JSON.stringify(config)}`, async () => {
		const root = mkdtempSync(join(tmpdir(), "edit-agent-neutral-"));
		try {
			const cwd = join(root, "work");
			mkdirSync(cwd);
			writeFileSync(join(cwd, "edit-agent.json"), JSON.stringify(config));
			const manager = SessionManager.create(cwd, join(root, "sessions"));
			manager.appendMessage({ role: "user", content: "Work through this synthetic example.", timestamp: 1 });
			const answer: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: "Original synthetic answer." }],
				api: "openai-completions",
				provider: "fixture",
				model: "fixture",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 2,
			};
			manager.appendMessage(answer);
			const file = manager.getSessionFile();
			expect(file).toBeTruthy();
			let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
			let resumed: SessionManager | undefined;
			let turns = 0;
			extension({
				registerCommand: (_name: string, c: { handler: typeof handler }) => {
					handler = c.handler;
				},
			} as never);
			const ctx = {
				hasUI: true,
				cwd,
				waitForIdle: async () => undefined,
				sessionManager: manager,
				ui: { editor: async () => "Revised synthetic answer.", notify: () => undefined },
				switchSession: async (path: string, options: { withSession: (fresh: unknown) => Promise<void> }) => {
					resumed = SessionManager.open(path);
					const current = resumed;
					await options.withSession({
						ui: { select: async (_title: string, rows: string[]) => rows[0] },
						sendMessage: async (
							message: { customType: string; content: string; display: boolean },
							options: { triggerTurn: boolean }
						) => {
							current.appendCustomMessageEntry(message.customType, message.content, message.display);
							if (options.triggerTurn) turns++;
						},
						sendUserMessage: async () => {
							throw Error("Extension must not impersonate user input");
						},
					});
					return { cancelled: false };
				},
			};
			await handler?.("last", ctx);
			expect(turns).toBe(1);
			expect(resumed).toBeDefined();
			const entries = resumed?.getBranch() ?? [];
			expect(entries.at(-1)?.type).toBe("custom_message");
			const projected = convertToLlm(resumed?.buildSessionContext().messages ?? []);
			const text = projected.map((m) => JSON.stringify(m.content));
			expect(text.join("\n")).toContain("Revised synthetic answer.");
			expect(text.join("\n")).not.toContain("Original synthetic answer.");
			expect(text.at(-1)).toContain("Continue.");
			expect(text.join("\n")).not.toContain("edited");
			const raw = readFileSync(file as string, "utf8");
			expect(raw).toContain("Original synthetic answer.");
			expect(readFileSync(join(cwd, "edit-agent.json"), "utf8")).toBe(JSON.stringify(config));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
}
