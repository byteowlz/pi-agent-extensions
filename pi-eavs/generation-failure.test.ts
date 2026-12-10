import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgentLoop } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	InMemoryCredentialStore,
	InMemoryModelsStore,
	type Message,
	type ProviderStreams,
	isRetryableAssistantError,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi, openAICompletionsApi, openAIResponsesApi } from "@earendil-works/pi-ai/compat";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { eavsProvider as sourceProvider } from "./provider.js";

const { eavsProvider }: { eavsProvider: typeof sourceProvider } = process.env.EAVS_TEST_PROVIDER_SOURCE
	? await import(process.env.EAVS_TEST_PROVIDER_SOURCE)
	: { eavsProvider: sourceProvider };

const origin = "https://fixture.invalid";
const id = "google/gemini-fixture";
const user = { role: "user" as const, content: "Synthetic fixture only", timestamp: 0 };
const usage = { prompt_tokens: 50, completion_tokens: 256, total_tokens: 306 };

function chunk(delta: unknown, finish: string | null = null, native?: string) {
	return {
		id: "synthetic-generation",
		object: "chat.completion.chunk",
		model: id,
		choices: [{ index: 0, delta, finish_reason: finish, ...(native ? { native_finish_reason: native } : {}) }],
	};
}

async function fixture(chunks: unknown[]) {
	const requests: Record<string, unknown>[] = [];
	const mockFetch: typeof fetch = async (input, init) => {
		const request = new Request(input, init);
		assert.equal(new URL(request.url).origin, origin);
		requests.push((await request.json()) as Record<string, unknown>);
		return new Response(`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`, {
			headers: { "content-type": "text/event-stream" },
		});
	};
	const wrap = (api: ProviderStreams): ProviderStreams => ({
		stream: (m, c, o) => api.stream(m, c, { ...o, fetch: mockFetch }),
		streamSimple: (m, c, o) => api.streamSimple(m, c, { ...o, fetch: mockFetch }),
	});
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("eavs", async () => ({
		type: "api_key",
		key: "eavs-synthetic-finish",
		env: { EAVS_SERVER: origin },
	}));
	const runtime = await ModelRuntime.create({
		credentials,
		modelsPath: null,
		modelsStore: new InMemoryModelsStore(),
		refreshOnCreate: false,
	});
	runtime.registerNativeProvider(
		eavsProvider({
			fetchCatalog: async () => ({
				schema_version: 1,
				scope: "key-filtered-chat-candidates",
				providers: [
					{
						id: "openrouter",
						api: "openai-completions",
						operation: "chat",
						base_path: "/openrouter/v1",
						request_path: "/openrouter/v1/chat/completions",
						metadata_source: "operator_declaration",
						models: [
							{
								id,
								name: "Synthetic model",
								reasoning: true,
								input: ["text"],
								context_window: 8192,
								max_tokens: 1024,
								pricing: null,
							},
						],
					},
				],
			}),
			apis: {
				"openai-completions": wrap(openAICompletionsApi()),
				"openai-responses": wrap(openAIResponsesApi()),
				"anthropic-messages": wrap(anthropicMessagesApi()),
			},
		})
	);
	await runtime.refresh({ providers: ["eavs"], allowNetwork: true, force: true });
	const [model] = await runtime.getAvailable("eavs");
	assert.ok(model);
	return { runtime, model, requests };
}

test("native malformed stop is an error with retained usage and one request, not an empty success", async () => {
	const chunks = [chunk({}, "stop", "MALFORMED_RESPONSE"), { id: "synthetic-generation", choices: [], usage }];
	const { runtime, model, requests } = await fixture(chunks);
	const observed: unknown[] = [];
	const stream = runtime.streamSimple(
		model,
		{ messages: [user] },
		{
			onProviderStreamEvent: async (event) => {
				observed.push(event);
			},
		}
	);
	const events = [];
	for await (const event of stream) events.push(event);
	const result = await stream.result();
	assert.equal(result.stopReason, "error");
	assert.match(result.errorMessage ?? "", /MALFORMED_RESPONSE/);
	assert.equal(result.rawStopReason, "MALFORMED_RESPONSE");
	assert.equal(result.usage.output, 256);
	assert.equal(result.responseId, "synthetic-generation");
	assert.equal(result.model, `openrouter/${id}`);
	assert.equal(isRetryableAssistantError(result), false, "accepted failed work must not trigger Pi regeneration");
	assert.equal(requests.length, 1);
	assert.equal(observed.length, 2, "caller instrumentation receives every original parsed chunk");
	assert.equal(events.filter((e) => e.type === "done").length, 0);
	assert.equal(events.filter((e) => e.type === "error").length, 1);
});

test("empty accepted completion without native metadata reports uncertainty rather than claiming malformed", async () => {
	const { runtime, model, requests } = await fixture([{ ...chunk({}, "stop"), usage }]);
	const result = await runtime.streamSimple(model, { messages: [user] }, { maxRetries: 0 }).result();
	assert.equal(result.stopReason, "error");
	assert.match(result.errorMessage ?? "", /EAVS_EMPTY_COMPLETION/);
	assert.ok(!result.errorMessage?.includes("MALFORMED_RESPONSE"));
	assert.equal(result.rawStopReason, "stop");
	assert.equal(result.usage.output, 256);
	assert.equal(isRetryableAssistantError(result), false);
	assert.equal(requests.length, 1);
});

for (const mode of ["stream", "streamSimple"] as const) {
	for (const native of ["MALFORMED_FUNCTION_CALL", "network_error"] as const) {
		test(`${mode}: ${native} with partial text retains content/usage without automatic regeneration`, async () => {
			const { runtime, model, requests } = await fixture([
				chunk({ content: "partial fixture" }),
				chunk({}, "stop", native),
				{ choices: [], usage },
			]);
			const result = await runtime[mode](model, { messages: [user] }, { maxRetries: 0 }).result();
			assert.equal(result.stopReason, "error");
			assert.equal(result.rawStopReason, native);
			assert.equal(result.content.find((b) => b.type === "text")?.text, "partial fixture");
			assert.equal(result.usage.output, 256);
			assert.equal(isRetryableAssistantError(result), false);
			assert.equal(requests.length, 1);
		});
	}
}

test("signed reasoning-only stop is distinct from native malformed; length checkpoints remain length", async () => {
	const detail = { type: "reasoning.encrypted", format: "google-gemini-v1", data: "synthetic-only" };
	for (const finish of ["stop", "length"] as const) {
		const { runtime, model, requests } = await fixture([chunk({ reasoning_details: [detail] }), { ...chunk({}, finish), usage }]);
		const result = await runtime.streamSimple(model, { messages: [user] }, { maxRetries: 0 }).result();
		assert.equal(result.stopReason, finish === "stop" ? "error" : "length");
		assert.equal(result.content[0]?.type, "thinking");
		if (finish === "stop") {
			assert.match(result.errorMessage ?? "", /EAVS_REASONING_ONLY_COMPLETION/);
			assert.ok(!result.errorMessage?.includes("MALFORMED_RESPONSE"));
			assert.equal(isRetryableAssistantError(result), false);
		}
		assert.equal(requests.length, 1);
	}
});

test("same route replays opaque reasoning exactly; model/provider/API switches still strip it", async () => {
	const detail = { type: "reasoning.encrypted", format: "google-gemini-v1", data: "synthetic-opaque-signature" };
	for (const mode of ["stream", "streamSimple"] as const) {
		for (const change of ["same", "model", "provider", "api"] as const) {
			const { runtime, model, requests } = await fixture([{ ...chunk({ content: "fixture answer" }, "stop"), usage }]);
			const previous: AssistantMessage = {
				role: "assistant",
				provider: change === "provider" ? "other" : "eavs",
				api: change === "api" ? "openai-responses" : "openai-completions",
				model: change === "model" ? "openrouter/other-model" : model.id,
				content: [
					{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify([detail]) },
					{ type: "toolCall", id: "fixture-call", name: "fixture_tool", arguments: { value: 7 } },
				],
				stopReason: "toolUse",
				timestamp: 0,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
			const before = structuredClone(previous);
			const result = await runtime[mode](
				model,
				{
					messages: [
						user,
						previous,
						{
							role: "toolResult",
							toolCallId: "fixture-call",
							toolName: "fixture_tool",
							content: [{ type: "text", text: "synthetic tool result" }],
							isError: false,
							timestamp: 0,
						},
					],
				},
				{ maxRetries: 0 }
			).result();
			assert.equal(result.stopReason, "stop", result.errorMessage);
			const body = requests[0] as {
				model: string;
				messages: {
					role: string;
					reasoning_details?: unknown;
					tool_calls?: { id: string; function: { name: string; arguments: string } }[];
				}[];
			};
			assert.equal(body.model, id);
			const assistant = body.messages.find((m) => m.role === "assistant");
			assert.deepEqual(assistant?.reasoning_details, change === "same" ? [detail] : undefined, `${mode}/${change}`);
			assert.equal(assistant?.tool_calls?.[0].id, "fixture-call");
			assert.equal(assistant?.tool_calls?.[0].function.name, "fixture_tool");
			assert.equal(assistant?.tool_calls?.[0].function.arguments, '{"value":7}');
			assert.deepEqual(previous, before, "dispatch must not mutate persisted assistant history");
			assert.equal(requests.length, 1);
		}
	}
});

test("malformed tool response ends the real agent loop without tool execution or a second request", async () => {
	const { runtime, model, requests } = await fixture([
		chunk({ content: "partial fixture" }),
		chunk({
			tool_calls: [{ index: 0, id: "fixture-call", type: "function", function: { name: "fixture_tool", arguments: "{}" } }],
		}),
		chunk({}, "tool_calls", "MALFORMED_FUNCTION_CALL"),
		{ choices: [], usage },
	]);
	let executions = 0;
	const events: string[] = [];
	const messages = await runAgentLoop(
		[user],
		{
			messages: [],
			tools: [
				{
					name: "fixture_tool",
					label: "Fixture",
					description: "Synthetic only",
					parameters: { type: "object", properties: {} },
					execute: async () => {
						executions++;
						return { content: [{ type: "text", text: "unused" }], details: {} };
					},
				},
			],
		},
		{
			model,
			convertToLlm: async (messages) =>
				messages.filter(
					(message): message is Message =>
						message.role === "user" || message.role === "assistant" || message.role === "system" || message.role === "toolResult"
				),
		},
		async (event) => {
			events.push(event.type);
		},
		undefined,
		(_model, context, options) => runtime.streamSimple(model, context, { ...options, maxRetries: 0 })
	);
	const result = messages.at(-1) as AssistantMessage;
	assert.equal(result.stopReason, "error");
	assert.equal(result.rawStopReason, "MALFORMED_FUNCTION_CALL");
	assert.equal(result.usage.output, 256);
	assert.equal(executions, 0);
	assert.equal(events.at(-1), "agent_end");
	assert.equal(events.includes("tool_execution_start"), false);
	assert.equal(requests.length, 1);
});

test("native failures do not poison the next request on the same provider", async () => {
	const chunks = [{ ...chunk({}, "stop", "MALFORMED_RESPONSE"), usage }];
	const { runtime, model, requests } = await fixture(chunks);
	const failed = await runtime.streamSimple(model, { messages: [user] }).result();
	assert.equal(failed.stopReason, "error");
	chunks.splice(0, chunks.length, { ...chunk({ content: "fresh fixture" }, "stop"), usage });
	const next = await runtime.streamSimple(model, { messages: [user] }).result();
	assert.equal(next.stopReason, "stop");
	assert.equal(next.errorMessage, undefined);
	assert.equal(requests.length, 2);
});

test("native reason on the root is observed; unknown values never leak or override a normal reply", async () => {
	for (const native of ["MALFORMED_RESPONSE", "synthetic-untrusted-opaque-value"] as const) {
		const { runtime, model, requests } = await fixture([
			{ ...chunk({ content: "fixture answer" }, "stop"), native_finish_reason: native, usage },
		]);
		const result = await runtime.streamSimple(model, { messages: [user] }, { maxRetries: 0 }).result();
		assert.equal(result.stopReason, native === "MALFORMED_RESPONSE" ? "error" : "stop");
		assert.ok(!result.errorMessage?.includes("synthetic-untrusted-opaque-value"));
		assert.equal(requests.length, 1);
	}
});

test("cancellation remains aborted even when a native failure was observed", async () => {
	const { runtime, model, requests } = await fixture([{ ...chunk({}, "stop", "MALFORMED_RESPONSE"), usage }]);
	const abort = new AbortController();
	const result = await runtime
		.streamSimple(
			model,
			{ messages: [user] },
			{
				maxRetries: 0,
				signal: abort.signal,
				onProviderStreamEvent: () => abort.abort(),
			}
		)
		.result();
	assert.equal(result.stopReason, "aborted");
	assert.equal(requests.length, 1);
});
