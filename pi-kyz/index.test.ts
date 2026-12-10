import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, SessionManager, convertToLlm } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import { PrivateUiBroker } from "../pi-tui-rpc/private-ui";
import {
	PRIVATE_CONTROL_EVENT,
	PRIVATE_UI_EVENT,
	type PrivateControlCall,
	type PrivateUiCall,
} from "../runtime-interactions/private-ui";
import extension from "./index";

const SECRET = "synthetic-fixture-token-18374";
const SPEC = { name: "SERVICE_API_KEY", reason: "Run a synthetic deployment check", ttl_seconds: 60 };
type Result = { content: Array<{ type: "text"; text: string }>; details: unknown };
type Execute = (
	id: string,
	params: Record<string, unknown>,
	signal: AbortSignal,
	update: ((r: Result) => void) | undefined,
	ctx: ExtensionContext
) => Promise<Result>;
type Component = { handleInput(data: string): void; render(width: number): string[]; dispose(): void };
type Factory = (tui: { requestRender(): void }, theme: unknown, keys: unknown, done: (v: string | null) => void) => Component;
type Hook = (event: never, ctx: ExtensionContext) => unknown;

function fixture(behavior = "success", bridge?: PrivateUiBroker) {
	const root = mkdtempSync(join(tmpdir(), "pi-kyz-request-"));
	const tools = new Map<string, { execute: Execute; parameters: TSchema }>();
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
	const hooks = new Map<string, Hook[]>();
	const bus = new Map<string, ((value: unknown) => void)[]>();
	const screens: string[] = [];
	const notifications: string[] = [];
	let component: Component | undefined;
	let prompts = 0;
	extension({
		events: {
			on(event: string, handler: (value: unknown) => void) {
				bus.set(event, [...(bus.get(event) ?? []), handler]);
			},
			emit(event: string, payload: unknown) {
				if (event === PRIVATE_UI_EVENT && bridge) {
					const call = payload as PrivateUiCall;
					call.response = bridge.request(call);
				}
				for (const handler of bus.get(event) ?? []) handler(payload);
			},
		},
		registerTool(tool: { name: string; execute: Execute; parameters: TSchema }) {
			tools.set(tool.name, tool);
		},
		registerCommand(name: string, command: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
			commands.set(name, command);
		},
		on(name: string, handler: Hook) {
			hooks.set(name, [...(hooks.get(name) ?? []), handler]);
		},
	} as unknown as ExtensionAPI);
	const ctx = {
		cwd: root,
		mode: "tui",
		hasUI: true,
		ui: {
			notify(message: string) {
				notifications.push(message);
			},
			input() {
				throw Error("ordinary UI input must never capture credentials");
			},
			async select() {
				return "Use without saving";
			},
			custom(factory: Factory) {
				prompts++;
				if (behavior === "throw") throw Error(SECRET);
				return new Promise<string | null>((resolve) => {
					component = factory(
						{
							requestRender() {
								/* Frames are inspected explicitly below. */
							},
						},
						{ fg: (_c: string, text: string) => text },
						{},
						(v) => {
							component?.dispose();
							resolve(v);
						}
					);
					component.handleInput(SECRET);
					screens.push(component.render(120).join("\n"));
					if (behavior !== "pending") component.handleInput(behavior === "decline" ? "\x1b" : "\r");
				});
			},
		},
	} as unknown as ExtensionContext;
	const fire = async (name: string, event: unknown = {}) => {
		let result: unknown;
		for (const hook of hooks.get(name) ?? []) result = await hook(event as never, ctx);
		return result;
	};
	return {
		root,
		tools,
		commands,
		ctx,
		fire,
		screens,
		notifications,
		async control(action: string, params: Record<string, unknown> = {}) {
			const signal = new AbortController().signal;
			const call: PrivateControlCall<ExtensionContext> = {
				namespace: "kyz",
				action,
				params,
				context: ctx,
				signal,
				owner: { key: {}, signal },
			};
			for (const handler of bus.get(PRIVATE_CONTROL_EVENT) ?? []) handler(call);
			return await call.response;
		},
		/** The phone's Keys panel route: namespace access, one typed request, a given controller. */
		async access(request: Record<string, unknown>, owner: PrivateControlCall<ExtensionContext>["owner"]) {
			const call: PrivateControlCall<ExtensionContext> = {
				namespace: "access",
				action: "request",
				params: { request },
				context: ctx,
				signal: new AbortController().signal,
				owner,
			};
			for (const handler of bus.get(PRIVATE_CONTROL_EVENT) ?? []) handler(call);
			return (await call.response) as {
				outcome: string;
				applied: string[];
				snapshot: null | {
					kind: string;
					revision: string;
					credentials: Array<{ id: string; name: string; expires_at_ms: number | null }>;
				};
			};
		},
		get component() {
			return component;
		},
		get prompts() {
			return prompts;
		},
		async run(
			name = "request_secret",
			params: Record<string, unknown> = SPEC,
			signal = new AbortController().signal,
			update?: (r: Result) => void
		) {
			const tool = tools.get(name);
			if (!tool) throw Error("Missing test tool");
			return await tool.execute("fixture", params, signal, update, ctx);
		},
		async close() {
			await fire("session_shutdown");
			rmSync(root, { recursive: true, force: true });
		},
	};
}

test("request schema rejects supplied values; masked human input yields only a value-free receipt", async () => {
	const f = fixture();
	try {
		const schema = f.tools.get("request_secret")?.parameters;
		expect(schema).toBeDefined();
		expect(Value.Check(schema as TSchema, { ...SPEC, value: SECRET })).toBe(false);
		const result = await f.run();
		expect(result.details).toMatchObject({ status: "granted", name: SPEC.name, delivery: "session-shell-environment" });
		expect(JSON.stringify([result, f.screens, f.notifications])).not.toContain(SECRET);
		expect(f.screens[0].replace(/\s+/g, " ")).toContain("commands can copy or send the key");
		const prompt = await f.fire("before_agent_start", { systemPrompt: "Base" });
		expect(JSON.stringify(prompt)).toContain("$SERVICE_API_KEY");
		expect(JSON.stringify(prompt)).not.toContain(SECRET);
		expect(readdirSync(f.root)).toEqual([]);
	} finally {
		await f.close();
	}
});

test("default release spans turns and hours; repeated requests reuse it without renewed consent; boundaries clear it", async () => {
	const f = fixture();
	const spec = { name: SPEC.name, reason: SPEC.reason };
	let clock: ReturnType<typeof spyOn> | undefined;
	try {
		const first = await f.run("request_secret", spec);
		expect(first.details).toMatchObject({ status: "granted", expires_at: null });
		expect(f.screens[0]).toContain("for the rest of this session");
		const future = Date.now() + 4 * 3600_000;
		clock = spyOn(Date, "now").mockReturnValue(future);
		await f.fire("agent_end");
		expect((await f.run("request_secret", spec)).details).toMatchObject({ status: "granted", expires_at: null, reused: true });
		expect(f.prompts).toBe(1);
		const shell = await f.run("bash", { command: 'test -n "$SERVICE_API_KEY" && printf session-present' });
		expect(JSON.stringify(shell)).toContain("session-present");
		await f.commands.get("kyz")?.handler("", f.ctx);
		expect(f.notifications.at(-1)).toBe("SERVICE_API_KEY for this session");
		for (const event of ["session_before_switch", "session_before_fork", "session_tree", "session_start", "session_shutdown"]) {
			await f.fire(event);
			expect(await f.control("status")).toEqual({ status: "ok", grants: [] });
			await f.run("request_secret", spec);
		}
		expect(JSON.stringify([first, await f.control("status"), f.notifications])).not.toContain(SECRET);
	} finally {
		clock?.mockRestore();
		await f.close();
	}
});

test("reusing a timed grant never upgrades or renews it; human set still opens entry", async () => {
	const f = fixture();
	try {
		const original = await f.run();
		const again = await f.run("request_secret", { name: SPEC.name, reason: SPEC.reason });
		expect(again.details).toMatchObject({
			status: "granted",
			name: SPEC.name,
			expires_at: (original.details as { expires_at: string }).expires_at,
			reused: true,
		});
		expect(f.prompts).toBe(1);
		await f.commands.get("kyz-set")?.handler(SPEC.name, f.ctx);
		expect(f.prompts).toBe(2);
		expect(await f.control("status")).toEqual({ status: "ok", grants: [{ name: SPEC.name, expires_at: null }] });
	} finally {
		await f.close();
	}
});

test("shared control API offers request/status/revoke without values or alternate plaintext setters", async () => {
	const f = fixture();
	try {
		expect(await f.control("capabilities")).toMatchObject({ status: "available", actions: ["request", "status", "forget"] });
		expect(await f.control("request", { ...SPEC, value: SECRET })).toEqual({ status: "invalid" });
		expect(await f.control("status")).toEqual({ status: "ok", grants: [] });
		const receipt = await f.control("request", SPEC);
		expect(receipt).toMatchObject({ status: "granted", name: SPEC.name });
		const status = await f.control("status");
		expect(JSON.stringify([receipt, status])).not.toContain(SECRET);
		expect(JSON.stringify(status)).toContain(SPEC.name);
		expect(await f.control("forget", { name: SPEC.name, value: SECRET })).toEqual({ status: "invalid" });
		expect(await f.control("forget", { name: SPEC.name })).toEqual({ status: "forgotten", scope: "future-injection-only" });
		expect(await f.control("status")).toEqual({ status: "ok", grants: [] });
	} finally {
		await f.close();
	}
});

test("real local shell receives only the task grant; streaming/final/spill output never contains it", async () => {
	const f = fixture();
	try {
		await f.run();
		const updates: Result[] = [];
		const result = await f.run(
			"bash",
			{
				command: `test -n "$SERVICE_API_KEY" || exit 7; printf '%s' "$SERVICE_API_KEY"; printf '\\n'; printf '%s' "$SERVICE_API_KEY" | base64; printf '\\n'; printf 'x%.0s' {1..60000}`,
			},
			undefined,
			(r) => updates.push(r)
		);
		expect(JSON.stringify([result, updates])).not.toContain(SECRET);
		expect(JSON.stringify([result, updates])).not.toContain(Buffer.from(SECRET).toString("base64"));
		expect(JSON.stringify([result, updates])).toContain("[REDACTED]");
		const details = result.details as { fullOutputPath?: string };
		expect(details.fullOutputPath).toBeDefined();
		if (details.fullOutputPath) {
			const bytes = readFileSync(details.fullOutputPath, "utf8");
			expect(bytes).not.toContain(SECRET);
			expect(bytes).toContain("[REDACTED]");
			rmSync(details.fullOutputPath, { force: true });
		}
		await f.commands.get("kyz-forget")?.handler(SPEC.name, f.ctx);
		const after = await f.run("bash", { command: 'test -z "$SERVICE_API_KEY" && printf absent' });
		expect(JSON.stringify(after)).toContain("absent");
		const scrubbed = await f.fire("tool_result", {
			content: [{ type: "text", text: SECRET }],
			details: { [SECRET]: SECRET },
			structuredContent: { value: SECRET },
		});
		expect(JSON.stringify(scrubbed)).not.toContain(SECRET);
	} finally {
		await f.close();
	}
});

test("Pi persisted history and native model projection contain receipts, not human input", async () => {
	const f = fixture();
	try {
		const result = await f.run();
		const manager = SessionManager.create(f.root, join(f.root, "sessions"));
		manager.appendMessage({ role: "user", content: "Use a synthetic fixture credential", timestamp: 1 });
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "fixture",
			toolName: "request_secret",
			content: result.content,
			details: result.details,
			isError: false,
			timestamp: 2,
		});
		const file = manager.getSessionFile();
		expect(file).toBeTruthy();
		expect(readFileSync(file as string, "utf8")).not.toContain(SECRET);
		const messages = convertToLlm(manager.buildSessionContext().messages);
		expect(JSON.stringify(messages)).toContain("session-shell-environment");
		expect(JSON.stringify(messages)).not.toContain(SECRET);
	} finally {
		await f.close();
	}
});

test("decline, non-TUI modes, unsafe names and secret-bearing UI errors never install credentials", async () => {
	for (const behavior of ["decline", "throw", "rpc", "print", "json", "unsafe"]) {
		const f = fixture(behavior);
		try {
			if (["rpc", "print", "json"].includes(behavior)) Object.assign(f.ctx, { mode: behavior });
			const result = await f.run("request_secret", behavior === "unsafe" ? { ...SPEC, name: "PATH" } : SPEC);
			expect(result.details).not.toHaveProperty("delivery");
			expect(JSON.stringify(result)).not.toContain(SECRET);
			expect(await f.fire("before_agent_start", { systemPrompt: "Base" })).toBeUndefined();
			if (["rpc", "print", "json", "unsafe"].includes(behavior)) expect(f.prompts).toBe(0);
		} finally {
			await f.close();
		}
	}
});

test("abort and session changes close the owned prompt; late input cannot install or restore a grant", async () => {
	for (const event of ["abort", "session_shutdown", "session_before_switch", "session_before_fork", "session_tree", "forget"]) {
		const f = fixture("pending");
		try {
			const abort = new AbortController();
			const pending = f.run("request_secret", SPEC, abort.signal);
			await Bun.sleep(1);
			expect(f.component).toBeDefined();
			const busy = await f.run();
			expect(busy.details).toEqual({ status: "busy" });
			if (event === "abort") abort.abort();
			else if (event === "forget") await f.commands.get("kyz-forget")?.handler("all", f.ctx);
			else await f.fire(event);
			const result = await pending;
			expect(result.details).toEqual({ status: "cancelled" });
			f.component?.handleInput("\r");
			expect(await f.fire("before_agent_start", { systemPrompt: "Base" })).toBeUndefined();
		} finally {
			await f.close();
		}
	}
});

test("delayed approval cannot gain a fresh lifetime after the prompt deadline", async () => {
	const f = fixture();
	const started = Date.now();
	const pending = f.run();
	const clock = spyOn(Date, "now").mockImplementation(() => started + 120_001);
	try {
		expect((await pending).details).toEqual({ status: "expired" });
		expect(await f.fire("before_agent_start", { systemPrompt: "Base" })).toBeUndefined();
	} finally {
		clock.mockRestore();
		await f.close();
	}
});

test("pi-tui-rpc protected entry reaches the same grant/shell/forget path without a TUI or plaintext frames", async () => {
	const frames: Array<{ client: string; frame: unknown }> = [];
	const broker = new PrivateUiBroker(
		(client, frame) => frames.push({ client, frame }),
		(id) => id === "owner",
		() => true
	);
	for (const client of ["owner", "observer"])
		broker.handle(client, { type: "private_ui_attach", version: 1, secretInput: true }, () => {
			/* This fixture inspects only subsequent request/answer frames. */
		});
	const f = fixture("success", broker);
	Object.assign(f.ctx, { mode: "rpc" });
	try {
		const pending = f.run("request_secret", { name: SPEC.name, reason: SPEC.reason });
		const current = () =>
			frames.filter(({ client, frame }) => client === "owner" && (frame as { type: string }).type === "private_ui_request").at(-1)
				?.frame as { requestId: string; presentationId: string };
		const source = current();
		expect(source).toBeDefined();
		broker.handle(
			"owner",
			{
				type: "private_ui_answer",
				requestId: source.requestId,
				presentationId: source.presentationId,
				answer: { kind: "choice", id: "session" },
			},
			() => {
				/* Mode selection carries no credential. */
			}
		);
		await Bun.sleep(1);
		const view = current();
		expect(view.requestId).not.toBe(source.requestId);
		const reply = {
			type: "private_ui_answer",
			requestId: view.requestId,
			presentationId: view.presentationId,
			answer: { kind: "secret", value: SECRET },
		};
		const statuses: unknown[] = [];
		broker.handle("observer", reply, (r) => statuses.push(r));
		expect(statuses).toEqual([{ type: "private_ui_status", version: 1, status: "not_controller" }]);
		broker.handle("owner", reply, (r) => statuses.push(r));
		const receipt = await pending;
		expect(receipt.details).toMatchObject({ status: "granted", name: SPEC.name, delivery: "session-shell-environment" });
		expect(f.prompts).toBe(0);
		const shell = await f.run("bash", { command: 'test -n "$SERVICE_API_KEY" && printf "%s" "$SERVICE_API_KEY"' });
		expect(JSON.stringify(shell)).toContain("[REDACTED]");
		expect(JSON.stringify([receipt, shell, frames, statuses])).not.toContain(SECRET);
		await f.commands.get("kyz-forget")?.handler("all", f.ctx);
		expect(await f.fire("before_agent_start", { systemPrompt: "Base" })).toBeUndefined();
	} finally {
		broker.reset();
		await f.close();
	}
});

test("grants are per instance and never silently loaded from the vault or restored at session start", async () => {
	const f = fixture();
	const other = fixture();
	try {
		await f.run();
		expect(await other.fire("before_agent_start", { systemPrompt: "Base" })).toBeUndefined();
		await f.fire("session_start");
		expect(await f.fire("before_agent_start", { systemPrompt: "Base" })).toBeUndefined();
		const result = await f.run("bash", { command: 'test -z "$SERVICE_API_KEY" && printf normal-shell' });
		expect(JSON.stringify(result)).toContain("normal-shell");
	} finally {
		await f.close();
		await other.close();
	}
});

test("credentials access area lists grants value-free and forgets exact grants, never a replacement", async () => {
	const f = fixture();
	const owner = { key: {}, signal: new AbortController().signal };
	try {
		const empty = await f.access({ kind: "snapshot", area: "credentials" }, owner);
		expect(empty).toMatchObject({ outcome: "ok", applied: [], snapshot: { kind: "credentials", credentials: [] } });
		await f.run();
		const listed = await f.access({ kind: "snapshot", area: "credentials" }, owner);
		const first = listed.snapshot?.credentials[0];
		expect(listed.snapshot?.credentials).toHaveLength(1);
		expect(first).toMatchObject({ name: SPEC.name });
		expect(typeof first?.expires_at_ms).toBe("number");
		expect(JSON.stringify(listed)).not.toContain(SECRET);
		const revision = listed.snapshot?.revision as string;

		// Stale listings, foreign ids and other areas change nothing.
		for (const request of [
			{ kind: "credentials_forget", expected: "access:stale", credential_ids: [first?.id] },
			{ kind: "credentials_forget", expected: revision, credential_ids: ["grant:unknown"] },
		])
			expect(await f.access(request, owner)).toMatchObject({ outcome: "stale", applied: [], snapshot: null });
		expect(await f.access({ kind: "snapshot", area: "sudo" }, owner)).toBeUndefined();
		// Another controller has no baseline: it must list before it can change.
		const other = { key: {}, signal: new AbortController().signal };
		expect(await f.access({ kind: "credentials_forget", expected: revision, credential_ids: [first?.id] }, other)).toMatchObject({
			outcome: "stale",
		});

		// A replacement under the same name is a different grant; the old id cannot forget it.
		await f.commands.get("kyz-set")?.handler(SPEC.name, f.ctx);
		const replaced = await f.access({ kind: "snapshot", area: "credentials" }, owner);
		const second = replaced.snapshot?.credentials[0];
		expect(second?.name).toBe(SPEC.name);
		expect(second?.id).not.toBe(first?.id);
		expect(
			await f.access({ kind: "credentials_forget", expected: replaced.snapshot?.revision, credential_ids: [first?.id] }, owner)
		).toMatchObject({ outcome: "stale" });
		const shell = await f.run("bash", { command: 'test -n "$SERVICE_API_KEY" && printf present' });
		expect(JSON.stringify(shell)).toContain("present");

		const forgotten = await f.access(
			{ kind: "credentials_forget", expected: replaced.snapshot?.revision, credential_ids: [second?.id] },
			owner
		);
		expect(forgotten).toMatchObject({ outcome: "ok", applied: [second?.id], snapshot: { credentials: [] } });
		const after = await f.run("bash", { command: 'test -z "${SERVICE_API_KEY:-}" && printf absent' });
		expect(JSON.stringify(after)).toContain("absent");
		// Malformed or secret-bearing intents are not answered at all.
		for (const request of [
			{ kind: "credentials_provide", expected: revision, name: SPEC.name, ttl_seconds: null, value: SECRET },
			{ kind: "credentials_provide", expected: revision, name: "PATH; rm", ttl_seconds: null },
		])
			expect(await f.access(request, owner)).toBeUndefined();
	} finally {
		await f.close();
	}
});

test("credentials provide runs the protected flow for the calling controller only, without local fallback", async () => {
	const frames: Array<{ client: string; frame: unknown }> = [];
	const broker = new PrivateUiBroker(
		(client, frame) => frames.push({ client, frame }),
		(id) => id === "owner",
		() => true
	);
	broker.handle("owner", { type: "private_ui_attach", version: 1, secretInput: true }, () => {
		/* Only subsequent request/answer frames matter here. */
	});
	const f = fixture("success", broker);
	const controller = broker.ownerFor("owner");
	if (!controller) throw Error("fixture owner missing");
	try {
		const revision = (await f.access({ kind: "snapshot", area: "credentials" }, controller)).snapshot?.revision;
		// A caller that is not the presenting controller gets no local TUI prompt and no grant.
		const stranger = { key: {}, signal: new AbortController().signal };
		const strangerRevision = (await f.access({ kind: "snapshot", area: "credentials" }, stranger)).snapshot?.revision;
		const refused = await f.access(
			{ kind: "credentials_provide", expected: strangerRevision, name: SPEC.name, ttl_seconds: null },
			stranger
		);
		expect(refused.outcome).not.toBe("ok");
		expect(f.prompts).toBe(0);
		expect((await f.access({ kind: "snapshot", area: "credentials" }, controller)).snapshot?.credentials).toEqual([]);

		const pending = f.access({ kind: "credentials_provide", expected: revision, name: SPEC.name, ttl_seconds: 600 }, controller);
		const current = () =>
			frames.filter(({ client, frame }) => client === "owner" && (frame as { type: string }).type === "private_ui_request").at(-1)
				?.frame as { requestId: string; presentationId: string };
		await Bun.sleep(1);
		const choice = current();
		expect(choice).toBeDefined();
		broker.handle(
			"owner",
			{
				type: "private_ui_answer",
				requestId: choice.requestId,
				presentationId: choice.presentationId,
				answer: { kind: "choice", id: "session" },
			},
			() => {
				/* Mode selection carries no credential. */
			}
		);
		await Bun.sleep(1);
		const entry = current();
		expect(entry.requestId).not.toBe(choice.requestId);
		broker.handle(
			"owner",
			{
				type: "private_ui_answer",
				requestId: entry.requestId,
				presentationId: entry.presentationId,
				answer: { kind: "secret", value: SECRET },
			},
			() => {
				/* The value goes to the source, never into the access receipt. */
			}
		);
		const provided = await pending;
		expect(provided).toMatchObject({ outcome: "ok", applied: [], snapshot: { kind: "credentials" } });
		expect(provided.snapshot?.credentials.map((c) => c.name)).toEqual([SPEC.name]);
		expect(typeof provided.snapshot?.credentials[0]?.expires_at_ms).toBe("number");
		expect(f.prompts).toBe(0);
		expect(JSON.stringify([provided, frames])).not.toContain(SECRET);
		const shell = await f.run("bash", { command: 'test -n "$SERVICE_API_KEY" && printf present' });
		expect(JSON.stringify(shell)).toContain("present");
	} finally {
		broker.reset();
		await f.close();
	}
});
