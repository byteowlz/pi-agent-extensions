import { createHash } from "node:crypto";
import {
	ACCESS_NAMESPACE,
	accessFailure,
	validAccessRequest,
	validAccessSnapshot,
} from "../runtime-interactions/access-management.js";
import type { AccessResult, AccessSnapshot } from "../runtime-interactions/access-management.js";
import type { PrivateControlCall, PrivateUiOwner } from "../runtime-interactions/private-ui.js";

type Credentials = Extract<AccessSnapshot, { kind: "credentials" }>;
/** What the existing credential flow reports; never a value. */
export type ProvideStatus =
	| "granted"
	| "stored"
	| "declined"
	| "cancelled"
	| "expired"
	| "busy"
	| "invalid"
	| "unavailable"
	| "missing"
	| "conflict"
	| "failed";

export interface CredentialManagementBackend<Context> {
	/** Live grants of this Session: per-grant id, environment name, expiry. No values. */
	inventory(): Array<{ id: string; name: string; expires_at_ms: number | null }>;
	/**
	 * Run the existing protected credential flow for one name, presented only to
	 * `owner`. The value is entered there; it never passes through this module.
	 */
	provide(
		request: { name: string; ttl_seconds?: number },
		context: Context,
		signal: AbortSignal,
		owner: PrivateUiOwner
	): Promise<ProvideStatus>;
	/** Stop future injection of one environment name. Cannot recall read values. */
	forget(name: string): void;
}

const OUTCOME: Record<Exclude<ProvideStatus, "granted" | "stored">, Exclude<AccessResult["outcome"], "ok">> = {
	declined: "cancelled",
	cancelled: "cancelled",
	expired: "expired",
	busy: "unavailable",
	unavailable: "unavailable",
	invalid: "denied",
	missing: "failed",
	conflict: "failed",
	failed: "failed",
};

/**
 * Task-credential management for the `credentials` access area. Listing is
 * value-free; providing delegates to the credential flow's own protected entry
 * and release approval; forgetting names exact grants and only stops future
 * injection. It never enumerates the vault.
 */
export function credentialManagement<Context>(lifetime: () => AbortSignal, backend: CredentialManagementBackend<Context>) {
	const baselines = new WeakMap<object, string>();
	let busy = false;
	const inspect = (owner: object): Credentials => {
		const credentials = backend
			.inventory()
			.map(({ id, name, expires_at_ms }) => ({ id, name, expires_at_ms }))
			.sort((a, b) => a.name.localeCompare(b.name));
		const value = { kind: "credentials" as const, credentials, writable: true };
		const snapshot: Credentials = {
			...value,
			revision: `access:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`,
		};
		if (!validAccessSnapshot(snapshot)) throw Error("Credential metadata unavailable");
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
			request.kind !== "credentials_provide" &&
			request.kind !== "credentials_forget" &&
			!(request.kind === "snapshot" && request.area === "credentials")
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
			if (baselines.get(call.owner.key) !== request.expected) return accessFailure("stale");
			busy = true;
			let effectsStarted = false;
			try {
				const current = inspect(call.owner.key);
				if (current.revision !== request.expected) return accessFailure("stale");
				if (request.kind === "credentials_forget") {
					// Exact grants only: an id from an older listing never matches a replacement.
					const names = request.credential_ids.map((id) => current.credentials.find((c) => c.id === id)?.name);
					if (names.some((name) => name === undefined)) return accessFailure("stale");
					if (call.signal.aborted || call.owner.signal.aborted) return accessFailure("cancelled");
					effectsStarted = true;
					for (const name of names) backend.forget(name as string);
					return { version: 1, outcome: "ok", applied: request.credential_ids, snapshot: inspect(call.owner.key) };
				}
				if (!call.context) return accessFailure("unavailable");
				const status = await backend.provide(
					{ name: request.name, ...(request.ttl_seconds === null ? {} : { ttl_seconds: request.ttl_seconds }) },
					call.context,
					call.signal,
					call.owner
				);
				if (status !== "granted" && status !== "stored") return accessFailure(OUTCOME[status]);
				// Stored without release changes no grant; the listing says so truthfully.
				return { version: 1, outcome: "ok", applied: [], snapshot: inspect(call.owner.key) };
			} catch {
				return accessFailure(
					effectsStarted ? "unknown" : call.signal.aborted || call.owner.signal.aborted ? "cancelled" : "failed"
				);
			} finally {
				busy = false;
			}
		})();
	};
}
