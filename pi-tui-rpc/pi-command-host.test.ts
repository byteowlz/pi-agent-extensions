import { expect, test } from "bun:test";
import type { RuntimeSourceRequest } from "../runtime-interactions/protocol/runtime-interactions/v1/RuntimeSourceRequest.js";
import { validateSourceResponse } from "../runtime-interactions/wire.js";
import { InteractionAdapter } from "./interaction-adapter.js";
import { handleSourceFrame } from "./interaction-source.js";
import { createPiCommandEngine } from "./pi-command-engine.js";
import { MAX_COMMANDS, MAX_COMMAND_DESCRIPTION, type PiCommandApi, piCommandHost } from "./pi-command-host.js";

const IDENTITY = { nativeSessionId: "native-fixture", runtimeGeneration: "ir:11111111-1111-4111-8111-111111111111" };

/** A synthetic Pi: registered commands plus a record of what reached the prompt channel. */
function fakePi(commands: ReturnType<PiCommandApi["getCommands"]>) {
	const sent: Array<{ text: string; options: unknown }> = [];
	const state = { commands, refuse: false };
	const pi: PiCommandApi = {
		getCommands: () => state.commands,
		sendUserMessage: (text, options) => {
			if (state.refuse) throw new Error("synthetic refusal with private detail");
			sent.push({ text, options });
		},
	};
	return { pi, sent, state };
}

const REGISTERED = [
	{ name: "subagent", description: "Manage subagent delegation", source: "extension" },
	{ name: "side", description: "Fork the current session into a new tab", source: "extension" },
	{ name: "handoff", source: "extension" },
	{ name: "review", description: "Review template", source: "prompt" },
	{ name: "skill:trx", description: "Issue tracker", source: "skill" },
];

function harness(commands = REGISTERED) {
	const fake = fakePi(commands);
	const adapter = new InteractionAdapter({
		ports: { commands: createPiCommandEngine(piCommandHost(fake.pi, () => IDENTITY.runtimeGeneration)) },
	});
	let lease = true;
	let serial = 0;
	const send = async (operation: RuntimeSourceRequest["operation"]) => {
		const frame = await handleSourceFrame(
			{ type: "interaction_source", request: { version: 1, requestId: `req-${++serial}`, source: IDENTITY, operation } },
			{ adapter, currentSource: () => IDENTITY, negotiated: () => true, controls: () => lease }
		);
		if (frame.type === "interaction_source_response") expect(validateSourceResponse(frame.response)).toBe(true);
		return frame;
	};
	const catalog = async () => {
		const frame = await send({ op: "command_catalog" });
		if (frame.type !== "interaction_source_response" || frame.response.result.kind !== "catalog")
			throw new Error("catalog unavailable");
		return frame.response.result.catalog;
	};
	const receipt = async (commandId: string, args: string, generation?: string) => {
		const frame = await send({
			op: "command_dispatch",
			catalogGeneration: generation ?? (await catalog()).generation,
			commandId,
			args,
		});
		if (frame.type !== "interaction_source_response") return frame;
		if (frame.response.result.kind !== "command_receipt") return frame.response.result;
		return frame.response.result.receipt;
	};
	return {
		...fake,
		send,
		catalog,
		receipt,
		setLease: (held: boolean) => {
			lease = held;
		},
	};
}

test("the real engine lists registered commands with ids, origins and honest coverage", async () => {
	const { catalog, sent } = harness();
	const listed = await catalog();
	expect(listed.coverage).toBe("registered_only");
	expect(listed.commands.map((command) => [command.commandId, command.invocation, command.origin])).toEqual([
		["extension:handoff", "/handoff", "extension"],
		["extension:side", "/side", "extension"],
		["extension:subagent", "/subagent", "extension"],
		["prompt:review", "/review", "prompt"],
		["skill:skill:trx", "/skill:trx", "skill"],
	]);
	expect(listed.commands.find((command) => command.commandId === "extension:handoff")?.description).toBeNull();
	expect(listed.commands.every((command) => command.arguments.kind === "raw_string")).toBe(true);
	// Listing is observation: nothing reaches the prompt channel.
	expect(sent).toEqual([]);
});

test("the lease holder dispatches a catalog command with verbatim arguments, once", async () => {
	const { receipt, sent } = harness();
	const done = await receipt("extension:subagent", 'mode  auto --flag "quoted text"');
	expect(done).toMatchObject({ commandId: "extension:subagent", disposition: "started", rejection: null });
	// Never `handled`: Pi reports no disposition for an extension command.
	expect(sent).toEqual([{ text: '/subagent mode  auto --flag "quoted text"', options: { expandPromptTemplates: true } }]);
	const bare = await receipt("extension:side", "");
	expect(bare).toMatchObject({ disposition: "started" });
	expect(sent[1]).toEqual({ text: "/side", options: { expandPromptTemplates: true } });
});

test("observers, stale generations and unknown ids never reach the prompt channel", async () => {
	const h = harness();
	h.setLease(false);
	expect(await h.receipt("extension:side", "label")).toMatchObject({
		type: "interaction_source_status",
		code: "authority_denied",
	});
	h.setLease(true);
	expect(await h.receipt("extension:side", "label", "stale-generation")).toMatchObject({
		disposition: "rejected",
		rejection: "stale_generation",
	});
	expect(await h.receipt("extension:not-registered", "x")).toMatchObject({
		disposition: "rejected",
		rejection: "unknown_command",
	});
	// Free text that merely looks like a command is not a catalog id.
	expect(await h.receipt("extension:side extra", "x")).toMatchObject({ type: "interaction_source_status" });
	expect(h.sent).toEqual([]);
});

test("a command removed after listing is refused, and a changed catalog issues a new generation", async () => {
	const h = harness();
	const before = (await h.catalog()).generation;
	h.state.commands = REGISTERED.filter((command) => command.name !== "side");
	expect(await h.receipt("extension:side", "label", before)).toMatchObject({ disposition: "rejected" });
	expect((await h.catalog()).generation).not.toBe(before);
	expect(h.sent).toEqual([]);
});

test("a Pi refusal is a fixed engine_failure without the thrown text", async () => {
	const h = harness();
	h.state.refuse = true;
	const result = await h.receipt("prompt:review", "now");
	expect(result).toEqual({ kind: "rejected", code: "engine_failure" });
	expect(JSON.stringify(result)).not.toContain("private detail");
});

test("unrepresentable or excess entries are left out and coverage says partial", async () => {
	const long = "word ".repeat(200);
	const odd = harness([
		...REGISTERED,
		{ name: "spaced name", source: "extension" },
		{ name: "ünïcode", source: "extension" },
		{ name: "internal", source: "builtin-like" },
		{ name: "long", description: long, source: "extension" },
	]);
	const listed = await odd.catalog();
	expect(listed.coverage).toBe("partial");
	expect(listed.commands.map((command) => command.commandId)).not.toContain("extension:spaced name");
	expect(listed.commands).toHaveLength(REGISTERED.length + 1);
	const description = listed.commands.find((command) => command.commandId === "extension:long")?.description ?? "";
	expect(Array.from(description)).toHaveLength(MAX_COMMAND_DESCRIPTION);
	expect(description.endsWith("…")).toBe(true);
	expect(await odd.receipt("extension:spaced name", "x")).toMatchObject({ type: "interaction_source_status" });

	const many = harness(Array.from({ length: MAX_COMMANDS + 5 }, (_, i) => ({ name: `c${i}`, source: "extension" })));
	const capped = await many.catalog();
	expect(capped.commands).toHaveLength(MAX_COMMANDS);
	expect(capped.coverage).toBe("partial");
});
