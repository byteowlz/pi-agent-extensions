import { performance } from "node:perf_hooks";
import type { PrivateUiOwner } from "../runtime-interactions/private-ui.js";

/** One request's deadline, session-generation fence and immutable controller binding.
 * The window bounds the whole multi-step interaction; each prompt still honors the
 * runtime-interactions protected-prompt cap of two minutes. */
export const PROMPT_TIMEOUT_CAP = 120_000;
export const SCOPE_WINDOW_CAP = 600_000;
export class CredentialScope {
	readonly signal: AbortSignal;
	private wallDeadline: number;
	private monoDeadline: number;
	private timeout: AbortSignal;
	private owner: PrivateUiOwner | undefined;
	private lost = () => this.controller.abort();
	constructor(
		lifetime: AbortSignal,
		private controller: AbortController,
		external: AbortSignal | undefined,
		private current: () => boolean,
		windowMs = 120_000
	) {
		if (!Number.isInteger(windowMs) || windowMs < 1 || windowMs > SCOPE_WINDOW_CAP) throw new Error("Invalid request window.");
		this.wallDeadline = Date.now() + windowMs;
		this.monoDeadline = performance.now() + windowMs;
		this.timeout = AbortSignal.timeout(windowMs);
		this.signal = AbortSignal.any([lifetime, controller.signal, this.timeout, ...(external ? [external] : [])]);
	}
	get expired() {
		return this.timeout.aborted || Date.now() >= this.wallDeadline || performance.now() >= this.monoDeadline;
	}
	get cancelled() {
		return this.signal.aborted || !this.current();
	}
	check = () => {
		if (this.expired || this.cancelled) throw new Error("Credential request invalidated.");
	};
	remaining() {
		this.check();
		return Math.max(1, Math.floor(Math.min(this.wallDeadline - Date.now(), this.monoDeadline - performance.now())));
	}
	bind = (owner: PrivateUiOwner) => {
		if (this.owner && this.owner.key !== owner.key) {
			this.lost();
			return;
		}
		if (!this.owner) {
			this.owner = owner;
			if (owner.signal.aborted) this.lost();
			else owner.signal.addEventListener("abort", this.lost, { once: true });
		}
	};
	local(fallback: PrivateUiOwner) {
		if (!this.owner) this.bind(fallback);
	}
	custody(fallback: PrivateUiOwner) {
		this.check();
		return this.owner ?? fallback;
	}
	close() {
		this.owner?.signal.removeEventListener("abort", this.lost);
		this.controller.abort();
	}
}
