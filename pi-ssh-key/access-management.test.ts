import { expect, test } from "bun:test";
import {
	type AccessRequest,
	type AccessResult,
	type AccessSnapshot,
	accessResultMatches,
} from "../runtime-interactions/access-management.js";
import type { PrivateControlCall, PrivateUiCall, PrivateUiOwner } from "../runtime-interactions/private-ui.js";
import { type SshManagementBackend, sshManagement } from "./access-management.js";

function fixture() {
	const controller = new AbortController();
	const owner: PrivateUiOwner = { key: {}, signal: controller.signal };
	const loaded = new Set<string>();
	const effects: string[] = [];
	const closed: string[] = [];
	let changed = false;
	let foreign = false;
	let failPrepare = false;
	let failApply = false;
	let wrongOwner = false;
	let peerDuringUnlock = false;
	const events = {
		emit(_event: string, value: unknown) {
			const call = value as PrivateUiCall;
			if (peerDuringUnlock && call.prompt.kind === "secret") foreign = true;
			call.onOwner?.(wrongOwner ? { key: {}, signal: new AbortController().signal } : owner);
			call.response = Promise.resolve(
				call.prompt.kind === "secret" ? { kind: "secret", value: "synthetic-unlock-canary" } : { kind: "choice", id: "apply" }
			);
		},
	};
	const backend: SshManagementBackend<undefined> = {
		inspect: async () => ({
			source: changed ? "changed" : "source",
			snapshot: {
				kind: "keys",
				keys: ["a", "b"].map((id) => ({
					id,
					name: id,
					path: `/synthetic/${id}`,
					fingerprint: `SHA256:${id}`,
					comment: "fixture",
					locked: true,
					loaded: loaded.has(id) || (foreign && id === "a"),
					managed: loaded.has(id),
					expires_at_ms: null,
				})),
				default_ttl_seconds: 900,
				writable: true,
			},
			references: ["a", "b"].map((id) => ({ id, path: `/synthetic/${id}`, fingerprint: `SHA256:${id}`, stamp: id })),
		}),
		machines: async () => ({ kind: "machines", machines: [], complete: true }),
		validate: async () => !changed,
		prepare: async (ref, _ttl, _ctx, flow) => {
			const answer = await flow.ask(
				{ kind: "secret", title: "Fixture unlock", message: ref.path, timeoutMs: 120000, maxBytes: 1024 },
				async () => ({ kind: "unavailable" })
			);
			if (answer.kind !== "secret") throw Error("cancelled");
			if (failPrepare && ref.id === "b") throw Error("synthetic-unlock-canary");
			return {
				apply: async () => {
					if (failApply && ref.id === "b") throw Error("synthetic-unlock-canary");
					loaded.add(ref.id);
					effects.push(ref.id);
				},
				close: () => {
					closed.push(ref.id);
				},
			};
		},
		unload: async (ref) => {
			loaded.delete(ref.id);
			effects.push(`remove:${ref.id}`);
		},
		busy: () => false,
		begin: () => {},
		end: () => {},
	};
	const dispatch = sshManagement(events, () => controller.signal, backend);
	const call = async (request: AccessRequest, who = owner): Promise<AccessResult> => {
		const call: PrivateControlCall<undefined> = {
			namespace: "access",
			action: "request",
			params: { request },
			context: undefined,
			signal: controller.signal,
			owner: who,
		};
		dispatch(call);
		expect(call.response).toBeDefined();
		return (await call.response) as AccessResult;
	};
	const snapshot = async () => {
		const r = await call({ kind: "snapshot", area: "keys" });
		expect(r.outcome).toBe("ok");
		return r.snapshot as Extract<AccessSnapshot, { kind: "keys" }>;
	};
	return {
		owner,
		controller,
		effects,
		closed,
		loaded,
		call,
		snapshot,
		change: () => {
			changed = true;
		},
		foreign: () => {
			foreign = true;
		},
		failPrepare: () => {
			failPrepare = true;
		},
		failApply: () => {
			failApply = true;
		},
		peerDuringUnlock: () => {
			peerDuringUnlock = true;
		},
		wrongOwner: () => {
			wrongOwner = true;
		},
	};
}
test("multi-select uses real snapshot IDs and finishes every private unlock before effects", async () => {
	const f = fixture();
	const s = await f.snapshot();
	const request: AccessRequest = { kind: "keys_load", expected: s.revision, key_ids: ["a", "b"], ttl_seconds: 900 };
	const r = await f.call(request);
	expect(r.outcome).toBe("ok");
	expect(f.effects).toEqual(["a", "b"]);
	expect(f.closed).toEqual(["a", "b"]);
	expect(accessResultMatches(request, r)).toBe(true);
	expect(JSON.stringify(r)).not.toContain("synthetic-unlock-canary");
});
test("changed inventory and another controller refuse without effects", async () => {
	const f = fixture();
	const s = await f.snapshot();
	const request: AccessRequest = { kind: "keys_load", expected: s.revision, key_ids: ["a"], ttl_seconds: 900 };
	expect((await f.call(request, { key: {}, signal: new AbortController().signal })).outcome).toBe("stale");
	f.change();
	expect((await f.call(request)).outcome).toBe("stale");
	expect(f.effects).toEqual([]);
});
test("untracked inherited identities cannot be removed or have their lifetime replaced", async () => {
	const f = fixture();
	f.foreign();
	const s = await f.snapshot();
	for (const request of [
		{ kind: "keys_load", expected: s.revision, key_ids: ["a"], ttl_seconds: 900 },
		{ kind: "keys_unload", expected: s.revision, key_ids: ["a"] },
	] as AccessRequest[])
		expect((await f.call(request)).outcome).toBe("denied");
	expect(f.effects).toEqual([]);
});
test("cancelled second unlock causes zero effects and disposes prior prepared key", async () => {
	const f = fixture();
	const s = await f.snapshot();
	f.failPrepare();
	const r = await f.call({ kind: "keys_load", expected: s.revision, key_ids: ["a", "b"], ttl_seconds: 900 });
	expect(r.outcome).toBe("failed");
	expect(f.effects).toEqual([]);
	expect(f.closed).toEqual(["a"]);
	expect(JSON.stringify(r)).not.toContain("synthetic-unlock-canary");
});
test("an inherited peer identity arriving during private unlock invalidates consent before effects", async () => {
	const f = fixture();
	const s = await f.snapshot();
	f.peerDuringUnlock();
	const result = await f.call({ kind: "keys_load", expected: s.revision, key_ids: ["a"], ttl_seconds: 900 });
	expect(result.outcome).toBe("stale");
	expect(f.effects).toEqual([]);
	expect(f.closed).toEqual(["a"]);
});
test("partial uncertain mutation reports only known applied identities and never retries", async () => {
	const f = fixture();
	const s = await f.snapshot();
	f.failApply();
	const request: AccessRequest = { kind: "keys_load", expected: s.revision, key_ids: ["a", "b"], ttl_seconds: 900 };
	const r = await f.call(request);
	expect(r.outcome).toBe("unknown");
	expect(r.applied).toEqual(["a"]);
	expect(f.effects).toEqual(["a"]);
	expect(f.closed).toEqual(["a", "b"]);
	expect(accessResultMatches(request, r)).toBe(true);
});
test("private control cannot transfer its confirmation to a different UI owner", async () => {
	const f = fixture();
	const s = await f.snapshot();
	f.wrongOwner();
	const r = await f.call({ kind: "keys_load", expected: s.revision, key_ids: ["a"], ttl_seconds: 900 });
	expect(r.outcome).not.toBe("ok");
	expect(f.effects).toEqual([]);
});
