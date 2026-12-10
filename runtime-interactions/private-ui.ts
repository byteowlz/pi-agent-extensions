import type { ProtectedAnswer, ProtectedOwner, ProtectedPrompt, ProtectedResult } from "./protected-prompts.js";
import { validProtectedAnswer, validProtectedPrompt } from "./protected-prompts.js";

/** Pi bridge adapter only. Semantic presentation is canonical and host-neutral. */
export const PRIVATE_UI_EVENT = "pi-tui-rpc:private-ui/v1";
export const PRIVATE_UI_CAPABILITY = "private_human_ui_v1";
export const PRIVATE_CONTROL_EVENT = "pi-tui-rpc:private-control/v1";
export const PRIVATE_CONTROL_CAPABILITY = "private_human_ui_control_v1";

/** Trusted in-process dispatch only. Domains MUST return value-free metadata, never private answers. */
export interface PrivateControlCall<Context = unknown> {
	namespace: string;
	action: string;
	params: Record<string, unknown>;
	context: Context;
	signal: AbortSignal;
	owner: PrivateUiOwner;
	response?: Promise<unknown>;
}

export type PrivatePrompt = ProtectedPrompt;
export type PrivateAnswer = ProtectedAnswer;
export type PrivateUiResult = ProtectedResult;
export type PrivateUiOwner = ProtectedOwner;
export interface PrivateUiCall {
	prompt: PrivatePrompt;
	signal: AbortSignal;
	local: (signal: AbortSignal) => Promise<PrivateUiResult>;
	/** Host-only, never a wire field. A custody cache must not cross controller identities. */
	onOwner?: (owner: PrivateUiOwner) => void;
	/** Assigned synchronously by the active transport, never serialized/broadcast. */
	response?: Promise<PrivateUiResult>;
}
export interface PrivateUiEvents {
	emit(event: string, value: unknown): void;
}

/** Personal bridge presentation frames, separate from the generated Core authority DTOs. */
export type PrivateUiClientFrame =
	| { type: "private_ui_attach"; version: 1; secretInput: true }
	| { type: "private_ui_claim"; requestId: string; presentationId: string }
	| { type: "private_ui_answer"; requestId: string; presentationId: string; answer: PrivateAnswer }
	| { type: "private_ui_control"; version: 1; namespace: string; action: string; params: Record<string, unknown> };
export interface PrivateUiRequestFrame {
	type: "private_ui_request";
	version: 1;
	requestId: string;
	presentationId: string;
	controller: "tui" | "remote";
	expiresAt: number;
	prompt: PrivatePrompt;
}
export interface PrivateUiStatusFrame {
	type: "private_ui_status";
	version: 1;
	status:
		| "attached"
		| "unsupported"
		| "not_attached"
		| "stale"
		| "expired"
		| "not_controller"
		| "claimed"
		| "invalid_answer"
		| "accepted"
		| "busy"
		| "invalid_request";
}
export type PrivateUiServerFrame =
	| { type: "private_ui_control_started"; version: 1; operationId: string }
	| { type: "private_ui_control_result"; version: 1; operationId: string; result: unknown }
	| PrivateUiRequestFrame
	| PrivateUiStatusFrame
	| {
			type: "private_ui_closed";
			version: 1;
			requestId: string;
			presentationId: string;
			status: "answered" | "cancelled" | "expired" | "unavailable";
	  };

/** The TUI and remote clients answer the same presentation; the domain interprets consent. */
export async function presentPrivateUi(
	events: PrivateUiEvents | undefined,
	call: Omit<PrivateUiCall, "response">
): Promise<PrivateUiResult> {
	if (call.signal.aborted || !validPrivatePrompt(call.prompt)) return { kind: "cancel" };
	const pending: PrivateUiCall = { ...call, prompt: structuredClone(call.prompt) };
	events?.emit(PRIVATE_UI_EVENT, pending);
	const answer = await (pending.response ?? call.local(call.signal));
	return call.signal.aborted ? { kind: "cancel" } : answer;
}

export function validPrivatePrompt(value: unknown): value is PrivatePrompt {
	return validProtectedPrompt(value);
}
export function validPrivateAnswer(value: unknown, prompt: PrivatePrompt): value is PrivateAnswer {
	return validProtectedAnswer(value, prompt);
}
