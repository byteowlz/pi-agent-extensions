import { describe, expect, test } from "bun:test";
import { validateCanonicalPiece } from "../runtime-interactions/wire";
import {
	KNOWN_KINDS,
	type PolicyInputs,
	type PolicyValues,
	acceptedKinds,
	applyChanges,
	project,
	revision,
	widenings,
} from "./subagent-policy";

/** Owner 2026-12-07 (oqto-mobile trx-v9d5): the phone Subagents panel reads and changes these. */
const values = (over: Partial<PolicyValues> = {}): PolicyValues => ({
	allowMode: "confirm",
	autoDecision: "deny",
	allowedModels: ["synthetic/fast"],
	allowedKinds: ["pi"],
	maxSubagents: 3,
	confirmTimeoutMs: 60_000,
	...over,
});
const inputs = (over: Partial<PolicyInputs> = {}): PolicyInputs => ({
	generation: "synthetic-instance",
	enabled: true,
	session: values(),
	defaults: values({ maxSubagents: 2 }),
	loadouts: [{ name: "local-auto", models: ["local/*"], allowMode: "auto" }],
	subagents: [
		{ name: "docs-sweep", label: "Docs sweep", kind: "pi", model: "synthetic/fast", state: "working", startedAtMs: 1000 },
	],
	...over,
});

describe("subagent policy projection", () => {
	test("is a canonical policy with both scopes, kinds, loadouts and running subagents", () => {
		const policy = project(inputs());
		expect(validateCanonicalPiece("RuntimePermissionPolicy", policy)).toBe(true);
		expect(policy.spawningEnabled).toBe(true);
		expect(policy.defaults.maxSubagents).toBe(2);
		expect(policy.availableKinds).toEqual(KNOWN_KINDS);
		expect(policy.availableKinds).toContain("agy");
		expect(policy.subagents.map((s) => s.name)).toEqual(["docs-sweep"]);
	});

	test("the revision follows settings, not subagent activity", () => {
		const base = revision(inputs());
		expect(revision({ ...inputs(), subagents: [] } as PolicyInputs)).toBe(base);
		expect(revision(inputs({ session: values({ maxSubagents: 4 }) }))).not.toBe(base);
		expect(revision(inputs({ enabled: false }))).not.toBe(base);
		expect(Number.isSafeInteger(base) && base >= 0).toBe(true);
	});
});

describe("changes and widening", () => {
	const before = { enabled: true, values: values() };
	const apply = (changes: Parameters<typeof applyChanges>[2], enabled = true) =>
		applyChanges(enabled, values(), changes, inputs().loadouts, ["docs-sweep"]);

	test("tightening never asks", () => {
		for (const changes of [
			[{ setting: "max_subagents" as const, value: 1 }],
			[{ setting: "spawning_enabled" as const, value: false }],
			[{ setting: "allowed_kinds" as const, value: [] }],
			[{ setting: "close_subagent" as const, value: "docs-sweep" }],
			[{ setting: "confirm_timeout_ms" as const, value: 10_000 }],
		]) {
			const result = apply(changes);
			if (result.kind !== "ok") throw new Error("rejected");
			expect(widenings(before, { enabled: result.enabled, values: result.values })).toEqual([]);
		}
	});

	test("loosening is named so the human can confirm it", () => {
		const cases: [Parameters<typeof applyChanges>[2], string, boolean?][] = [
			[[{ setting: "spawning_enabled", value: true }], "turn subagent spawning on", false],
			[[{ setting: "allow_mode", value: "auto" }], "start subagents without asking"],
			[
				[
					{ setting: "allow_mode", value: "timeout" },
					{ setting: "auto_decision", value: "allow" },
				],
				"start subagents when nobody answers",
			],
			[[{ setting: "max_subagents", value: 5 }], "allow 5 subagents at once (was 3)"],
			[[{ setting: "allowed_models", value: [] }], "allow any model"],
			[[{ setting: "allowed_models", value: ["synthetic/fast", "synthetic/large"] }], "allow more models"],
			[[{ setting: "allowed_kinds", value: ["pi", "claude"] }], "allow claude"],
			[[{ setting: "use_loadout", value: "local-auto" }], "start subagents without asking"],
		];
		for (const [changes, phrase, enabled = true] of cases) {
			const result = apply(changes, enabled);
			if (result.kind !== "ok") throw new Error("rejected");
			expect(widenings({ enabled, values: values() }, { enabled: result.enabled, values: result.values })).toContain(phrase);
		}
	});

	test("unknown loadouts, kinds, subagents and out-of-range numbers are invalid", () => {
		for (const changes of [
			[{ setting: "use_loadout" as const, value: "missing" }],
			[{ setting: "allowed_kinds" as const, value: ["rogue"] }],
			[{ setting: "close_subagent" as const, value: "not-tracked" }],
			[{ setting: "max_subagents" as const, value: 99 }],
			[{ setting: "confirm_timeout_ms" as const, value: -1 }],
		]) {
			expect(apply(changes as Parameters<typeof applyChanges>[2])).toEqual({ kind: "rejected", code: "invalid_request" });
		}
	});
});

/** Owner 2026-12-08: "agy needs to be available". */
describe("agent kinds follow the installed Herdr", () => {
	test("agy is offered and accepted; only kinds Herdr supports are offered when it reports them", () => {
		expect(project(inputs({ installedKinds: ["pi", "claude", "agy", "cursor"] })).availableKinds).toEqual([
			"pi",
			"claude",
			"agy",
		]);
		const ok = applyChanges(
			true,
			values(),
			[{ setting: "allowed_kinds", value: ["pi", "agy", "cursor"] }],
			[],
			[],
			acceptedKinds(["pi", "agy", "cursor"])
		);
		expect(ok.kind).toBe("ok");
		const fallback = applyChanges(
			true,
			values(),
			[{ setting: "allowed_kinds", value: ["agy"] }],
			[],
			[],
			acceptedKinds(undefined)
		);
		expect(fallback.kind).toBe("ok");
		expect(
			applyChanges(true, values(), [{ setting: "allowed_kinds", value: ["cursor"] }], [], [], acceptedKinds(undefined))
		).toEqual({
			kind: "rejected",
			code: "invalid_request",
		});
	});

	test("a reported installed list does not change the revision", () => {
		expect(revision(inputs({ installedKinds: ["pi"] }))).toBe(revision(inputs()));
	});
});
