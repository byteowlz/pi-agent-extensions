import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { accessResultMatches, validAccessRequest, validAccessResult, validAccessSnapshot } from "./access-management.js";

const bundle = join(import.meta.dir, "protocol/access-management/v1");
describe("canonical access-management contract", () => {
	test("matches every canonical positive/negative corpus case", () => {
		const corpus = JSON.parse(readFileSync(join(bundle, "fixtures.json"), "utf8"));
		for (const item of corpus.requests) expect(validAccessRequest(item.value)).toBe(item.valid);
		for (const item of corpus.snapshots) expect(validAccessSnapshot(item.value)).toBe(item.valid);
		expect(validAccessRequest({ kind: "keys_load", expected: "r", key_ids: ["a"], ttl_seconds: 0.5 })).toBe(false);
		expect(validAccessRequest({ kind: "keys_load", expected: "r", key_ids: ["a"], ttl_seconds: Number.POSITIVE_INFINITY })).toBe(
			false
		);
	});
	test("complete inventory and immutable source bytes match Core", () => {
		const source = JSON.parse(readFileSync(join(bundle, "../SOURCE.json"), "utf8"));
		const bytes = readFileSync(join(bundle, "manifest.json"));
		expect(createHash("sha256").update(bytes).digest("hex")).toBe(source.manifestSha256);
		const manifest = JSON.parse(bytes.toString());
		for (const [name, hash] of Object.entries(manifest.files))
			expect(
				createHash("sha256")
					.update(readFileSync(join(bundle, name)))
					.digest("hex")
			).toBe(hash);
		const core = join(import.meta.dir, "../../oqto");
		for (const name of ["manifest.json", ...Object.keys(manifest.files)]) {
			const original = execFileSync("git", ["-C", core, "show", `${source.revision}:${source.path}/${name}`]);
			expect(original.equals(readFileSync(join(bundle, name)))).toBe(true);
		}
	});
	test("receipts never broaden selection, change domain or hide partial effects", () => {
		const request = { kind: "keys_load" as const, expected: "r", key_ids: ["a", "b"], ttl_seconds: 900 };
		const snapshot = { kind: "keys" as const, revision: "r2", keys: [], default_ttl_seconds: 900, writable: true };
		const result = { version: 1 as const, outcome: "partial" as const, applied: ["a"], snapshot };
		expect(accessResultMatches(request, result)).toBe(true);
		expect(accessResultMatches(request, { ...result, outcome: "ok" })).toBe(false);
		expect(accessResultMatches(request, { ...result, outcome: "ok", applied: ["a", "b"] })).toBe(true);
		expect(accessResultMatches(request, { ...result, applied: ["foreign"] })).toBe(false);
		expect(
			accessResultMatches(request, {
				...result,
				snapshot: { kind: "sudo", revision: "r2", scopes: [], ttl_seconds: 300, turns: 0 },
			})
		).toBe(false);
		expect(validAccessResult({ ...result, password: "synthetic-canary" })).toBe(false);
		expect(
			validAccessResult({
				...result,
				snapshot: {
					...snapshot,
					keys: [
						{
							id: "x",
							name: "x",
							path: "/synthetic/x",
							fingerprint: "SHA256:x",
							comment: "synthetic\u202e",
							locked: true,
							loaded: false,
							managed: false,
							expires_at_ms: null,
						},
					],
				},
			})
		).toBe(false);
	});

	test("credential receipts stay in their area and cannot name grants the request did not", () => {
		const listed = (credentials: unknown[]) => ({ kind: "credentials", revision: "r", credentials, writable: true });
		const one = { id: "g1", name: "SERVICE_API_KEY", expires_at_ms: null };
		const forget = { kind: "credentials_forget", expected: "r", credential_ids: ["g1"] } as const;
		const ok = (applied: string[], snapshot: unknown) => ({ version: 1, outcome: "ok", applied, snapshot });
		expect(accessResultMatches(forget, ok(["g1"], listed([])))).toBe(true);
		expect(accessResultMatches(forget, ok(["g2"], listed([])))).toBe(false);
		expect(accessResultMatches(forget, ok([], listed([one])))).toBe(false);
		expect(accessResultMatches(forget, ok(["g1"], { kind: "sudo", revision: "r", scopes: [], ttl_seconds: 300, turns: 0 }))).toBe(
			false
		);
		const provide = { kind: "credentials_provide", expected: "r", name: "SERVICE_API_KEY", ttl_seconds: 600 } as const;
		expect(accessResultMatches(provide, ok([], listed([one])))).toBe(true);
		expect(accessResultMatches(provide, ok(["g1"], listed([one])))).toBe(false);
		// A value can never ride along on a listed grant.
		expect(validAccessSnapshot(listed([{ ...one, value: "synthetic-canary" }]))).toBe(false);
		expect(validAccessSnapshot(listed([one, { ...one, id: "g2" }]))).toBe(false);
	});
});
