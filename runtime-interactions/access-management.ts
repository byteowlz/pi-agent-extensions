import { Ajv } from "ajv";
import type { AccessRequest } from "./protocol/access-management/v1/AccessRequest.js";
import type { AccessResult } from "./protocol/access-management/v1/AccessResult.js";
import type { AccessSnapshot } from "./protocol/access-management/v1/AccessSnapshot.js";
import requestSchema from "./protocol/access-management/v1/request.schema.json" with { type: "json" };
import resultSchema from "./protocol/access-management/v1/result.schema.json" with { type: "json" };
import snapshotSchema from "./protocol/access-management/v1/snapshot.schema.json" with { type: "json" };
export type { AccessRequest, AccessResult, AccessSnapshot };

export const ACCESS_NAMESPACE = "access";
export const MAX_ACCESS_BYTES = 65_536;
export const MAX_ACCESS_SELECTION = 16;
export const MAX_ACCESS_TTL = 86_400;
export const MAX_CREDENTIAL_TTL = 3_600;
/** An environment variable name: never a path, command or value. */
const credentialName = (name: string) => /^[A-Z][A-Z0-9_]{1,63}$/.test(name);
const ajv = new Ajv({ strict: false, allErrors: false });
for (const [format, maximum] of Object.entries({
	uint8: 255,
	uint16: 65535,
	uint32: 4294967295,
	uint64: Number.MAX_SAFE_INTEGER,
})) {
	ajv.addFormat(format, {
		type: "number",
		validate: (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= maximum,
	});
}
const requestShape = ajv.compile<AccessRequest>(requestSchema);
const resultShape = ajv.compile<AccessResult>(resultSchema);
const snapshotShape = ajv.compile<AccessSnapshot>(snapshotSchema);
const plain = (value: string, max: number, empty = false) =>
	(empty || value.length > 0) && value.length <= max && !/[\p{Cc}\p{Cf}]/u.test(value);
const unique = (ids: readonly string[], max: number, empty = false) =>
	(empty || ids.length > 0) && ids.length <= max && new Set(ids).size === ids.length;

/** Generated canonical shape plus the same bounded semantics as Rust. Never returns AJV errors. */
export function validAccessRequest(value: unknown): value is AccessRequest {
	if (!requestShape(value)) return false;
	switch (value.kind) {
		case "snapshot":
			return true;
		case "keys_load":
			return unique(value.key_ids, MAX_ACCESS_SELECTION) && value.ttl_seconds <= MAX_ACCESS_TTL;
		case "keys_unload":
			return unique(value.key_ids, MAX_ACCESS_SELECTION);
		case "sudo_policy":
		case "sudo_grant":
			return value.ttl_seconds <= MAX_ACCESS_TTL && value.turns <= 10_000;
		case "sudo_forget":
			return unique(value.scope_ids, MAX_ACCESS_SELECTION);
		case "credentials_provide":
			return (
				credentialName(value.name) &&
				(value.ttl_seconds === null || (value.ttl_seconds >= 1 && value.ttl_seconds <= MAX_CREDENTIAL_TTL))
			);
		case "credentials_forget":
			return unique(value.credential_ids, MAX_ACCESS_SELECTION);
	}
}
export function validAccessSnapshot(value: unknown): value is AccessSnapshot {
	if (!snapshotShape(value) || !boundedMetadata(value)) return false;
	switch (value.kind) {
		case "keys":
			return (
				unique(
					value.keys.map((key) => key.id),
					128,
					true
				) &&
				value.default_ttl_seconds <= MAX_ACCESS_TTL &&
				value.keys.every(
					(key) =>
						plain(key.name, 120) &&
						plain(key.path, 4096) &&
						plain(key.fingerprint, 128) &&
						plain(key.comment, 256, true) &&
						(!key.managed || key.loaded)
				)
			);
		case "machines":
			return (
				unique(
					value.machines.map((machine) => machine.id),
					128,
					true
				) &&
				value.machines.every(
					(machine) =>
						plain(machine.name, 120) &&
						plain(machine.hostname, 256) &&
						plain(machine.user, 128, true) &&
						machine.port > 0 &&
						machine.identity_files.length <= 16 &&
						machine.identity_files.every((path) => plain(path, 4096))
				)
			);
		case "sudo":
			return (
				unique(
					value.scopes.map((scope) => scope.id),
					128,
					true
				) &&
				value.ttl_seconds <= MAX_ACCESS_TTL &&
				value.turns <= 10_000 &&
				value.scopes.every((scope) => plain(scope.label, 256))
			);
		case "credentials":
			return (
				unique(
					value.credentials.map((credential) => credential.id),
					128,
					true
				) &&
				// One live grant per environment name.
				unique(
					value.credentials.map((credential) => credential.name),
					128,
					true
				) &&
				value.credentials.every((credential) => credentialName(credential.name))
			);
	}
}
function boundedMetadata(value: unknown): boolean {
	try {
		return new TextEncoder().encode(JSON.stringify(value)).length <= MAX_ACCESS_BYTES;
	} catch {
		return false;
	}
}
export function validAccessResult(value: unknown): value is AccessResult {
	if (
		!resultShape(value) ||
		!unique(value.applied, MAX_ACCESS_SELECTION, true) ||
		(value.snapshot !== null && !validAccessSnapshot(value.snapshot))
	)
		return false;
	return boundedMetadata(value);
}
/** Compare only. The source still checks current inventory, controller and exact domain consent. */
export function accessResultMatches(request: AccessRequest, result: unknown): result is AccessResult {
	if (!validAccessRequest(request) || !validAccessResult(result)) return false;
	const area =
		request.kind === "snapshot"
			? request.area
			: request.kind.startsWith("keys_")
				? "keys"
				: request.kind.startsWith("credentials_")
					? "credentials"
					: "sudo";
	if (result.snapshot !== null && result.snapshot.kind !== area) return false;
	if (result.snapshot === null && result.outcome === "ok") return false;
	const selected =
		request.kind === "keys_load" || request.kind === "keys_unload"
			? request.key_ids
			: request.kind === "sudo_forget"
				? request.scope_ids
				: request.kind === "credentials_forget"
					? request.credential_ids
					: [];
	return (
		result.applied.every((id) => selected.includes(id)) && (result.outcome !== "ok" || result.applied.length === selected.length)
	);
}
export function accessFailure(outcome: Exclude<AccessResult["outcome"], "ok">): AccessResult {
	return { version: 1, outcome, applied: [], snapshot: null };
}
