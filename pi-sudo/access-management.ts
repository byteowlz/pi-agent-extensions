import { createHash } from "node:crypto";
import {
	ACCESS_NAMESPACE,
	accessFailure,
	validAccessRequest,
	validAccessSnapshot,
} from "../runtime-interactions/access-management.js";
import type { AccessRequest, AccessResult, AccessSnapshot } from "../runtime-interactions/access-management.js";
import { PrivateUiFlow, privatePromptText } from "../runtime-interactions/private-ui-flow.js";
import type { PrivateControlCall, PrivateUiEvents } from "../runtime-interactions/private-ui.js";

type Sudo = Extract<AccessSnapshot, { kind: "sudo" }>;
export interface SudoManagementBackend {
	inspect(): Omit<Sudo, "revision">;
	setPolicy(seconds: number, turns: number): void;
	forget(scopeIds: readonly string[]): void;
	/** Display name of the machine whose sudo is granted. Metadata only. */
	machine(): string;
	/**
	 * One check of `password` against sudo on this machine, ignoring cached OS
	 * credentials. No state changes. "rejected" means sudo refused the password.
	 */
	verify(password: string, signal: AbortSignal): Promise<"accepted" | "rejected" | "failed">;
	/** Cache a verified password for this machine under the current policy. */
	cacheLocal(password: string): void;
}
const describeLifetime = (seconds: number) =>
	seconds === 0
		? "no timed expiry"
		: seconds % 3600 === 0
			? `${seconds / 3600} h`
			: seconds % 60 === 0
				? `${seconds / 60} min`
				: `${seconds} s`;

/**
 * The controller grants ahead of the agent asking. Only the flow's controller may
 * answer, in protected entry: no local fallback, one check, no retry loop. Nothing
 * is changed here; the caller applies the policy and cache after an accepted check.
 */
async function verifiedPassword(
	flow: PrivateUiFlow,
	backend: SudoManagementBackend,
	request: Extract<AccessRequest, { kind: "sudo_grant" }>
): Promise<{ password: string } | "unavailable" | "cancelled" | "denied" | "failed"> {
	const answer = await flow.ask(
		{
			kind: "secret",
			title: "Grant sudo to this Session's agent",
			message: privatePromptText(
				`sudo password for ${backend.machine()}. It is checked once and then kept in memory for this Session's agent. Lifetime: ${describeLifetime(request.ttl_seconds)} after the last sudo; turns: ${request.turns === 0 ? "unlimited" : request.turns}. While it is cached the agent's sudo commands on this machine run without asking. This also becomes the cache policy for other cached sudo scopes. Forget it in the Sudo panel at any time. Never send this value in chat.`
			).slice(0, 2000),
			// Below the Runner's 120 s operation window, leaving room for the check.
			timeoutMs: 90_000,
			maxBytes: 16_384,
		},
		async () => ({ kind: "unavailable" })
	);
	flow.check();
	if (answer.kind === "unavailable") return "unavailable";
	if (answer.kind !== "secret" || answer.value.length === 0) return "cancelled";
	const verdict = await backend.verify(answer.value, flow.signal);
	flow.check();
	if (verdict === "rejected") return "denied";
	return verdict === "accepted" ? { password: answer.value } : "failed";
}

/**
 * Cache management is not sudo execution or OS timestamp revocation. A grant is
 * authorization in effect: while a scope is cached, the agent's sudo there runs unasked.
 */
export function sudoManagement<Context>(
	events: PrivateUiEvents | undefined,
	lifetime: () => AbortSignal,
	backend: SudoManagementBackend
) {
	const baselines = new WeakMap<object, string>();
	let busy = false;
	const inspect = (owner: object): Sudo => {
		const value = backend.inspect();
		const snapshot: Sudo = { ...value, revision: `access:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}` };
		if (!validAccessSnapshot(snapshot)) throw Error("Sudo metadata unavailable");
		baselines.set(owner, snapshot.revision);
		return snapshot;
	};
	return (call: PrivateControlCall<Context>): void => {
		if (
			call.namespace !== ACCESS_NAMESPACE ||
			call.action !== "request" ||
			call.response ||
			Object.keys(call.params).length !== 1
		)
			return;
		const request = call.params.request;
		if (!validAccessRequest(request)) return;
		if (
			request.kind !== "sudo_policy" &&
			request.kind !== "sudo_forget" &&
			request.kind !== "sudo_grant" &&
			!(request.kind === "snapshot" && request.area === "sudo")
		)
			return;
		call.response = (async (): Promise<AccessResult> => {
			if (call.signal.aborted || call.owner.signal.aborted || lifetime().aborted) return accessFailure("cancelled");
			if (request.kind === "snapshot") {
				try {
					return { version: 1, outcome: "ok", applied: [], snapshot: inspect(call.owner.key) };
				} catch {
					return accessFailure("unavailable");
				}
			}
			if (busy) return accessFailure("unavailable");
			const previous = baselines.get(call.owner.key);
			if (previous !== request.expected) return accessFailure("stale");
			busy = true;
			const flow = new PrivateUiFlow(events, call.signal, lifetime(), call.owner);
			let effectsStarted = false;
			try {
				const current = inspect(call.owner.key);
				if (current.revision !== request.expected) return accessFailure("stale");
				if (request.kind === "sudo_policy") {
					const answer = await flow.ask(
						{
							kind: "choice",
							title: "Change this Session's sudo cache policy?",
							message: privatePromptText(
								`Password cache only; not blanket root authorization.\nScopes: ${current.scopes.map((scope) => scope.label).join(", ") || "none cached"}\nLifetime: ${request.ttl_seconds === 0 ? "no timed expiry" : `${request.ttl_seconds}s`}; turns: ${request.turns === 0 ? "unlimited" : request.turns}. Existing cached entries are re-stamped.`
							),
							timeoutMs: 120000,
							options: [
								{ id: "apply", label: "Apply exactly this cache policy" },
								{ id: "cancel", label: "Cancel" },
							],
						},
						async () => ({ kind: "unavailable" })
					);
					flow.check();
					if (answer.kind !== "choice" || answer.id !== "apply") return accessFailure("cancelled");
					if (inspect(call.owner.key).revision !== request.expected) return accessFailure("stale");
					effectsStarted = true;
					backend.setPolicy(request.ttl_seconds, request.turns);
					return { version: 1, outcome: "ok", applied: [], snapshot: inspect(call.owner.key) };
				}
				if (request.kind === "sudo_grant") {
					const verdict = await verifiedPassword(flow, backend, request);
					if (typeof verdict !== "object") return accessFailure(verdict);
					effectsStarted = true;
					backend.setPolicy(request.ttl_seconds, request.turns);
					backend.cacheLocal(verdict.password);
					return { version: 1, outcome: "ok", applied: [], snapshot: inspect(call.owner.key) };
				}
				if (request.scope_ids.some((id) => !current.scopes.some((scope) => scope.id === id))) return accessFailure("stale");
				flow.check();
				effectsStarted = true;
				backend.forget(request.scope_ids);
				return { version: 1, outcome: "ok", applied: request.scope_ids, snapshot: inspect(call.owner.key) };
			} catch {
				return accessFailure(
					effectsStarted ? "unknown" : call.signal.aborted || call.owner.signal.aborted ? "cancelled" : "failed"
				);
			} finally {
				flow.close();
				busy = false;
			}
		})();
	};
}
