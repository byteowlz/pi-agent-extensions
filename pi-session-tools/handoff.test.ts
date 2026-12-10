import { afterEach, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { MAX_HANDOFF_BYTES, registerHandoff, resolveHandoffDirectory } from "./handoff.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
	const root = mkdtempSync(join(realpathSync(tmpdir()), "handoff-test-"));
	roots.push(root);
	const cwd = join(root, "coordinator");
	const target = join(root, "project with spaces");
	mkdirSync(cwd);
	mkdirSync(target);
	return { root, cwd, target };
}
function harness() {
	const f = fixture();
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
	let tool: Parameters<ExtensionAPI["registerTool"]>[0];
	const events = new Map<string, (event?: { aborted?: boolean; reason?: string }, ctx?: ExtensionCommandContext) => void>();
	const messages: string[] = [];
	const notes: string[] = [];
	const calls: { cwd: string; task: string; model?: string }[] = [];
	let session = "parent-a";
	let result = { ok: true, action: "spawn", spawned: true, promptSubmitted: true, completed: false, effects: "started" };
	let idle = true;
	let cancelReplacement = false;
	let failDelivery = false;
	const deliveries: unknown[] = [];
	const replacements: unknown[] = [];
	const nextMessages: string[] = [];
	const ctx = {
		cwd: f.cwd,
		isIdle: () => idle,
		newSession: async (options: {
			withSession: (ctx: { sendUserMessage: (text: string) => Promise<void> }) => Promise<void>;
		}) => {
			replacements.push(options);
			if (cancelReplacement) return { cancelled: true };
			events.get("session_shutdown")?.();
			session = "fresh-session";
			events.get("session_start")?.({ reason: "new" }, ctx);
			await options.withSession({
				sendUserMessage: async (text) => {
					nextMessages.push(text);
				},
			});
			return { cancelled: false };
		},
		sessionManager: { getSessionId: () => session },
		modelRegistry: {
			find: (provider: string, id: string) => (provider === "fixture" && id === "two" ? { provider, id } : undefined),
		},
		ui: { notify: (text: string) => notes.push(text) },
	} as unknown as ExtensionCommandContext;
	const pi = {
		registerCommand: (name: string, command: typeof commands extends Map<string, infer V> ? V : never) =>
			commands.set(name, command),
		registerTool: (t: typeof tool) => {
			tool = t;
		},
		on: (name: string, handler: (event?: { aborted?: boolean; reason?: string }, ctx?: ExtensionCommandContext) => void) => {
			const previous = events.get(name);
			events.set(name, (event, ctx) => {
				previous?.(event, ctx);
				handler(event, ctx);
			});
		},
		sendUserMessage: (text: string, options: unknown) => {
			if (failDelivery) throw new Error("synthetic delivery failure");
			messages.push(text);
			deliveries.push(options);
		},
	} as unknown as ExtensionAPI;
	registerHandoff(pi, {
		storeRoot: join(f.root, "private-state"),
		preflight: async () => {
			/* synthetic allowed route */
		},
		spawn: async (params) => {
			calls.push(params);
			return { content: [{ type: "text", text: "launch receipt" }], details: {}, structuredContent: result };
		},
	});
	const command = async (args: string) => commands.get("handoff")?.handler(args, ctx);
	const id = () => /requestId: ([0-9a-f-]+)/.exec(messages.at(-1) ?? "")?.[1] ?? "missing";
	const execute = async (
		requestId = id(),
		briefing = "## Task\nBuild the approved feature.\n\n## Next\nRun synthetic tests; do not deploy."
	) => {
		const result = await tool.execute(
			"call",
			{ requestId, briefing },
			undefined,
			undefined,
			ctx as unknown as ExtensionToolContext
		);
		if (!tool.outputSchema) throw new Error("missing handoff output schema");
		expect(Value.Check(tool.outputSchema, result.structuredContent)).toBe(true);
		return result;
	};
	return {
		...f,
		ctx,
		calls,
		notes,
		messages,
		deliveries,
		events,
		replacements,
		nextMessages,
		command,
		id,
		execute,
		apply: async (args: string) => commands.get("handoff-apply")?.handler(args, ctx),
		setSession: (value: string) => {
			session = value;
		},
		setResult: (value: typeof result) => {
			result = value;
		},
		setBusy: () => {
			idle = false;
		},
		cancelReplacement: () => {
			cancelReplacement = true;
		},
		setDeliveryFailure: (value: boolean) => {
			failDelivery = value;
		},
	};
}

test("resolves existing absolute/relative/sibling dirs and rejects missing, file and ambiguous targets", () => {
	const f = fixture();
	expect(resolveHandoffDirectory(f.target, f.cwd)).toBe(f.target);
	expect(resolveHandoffDirectory('"project with spaces"', f.cwd)).toBe(f.target);
	expect(resolveHandoffDirectory("../project with spaces", f.cwd)).toBe(f.target);
	mkdirSync(join(f.cwd, "local"));
	expect(resolveHandoffDirectory("./local", f.cwd)).toBe(join(f.cwd, "local"));
	mkdirSync(join(f.root, "local"));
	expect(() => resolveHandoffDirectory("local", f.cwd)).toThrow("ambiguous");
	writeFileSync(join(f.cwd, "file"), "no");
	for (const bad of ["", "missing", "./file", "a\nb", "\0"]) expect(() => resolveHandoffDirectory(bad, f.cwd)).toThrow();
});

test("command asks the current agent to write a bounded handoff; launch has pinned cwd and private artifact", async () => {
	const h = harness();
	await h.command("project with spaces");
	expect(h.calls).toHaveLength(0);
	expect(h.messages[0]).toContain("main work");
	expect(h.messages[0]).toContain(h.target);
	expect(h.messages[0]).toContain("handoff");
	expect(h.messages[0]).not.toContain("--fork");
	const response = await h.execute();
	expect(h.calls).toHaveLength(1);
	expect(h.calls[0].cwd).toBe(h.target);
	expect(h.calls[0].task).toContain("take over the main work");
	expect(h.calls[0].task).not.toContain("you are a subagent");
	const data = response.structuredContent as { handoffFile: string; ok: boolean };
	expect(data.ok).toBe(true);
	expect(data.handoffFile.startsWith(join(h.root, "private-state"))).toBe(true);
	expect(readFileSync(data.handoffFile, "utf8")).toContain("Build the approved feature");
	expect(statSync(data.handoffFile).mode & 0o777).toBe(0o600);
	expect(response.terminate).toBe(true);
	expect(readdirSync(h.target)).toEqual([]);
	expect((await h.execute()).isError).toBe(true);
	expect(h.calls).toHaveLength(1);
});

test("extra instructions reach composition, saved brief and successor even if omitted by the agent", async () => {
	const h = harness();
	const extra = 'Focus only on fixtures.\nKeep "quotes" and --model literal in this text.';
	await h.command(`"project with spaces" --model fixture/two -- ${extra}`);
	expect(h.messages[0]).toContain(extra);
	expect(h.messages[0]).toContain("fixture/two");
	const result = await h.execute();
	const file = (result.structuredContent as { handoffFile: string }).handoffFile;
	expect(h.calls[0].model).toBe("fixture/two");
	expect(h.calls[0].task).toContain(extra);
	expect(readFileSync(file, "utf8")).toContain(`## Additional user instructions\n\n${extra}`);
	expect((await h.execute()).isError).toBe(true);
});

test("yolo launch mode is pinned, disclosed during composition and receipted without replay", async () => {
	const h = harness();
	await h.command('"project with spaces" --agent agy --yolo');
	expect(h.messages[0]).toContain("explicitly selected --yolo");
	const result = await h.execute();
	expect(h.calls[0]).toMatchObject({ kind: "agy", yolo: true });
	expect(result.structuredContent).toMatchObject({ kind: "agy", yolo: true, status: "started" });
	expect((await h.execute()).isError).toBe(true);
	expect(h.calls).toHaveLength(1);
});

test("unsupported Pi yolo and cancelled/stale yolo requests never launch", async () => {
	const unsupported = harness();
	await unsupported.command("--yolo");
	expect(unsupported.messages).toHaveLength(0);
	expect(unsupported.notes.at(-1)).toContain("No verified --yolo");
	for (const action of ["cancel", "session", "shutdown"]) {
		const h = harness();
		await h.command("--agent agy --yolo");
		const id = h.id();
		if (action === "cancel") await h.command("cancel");
		else if (action === "session") h.setSession("other");
		else h.events.get("session_shutdown")?.();
		expect((await h.execute(id)).isError).toBe(true);
		expect(h.calls).toHaveLength(0);
	}
});

test("--continue without a directory opens an independent tab in cwd, never replaces the source on settle", async () => {
	const h = harness();
	await h.command("--continue -- Independent synthetic task.");
	const response = await h.execute();
	expect(response.structuredContent).toMatchObject({ ok: true, mode: "new_tab", sourceContinues: true, status: "started" });
	expect(response.terminate).toBeUndefined();
	expect(h.calls[0]).toMatchObject({ cwd: h.cwd, sourceContinues: true });
	h.events.get("agent_settled")?.({}, h.ctx);
	await h.apply(h.id());
	expect(h.messages).toHaveLength(1);
	expect(h.replacements).toHaveLength(0);
	expect(h.nextMessages).toHaveLength(0);
});

test("current-tab extra prompt is delivered after settle without a directory argument", async () => {
	const h = harness();
	await h.command("-- Focus current-tab fixtures.");
	await h.execute();
	const id = h.id();
	h.events.get("agent_settled")?.();
	await h.apply(id);
	expect(h.nextMessages[0]).toContain("Focus current-tab fixtures.");
	expect(h.calls).toHaveLength(0);
});

test("unknown explicit model is rejected before asking for a brief", async () => {
	const h = harness();
	await h.command("--model missing/model -- Focus fixtures.");
	expect(h.messages).toHaveLength(0);
	expect(h.notes.at(-1)).toContain("Unknown handoff model");
});

test("a model removed after preparation fails before artifact/launch, without a substitute", async () => {
	const h = harness();
	await h.command('"project with spaces" --model fixture/two -- Synthetic scope.');
	Object.assign(h.ctx.modelRegistry, { find: () => undefined });
	const result = await h.execute();
	expect(result.structuredContent).toMatchObject({ ok: false, error: { code: "prepare_failed" } });
	expect(h.calls).toEqual([]);
	expect(existsSync(join(h.root, "private-state"))).toBe(false);
});

test("combined brief and extra instructions obey the existing byte budget", async () => {
	const h = harness();
	await h.command("-- extra");
	const result = await h.execute(h.id(), "x".repeat(MAX_HANDOFF_BYTES));
	expect(result.isError).toBe(true);
	expect(h.replacements).toHaveLength(0);
	expect(h.calls).toHaveLength(0);
});

test("invalid directory, pending request, cancellation and busy delivery are explicit", async () => {
	const h = harness();
	await h.command("missing");
	expect(h.messages).toHaveLength(0);
	h.setBusy();
	await h.command(h.target);
	expect(h.deliveries[0]).toEqual({ deliverAs: "steer" });
	await h.command(h.target);
	expect(h.messages).toHaveLength(1);
	const id = h.id();
	await h.command("cancel");
	expect((await h.execute(id)).isError).toBe(true);
	expect(h.calls).toHaveLength(0);
});

test("stale/wrong tokens, changed session, target replacement and oversized briefing cannot launch", async () => {
	const h = harness();
	await h.command(h.target);
	expect((await h.execute("wrong")).isError).toBe(true);
	expect((await h.execute(h.id(), " ")).isError).toBe(true);
	expect((await h.execute(h.id(), "x".repeat(MAX_HANDOFF_BYTES + 1))).isError).toBe(true);
	expect((await h.execute(h.id(), "é".repeat(MAX_HANDOFF_BYTES / 2 + 1))).isError).toBe(true);
	h.setSession("another-parent");
	expect((await h.execute()).isError).toBe(true);
	h.setSession("parent-a");
	rmSync(h.target, { recursive: true });
	writeFileSync(h.target, "not a directory anymore");
	expect((await h.execute()).isError).toBe(true);
	expect(h.calls).toHaveLength(0);
});

test("reload/shutdown invalidates pending authority, and uncertain launches cannot auto-retry or claim completion", async () => {
	const h = harness();
	await h.command(h.target);
	h.events.get("session_shutdown")?.();
	expect((await h.execute()).isError).toBe(true);
	await h.command(h.target);
	h.setResult({ ok: false, action: "spawn", spawned: false, promptSubmitted: false, completed: false, effects: "possible" });
	const result = await h.execute();
	expect(result.isError).toBe(true);
	expect(result.terminate).not.toBe(true);
	expect((await h.execute()).isError).toBe(true);
	expect(h.calls).toHaveLength(1);
});

test("bare /handoff replaces the current tab only after settle and injects only the brief with fresh context", async () => {
	const h = harness();
	await h.command("");
	const id = h.id();
	expect(h.messages[0]).toContain("replace this session in the current tab");
	const result = await h.execute();
	expect(result.structuredContent).toMatchObject({ ok: true, mode: "current_tab", status: "queued", cwd: h.cwd });
	expect(result.terminate).toBe(true);
	expect(h.calls).toHaveLength(0);
	expect(h.replacements).toHaveLength(0);
	h.events.get("agent_settled")?.();
	expect(h.messages.at(-1)).toBe(`/handoff-apply ${id}`);
	expect(h.deliveries.at(-1)).toEqual({ expandPromptTemplates: true });
	const count = h.messages.length;
	h.events.get("agent_settled")?.();
	expect(h.messages).toHaveLength(count);
	await h.apply("wrong");
	expect(h.replacements).toHaveLength(0);
	await h.apply(id);
	expect(h.replacements).toHaveLength(1);
	expect(h.replacements[0]).not.toHaveProperty("parentSession");
	expect(h.nextMessages).toHaveLength(1);
	expect(h.nextMessages[0]).toContain("Build the approved feature");
	expect(h.nextMessages[0]).not.toContain("current context");
	await h.apply(id);
	expect(h.replacements).toHaveLength(1);
});

test("cancel or session replacement invalidates a queued current-tab handoff", async () => {
	const h = harness();
	await h.command("");
	const id = h.id();
	await h.execute();
	await h.command("cancel");
	h.events.get("agent_settled")?.();
	await h.apply(id);
	expect(h.replacements).toHaveLength(0);
	await h.command("");
	const next = h.id();
	await h.execute();
	h.setSession("different");
	await h.apply(next);
	expect(h.replacements).toHaveLength(0);
});

test("abort cancels a queued replacement and a cancelled native switch retains the old session", async () => {
	const h = harness();
	await h.command("");
	const id = h.id();
	await h.execute();
	h.events.get("agent_settled")?.({ aborted: true }, h.ctx);
	await h.apply(id);
	expect(h.replacements).toHaveLength(0);
	await h.command("");
	const next = h.id();
	await h.execute();
	h.cancelReplacement();
	await h.apply(next);
	expect(h.nextMessages).toHaveLength(0);
	expect(h.ctx.sessionManager.getSessionId()).toBe("parent-a");
	expect(h.notes.at(-1)).toContain("cancelled");
});

test("unsafe handoff storage is reported before any launch", async () => {
	const h = harness();
	mkdirSync(join(h.root, "private-state"), { mode: 0o755 });
	await h.command(h.target);
	const result = await h.execute();
	expect(result.isError).toBe(true);
	expect(result.structuredContent).toMatchObject({ ok: false, error: { code: "prepare_failed" } });
	expect(h.calls).toHaveLength(0);
	expect(readdirSync(h.target)).toEqual([]);
});

test("failed prompt delivery does not strand an unlaunchable pending request", async () => {
	const h = harness();
	h.setDeliveryFailure(true);
	await h.command("");
	expect(h.notes.at(-1)).toContain("delivery failure");
	h.setDeliveryFailure(false);
	await h.command("");
	expect(h.messages).toHaveLength(1);
});

test("confirmed launch with prompt failure is not a completed handoff or a reason to create a duplicate", async () => {
	const h = harness();
	await h.command(h.target);
	h.setResult({ ok: false, action: "spawn", spawned: true, promptSubmitted: false, completed: false, effects: "started" });
	const result = await h.execute();
	expect(result.isError).toBe(true);
	expect(result.terminate).not.toBe(true);
	expect((await h.execute()).isError).toBe(true);
	expect(h.calls).toHaveLength(1);
});
