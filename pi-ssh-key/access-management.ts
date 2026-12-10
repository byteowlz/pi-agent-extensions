import { createHash } from "node:crypto";
import type { AccessRequest, AccessResult, AccessSnapshot } from "../runtime-interactions/access-management.js";
import {
	ACCESS_NAMESPACE,
	accessFailure,
	validAccessRequest,
	validAccessSnapshot,
} from "../runtime-interactions/access-management.js";
import { PrivateUiFlow, privatePromptText } from "../runtime-interactions/private-ui-flow.js";
import type { PrivateControlCall, PrivateUiEvents } from "../runtime-interactions/private-ui.js";

type Keys = Extract<AccessSnapshot, { kind: "keys" }>;
type Machines = Extract<AccessSnapshot, { kind: "machines" }>;
export interface KeyReference {
	id: string;
	path: string;
	fingerprint: string;
	stamp: string;
}
export interface PreparedKeyLoad {
	apply(): Promise<void>;
	close(): void;
}
export interface SshManagementBackend<Context> {
	inspect(context: Context): Promise<{ snapshot: Omit<Keys, "revision">; references: KeyReference[]; source: string }>;
	machines(context: Context): Promise<Omit<Machines, "revision">>;
	validate(reference: KeyReference): Promise<boolean>;
	prepare(reference: KeyReference, ttl: number, context: Context, flow: PrivateUiFlow): Promise<PreparedKeyLoad>;
	unload(reference: KeyReference): Promise<void>;
	busy(): boolean;
	begin(): void;
	end(): void;
}
export const accessRevision = (value: unknown) => `access:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;

/** One source/domain performer for native management; never serializes loaders or private answers. */
export function sshManagement<Context>(
	events: PrivateUiEvents | undefined,
	lifetime: () => AbortSignal,
	backend: SshManagementBackend<Context>
) {
	const inventories = new WeakMap<object, { revision: string; references: KeyReference[] }>();
	const keys = async (call: PrivateControlCall<Context>): Promise<Keys> => {
		const value = await backend.inspect(call.context);
		if (call.signal.aborted || call.owner.signal.aborted) throw Error("Access source changed");
		const snapshot: Keys = { ...value.snapshot, revision: accessRevision([value.source, value.snapshot]) };
		if (!validAccessSnapshot(snapshot)) throw Error("Access metadata unavailable");
		inventories.set(call.owner.key, { revision: snapshot.revision, references: structuredClone(value.references) });
		return snapshot;
	};
	const apply = async (
		call: PrivateControlCall<Context>,
		request: Extract<AccessRequest, { kind: "keys_load" | "keys_unload" }>
	): Promise<AccessResult> => {
		if (backend.busy()) return accessFailure("unavailable");
		const previous = inventories.get(call.owner.key);
		if (!previous || previous.revision !== request.expected) return accessFailure("stale");
		backend.begin();
		const flow = new PrivateUiFlow(events, call.signal, lifetime(), call.owner);
		const prepared: PreparedKeyLoad[] = [];
		const applied: string[] = [];
		let effectStarted = false;
		try {
			const current = await keys(call);
			if (current.revision !== request.expected || !current.writable) return accessFailure("stale");
			const references = request.key_ids.map((id) => previous.references.find((reference) => reference.id === id));
			const selected = request.key_ids.map((id) => current.keys.find((key) => key.id === id));
			if (references.some((reference) => !reference) || selected.some((key) => !key || (key.loaded && !key.managed)))
				return accessFailure("denied");
			if (request.kind === "keys_unload" && selected.some((key) => !key?.managed)) return accessFailure("denied");
			const paths = references.map((reference) => reference?.path ?? "");
			const message = `${request.kind === "keys_load" ? "Allow/refresh selected keys in the source SSH agent (inherited agents may be shared)" : "Remove only source-managed identities from its SSH agent"}\n${paths.join("\n")}\nLifetime: ${request.kind === "keys_load" ? (request.ttl_seconds === 0 ? "no timed expiry" : `${request.ttl_seconds}s`) : "remove only the selected identities"}`;
			const answer = await flow.ask(
				{
					kind: "choice",
					title: "Confirm selected SSH permissions",
					message: privatePromptText(message),
					timeoutMs: 120000,
					options: [
						{ id: "apply", label: "Apply exactly this selection" },
						{ id: "cancel", label: "Cancel" },
					],
				},
				async () => ({ kind: "unavailable" })
			);
			flow.check();
			if (answer.kind !== "choice" || answer.id !== "apply") return accessFailure("cancelled");
			if ((await keys(call)).revision !== request.expected) return accessFailure("stale");
			if (request.kind === "keys_load") {
				for (const reference of references) {
					flow.check();
					if (!reference || !(await backend.validate(reference))) return accessFailure("stale");
					prepared.push(await backend.prepare(reference, request.ttl_seconds, call.context, flow));
				}
			}
			// A peer can change a shared agent while the human unlocks keys.
			// Revalidate the complete baseline after all private preparation and before any effects.
			if ((await keys(call)).revision !== request.expected) return accessFailure("stale");
			// All password entries finish before the first identity mutation.
			for (let index = 0; index < references.length; index++) {
				flow.check();
				const reference = references[index];
				if (!reference || !(await backend.validate(reference))) {
					return { version: 1, outcome: applied.length ? "partial" : "stale", applied, snapshot: null };
				}
				effectStarted = true;
				if (request.kind === "keys_load") await prepared[index].apply();
				else await backend.unload(reference);
				applied.push(reference.id);
			}
			flow.check();
			return { version: 1, outcome: "ok", applied, snapshot: await keys(call) };
		} catch {
			return {
				version: 1,
				outcome: effectStarted ? "unknown" : call.signal.aborted || call.owner.signal.aborted ? "cancelled" : "failed",
				applied,
				snapshot: null,
			};
		} finally {
			for (const item of prepared) item.close();
			flow.close();
			backend.end();
		}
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
		if (
			!validAccessRequest(request) ||
			(request.kind !== "snapshot" && request.kind !== "keys_load" && request.kind !== "keys_unload")
		)
			return;
		if (request.kind === "snapshot" && request.area === "sudo") return;
		call.response = (async () => {
			if (call.signal.aborted || call.owner.signal.aborted || lifetime().aborted) return accessFailure("cancelled");
			try {
				if (request.kind !== "snapshot") return await apply(call, request);
				if (request.area === "keys")
					return { version: 1, outcome: "ok", applied: [], snapshot: await keys(call) } satisfies AccessResult;
				const value = await backend.machines(call.context);
				const snapshot: Machines = { ...value, revision: accessRevision(value) };
				if (call.signal.aborted || !validAccessSnapshot(snapshot)) return accessFailure("unavailable");
				return { version: 1, outcome: "ok", applied: [], snapshot } satisfies AccessResult;
			} catch {
				return accessFailure("unavailable");
			}
		})();
	};
}
