import { parseArgs } from "node:util";
/** Metadata discovery is human-only. Only the approved single value leaves this flow. */
import type { PrivatePrompt, PrivateUiResult } from "../runtime-interactions/private-ui.js";
import { FlowStopped, askPrivateStep, savedKeyCopy, unlockVault } from "./flow.js";
import { fieldLabel } from "./picker-prompt.js";
import { type SecretRequest, validateRequest } from "./session.js";
import type { SavedField, VaultPicker } from "./vault-picker.js";

export interface SavedPorts {
	signal: AbortSignal;
	check(): void;
	vault(): Promise<Pick<VaultPicker, "call">>;
	ask(prompt: PrivatePrompt): Promise<PrivateUiResult>;
	pick(items: readonly SavedField[], query: string): Promise<SavedField | null>;
	name(suggestion: string): Promise<string | undefined>;
	onName(name: string): void;
	onDraft?(draft: SavedDraft): void;
}
export interface SavedDraft {
	selection: SavedField;
	suggestion: string;
	ttl_seconds?: number;
}
export function parseSavedArgs(args: string): { query: string; ttl_seconds?: number } {
	const parsed = parseArgs({
		args: args.trim().split(/\s+/).filter(Boolean),
		options: { timeout: { type: "string" } },
		allowPositionals: true,
		strict: true,
		tokens: true,
	});
	if (parsed.tokens.filter((token) => token.kind === "option" && token.name === "timeout").length > 1)
		throw new Error("Duplicate timeout.");
	const ttl_seconds = parsed.values.timeout === undefined ? undefined : Number(parsed.values.timeout);
	const query = parsed.positionals;
	validateRequest({ name: "CREDENTIAL_KEY", reason: "Manual saved key", ...(ttl_seconds === undefined ? {} : { ttl_seconds }) });
	const text = query.join(" ");
	if (text.length > 256 || /[\p{Cc}\p{Cf}]/u.test(text)) throw new Error("Invalid search.");
	return { query: text, ...(ttl_seconds === undefined ? {} : { ttl_seconds }) };
}
export function suggestedName(item: SavedField): string {
	if (item.service === "agent" && item.field === "value") {
		try {
			return validateRequest({ name: item.key, reason: "Manual saved key" }).name;
		} catch {
			/* Suggest a safe alias below. */
		}
	}
	let name = `${item.service}_${item.key}_${item.field}`
		.toUpperCase()
		.replace(/[^A-Z0-9_]+/g, "_")
		.replace(/^_+|_+$/g, "");
	if (!/^[A-Z]/.test(name)) name = `KEY_${name}`;
	name = name.slice(0, 64);
	try {
		return validateRequest({ name, reason: "Manual saved key" }).name;
	} catch {
		return "CREDENTIAL_KEY";
	}
}
export function pickerFailureMessage(error: unknown): { message: string; type: "warning" } {
	const text = error instanceof Error ? error.message : "";
	if (text.startsWith("Encrypted credential helper unavailable")) {
		const detail = text.replace(/^Encrypted credential helper unavailable \(|\)\.$/g, "");
		return {
			message: `No key was added. The kyz vault helper did not open (${detail}). A rebuilt helper must support --picker (ready version 2). Existing access is unchanged.`,
			type: "warning",
		};
	}
	if (text.includes("Credential request invalidated") || text.includes("Custody unavailable")) {
		return {
			message: "No key was added. The request window closed or input ownership changed mid-flow. Existing access is unchanged.",
			type: "warning",
		};
	}
	if (error instanceof FlowStopped) {
		if (error.status === "conflict")
			return { message: "The saved field changed while you were choosing. Open /kyz-add again.", type: "warning" };
		if (error.status === "missing") return { message: "No key was added. That saved field no longer exists.", type: "warning" };
		if (error.status === "declined")
			return {
				message: "No key was added. You cancelled, or a prompt or the request window timed out. Existing access is unchanged.",
				type: "warning",
			};
		return {
			message:
				"No key was added. The private unlock or picker prompt could not open here. Run /kyz-add in this Pi TUI while it holds terminal input; a remote input owner without protected prompts cannot show them. Existing access is unchanged.",
			type: "warning",
		};
	}
	return {
		message:
			"No key was added. The kyz vault helper did not open; check that ~/.cargo/bin/kyz-private-helper is the current version. Existing access is unchanged.",
		type: "warning",
	};
}

export async function addSavedCredential(args: string, ports: SavedPorts): Promise<{ request: SecretRequest; value: string }> {
	const options = parseSavedArgs(args);
	const vault = await unlockVault(ports, {
		kind: "secret",
		title: "Unlock your kyz vault",
		message:
			"Enter your vault password to choose a saved field. The list shows names, never values. You will approve access to one field next. This private unlock lasts up to five minutes.",
		maxBytes: 16_384,
		timeoutMs: 120_000,
	});
	const catalog = await vault.call({ op: "catalog" }, ports.signal);
	ports.check();
	if (catalog.status !== "catalog") throw new FlowStopped("unavailable");
	const selected = await ports.pick(catalog.items, options.query);
	ports.check();
	if (!selected) throw new FlowStopped("declined");
	if (
		!catalog.items.some(
			(item) =>
				item.service === selected.service &&
				item.key === selected.key &&
				item.field === selected.field &&
				item.revision === selected.revision
		)
	)
		throw new FlowStopped("unavailable");
	const suggestion = suggestedName(selected);
	const draft = { selection: selected, suggestion, ttl_seconds: options.ttl_seconds };
	ports.onDraft?.(draft);
	return await approveSavedSelection(ports, draft);
}
/** Shared tail: propose the alias, require explicit approval, then one revision-bound read. */
export async function approveSavedSelection(
	ports: Pick<SavedPorts, "ask" | "check" | "signal" | "vault" | "name" | "onName">,
	draft: SavedDraft
): Promise<{ request: SecretRequest; value: string }> {
	const typed = await ports.name(draft.suggestion);
	ports.check();
	if (typed === undefined) throw new FlowStopped("declined");
	const request = validateRequest({
		name: typed.trim() || draft.suggestion,
		reason: "Key chosen manually for this session.",
		...(draft.ttl_seconds === undefined ? {} : { ttl_seconds: draft.ttl_seconds }),
	});
	ports.onName(request.name);
	ports.check();
	const copy = savedKeyCopy(request, false);
	const approval = await askPrivateStep(ports, {
		...copy,
		kind: "choice",
		message: `Selected field: ${fieldLabel(draft.selection)}. ${copy.message} This replaces any current ${request.name} value for future commands only.`,
		timeoutMs: 120_000,
	});
	if (approval.kind !== "choice" || approval.id !== "allow") throw new FlowStopped("declined");
	const vault = await ports.vault();
	const response = await vault.call({ op: "select", selection: draft.selection }, ports.signal);
	ports.check();
	if (response.status === "conflict") throw new FlowStopped("conflict");
	if (response.status === "absent") throw new FlowStopped("missing");
	if (response.status !== "value" || response.revision !== draft.selection.revision) throw new FlowStopped("unavailable");
	return { request, value: response.value };
}
