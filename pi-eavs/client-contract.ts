import type { BuildSystemPromptOptions, ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const CLAUDE_AGENT_CONTRACT = "claude-agent-v1" as const;
export type ClientContract = typeof CLAUDE_AGENT_CONTRACT;
const SECTION = "eavs_client_contract";
const MARKER = `<${SECTION}>\n${CLAUDE_AGENT_CONTRACT}\n</${SECTION}>`;
const PREFIX = "Use the tools supplied by the client harness. Tool execution and approval remain with the client.";
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** A required unknown contract is an incompatibility, never ordinary API traffic. */
export function clientContract(value: unknown, api: unknown): ClientContract | undefined {
	if (value === undefined) return;
	if (value !== CLAUDE_AGENT_CONTRACT || api !== "anthropic-messages")
		throw new Error("EAVS client_contract_unsupported: update the local adapter; no request was sent.");
	return value;
}

/** Change only Pi-owned default scaffolding through its public structured options.
 * User prompts, context, skills, sections and tool selection remain owned by Pi. */
export function preparePrompt(options: BuildSystemPromptOptions): void {
	if (options.forceSystemPrompt !== undefined)
		throw new Error("EAVS client_contract_prompt_opaque: a forced prompt cannot be adapted safely.");
	const sections = { ...options.sections };
	if (sections[SECTION] !== undefined && sections[SECTION] !== CLAUDE_AGENT_CONTRACT)
		throw new Error("EAVS client_contract_section_conflict");
	if (!options.customPrompt) {
		const rules = [
			...(options.promptGuidelines ?? []),
			...Object.entries(options.toolGuidelines ?? {}).flatMap(([name, values]) => values.map((v) => `${name}: ${v}`)),
		];
		if (rules.length) {
			if (sections.eavs_client_rules !== undefined) throw new Error("EAVS client_contract_section_conflict");
			sections.eavs_client_rules = rules.join("\n");
		}
		options.customPrompt = PREFIX;
	}
	options.sections = { ...sections, [SECTION]: CLAUDE_AGENT_CONTRACT };
}

/** The final payload is used after all caller onPayload transformations. No text
 * is stripped, tool renamed, credential resolved or remote code executed here. */
export function adaptPayload(payload: unknown): unknown {
	if (!record(payload)) throw new Error("EAVS client_contract_payload_invalid");
	const system =
		typeof payload.system === "string"
			? [payload.system]
			: Array.isArray(payload.system)
				? payload.system.map((block) => {
						if (!record(block) || block.type !== "text" || typeof block.text !== "string")
							throw new Error("EAVS client_contract_system_invalid");
						return block.text;
					})
				: [];
	if (!system.some((text) => text.includes(MARKER)))
		throw new Error("EAVS client_contract_prompt_unprepared: restart the turn with the eavs Pi adapter.");
	if (system.length > 128 || system.reduce((n, text) => n + Buffer.byteLength(text), 0) > 1024 * 1024)
		throw new Error("EAVS client_contract_prompt_limit");
	if (payload.metadata !== undefined && !record(payload.metadata)) throw new Error("EAVS client_contract_metadata_invalid");
	const metadata = (payload.metadata ?? {}) as Record<string, unknown>;
	if (metadata.eavs_client !== undefined) throw new Error("EAVS client_contract_metadata_conflict");
	return {
		...payload,
		metadata: {
			...metadata,
			eavs_client: {
				contract: CLAUDE_AGENT_CONTRACT,
				prompt_mode: "runtime-preset-plus-instructions",
				tool_mode: "client-executed",
				instructions: system,
			},
		},
	};
}

export function registerClientContracts(pi: ExtensionAPI): void {
	pi.on("before_agent_start", (event, ctx) => {
		try {
			if (ctx.model?.provider !== "eavs") return;
			const model = ctx.model as typeof ctx.model & { eavsClientContract?: unknown };
			if (clientContract(model.eavsClientContract, model.api)) preparePrompt(event.systemPromptOptions);
		} catch {
			// Pi reports hook exceptions but continues. Abort before any UI work;
			// the independent final-wire adapter still validates the payload.
			ctx.abort();
			ctx.ui.notify("EAVS client contract could not prepare this turn. Refresh the catalog and review prompt settings.", "error");
		}
	});
}
