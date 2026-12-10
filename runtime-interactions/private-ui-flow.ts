import { type PrivatePrompt, type PrivateUiEvents, type PrivateUiResult, presentPrivateUi } from "./private-ui.js";
import { type ProtectedOwner, ProtectedPromptFlow } from "./protected-prompts.js";

/** Pi TUI/RPC adapter for the host-neutral flow; no domain policy in this adapter. */
export class PrivateUiFlow {
	private flow: ProtectedPromptFlow;
	private localOwner: ProtectedOwner;
	constructor(
		private events: PrivateUiEvents | undefined,
		external?: AbortSignal,
		lifetime?: AbortSignal,
		private expectedOwner?: ProtectedOwner
	) {
		const outside = expectedOwner ? AbortSignal.any([expectedOwner.signal, ...(external ? [external] : [])]) : external;
		this.flow = new ProtectedPromptFlow(outside, lifetime);
		this.localOwner = { key: {}, signal: this.flow.signal };
	}
	get signal() {
		return this.flow.signal;
	}
	check() {
		this.flow.check();
	}
	ask(prompt: PrivatePrompt, local: (signal: AbortSignal) => Promise<PrivateUiResult>): Promise<PrivateUiResult> {
		return this.flow.ask(prompt, (call) => {
			let owned = false;
			return presentPrivateUi(this.events, {
				...call,
				onOwner: (owner) => {
					if (this.expectedOwner && owner.key !== this.expectedOwner.key) {
						this.close();
						this.check();
					}
					owned = true;
					call.onOwner(owner);
				},
				local: (signal) => {
					if (this.expectedOwner) return Promise.resolve({ kind: "unavailable" } as const);
					if (!owned) call.onOwner(this.localOwner);
					this.check();
					return local(signal);
				},
			});
		});
	}
	close() {
		this.flow.close();
	}
}

/** Prompt metadata cannot carry terminal controls. Never use this to normalize secrets. */
export function privatePromptText(value: string): string {
	return value.replace(/[\p{Cc}\p{Cf}]/gu, " ");
}
