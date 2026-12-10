import type { PrivateUiOwner } from "../runtime-interactions/private-ui.js";

function state() {
	const controller = new AbortController();
	return { controller, ref: Object.freeze({ key: Object.freeze({}), signal: controller.signal }) };
}
/** Live custody segregation only: not person authentication or a Core RuntimeBinding. */
export class PrivateOwners {
	private remote = new Map<string, ReturnType<typeof state>>();
	private local: ReturnType<typeof state> | undefined;
	constructor(
		private admitted: (client: string) => boolean,
		private remoteHeld: () => boolean
	) {}
	get(client: string | null): PrivateUiOwner | undefined {
		if (client === null) {
			if (this.remoteHeld()) return undefined;
			this.local ??= state();
			return this.local.ref;
		}
		if (!this.admitted(client)) return undefined;
		let owner = this.remote.get(client);
		if (!owner) {
			owner = state();
			this.remote.set(client, owner);
		}
		return owner.ref;
	}
	changed() {
		for (const client of [...this.remote.keys()]) if (!this.admitted(client)) this.drop(client);
		if (this.remoteHeld()) {
			this.local?.controller.abort();
			this.local = undefined;
		}
	}
	drop(client: string) {
		this.remote.get(client)?.controller.abort();
		this.remote.delete(client);
	}
	reset() {
		this.local?.controller.abort();
		this.local = undefined;
		for (const client of [...this.remote.keys()]) this.drop(client);
	}
}
