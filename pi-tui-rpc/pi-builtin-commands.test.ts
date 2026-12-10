import { expect, test } from "bun:test";
import type { RuntimeSourceRequest } from "../runtime-interactions/protocol/runtime-interactions/v1/RuntimeSourceRequest.js";
import { validateSourceResponse } from "../runtime-interactions/wire.js";
import { InteractionAdapter } from "./interaction-adapter.js";
import { handleSourceFrame } from "./interaction-source.js";
import { type BuiltinBindings, piBuiltinCommands } from "./pi-builtin-commands.js";
import { createPiCommandEngine } from "./pi-command-engine.js";
import { piCommandHost } from "./pi-command-host.js";

const IDENTITY = { nativeSessionId: "native-fixture", runtimeGeneration: "ir:11111111-1111-4111-8111-111111111111" };

function harness(options: { newSession?: boolean; reload?: ReturnType<BuiltinBindings["reload"]> } = {}) {
	const calls: unknown[][] = [];
	const sent: string[] = [];
	const bindings: BuiltinBindings = {
		setSessionName: (name) => calls.push(["name", name]),
		thinkingLevels: () => ["off", "high"],
		setThinkingLevel: (level) => calls.push(["thinking", level]),
		modelTargets: () => ["synthetic/first", "synthetic/second"],
		setModel: async (provider, id) => {
			calls.push(["model", provider, id]);
			return provider === "synthetic";
		},
		compact: (instructions) => {
			calls.push(["compact", instructions]);
			return true;
		},
		reload: () => {
			calls.push(["reload"]);
			return options.reload ?? "reloading";
		},
		...(options.newSession
			? {
					newSession: async () => {
						calls.push(["new"]);
						return { cancelled: false };
					},
				}
			: {}),
	};
	const adapter = new InteractionAdapter({
		ports: {
			commands: createPiCommandEngine(
				piCommandHost(
					{
						getCommands: () => [{ name: "side", description: "Fork into a tab", source: "extension" }],
						sendUserMessage: (text) => {
							sent.push(text);
						},
					},
					() => IDENTITY.runtimeGeneration,
					() => piBuiltinCommands(bindings)
				)
			),
		},
	});
	let serial = 0;
	const send = async (operation: RuntimeSourceRequest["operation"]) => {
		const frame = await handleSourceFrame(
			{ type: "interaction_source", request: { version: 1, requestId: `req-${++serial}`, source: IDENTITY, operation } },
			{ adapter, currentSource: () => IDENTITY, negotiated: () => true, controls: () => true }
		);
		if (frame.type !== "interaction_source_response") throw new Error(`refused: ${frame.code}`);
		expect(validateSourceResponse(frame.response)).toBe(true);
		return frame.response.result;
	};
	const catalog = async () => {
		const result = await send({ op: "command_catalog" });
		if (result.kind !== "catalog") throw new Error("catalog unavailable");
		return result.catalog;
	};
	const run = async (commandId: string, args: string) => {
		const result = await send({ op: "command_dispatch", catalogGeneration: (await catalog()).generation, commandId, args });
		if (result.kind !== "command_receipt") throw new Error("no receipt");
		return [result.receipt.disposition, result.receipt.rejection];
	};
	return { calls, sent, catalog, run };
}

test("built-ins are listed beside registered commands with partial coverage", async () => {
	const { catalog, sent, calls } = harness();
	const listed = await catalog();
	// Terminal-only built-ins (settings, tree, login, ...) are not listed, so never "full".
	expect(listed.coverage).toBe("partial");
	expect(listed.commands.map((command) => [command.commandId, command.origin, command.availability.state])).toEqual([
		["builtin:compact", "builtin", "available"],
		["builtin:model", "builtin", "available"],
		["builtin:name", "builtin", "available"],
		["builtin:reload", "builtin", "available"],
		["builtin:thinking", "builtin", "available"],
		["extension:side", "extension", "available"],
	]);
	expect(listed.commands.find((command) => command.commandId === "builtin:model")?.description).toContain("<provider/model>");
	expect([sent, calls]).toEqual([[], []]);
});

test("a built-in runs its typed operation and never travels as slash text", async () => {
	const { run, calls, sent } = harness({ newSession: true });
	expect(await run("builtin:name", "  Release prep  ")).toEqual(["handled", null]);
	expect(await run("builtin:thinking", "high")).toEqual(["handled", null]);
	// The provider is the first segment; the model id keeps its own slashes.
	expect(await run("builtin:model", "synthetic/vendor/model-1")).toEqual(["handled", null]);
	expect(await run("builtin:compact", "keep the plan")).toEqual(["started", null]);
	expect(await run("builtin:compact", "")).toEqual(["started", null]);
	expect(await run("builtin:reload", "")).toEqual(["started", null]);
	expect(await run("builtin:new", "")).toEqual(["handled", null]);
	expect(calls).toEqual([
		["name", "Release prep"],
		["thinking", "high"],
		["model", "synthetic", "vendor/model-1"],
		["compact", "keep the plan"],
		["compact", undefined],
		["reload"],
		["new"],
	]);
	expect(sent).toEqual([]);
});

test("invalid arguments and refused operations run nothing and report a rejection", async () => {
	const { run, calls } = harness();
	for (const [id, args] of [
		["builtin:name", ""],
		["builtin:name", "line\nbreak"],
		["builtin:name", "n".repeat(201)],
		["builtin:thinking", "max"],
		["builtin:thinking", ""],
		["builtin:model", "no-slash"],
		["builtin:model", "/model"],
		["builtin:model", "provider/"],
		["builtin:reload", "now"],
		["builtin:compact", "x".repeat(9000)],
	] as const)
		expect(await run(id, args)).toEqual(["rejected", "engine_failure"]);
	expect(calls).toEqual([]);
	// A model the live registry refuses is a rejection, not a silent success.
	expect(await run("builtin:model", "other/model")).toEqual(["rejected", "engine_failure"]);
	// Without a context that can replace the session, /new is not offered at all.
	expect(await run("builtin:new", "")).toEqual(["rejected", "unknown_command"]);
});

test("a busy Pi queues the reload and says so", async () => {
	expect(await harness({ reload: "queued" }).run("builtin:reload", "")).toEqual(["queued", null]);
	expect(await harness({ reload: "already_pending" }).run("builtin:reload", "")).toEqual(["queued", null]);
	expect(await harness({ reload: "unavailable" }).run("builtin:reload", "")).toEqual(["rejected", "engine_failure"]);
});

test("built-ins publish source-owned argument suggestions, not inferred flags", async () => {
	const { catalog } = harness();
	const listed = await catalog();
	const byId = new Map(listed.commands.map((command) => [command.commandId, command.arguments]));
	// Thinking and model values come from live source state, not string parsing.
	expect(byId.get("builtin:thinking")).toEqual({
		kind: "json_schema",
		schema: { type: "string", title: "Thinking level", enum: ["off", "high"] },
	});
	expect(byId.get("builtin:model")).toEqual({
		kind: "json_schema",
		schema: { type: "string", title: "Model", enum: ["synthetic/first", "synthetic/second"] },
	});
	expect(byId.get("builtin:name")).toMatchObject({
		kind: "json_schema",
		schema: { type: "string", title: "Session display name", maxLength: 200 },
	});
	// Registered commands have no source schema here and keep raw-string arguments.
	expect(byId.get("extension:side")).toEqual({ kind: "raw_string" });
});
