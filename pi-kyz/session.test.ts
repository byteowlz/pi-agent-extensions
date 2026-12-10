import { expect, test } from "bun:test";
import { SecretSession, validSecret, validateRequest } from "./session";

const request = { name: "SERVICE_API_KEY", reason: "Synthetic deployment fixture", ttl_seconds: 30 };

test("only explicit grants are injected; expiry and forget keep old redaction material", () => {
	let wall = 1_700_000_000_000;
	let mono = 0;
	const store = new SecretSession(() => ({ wall, mono }));
	expect(store.entries()).toEqual([]);
	expect(store.grant(request, "synthetic-secret")).toEqual({
		name: request.name,
		expires_at: new Date(wall + 30_000).toISOString(),
	});
	expect(store.entries()).toEqual([{ name: request.name, value: "synthetic-secret" }]);
	mono = 30_000;
	expect(store.entries()).toEqual([]);
	expect(store.redactions).toEqual([{ name: request.name, value: "synthetic-secret" }]);
	store.grant(request, "replacement-secret");
	store.forget(request.name);
	expect(store.entries()).toEqual([]);
	expect(store.redactions).toHaveLength(2);
	store.grant(request, "later-secret");
	wall -= 1;
	expect(store.entries()).toEqual([]);
});

test("omitted timeout lasts across long sessions and clock changes, but forget and new instances clear access", () => {
	let wall = 1_700_000_000_000;
	let mono = 0;
	const store = new SecretSession(() => ({ wall, mono }));
	const spec = { name: request.name, reason: request.reason };
	expect(store.grant(spec, "session-canary")).toEqual({ name: request.name, expires_at: null });
	wall += 90 * 86400_000;
	mono += 90 * 86400_000;
	expect(store.entries()).toEqual([{ name: request.name, value: "session-canary" }]);
	wall -= 100 * 86400_000;
	expect(store.status()).toEqual([{ name: request.name, expires_at: null }]);
	expect(new SecretSession().entries()).toEqual([]);
	store.forget();
	expect(store.entries()).toEqual([]);
	expect(store.redactions).toEqual([{ name: request.name, value: "session-canary" }]);
});

test("wall-clock expiry wins even if the monotonic clock pauses", () => {
	let wall = 1_700_000_000_000;
	const store = new SecretSession(() => ({ wall, mono: 0 }));
	store.grant(request, "synthetic-secret");
	wall += 30_000;
	expect(store.entries()).toEqual([]);
});

test("rejects control text, unsafe environment names, bounds and empty credentials", () => {
	for (const name of [
		"PATH",
		"HOME",
		"LD_PRELOAD",
		"DYLD_LIBRARY_PATH",
		"BASH_ENV",
		"KYZ_SECRET",
		"PI_SECRET",
		"NODE_OPTIONS",
		"a=b",
		"X",
		"TOKEN\n",
		"__proto__",
	]) {
		expect(() => validateRequest({ ...request, name })).toThrow();
	}
	for (const ttl_seconds of [0, -1, 3601, 1.5, Number.NaN]) expect(() => validateRequest({ ...request, ttl_seconds })).toThrow();
	for (const reason of ["", " ", "x\x1b[2J", "x\u202e", "x".repeat(501)])
		expect(() => validateRequest({ ...request, reason })).toThrow();
	for (const value of ["", "x\n", "x\x00", "x".repeat(16_385)]) expect(validSecret(value)).toBe(false);
	expect(validSecret("päss🙂 word")).toBe(true);
	expect(
		validateRequest({ name: "APPLE_APP_PASSWORD", reason: "Notarize the explicitly selected build" }).ttl_seconds
	).toBeUndefined();
});

test("bounds retained redaction material and isolates instances", () => {
	const first = new SecretSession();
	for (let n = 0; n < 64; n++) first.grant(request, `synthetic-${n}`);
	expect(() => first.grant(request, "overflow")).toThrow();
	expect(new SecretSession().entries()).toEqual([]);
});
