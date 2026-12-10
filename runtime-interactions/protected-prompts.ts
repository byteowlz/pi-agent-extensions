import type { ProtectedAnswer } from "./protocol/protected-prompts/v1/ProtectedAnswer.js";
import type { ProtectedPrompt } from "./protocol/protected-prompts/v1/ProtectedPrompt.js";
import type { ProtectedReply } from "./protocol/protected-prompts/v1/ProtectedReply.js";
import type { ProtectedSnapshot } from "./protocol/protected-prompts/v1/ProtectedSnapshot.js";
export type { ProtectedAnswer, ProtectedPrompt, ProtectedReply, ProtectedSnapshot };

/** Unavailability is host-produced, never a reply or permission to collect through chat. */
export type ProtectedResult = ProtectedAnswer | { kind: "unavailable" };
/** Host-only custody identity/liveness, not a serializable actor or a domain grant. */
export interface ProtectedOwner {
	readonly key: object;
	readonly signal: AbortSignal;
}
export interface ProtectedCall {
	prompt: ProtectedPrompt;
	signal: AbortSignal;
	onOwner: (owner: ProtectedOwner) => void;
}
/** The host supplies this port. It may be local, an authenticated bridge, or oqt's own host. */
export type ProtectedPresenter = (call: ProtectedCall) => Promise<ProtectedResult>;

const record = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);
const keys = (value: Record<string, unknown>, allowed: readonly string[]) =>
	Object.keys(value).every((key) => allowed.includes(key));
const plain = (value: unknown, max: number): value is string =>
	typeof value === "string" && value.length > 0 && value.length <= max && !/[\p{Cc}\p{Cf}]/u.test(value);
const identity = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
const choice = (value: unknown): value is string => typeof value === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(value);

/** Semantic validation is mandatory in addition to generated JSON Schema shape checks. */
export function validProtectedPrompt(value: unknown): value is ProtectedPrompt {
	if (
		!record(value) ||
		!plain(value.title, 200) ||
		!plain(value.message, 2000) ||
		!Number.isInteger(value.timeoutMs) ||
		Number(value.timeoutMs) < 1 ||
		Number(value.timeoutMs) > 120_000
	)
		return false;
	if (value.kind === "secret")
		return (
			keys(value, ["kind", "title", "message", "timeoutMs", "maxBytes"]) &&
			Number.isInteger(value.maxBytes) &&
			Number(value.maxBytes) >= 1 &&
			Number(value.maxBytes) <= 16_384
		);
	if (
		value.kind !== "choice" ||
		!keys(value, ["kind", "title", "message", "timeoutMs", "options"]) ||
		!Array.isArray(value.options) ||
		value.options.length < 1 ||
		value.options.length > 8
	)
		return false;
	const ids = new Set<string>();
	return (value.options as unknown[]).every((option) => {
		if (
			!record(option) ||
			!keys(option, ["id", "label"]) ||
			!choice(option.id) ||
			!plain(option.label, 120) ||
			ids.has(option.id)
		)
			return false;
		ids.add(option.id);
		return true;
	});
}
export function validProtectedAnswer(value: unknown, prompt: ProtectedPrompt): value is ProtectedAnswer {
	if (!validProtectedPrompt(prompt) || !record(value)) return false;
	if (value.kind === "cancel") return Object.keys(value).length === 1;
	if (Object.keys(value).length !== 2) return false;
	if (prompt.kind === "choice")
		return keys(value, ["kind", "id"]) && value.kind === "choice" && prompt.options.some((option) => option.id === value.id);
	return (
		keys(value, ["kind", "value"]) &&
		value.kind === "secret" &&
		plain(value.value, 16_384) &&
		new TextEncoder().encode(value.value).length <= prompt.maxBytes
	);
}
export function validProtectedSnapshot(value: unknown, now: number): value is ProtectedSnapshot {
	if (
		!record(value) ||
		!keys(value, ["version", "availability", "generation", "requests"]) ||
		value.version !== 1 ||
		!Array.isArray(value.requests) ||
		value.requests.length > 16
	)
		return false;
	if (value.availability !== "ready")
		return (
			["unsupported", "not_attached"].includes(String(value.availability)) &&
			value.generation === null &&
			value.requests.length === 0
		);
	if (!identity(value.generation)) return false;
	const ids = new Set<string>();
	return (value.requests as unknown[]).every((request) => {
		if (
			!record(request) ||
			!keys(request, ["requestId", "presentationId", "expiresAt", "canAnswer", "prompt"]) ||
			!identity(request.requestId) ||
			!identity(request.presentationId) ||
			typeof request.canAnswer !== "boolean" ||
			!Number.isSafeInteger(request.expiresAt) ||
			Number(request.expiresAt) <= now ||
			Number(request.expiresAt) - now > 120_000 ||
			!validProtectedPrompt(request.prompt) ||
			ids.has(request.requestId)
		)
			return false;
		ids.add(request.requestId);
		return true;
	});
}
/** Comparison only; the producer still revalidates admission and consumes its request once. */
export function protectedSnapshotAccepts(value: unknown, reply: unknown, now: number): reply is ProtectedReply {
	if (
		!validProtectedSnapshot(value, now) ||
		!record(reply) ||
		!keys(reply, ["version", "generation", "requestId", "presentationId", "answer"]) ||
		reply.version !== 1 ||
		value.generation !== reply.generation
	)
		return false;
	return value.requests.some(
		(request) =>
			request.canAnswer &&
			request.requestId === reply.requestId &&
			request.presentationId === reply.presentationId &&
			validProtectedAnswer(reply.answer, request.prompt)
	);
}

/** One live workflow; owner/source loss never transfers partially answered authorization. */
export class ProtectedPromptFlow {
	readonly signal: AbortSignal;
	private stopped = new AbortController();
	private owner: ProtectedOwner | undefined;
	private pending = false;
	private lost = () => this.stopped.abort();
	constructor(external?: AbortSignal, lifetime?: AbortSignal) {
		this.signal = AbortSignal.any([this.stopped.signal, ...(external ? [external] : []), ...(lifetime ? [lifetime] : [])]);
	}
	check() {
		if (this.signal.aborted)
			throw new Error(
				this.stopped.signal.reason === "protected_expired" ? "Human authorization expired." : "Human authorization cancelled."
			);
	}
	private bind = (owner: ProtectedOwner) => {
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
	async ask(prompt: ProtectedPrompt, present: ProtectedPresenter): Promise<ProtectedResult> {
		this.check();
		if (this.pending) throw new Error("Protected presentation already pending.");
		if (!validProtectedPrompt(prompt)) return { kind: "cancel" };
		this.pending = true;
		const wallDeadline = Date.now() + prompt.timeoutMs;
		const monoDeadline = performance.now() + prompt.timeoutMs;
		let abort: () => void = () => {
			/* Assigned synchronously by the Promise executor below. */
		};
		const cancelled = new Promise<never>((_resolve, reject) => {
			abort = () => reject(new Error("Human authorization cancelled."));
			this.signal.addEventListener("abort", abort, { once: true });
			if (this.signal.aborted) abort();
		});
		const timer = setTimeout(() => this.stopped.abort("protected_expired"), prompt.timeoutMs);
		let owned = false;
		const operation = async () =>
			present({
				prompt: structuredClone(prompt),
				signal: this.signal,
				onOwner: (owner) => {
					owned = true;
					this.bind(owner);
				},
			});
		try {
			const answer = await Promise.race([operation(), cancelled]);
			if (Date.now() >= wallDeadline || performance.now() >= monoDeadline) this.stopped.abort("protected_expired");
			this.check();
			if (answer.kind === "unavailable") return answer;
			if (!owned || !this.owner) return { kind: "cancel" };
			return validProtectedAnswer(answer, prompt) ? answer : { kind: "cancel" };
		} catch {
			this.check();
			// A presenter failure must never smuggle its private buffer into a tool error.
			throw new Error("Human authorization failed or was cancelled.");
		} finally {
			clearTimeout(timer);
			this.signal.removeEventListener("abort", abort);
			this.pending = false;
		}
	}
	close() {
		this.owner?.signal.removeEventListener("abort", this.lost);
		this.stopped.abort();
	}
}
