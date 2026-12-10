import { expect, test } from "bun:test";
import type { AccessRequest, AccessResult, AccessSnapshot } from "../runtime-interactions/access-management.js";
import { accessResultMatches } from "../runtime-interactions/access-management.js";
import type { PrivateControlCall, PrivateUiCall, PrivateUiOwner } from "../runtime-interactions/private-ui.js";
import { sudoManagement } from "./access-management.js";
function fixture() {
	const c = new AbortController();
	const owner: PrivateUiOwner = { key: {}, signal: c.signal };
	let ttl = 300;
	let turns = 0;
	let approve = true;
	let foreign = false;
	let typed: string | null = null;
	let presenter = true;
	let verdict: "accepted" | "rejected" | "failed" = "accepted";
	const prompts: PrivateUiCall["prompt"][] = [];
	const verified: string[] = [];
	const cached: string[] = [];
	const scopes = new Set(["local", "remote"]);
	const effects: string[] = [];
	const events = {
		emit(_event: string, value: unknown) {
			const call = value as PrivateUiCall;
			prompts.push(call.prompt);
			if (!presenter) {
				call.response = Promise.resolve({ kind: "unavailable" });
				return;
			}
			call.onOwner?.(foreign ? { key: {}, signal: new AbortController().signal } : owner);
			call.response = Promise.resolve(
				call.prompt.kind === "secret"
					? typed === null
						? { kind: "cancel" }
						: { kind: "secret", value: typed }
					: { kind: "choice", id: approve ? "apply" : "cancel" }
			);
		},
	};
	const handler = sudoManagement<undefined>(events, () => c.signal, {
		inspect: () => ({
			kind: "sudo",
			ttl_seconds: ttl,
			turns,
			scopes: [...scopes].map((id) => ({ id, label: id, expires_at_ms: null, turns_remaining: null })),
		}),
		setPolicy: (seconds, t) => {
			ttl = seconds;
			turns = t;
			effects.push("policy");
		},
		forget: (ids) => {
			for (const id of ids) scopes.delete(id);
			effects.push(...ids);
		},
		machine: () => "fixture-host",
		verify: async (password) => {
			verified.push(password);
			return verdict;
		},
		cacheLocal: (password) => {
			cached.push(password);
			scopes.add("granted-local");
			effects.push("grant");
		},
	});
	const call = async (request: AccessRequest, who = owner) => {
		const v: PrivateControlCall<undefined> = {
			namespace: "access",
			action: "request",
			params: { request },
			context: undefined,
			signal: c.signal,
			owner: who,
		};
		handler(v);
		return (await v.response) as AccessResult;
	};
	const snapshot = async () => {
		const r = await call({ kind: "snapshot", area: "sudo" });
		expect(r.outcome).toBe("ok");
		return r.snapshot as Extract<AccessSnapshot, { kind: "sudo" }>;
	};
	return {
		call,
		snapshot,
		effects,
		scopes,
		owner,
		deny: () => {
			approve = false;
		},
		change: () => {
			ttl = 100;
		},
		wrongOwner: () => {
			foreign = true;
		},
		type: (value: string | null) => {
			typed = value;
		},
		sudoSays: (value: "accepted" | "rejected" | "failed") => {
			verdict = value;
		},
		noPresenter: () => {
			presenter = false;
		},
		prompts,
		verified,
		cached,
	};
}
test("sudo cache policy needs fresh exact confirmation, not a caller allow flag", async () => {
	const f = fixture();
	const s = await f.snapshot();
	f.deny();
	expect((await f.call({ kind: "sudo_policy", expected: s.revision, ttl_seconds: 900, turns: 2 })).outcome).toBe("cancelled");
	expect(f.effects).toEqual([]);
});
test("sudo exact selected cache scopes can be forgotten without touching another destination", async () => {
	const f = fixture();
	const s = await f.snapshot();
	const request: AccessRequest = { kind: "sudo_forget", expected: s.revision, scope_ids: ["local"] };
	const result = await f.call(request);
	expect(result.outcome).toBe("ok");
	expect(f.scopes.has("local")).toBe(false);
	expect(f.scopes.has("remote")).toBe(true);
	expect(accessResultMatches(request, result)).toBe(true);
});
test("sudo stale or foreign controller baselines cannot extend policy", async () => {
	const f = fixture();
	const s = await f.snapshot();
	const request: AccessRequest = { kind: "sudo_policy", expected: s.revision, ttl_seconds: 900, turns: 2 };
	expect((await f.call(request, { key: {}, signal: new AbortController().signal })).outcome).toBe("stale");
	f.change();
	expect((await f.call(request)).outcome).toBe("stale");
	expect(f.effects).toEqual([]);
});
test("sudo policy applies exact metadata but no password/root operation is returned", async () => {
	const f = fixture();
	const s = await f.snapshot();
	const request: AccessRequest = { kind: "sudo_policy", expected: s.revision, ttl_seconds: 900, turns: 2 };
	const result = await f.call(request);
	expect(accessResultMatches(request, result)).toBe(true);
	expect(result.snapshot).toMatchObject({ kind: "sudo", ttl_seconds: 900, turns: 2 });
	expect(f.effects).toEqual(["policy"]);
	expect(JSON.stringify(result)).not.toMatch(/password|sudo -S|secret/);
});
test("sudo private confirmation cannot move to another UI owner", async () => {
	const f = fixture();
	const s = await f.snapshot();
	f.wrongOwner();
	expect((await f.call({ kind: "sudo_policy", expected: s.revision, ttl_seconds: 900, turns: 2 })).outcome).not.toBe("ok");
	expect(f.effects).toEqual([]);
});

const PASSWORD = "synthetic-sudo-canary";
test("a controller grant checks the password once, then caches it under the requested policy", async () => {
	const f = fixture();
	const s = await f.snapshot();
	f.type(PASSWORD);
	const request: AccessRequest = { kind: "sudo_grant", expected: s.revision, ttl_seconds: 3600, turns: 5 };
	const result = await f.call(request);
	expect(accessResultMatches(request, result)).toBe(true);
	expect(result).toMatchObject({ outcome: "ok", applied: [], snapshot: { kind: "sudo", ttl_seconds: 3600, turns: 5 } });
	expect(result.snapshot?.kind === "sudo" && result.snapshot.scopes.map((scope) => scope.id)).toContain("granted-local");
	// Verified before any state change; policy and cache applied together afterwards.
	expect(f.verified).toEqual([PASSWORD]);
	expect(f.effects).toEqual(["policy", "grant"]);
	expect(f.cached).toEqual([PASSWORD]);
	// One secret prompt that states the machine, the lifetime and what the grant means.
	expect(f.prompts).toHaveLength(1);
	const prompt = f.prompts[0];
	expect(prompt.kind).toBe("secret");
	expect(prompt.message).toContain("fixture-host");
	expect(prompt.message).toContain("1 h");
	expect(prompt.message).toContain("turns: 5");
	expect(prompt.message).toContain("run without asking");
	expect(prompt.timeoutMs).toBeLessThan(120_000);
	// The value never leaves the source.
	expect(JSON.stringify([result, f.prompts])).not.toContain(PASSWORD);
});
test("a refused password is one attempt, an explicit denial, and caches nothing", async () => {
	const f = fixture();
	const s = await f.snapshot();
	f.type("wrong-synthetic");
	f.sudoSays("rejected");
	const request: AccessRequest = { kind: "sudo_grant", expected: s.revision, ttl_seconds: 900, turns: 0 };
	const result = await f.call(request);
	expect(result).toEqual({ version: 1, outcome: "denied", applied: [], snapshot: null });
	expect(accessResultMatches(request, result)).toBe(true);
	expect(f.verified).toHaveLength(1);
	expect(f.prompts).toHaveLength(1);
	expect([f.effects, f.cached]).toEqual([[], []]);
	// A sudo that could not be run at all is a failure, not a denial, and also caches nothing.
	f.sudoSays("failed");
	expect((await f.call(request)).outcome).toBe("failed");
	expect([f.effects, f.cached]).toEqual([[], []]);
});
test("no grant without the calling controller's own protected answer", async () => {
	const request = (revision: string): AccessRequest => ({ kind: "sudo_grant", expected: revision, ttl_seconds: 900, turns: 0 });
	// Cancelled or empty entry.
	let f = fixture();
	let s = await f.snapshot();
	expect((await f.call(request(s.revision))).outcome).toBe("cancelled");
	f.type("");
	expect((await f.call(request(s.revision))).outcome).toBe("cancelled");
	// No presenter for this controller: nobody is asked, nothing falls back to a terminal.
	f.noPresenter();
	f.type(PASSWORD);
	expect((await f.call(request(s.revision))).outcome).toBe("unavailable");
	expect([f.verified, f.effects, f.cached]).toEqual([[], [], []]);
	// Another presenter answering is not this controller.
	f = fixture();
	s = await f.snapshot();
	f.type(PASSWORD);
	f.wrongOwner();
	expect((await f.call(request(s.revision))).outcome).not.toBe("ok");
	// A controller without a current listing, or with an old one, cannot grant.
	f = fixture();
	s = await f.snapshot();
	f.type(PASSWORD);
	expect((await f.call(request(s.revision), { key: {}, signal: new AbortController().signal })).outcome).toBe("stale");
	f.change();
	expect((await f.call(request(s.revision))).outcome).toBe("stale");
	expect([f.verified, f.effects, f.cached]).toEqual([[], [], []]);
});
