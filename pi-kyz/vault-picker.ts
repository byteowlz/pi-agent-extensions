/** All-vault metadata and one explicit revision-bound field read, for a trusted human UI only. */
import { VaultChannel, type VaultOptions, vaultUnavailable } from "./vault-channel.js";
import { type VaultReply, record, validRevision, validVaultReply } from "./vault.js";

export interface SavedField {
	service: string;
	key: string;
	field: string;
	revision: string;
}
export type PickerRequest =
	| { op: "status" | "catalog" | "lock" }
	| { op: "unlock"; passphrase: string }
	| { op: "select"; selection: SavedField };
export type PickerReply =
	| Exclude<VaultReply, { status: "ready" } | { status: "stored" }>
	| { status: "ready"; version: 2 }
	| { status: "catalog"; items: SavedField[] };
const identifier = (value: unknown): value is string =>
	typeof value === "string" && Buffer.byteLength(value) > 0 && Buffer.byteLength(value) <= 256 && !/\p{Cc}/u.test(value);
export function validSavedField(value: unknown): value is SavedField {
	return (
		record(value) &&
		Object.keys(value).sort().join(",") === "field,key,revision,service" &&
		identifier(value.service) &&
		identifier(value.key) &&
		identifier(value.field) &&
		validRevision(value.revision)
	);
}
export function validPickerReply(value: unknown): value is PickerReply {
	if (!record(value)) return false;
	if (value.status === "ready") return Object.keys(value).sort().join(",") === "status,version" && value.version === 2;
	if (value.status === "catalog")
		return (
			Object.keys(value).sort().join(",") === "items,status" &&
			Array.isArray(value.items) &&
			value.items.length <= 1024 &&
			value.items.every(validSavedField) &&
			new Set(value.items.map((item) => JSON.stringify([item.service, item.key, item.field]))).size === value.items.length
		);
	return value.status !== "stored" && validVaultReply(value);
}
const expected: Record<string, readonly string[]> = {
	ready: ["ready"],
	status: ["state", "unavailable"],
	unlock: ["unlocked", "unavailable", "invalid"],
	catalog: ["catalog", "locked", "unavailable"],
	select: ["value", "locked", "absent", "conflict", "invalid", "unavailable"],
	lock: ["locked", "unavailable"],
};
export class VaultPicker extends VaultChannel<PickerReply> {
	private constructor(cwd: string, lifetime: AbortSignal, options: VaultOptions) {
		super(["--personal", "--picker"], cwd, lifetime, options, { valid: validPickerReply, expected });
	}
	static async open(cwd: string, lifetime: AbortSignal, options: VaultOptions = {}): Promise<VaultPicker> {
		const client = new VaultPicker(cwd, lifetime, options);
		try {
			await client.started();
		} catch {
			client.close();
			throw vaultUnavailable(client.failureReason);
		}
		return client;
	}
	override call(request: PickerRequest, signal: AbortSignal): Promise<PickerReply> {
		return super.call(request, signal);
	}
}
