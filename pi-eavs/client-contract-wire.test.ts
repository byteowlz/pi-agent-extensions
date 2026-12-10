import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryCredentialStore, InMemoryModelsStore, type ProviderStreams } from "@earendil-works/pi-ai";
import { anthropicMessagesApi, openAICompletionsApi, openAIResponsesApi } from "@earendil-works/pi-ai/compat";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { eavsProvider } from "./provider.js";

test("real Pi serialization emits the adapter envelope; absent or rewritten preparation never reaches transport", async () => {
	const origin = "https://gateway.example";
	const captured: Record<string, unknown>[] = [];
	const mockFetch: typeof fetch = async (input, init) => {
		captured.push((await new Request(input, init).json()) as Record<string, unknown>);
		return new Response(JSON.stringify({ error: { type: "invalid_request_error", message: "offline fixture" } }), {
			status: 400,
			headers: { "content-type": "application/json" },
		});
	};
	const wrap = (api: ProviderStreams): ProviderStreams => ({
		stream: (m, c, o) => api.stream(m, c, { ...o, fetch: mockFetch }),
		streamSimple: (m, c, o) => api.streamSimple(m, c, { ...o, fetch: mockFetch }),
	});
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("eavs", async () => ({ type: "api_key", key: "eavs-synthetic", env: { EAVS_SERVER: origin } }));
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
						id: "sdk",
						api: "anthropic-messages",
						operation: "chat",
						base_path: "/sdk/v1",
						request_path: "/sdk/v1/messages",
						client_contract: "claude-agent-v1",
						models: [
							{
								id: "fixture",
								name: "Fixture",
								reasoning: false,
								input: ["text"],
								context_window: 4096,
								max_tokens: 128,
								pricing: null,
							},
						],
					},
				],
			}),
			apis: {
				"anthropic-messages": wrap(anthropicMessagesApi()),
				"openai-responses": openAIResponsesApi(),
				"openai-completions": openAICompletionsApi(),
			},
		})
	);
	await runtime.refresh({ providers: ["eavs"], allowNetwork: true, force: true });
	const models = await runtime.getAvailable("eavs");
	assert.equal(models.length, 1);
	const marker = "<eavs_client_contract>\nclaude-agent-v1\n</eavs_client_contract>\nMy project rule";
	const context = (system: string) => ({
		messages: [
			{ role: "system" as const, content: system, timestamp: 0 },
			{ role: "user" as const, content: "hello", timestamp: 0 },
		],
	});
	const first = await runtime.streamSimple(models[0], context(marker), { maxRetries: 0 }).result();
	assert.equal(captured.length, 1, first.errorMessage);
	const metadata = captured[0].metadata as { eavs_client: { contract: string; instructions: string[] } };
	assert.equal(metadata.eavs_client.contract, "claude-agent-v1");
	assert.deepEqual(metadata.eavs_client.instructions, [marker]);
	await runtime.streamSimple(models[0], context("unprepared"), { maxRetries: 0 }).result();
	assert.equal(captured.length, 1);
	await runtime
		.streamSimple(models[0], context(marker), {
			maxRetries: 0,
			onPayload: (payload) => ({ ...(payload as Record<string, unknown>), system: "overwritten after preparation" }),
		})
		.result();
	assert.equal(captured.length, 1, "later request instrumentation cannot bypass contract preparation");
});
