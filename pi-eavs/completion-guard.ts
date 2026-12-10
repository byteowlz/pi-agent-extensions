import type { AssistantMessageEvent } from "@earendil-works/pi-ai";

const nativeFailures = new Set(["MALFORMED_RESPONSE", "MALFORMED_FUNCTION_CALL", "network_error"]);

/** Per-request observation, not a wire codec or a retry policy. */
export class CompletionGuard {
	private reason?: string;
	errorMessage?: string;

	constructor(private readonly enabled: boolean) {}

	observe(data: unknown): void {
		if (!this.enabled || !data || typeof data !== "object") return;
		const chunk = data as Record<string, unknown>;
		const first: unknown = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
		const choice = first && typeof first === "object" ? (first as Record<string, unknown>) : undefined;
		const reason = choice?.native_finish_reason ?? chunk.native_finish_reason;
		if (typeof reason === "string" && nativeFailures.has(reason)) this.reason ??= reason;
	}

	private emptyCompletion(event: AssistantMessageEvent): string | undefined {
		if (!this.enabled || event.type !== "done" || event.reason !== "stop") return;
		if (event.message.content.some((b) => b.type === "toolCall" || (b.type === "text" && b.text.trim()))) return;
		const kind = event.message.content.some((b) => b.type === "thinking")
			? "EAVS_REASONING_ONLY_COMPLETION"
			: "EAVS_EMPTY_COMPLETION";
		return `${kind}: no answer or tool call. Native failure reason unavailable; not regenerated; reported usage retained.`;
	}

	finish(event: AssistantMessageEvent): AssistantMessageEvent {
		if (event.type !== "done" && event.type !== "error") return event;
		if (event.type === "error" && event.reason === "aborted") return event;
		// Keep the exact code in provenance. Do not turn an accepted generation's
		// native transport failure into Pi's automatically retryable network error.
		const label = this.reason === "network_error" ? "native transport failure" : this.reason;
		this.errorMessage = label
			? `EAVS generation failure: ${label}. Not regenerated; reported usage retained.`
			: this.emptyCompletion(event);
		if (!this.errorMessage) return event;
		const message = event.type === "done" ? event.message : event.error;
		message.stopReason = "error";
		if (this.reason) message.rawStopReason = this.reason;
		message.errorMessage = this.errorMessage;
		return { type: "error", reason: "error", error: message };
	}
}
