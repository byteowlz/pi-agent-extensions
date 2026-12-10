import assert from "node:assert/strict";
import { test } from "node:test";
import { type Context, InMemoryCredentialStore, InMemoryModelsStore, type Tool } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { HttpPolicy } from "./http-policy.js";
import { eavsProvider } from "./provider.js";

const fixture = process.env.EAVS_PROTOCOL_FIXTURE;

test("pinned AI emulator through authenticated eavs and actual Pi codecs", { skip: !fixture, timeout: 60000 }, async (t) => {
	const { gateway, emulator, key, restricted } = JSON.parse(fixture ?? "{}") as {
		gateway: string;
		emulator: string;
		key: string;
		restricted: string;
	};
	for (const value of [gateway, emulator]) {
		const url = new URL(value);
		assert.equal(url.protocol, "http:");
		assert.equal(url.hostname, "127.0.0.1");
	}
	const policy = new HttpPolicy();
	policy.allowOnce(gateway);
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("eavs", async () => ({ type: "api_key", key, env: { EAVS_SERVER: gateway } }));
	const runtime = await ModelRuntime.create({
		credentials,
		modelsPath: null,
		modelsStore: new InMemoryModelsStore(),
		refreshOnCreate: false,
	});
	runtime.registerNativeProvider(eavsProvider({ httpPolicy: policy }));
	await runtime.refresh({ providers: ["eavs"], force: true, allowNetwork: true });
	const models = await runtime.getAvailable("eavs");
	const model = models.find((m) => m.id === "chat/fixture-model");
	assert.ok(model, "synthetic model must come from the authenticated gateway catalog");
	const seeded = await fetch(`${emulator}/_ai/rules`, {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ strict: true, rules: [{ id: "plain", reply: [{ type: "text", text: "fixture response" }] }] }),
	});
	assert.equal(seeded.status, 200);
	const reply = await runtime
		.streamSimple(
			model,
			{ messages: [{ role: "user", content: "synthetic fixture", timestamp: 0 }] },
			{ maxRetries: 0, maxTokens: 128 }
		)
		.result();
	assert.notEqual(reply.stopReason, "error", reply.errorMessage);
	assert.deepEqual(reply.content, [{ type: "text", text: "fixture response" }]);
	const calls = (await (await fetch(`${emulator}/_ai/calls`)).json()) as { model: string; format: string }[];
	assert.equal(calls.length, 1);
	assert.equal(calls[0].model, "fixture-model");
	assert.equal(calls[0].format, "openai-chat");
	async function seed(rules: unknown[]) {
		assert.equal((await fetch(`${emulator}/_ai/reset`, { method: "POST" })).status, 200);
		const response = await fetch(`${emulator}/_ai/rules`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ strict: true, rules }),
		});
		assert.equal(response.status, 200, await response.text());
	}
	async function records() {
		return (await (await fetch(`${emulator}/_ai/calls`)).json()) as {
			model: string;
			format: string;
			status: number;
			delivery: string;
			messages: { parts: { type: string; id?: string; output?: string }[] }[];
		}[];
	}
	for (const [provider, format] of [
		["responses", "openai-responses"],
		["messages", "anthropic-messages"],
	]) {
		await t.test(`native ${format} replies cross the gateway`, async () => {
			await seed([{ id: "native", reply: [{ type: "text", text: "native fixture" }] }]);
			const selected = models.find((m) => m.id === `${provider}/fixture-model`);
			assert.ok(selected);
			const result = await runtime
				.streamSimple(
					selected,
					{ messages: [{ role: "user", content: "fixture", timestamp: 0 }] },
					{ maxRetries: 0, maxTokens: 128 }
				)
				.result();
			assert.notEqual(result.stopReason, "error", result.errorMessage);
			assert.equal(result.content.find((b) => b.type === "text")?.text, "native fixture");
			assert.equal((await records())[0].format, format);
		});
	}
	for (const provider of ["chat", "responses", "messages"]) {
		await t.test(`${provider} client tool roundtrip preserves the returned identity`, async () => {
			await seed([
				{
					id: "call",
					match: { tool: "lookup", hasToolResult: false },
					reply: [
						{ type: "reasoning", text: "Synthetic reasoning fixture" },
						{ type: "tool_call", id: "call_fixture", name: "lookup", arguments: { value: 7 } },
					],
				},
				{ id: "result", match: { hasToolResult: true }, reply: [{ type: "text", text: "tool result accepted" }] },
			]);
			const selected = models.find((m) => m.id === `${provider}/fixture-model`);
			assert.ok(selected);
			const context: Context = {
				messages: [{ role: "user", content: "fixture", timestamp: 0 }],
				tools: [
					{
						name: "lookup",
						description: "Synthetic client tool",
						parameters: {
							type: "object",
							properties: { value: { type: "number" } },
							required: ["value"],
							additionalProperties: false,
						} as Tool["parameters"],
					},
				],
			};
			const first = await runtime.streamSimple(selected, context, { maxRetries: 0, maxTokens: 128 }).result();
			assert.equal(first.stopReason, "toolUse", first.errorMessage);
			const tool = first.content.find((b) => b.type === "toolCall");
			assert.ok(tool);
			assert.ok(tool.id.length > 0);
			if (provider !== "responses") assert.equal(tool.id, "call_fixture");
			assert.equal(tool.name, "lookup");
			assert.deepEqual(tool.arguments, { value: 7 });
			context.messages.push(first, {
				role: "toolResult",
				toolCallId: tool.id,
				toolName: tool.name,
				content: [{ type: "text", text: "synthetic result 7" }],
				isError: false,
				timestamp: 0,
			});
			const preserved = structuredClone(context.messages);
			let secondPayload: unknown;
			const result = await runtime
				.streamSimple(selected, context, {
					maxRetries: 0,
					maxTokens: 128,
					onPayload: (payload) => {
						secondPayload = payload;
					},
				})
				.result();
			assert.deepEqual(context.messages, preserved, "native codec adaptation must not mutate the persisted transcript");
			if (provider === "messages") {
				const thinking = first.content.find((block) => block.type === "thinking");
				assert.ok(thinking?.thinkingSignature);
				const payload = secondPayload as { messages: { role: string; content: { type: string; signature?: string }[] }[] };
				const replay = payload.messages
					.find((message) => message.role === "assistant")
					?.content.find((block) => block.type === "thinking");
				assert.equal(
					replay?.signature,
					thinking.thinkingSignature,
					"synthetic signature is carried exactly, not validated as a vendor signature"
				);
			}
			assert.notEqual(result.stopReason, "error", result.errorMessage);
			assert.equal(result.content.find((b) => b.type === "text")?.text, "tool result accepted");
			const observed = await records();
			assert.equal(observed.length, 2);
			const returned = observed[1].messages.flatMap((m) => m.parts).find((p) => p.type === "tool_result");
			assert.equal(returned?.id, "call_fixture");
			assert.equal(returned?.output, "synthetic result 7");
		});
	}
	await t.test("SDK-contract 429 is not replayed even when the caller requests retries", async () => {
		await seed([
			{ id: "rate-once", times: 1, error: { status: 429, message: "synthetic limit", headers: { "retry-after": "0" } } },
			{ id: "must-not-replay", reply: [{ type: "text", text: "unexpected replay" }] },
		]);
		const selected = models.find((m) => m.id === "sdk/fixture-model");
		assert.ok(selected);
		const result = await runtime
			.streamSimple(
				selected,
				{
					messages: [
						{
							role: "system",
							content: "<eavs_client_contract>\nclaude-agent-v1\n</eavs_client_contract>\nSynthetic rule",
							timestamp: 0,
						},
						{ role: "user", content: "fixture", timestamp: 0 },
					],
				},
				{ maxRetries: 3, maxTokens: 128 }
			)
			.result();
		assert.equal(result.stopReason, "error");
		const observed = await records();
		assert.equal(observed.length, 1);
		assert.equal(observed[0].status, 429);
	});
	await t.test("stream cuts after partial output fail without replay or fabricated completion", async () => {
		await seed([
			{
				id: "cut",
				match: { stream: true },
				reply: [{ type: "text", text: "A synthetic response long enough to span several emitted deltas before interruption." }],
				timing: { chunkDelayMs: 15 },
				fault: { kind: "disconnect", afterChunks: 1 },
			},
		]);
		const stream = runtime.streamSimple(
			model,
			{ messages: [{ role: "user", content: "fixture", timestamp: 0 }] },
			{ maxRetries: 0, maxTokens: 128 }
		);
		let partial = "";
		for await (const event of stream) if (event.type === "text_delta") partial += event.delta;
		const result = await stream.result();
		assert.ok(partial.length > 0);
		assert.equal(result.stopReason, "error");
		assert.equal((await records()).length, 1);
	});
	await t.test("client cancellation interrupts an upstream stall", async () => {
		await seed([
			{
				id: "stall",
				match: { stream: true },
				reply: [{ type: "text", text: "A synthetic response long enough to span several emitted deltas before cancellation." }],
				timing: { chunkDelayMs: 15 },
				fault: { kind: "stall", afterChunks: 1, stallMs: 5000 },
			},
		]);
		const controller = new AbortController();
		const stream = runtime.streamSimple(
			model,
			{ messages: [{ role: "user", content: "fixture", timestamp: 0 }] },
			{ maxRetries: 0, maxTokens: 128, signal: controller.signal }
		);
		for await (const event of stream) if (event.type === "text_delta") controller.abort();
		assert.equal((await stream.result()).stopReason, "aborted");
		let observed = await records();
		for (let i = 0; i < 50 && observed[0]?.delivery === "pending"; i++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			observed = await records();
		}
		assert.equal(observed.length, 1);
		assert.equal(observed[0].delivery, "client_aborted");
	});
	await t.test("denied gateway authentication creates zero emulator calls", async () => {
		await seed([{ id: "never", reply: [{ type: "text", text: "must not be reached" }] }]);
		const response = await fetch(`${gateway}/chat/v1/chat/completions`, {
			method: "POST",
			headers: { authorization: "Bearer eavs-invalid-fixture", "content-type": "application/json" },
			body: JSON.stringify({ model: "fixture-model", messages: [{ role: "user", content: "fixture" }] }),
		});
		assert.equal(response.status, 401);
		const denied = await fetch(`${gateway}/chat/v1/chat/completions`, {
			method: "POST",
			headers: { authorization: `Bearer ${restricted}`, "content-type": "application/json" },
			body: JSON.stringify({ model: "fixture-model", messages: [{ role: "user", content: "fixture" }] }),
		});
		assert.equal(denied.status, 403);
		assert.equal((await records()).length, 0);
	});
});
