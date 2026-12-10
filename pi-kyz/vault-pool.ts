import type { PrivateUiOwner } from "../runtime-interactions/private-ui.js";
import { VaultPicker } from "./vault-picker.js";
import { VaultField, type VaultOptions } from "./vault.js";

interface CustodyContext {
	owner: PrivateUiOwner;
	lifetime: AbortSignal;
	request: AbortSignal;
	cwd: string;
}
type Client = VaultField | VaultPicker;
type Owned<Vault extends Client> = { owner: PrivateUiOwner; vault: Vault };
const invalid = (scope: CustodyContext) => scope.request.aborted || scope.lifetime.aborted || scope.owner.signal.aborted;

/** Values/passwords are never cached here; Rust children are bound to a live owner. */
export class VaultPool {
	#fields = new Map<string, Owned<VaultField>>();
	#pickers = new Map<string, Owned<VaultPicker>>();
	constructor(private options: VaultOptions = {}) {}
	private async acquire<Vault extends Client>(
		entries: Map<string, Owned<Vault>>,
		key: string,
		scope: CustodyContext,
		open: (signal: AbortSignal) => Promise<Vault>
	): Promise<Vault> {
		if (invalid(scope)) throw new Error("Custody unavailable.");
		for (const [key, entry] of entries) if (entry.vault.closed) entries.delete(key);
		const existing = entries.get(key);
		if (existing?.owner.key === scope.owner.key) return existing.vault;
		if (existing) {
			existing.vault.close();
			entries.delete(key);
		}
		if (entries.size >= 64) throw new Error("Custody unavailable.");
		const vault = await open(AbortSignal.any([scope.lifetime, scope.owner.signal]));
		if (invalid(scope)) {
			vault.close();
			throw new Error("Custody unavailable.");
		}
		entries.set(key, { owner: scope.owner, vault });
		return vault;
	}
	get(name: string, scope: CustodyContext): Promise<VaultField> {
		return this.acquire(this.#fields, name, scope, (signal) => VaultField.open(name, scope.cwd, signal, this.options));
	}
	picker(scope: CustodyContext): Promise<VaultPicker> {
		return this.acquire(this.#pickers, "picker", scope, (signal) => VaultPicker.open(scope.cwd, signal, this.options));
	}
	closePicker() {
		for (const { vault } of this.#pickers.values()) vault.close();
		this.#pickers.clear();
	}
	close(name?: string) {
		this.closePicker();
		for (const [target, { vault }] of this.#fields)
			if (name === undefined || name === target) {
				vault.close();
				this.#fields.delete(target);
			}
	}
}
