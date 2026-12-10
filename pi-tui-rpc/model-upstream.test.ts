import { expect, test } from "bun:test";
import { modelUpstream } from "./model-upstream.js";

test("a gateway model reports the gateway's configured provider id", () => {
	expect(modelUpstream("eavs", "anthropic-api/claude-sonnet-5")).toBe("anthropic-api");
	// Only the first segment: the rest is the model, whoever created it.
	expect(modelUpstream("eavs", "openrouter/google/gemini-4-neon")).toBe("openrouter");
	expect(modelUpstream("eavs", "fhgenie/deepseek-ai/DeepSeek-V4.1-Flash")).toBe("fhgenie");
});

test("non-gateway providers and model names never become an upstream", () => {
	expect(modelUpstream("openai-codex", "gpt-6.1-sol")).toBeUndefined();
	expect(modelUpstream("anthropic", "claude/sonnet")).toBeUndefined();
	expect(modelUpstream("eavs-fhgenie", "nvidia/GLM-5.3")).toBeUndefined();
	expect(modelUpstream("eavs", "claude-sonnet-5")).toBeUndefined();
	expect(modelUpstream("eavs", "/model")).toBeUndefined();
	expect(modelUpstream("eavs", "provider/")).toBeUndefined();
	expect(modelUpstream("eavs", "bad provider/model")).toBeUndefined();
	expect(modelUpstream("eavs", `${"p".repeat(65)}/model`)).toBeUndefined();
	expect(modelUpstream(undefined, "a/b")).toBeUndefined();
	expect(modelUpstream("eavs", undefined)).toBeUndefined();
});
