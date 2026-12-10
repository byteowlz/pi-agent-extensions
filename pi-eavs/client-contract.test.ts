import assert from "node:assert/strict";
import { test } from "node:test";
import { projectCatalog, restoreCatalog } from "./catalog.js";
import { CLAUDE_AGENT_CONTRACT, adaptPayload, preparePrompt } from "./client-contract.js";

function catalog(contract: unknown) {
	return {
		schema_version: 1,
		scope: "key-filtered-chat-candidates",
		providers: [
			{
				id: "claude-local",
				api: "anthropic-messages",
				operation: "chat",
				base_path: "/claude-local/v1",
				request_path: "/claude-local/v1/messages",
				client_contract: contract,
				models: [
					{
						id: "fixture",
						name: "Fixture",
						reasoning: false,
						input: ["text"],
						context_window: 4096,
						max_tokens: 256,
						pricing: null,
					},
				],
			},
		],
	};
}

test("an unknown required client contract is not silently treated as ordinary Anthropic", () => {
	assert.throws(() => projectCatalog("https://gateway.example", catalog("future-contract-v9")));
});

test("required adapter survives discovery and persisted catalog restoration", () => {
	const projected = projectCatalog("https://gateway.example", catalog(CLAUDE_AGENT_CONTRACT));
	assert.equal(projected.models[0].eavsClientContract, CLAUDE_AGENT_CONTRACT);
	assert.equal(restoreCatalog("https://gateway.example", projected.models)[0].eavsClientContract, CLAUDE_AGENT_CONTRACT);
	const bad = structuredClone(projected.models);
	bad[0].eavsClientContract = "unknown" as typeof CLAUDE_AGENT_CONTRACT;
	assert.throws(() => restoreCatalog("https://gateway.example", bad));
});

test("prompt adaptation preserves custom roles, user rules, context, skills and tool selection", () => {
	const options = {
		cwd: "/synthetic/project",
		customPrompt: "My own role",
		appendSystemPrompt: "Never change my policy",
		promptGuidelines: ["Keep this rule"],
		toolGuidelines: { read: ["Keep read guidance"] },
		selectedTools: ["read", "edit"],
		contextFiles: [{ path: "AGENTS.md", content: "Project policy" }],
		sections: { user_policy: "Private instruction" },
	};
	const before = structuredClone(options);
	preparePrompt(options);
	assert.equal(options.customPrompt, before.customPrompt);
	assert.deepEqual(options.selectedTools, before.selectedTools);
	assert.deepEqual(options.contextFiles, before.contextFiles);
	assert.equal(options.appendSystemPrompt, before.appendSystemPrompt);
	assert.equal(options.sections.user_policy, before.sections.user_policy);
	assert.deepEqual(options.promptGuidelines, before.promptGuidelines);
	assert.throws(() => preparePrompt({ cwd: "/fixture", forceSystemPrompt: "opaque full replacement" }));
	const conflict = {
		cwd: "/fixture",
		promptGuidelines: ["Keep this rule"],
		sections: { eavs_client_rules: "Already owned" },
	};
	const snapshot = structuredClone(conflict);
	assert.throws(() => preparePrompt(conflict));
	assert.deepEqual(conflict, snapshot, "failed preparation must not partly replace the protected prompt");
});

test("Pi-owned default scaffold changes without dropping user or tool guidelines", () => {
	const options: Parameters<typeof preparePrompt>[0] = {
		cwd: "/fixture",
		promptGuidelines: ["Require approval"],
		toolGuidelines: { edit: ["Read before editing"] },
	};
	preparePrompt(options);
	assert.ok(options.customPrompt?.includes("client harness"));
	assert.equal(options.sections?.eavs_client_rules, "Require approval\nedit: Read before editing");
	assert.equal(options.sections?.eavs_client_contract, CLAUDE_AGENT_CONTRACT);
});

test("final native payload hands off exact instructions and leaves tools and messages unchanged", () => {
	const payload = {
		system: [{ type: "text", text: "<eavs_client_contract>\nclaude-agent-v1\n</eavs_client_contract>\nMy rules" }],
		tools: [{ name: "read", input_schema: { type: "object" } }],
		messages: [{ role: "user", content: "hello" }],
		metadata: { user_id: "synthetic-id" },
	};
	const result = adaptPayload(payload) as typeof payload & {
		metadata: { eavs_client: { instructions: string[]; tool_mode: string } };
	};
	assert.deepEqual(result.tools, payload.tools);
	assert.deepEqual(result.messages, payload.messages);
	assert.deepEqual(result.metadata.eavs_client.instructions, [payload.system[0].text]);
	assert.equal(result.metadata.eavs_client.tool_mode, "client-executed");
	assert.equal(result.metadata.user_id, "synthetic-id");
	assert.equal("eavs_client" in payload.metadata, false, "no mutation of caller payload");
	assert.throws(() => adaptPayload({ system: "unprepared" }));
	assert.throws(() => adaptPayload(result), /metadata_conflict/);
});
