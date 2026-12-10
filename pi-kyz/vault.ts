/** One fixed personal-vault agent/ENV_NAME#value target. Picker discovery is a separate profile. */
import { validSecret, validateRequest } from "./session.js";
import { VaultChannel, type VaultOptions, vaultUnavailable } from "./vault-channel.js";
export type { VaultOptions } from "./vault-channel.js";

export type VaultRequest =
	| { op: "status" | "read" | "lock" }
	| { op: "unlock"; passphrase: string }
	| { op: "create"; value: string };
export type VaultReply =
	| { status: "ready"; version: 1 }
	| { status: "state"; locked: boolean }
	| { status: "stored"; revision: string }
	| { status: "value"; value: string; revision: string }
	| { status: "unlocked" | "locked" | "absent" | "conflict" | "invalid" | "unavailable" };
export const validRevision = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export const record = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === "object" && !Array.isArray(value);
export function validVaultReply(value: unknown): value is VaultReply {
	if (!record(value)) return false;
	const keys = Object.keys(value).sort().join(",");
	if (value.status === "ready") return keys === "status,version" && value.version === 1;
	if (value.status === "state") return keys === "locked,status" && typeof value.locked === "boolean";
	if (value.status === "stored") return keys === "revision,status" && validRevision(value.revision);
	if (value.status === "value")
		return (
			keys === "revision,status,value" &&
			validRevision(value.revision) &&
			typeof value.value === "string" &&
			validSecret(value.value)
		);
	return (
		keys === "status" && ["unlocked", "locked", "absent", "conflict", "invalid", "unavailable"].includes(String(value.status))
	);
}
const expected: Record<string, readonly string[]> = {
	ready: ["ready"],
	status: ["state", "unavailable"],
	unlock: ["unlocked", "unavailable", "invalid"],
	read: ["value", "absent", "locked", "unavailable"],
	create: ["stored", "conflict", "locked", "unavailable", "invalid"],
	lock: ["locked", "unavailable"],
};
export class VaultField extends VaultChannel<VaultReply> {
	private constructor(name: string, cwd: string, lifetime: AbortSignal, options: VaultOptions) {
		validateRequest({ name, reason: "Selected encrypted field" });
		super(["--personal", "--service", "agent", "--key", name, "--field", "value"], cwd, lifetime, options, {
			valid: validVaultReply,
			expected,
		});
	}
	static async open(name: string, cwd: string, lifetime: AbortSignal, options: VaultOptions = {}): Promise<VaultField> {
		const client = new VaultField(name, cwd, lifetime, options);
		try {
			await client.started();
		} catch {
			client.close();
			throw vaultUnavailable(client.failureReason);
		}
		return client;
	}
	override call(request: VaultRequest, signal: AbortSignal): Promise<VaultReply> {
		return super.call(request, signal);
	}
}
