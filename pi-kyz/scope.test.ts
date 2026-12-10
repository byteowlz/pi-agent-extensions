import { expect, test } from "bun:test";
import { CredentialScope } from "./scope";

function fixture() {
	let current = true;
	const lifetime = new AbortController();
	const controller = new AbortController();
	const external = new AbortController();
	const scope = new CredentialScope(lifetime.signal, controller, external.signal, () => current);
	return {
		scope,
		lifetime,
		external,
		stale: () => {
			current = false;
		},
	};
}

test("multi-step requests may use a longer bounded window; prompt cap stays separate", () => {
	const lifetime = new AbortController();
	const scope = new CredentialScope(lifetime.signal, new AbortController(), undefined, () => true, 600_000);
	expect(scope.remaining()).toBeGreaterThan(120_000);
	for (const window of [0, 600_001, 1.5, Number.NaN]) {
		expect(() => new CredentialScope(lifetime.signal, new AbortController(), undefined, () => true, window)).toThrow(
			"Invalid request window."
		);
	}
	scope.close();
});
test("controller custody is fixed across steps and revocation cancels between presentations", () => {
	const f = fixture();
	const actor = new AbortController();
	const owner = { key: {}, signal: actor.signal };
	f.scope.bind(owner);
	f.scope.bind(owner);
	expect(f.scope.custody(owner)).toBe(owner);
	expect(f.scope.cancelled).toBe(false);
	actor.abort();
	expect(f.scope.signal.aborted).toBe(true);
	expect(() => f.scope.check()).toThrow("Credential request invalidated.");
	f.scope.close();
});

test("a different controller cannot inherit an in-flight approval", () => {
	const f = fixture();
	f.scope.bind({ key: {}, signal: new AbortController().signal });
	f.scope.bind({ key: {}, signal: new AbortController().signal });
	expect(f.scope.cancelled).toBe(true);
	f.scope.close();
});

test("session generation, caller abort and lifetime cancellation fence the same request", () => {
	for (const mode of ["stale", "external", "lifetime"] as const) {
		const f = fixture();
		if (mode === "stale") f.stale();
		else f[mode].abort();
		expect(() => f.scope.check()).toThrow("Credential request invalidated.");
		expect(f.scope.cancelled).toBe(true);
		f.scope.close();
	}
});
