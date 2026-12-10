import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
	type PrivateUiCall,
	type PrivateUiOwner,
	type PrivateUiRequestFrame,
	type PrivateUiResult,
	type PrivateUiServerFrame,
	type PrivateUiStatusFrame,
	validPrivateAnswer,
	validPrivatePrompt,
} from "../runtime-interactions/private-ui.js";

import { PrivateOwners } from "./private-owners.js";

type Send = (clientId: string, frame: PrivateUiServerFrame) => void;
interface Pending {
	id: string;
	presentationId: string;
	call: PrivateUiCall;
	controller: string | null;
	localAbort: AbortController;
	expiresAt: number;
	issuedAt: number;
	monoDeadline: number;
	finish(answer: PrivateUiResult, status: "answered" | "cancelled" | "expired" | "unavailable"): void;
}
/** A protected prompt waiting for the human: kind, title and expiry only, never the message or a value. */
export interface WaitingPrompt {
	kind: PrivateUiRequestFrame["prompt"]["kind"];
	title: string;
	expiresAt: number;
}
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const exact = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).every((k) => keys.includes(k));

/** Connection-bound presentation only. It does not authenticate owners or issue grants. */
export class PrivateUiBroker {
	private attached = new Set<string>();
	private pending = new Map<string, Pending>();
	private owners: PrivateOwners;
	constructor(
		private send: Send,
		private heldBy: (clientId: string) => boolean,
		private remoteHeld: () => boolean
	) {
		this.owners = new PrivateOwners((client) => this.attached.has(client) && this.heldBy(client), remoteHeld);
	}

	/** Host-only custody identity; never accept one from a wire payload. */
	ownerFor(client: string | null): PrivateUiOwner | undefined {
		return this.owners.get(client);
	}
	private bind(call: PrivateUiCall, client: string | null): boolean {
		if (!call.onOwner) return true;
		const owner = this.ownerFor(client);
		if (!owner) return false;
		try {
			call.onOwner(owner);
			return !call.signal.aborted;
		} catch {
			return false;
		}
	}

	private claim(p: Pending, client: string): "claimed" | "stale" {
		if (p.controller === client) return "claimed";
		if (!this.bind(p.call, client) || !this.pending.has(p.id)) {
			p.finish({ kind: "cancel" }, "cancelled");
			return "stale";
		}
		p.controller = client;
		p.presentationId = randomUUID();
		p.localAbort.abort();
		this.publish(this.view(p));
		return "claimed";
	}

	private view(p: Pending): PrivateUiRequestFrame {
		return {
			type: "private_ui_request",
			version: 1,
			requestId: p.id,
			presentationId: p.presentationId,
			controller: p.controller === null ? "tui" : "remote",
			expiresAt: p.expiresAt,
			prompt: p.call.prompt,
		};
	}
	private publish(frame: PrivateUiServerFrame) {
		for (const client of [...this.attached]) {
			try {
				this.send(client, frame);
			} catch {
				this.disconnect(client);
			}
		}
	}
	private expired(p: Pending) {
		return Date.now() < p.issuedAt || Date.now() >= p.expiresAt || performance.now() >= p.monoDeadline;
	}

	request(source: PrivateUiCall): Promise<PrivateUiResult> {
		if (source.signal.aborted) return Promise.resolve({ kind: "cancel" });
		if (!validPrivatePrompt(source.prompt) || this.pending.size >= 16) return Promise.resolve({ kind: "unavailable" });
		const call = { ...source, prompt: structuredClone(source.prompt) };
		const controller = [...this.attached].find((id) => this.heldBy(id)) ?? null;
		// A remote input owner that cannot present protected entry must not downgrade to generic input.
		if (this.remoteHeld() && controller === null) return Promise.resolve({ kind: "unavailable" });
		if (!this.bind(call, controller)) return Promise.resolve({ kind: "cancel" });
		return new Promise<PrivateUiResult>((resolve) => {
			const now = Date.now();
			const localAbort = new AbortController();
			const abort = () => p.finish({ kind: "cancel" }, "cancelled");
			const p: Pending = {
				id: randomUUID(),
				presentationId: randomUUID(),
				call,
				controller,
				localAbort,
				issuedAt: now,
				expiresAt: now + call.prompt.timeoutMs,
				monoDeadline: performance.now() + call.prompt.timeoutMs,
				finish: (answer, status) => {
					if (!this.pending.delete(p.id)) return;
					clearTimeout(timer);
					call.signal.removeEventListener("abort", abort);
					localAbort.abort();
					this.publish({ type: "private_ui_closed", version: 1, requestId: p.id, presentationId: p.presentationId, status });
					resolve(answer); // Secret result goes ONLY to the requesting extension, never an RPC frame.
				},
			};
			this.pending.set(p.id, p);
			const timer = setTimeout(() => p.finish({ kind: "cancel" }, "expired"), call.prompt.timeoutMs);
			timer.unref();
			call.signal.addEventListener("abort", abort, { once: true });
			this.publish(this.view(p));
			if (controller !== null) return;
			const presentationId = p.presentationId;
			void Promise.resolve()
				.then(() =>
					this.pending.has(p.id) && !localAbort.signal.aborted ? call.local(localAbort.signal) : { kind: "cancel" as const }
				)
				.then((answer) => {
					if (p.controller !== null || p.presentationId !== presentationId || !this.pending.has(p.id)) return;
					if (this.expired(p) || call.signal.aborted) p.finish({ kind: "cancel" }, "cancelled");
					else if (answer.kind === "unavailable") p.finish(answer, "unavailable");
					else if (!validPrivateAnswer(answer, call.prompt)) p.finish({ kind: "cancel" }, "cancelled");
					else p.finish(answer, answer.kind === "cancel" ? "cancelled" : "answered");
				})
				.catch(() => {
					if (p.controller === null && p.presentationId === presentationId) p.finish({ kind: "cancel" }, "cancelled");
				});
		});
	}

	/**
	 * Open prompts in request order, for `get_state.pendingPrompts` (owner 2026-12-06: a
	 * waiting prompt is findable from anywhere). Title only: the message may name paths
	 * or reasons and stays with clients that attach to this Session.
	 */
	waiting(): WaitingPrompt[] {
		return [...this.pending.values()]
			.filter((p) => !this.expired(p) && !p.call.signal.aborted)
			.map((p) => ({ kind: p.call.prompt.kind, title: p.call.prompt.title, expiresAt: p.expiresAt }));
	}

	/** Intercept before ordinary dispatch. Every response is value-free, including failures. */
	handle(client: string, value: unknown, reply: (frame: unknown) => void): boolean {
		if (!record(value) || typeof value.type !== "string" || !value.type.startsWith("private_ui_")) return false;
		const status = (code: PrivateUiStatusFrame["status"]) => reply({ type: "private_ui_status", version: 1, status: code });
		if (value.type === "private_ui_attach") {
			if (!exact(value, ["type", "version", "secretInput"]) || value.version !== 1 || value.secretInput !== true) {
				this.disconnect(client);
				status("unsupported");
				return true;
			}
			this.attached.add(client);
			status("attached");
			for (const p of this.pending.values()) this.send(client, this.view(p));
			return true;
		}
		if (!this.attached.has(client)) {
			status("not_attached");
			return true;
		}
		const p = typeof value.requestId === "string" ? this.pending.get(value.requestId) : undefined;
		if (!p || p.presentationId !== value.presentationId) {
			status("stale");
			return true;
		}
		if (this.expired(p) || p.call.signal.aborted) {
			p.finish({ kind: "cancel" }, "expired");
			status("expired");
			return true;
		}
		if (!this.heldBy(client)) {
			status("not_controller");
			return true;
		}
		if (value.type === "private_ui_claim" && exact(value, ["type", "requestId", "presentationId"])) {
			status(this.claim(p, client));
			return true;
		}
		if (
			value.type !== "private_ui_answer" ||
			p.controller !== client ||
			!exact(value, ["type", "requestId", "presentationId", "answer"]) ||
			!validPrivateAnswer(value.answer, p.call.prompt)
		) {
			status("invalid_answer");
			return true;
		}
		const answer = value.answer;
		p.finish(answer, answer.kind === "cancel" ? "cancelled" : "answered");
		status("accepted");
		return true;
	}
	private cancelPending(matches: (p: Pending) => boolean) {
		for (const p of [...this.pending.values()]) if (matches(p)) p.finish({ kind: "cancel" }, "cancelled");
	}
	leaseChanged() {
		this.owners.changed();
		this.cancelPending((p) => p.controller !== null && !this.heldBy(p.controller));
	}
	disconnect(client: string) {
		this.attached.delete(client);
		this.owners.drop(client);
		this.cancelPending((p) => p.controller === client);
	}
	reset() {
		this.owners.reset();
		this.cancelPending(() => true);
	}
}
