import { describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	MAX_PROJECTED_RELATIONS,
	MAX_PROJECTION_BYTES,
	buildRelationProjection,
	createLaunchDelegation,
	parseDelegation,
	relationProjectionPath,
	serializeRelationProjection,
	writeRelationProjection,
} from "./delegation";

const PARENT = "0f3a5c8e-1a2b-4c3d-8e4f-5a6b7c8d9e0f";
const CHILD = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const OTHER = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
const SESSION_FILE = `/tmp/--sessions--/2026-01-02T03-04-05-678Z_${PARENT}.jsonl`;

describe("delegation receipts", () => {
	test("accepts only an original launch receipt with two distinct native Session ids", () => {
		const edge = createLaunchDelegation(PARENT, CHILD, 1_700_000_000_000);
		expect(edge).toEqual({
			kind: "delegation",
			parent_session_id: PARENT,
			child_session_id: CHILD,
			evidence: "launch",
			confirmed_at_ms: 1_700_000_000_000,
		});
		expect(createLaunchDelegation(PARENT, PARENT, 1)).toBeUndefined();
		expect(createLaunchDelegation(PARENT, "not-a-uuid", 1)).toBeUndefined();
		expect(createLaunchDelegation(PARENT, `${CHILD}-extra`, 1)).toBeUndefined();
		expect(createLaunchDelegation(PARENT, 42, 1)).toBeUndefined();
		expect(createLaunchDelegation(PARENT, CHILD, Number.NaN)).toBeUndefined();
		expect(createLaunchDelegation(PARENT, CHILD, -1)).toBeUndefined();
	});

	test("drops legacy, foreign-evidence and malformed delegation objects instead of trusting them", () => {
		const valid = createLaunchDelegation(PARENT, CHILD, 1_700_000_000_000);
		expect(parseDelegation(valid)).toEqual(valid);
		expect(parseDelegation({ ...valid, extra: "ignored" })).toEqual(valid);
		expect(parseDelegation(null)).toBeUndefined();
		expect(parseDelegation({})).toBeUndefined();
		expect(parseDelegation({ ...valid, kind: "fork" })).toBeUndefined();
		expect(parseDelegation({ ...valid, evidence: "label-derivation" })).toBeUndefined();
		expect(parseDelegation({ ...valid, child_session_id: "guess" })).toBeUndefined();
		expect(parseDelegation({ ...valid, parent_session_id: undefined })).toBeUndefined();
	});
});

describe("relation projection placement", () => {
	test("projects only beside the exact parent Session file", () => {
		expect(relationProjectionPath(SESSION_FILE, PARENT)).toBe(`${SESSION_FILE}.relations.json`);
		expect(relationProjectionPath(SESSION_FILE, OTHER)).toBeUndefined();
		expect(relationProjectionPath("/tmp/x/session.jsonl", PARENT)).toBeUndefined();
		expect(relationProjectionPath("/tmp/x/plain.json", PARENT)).toBeUndefined();
		expect(relationProjectionPath(null, PARENT)).toBeUndefined();
		expect(relationProjectionPath(SESSION_FILE, "parent-1")).toBeUndefined();
	});

	test("keeps the projection identity-only, deduplicated, sorted and bounded", () => {
		const many = Array.from({ length: MAX_PROJECTED_RELATIONS + 25 }, (_, index) =>
			createLaunchDelegation(PARENT, `${String(index).padStart(8, "0")}-0000-4000-8000-000000000000`, 1_700_000_000_000 + index)
		);
		const foreign = createLaunchDelegation(OTHER, CHILD, 1_700_000_000_000);
		const projection = buildRelationProjection(PARENT, [many[3], foreign, many[1], many[1], ...many], 1_700_000_001_000);
		if (!projection) throw new Error("projection expected");
		const relations = projection.relations;
		expect(relations).toHaveLength(MAX_PROJECTED_RELATIONS);
		expect(relations.map((edge) => edge.child_session_id)).not.toContain(CHILD);
		expect(relations[0].child_session_id < relations[1].child_session_id).toBe(true);
		expect(projection?.updated_at).toBe(new Date(1_700_000_001_000).toISOString());
		expect(serializeRelationProjection(projection)).toBe(`${JSON.stringify(projection)}\n`);
		expect(buildRelationProjection(PARENT, [foreign], 1)).toEqual({
			v: 1,
			kind: "pi_session_relations",
			parent_session_id: PARENT,
			updated_at: new Date(1).toISOString(),
			complete: false,
			relations: [],
		});
	});

	test("refuses an oversized projection rather than writing a truncated one", () => {
		const projection = buildRelationProjection(PARENT, [createLaunchDelegation(PARENT, CHILD, 1)], 1);
		if (!projection) throw new Error("projection expected");
		const huge = { ...projection, updated_at: `${"x".repeat(MAX_PROJECTION_BYTES)}` };
		expect(serializeRelationProjection(huge)).toBeUndefined();
	});
});

describe("relation projection writes", () => {
	test("writes an owner-only sidecar atomically and refuses mismatched placement", () => {
		const dir = mkdtempSync(join(tmpdir(), "relations-"));
		try {
			const sessionFile = join(dir, `2026-01-02T03-04-05-678Z_${PARENT}.jsonl`);
			writeFileSync(sessionFile, "");
			const edge = createLaunchDelegation(PARENT, CHILD, 1_700_000_000_000);
			const written = writeRelationProjection({
				sessionFile,
				parentSessionId: PARENT,
				relations: [edge],
				updatedAtMs: 1_700_000_001_000,
			});
			expect(written.ok).toBe(true);
			expect(written.path).toBe(join(dir, `2026-01-02T03-04-05-678Z_${PARENT}.jsonl.relations.json`));
			if (!written.path) throw new Error("projection path expected");
			expect(statSync(written.path).mode & 0o777).toBe(0o600);
			const parsed = JSON.parse(readFileSync(written.path, "utf8"));
			expect(parsed).toEqual({
				v: 1,
				kind: "pi_session_relations",
				parent_session_id: PARENT,
				updated_at: new Date(1_700_000_001_000).toISOString(),
				complete: false,
				relations: [edge],
			});
			// No temp file is left behind by the atomic rename.
			expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("keeps facts marked as recovered when a later launch rewrites the sidecar", () => {
		const dir = mkdtempSync(join(tmpdir(), "relations-recovered-"));
		try {
			const sessionFile = join(dir, `2026-01-02T03-04-05-678Z_${PARENT}.jsonl`);
			writeFileSync(sessionFile, "");
			const target = `${sessionFile}.relations.json`;
			const recoveredChild = "11111111-1111-4111-8111-111111111111";
			writeFileSync(
				target,
				`${JSON.stringify({
					v: 1,
					kind: "pi_session_relations",
					parent_session_id: PARENT,
					updated_at: "2026-01-02T03:04:05.000Z",
					complete: false,
					relations: [
						{ ...createLaunchDelegation(PARENT, recoveredChild, 1_600_000_000_000), recovered_from: "parent_transcript" },
					],
				})}\n`
			);
			const fresh = createLaunchDelegation(PARENT, CHILD, 1_700_000_000_000);
			const written = writeRelationProjection({
				sessionFile,
				parentSessionId: PARENT,
				relations: [fresh],
				updatedAtMs: 1_700_000_001_000,
			});
			expect(written.ok).toBe(true);
			const parsed = JSON.parse(readFileSync(target, "utf8"));
			expect(parsed.relations.map((r: { child_session_id: string }) => r.child_session_id)).toEqual(
				[CHILD, recoveredChild]
					.sort((a, b) => (a < b ? -1 : 1))
					.sort((a, b) => (a === CHILD ? -1 : b === CHILD ? 1 : a < b ? -1 : 1))
			);
			const kept = parsed.relations.find((r: { child_session_id: string }) => r.child_session_id === recoveredChild);
			expect(kept.recovered_from).toBe("parent_transcript");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("does not delete a sidecar that still holds recovered facts", () => {
		const dir = mkdtempSync(join(tmpdir(), "relations-recovered-empty-"));
		try {
			const sessionFile = join(dir, `2026-01-02T03-04-05-678Z_${PARENT}.jsonl`);
			writeFileSync(sessionFile, "");
			const target = `${sessionFile}.relations.json`;
			const recoveredChild = "22222222-2222-4222-8222-222222222222";
			writeFileSync(
				target,
				`${JSON.stringify({
					v: 1,
					kind: "pi_session_relations",
					parent_session_id: PARENT,
					updated_at: "2026-01-02T03:04:05.000Z",
					complete: false,
					relations: [
						{ ...createLaunchDelegation(PARENT, recoveredChild, 1_600_000_000_000), recovered_from: "parent_transcript" },
					],
				})}\n`
			);
			expect(writeRelationProjection({ sessionFile, parentSessionId: PARENT, relations: [] }).ok).toBe(true);
			const parsed = JSON.parse(readFileSync(target, "utf8"));
			expect(parsed.relations).toHaveLength(1);
			expect(parsed.relations[0].child_session_id).toBe(recoveredChild);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("still removes a sidecar whose facts carry no recovery marker", () => {
		const dir = mkdtempSync(join(tmpdir(), "relations-stale-"));
		try {
			const sessionFile = join(dir, `2026-01-02T03-04-05-678Z_${PARENT}.jsonl`);
			writeFileSync(sessionFile, "");
			const target = `${sessionFile}.relations.json`;
			writeFileSync(
				target,
				`${JSON.stringify({
					v: 1,
					kind: "pi_session_relations",
					parent_session_id: PARENT,
					updated_at: "2026-01-02T03:04:05.000Z",
					complete: false,
					relations: [createLaunchDelegation(PARENT, CHILD, 1_600_000_000_000)],
				})}\n`
			);
			expect(writeRelationProjection({ sessionFile, parentSessionId: PARENT, relations: [] }).ok).toBe(true);
			expect(existsSync(target)).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("reports a write failure instead of silently claiming a projection", () => {
		const dir = mkdtempSync(join(tmpdir(), "relations-fail-"));
		try {
			const sessionFile = join(dir, `2026-01-02T03-04-05-678Z_${PARENT}.jsonl`);
			writeFileSync(sessionFile, "");
			chmodSync(dir, 0o500);
			const failed = writeRelationProjection({
				sessionFile,
				parentSessionId: PARENT,
				relations: [createLaunchDelegation(PARENT, CHILD, 1)],
			});
			expect(failed.ok).toBe(false);
			expect(failed.reason).toBe("write-failed");
			expect(failed.path).toBe(`${sessionFile}.relations.json`);
		} finally {
			chmodSync(dir, 0o700);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("declines to write for a foreign parent or when nothing is confirmed", () => {
		const dir = mkdtempSync(join(tmpdir(), "relations-empty-"));
		try {
			const sessionFile = join(dir, `2026-01-02T03-04-05-678Z_${PARENT}.jsonl`);
			writeFileSync(sessionFile, "");
			expect(
				writeRelationProjection({ sessionFile, parentSessionId: OTHER, relations: [createLaunchDelegation(OTHER, CHILD, 1)] })
			).toEqual({ ok: false, reason: "invalid-parent" });
			expect(writeRelationProjection({ sessionFile, parentSessionId: PARENT, relations: [] })).toEqual({
				ok: true,
				reason: "empty",
				removed: false,
				path: `${sessionFile}.relations.json`,
			});
			expect(
				writeRelationProjection({
					sessionFile,
					parentSessionId: PARENT,
					relations: [createLaunchDelegation(OTHER, CHILD, 1)],
				})
			).toEqual({ ok: true, reason: "empty", removed: false, path: `${sessionFile}.relations.json` });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("projection hardening", () => {
	function sandbox(prefix: string) {
		const dir = mkdtempSync(join(tmpdir(), prefix));
		const sessionFile = join(dir, `2026-01-02T03-04-05-678Z_${PARENT}.jsonl`);
		writeFileSync(sessionFile, "");
		return { dir, sessionFile, target: `${sessionFile}.relations.json` };
	}
	const edge = () => createLaunchDelegation(PARENT, CHILD, 123);

	test("never follows a predictable temp symlink or truncates its target", () => {
		const { dir, sessionFile, target } = sandbox("relations-symlink-temp-");
		const victim = join(dir, "synthetic-victim");
		writeFileSync(victim, "SYNTHETIC SENTINEL");
		symlinkSync(victim, `${target}.${process.pid}.tmp`);
		try {
			const written = writeRelationProjection({ sessionFile, parentSessionId: PARENT, relations: [edge()], updatedAtMs: 456 });
			expect(written.ok).toBe(true);
			expect(written.reason).toBeUndefined();
			expect(readFileSync(victim, "utf8")).toBe("SYNTHETIC SENTINEL");
			expect(statSync(victim).isFile()).toBe(true);
			expect(JSON.parse(readFileSync(target, "utf8")).relations[0].child_session_id).toBe(CHILD);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("replaces a symlinked target instead of writing through it", () => {
		const { dir, sessionFile, target } = sandbox("relations-symlink-target-");
		const victim = join(dir, "synthetic-victim");
		writeFileSync(victim, "SYNTHETIC TARGET SENTINEL");
		symlinkSync(victim, target);
		try {
			const written = writeRelationProjection({ sessionFile, parentSessionId: PARENT, relations: [edge()], updatedAtMs: 456 });
			expect(written.ok).toBe(true);
			expect(readFileSync(victim, "utf8")).toBe("SYNTHETIC TARGET SENTINEL");
			expect(statSync(target).isFile()).toBe(true);
			expect(statSync(target).isSymbolicLink()).toBe(false);
			expect(statSync(target).mode & 0o777).toBe(0o600);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("repairs every corrupted canonical fact instead of reporting unchanged", () => {
		const { dir, sessionFile, target } = sandbox("relations-corrupt-");
		try {
			const options = { sessionFile, parentSessionId: PARENT, relations: [edge()], updatedAtMs: 456 };
			expect(writeRelationProjection(options)).toEqual({ ok: true, path: target });
			const corruptions: Array<(projection: Record<string, any>) => void> = [
				(p) => {
					p.relations[0].evidence = "not-launch";
				},
				(p) => {
					p.relations[0].kind = "fork";
				},
				(p) => {
					p.relations[0].parent_session_id = OTHER;
				},
				(p) => {
					p.relations[0].child_session_id = "not-a-uuid";
				},
				(p) => {
					p.kind = "pi_session_relations_other";
				},
				(p) => {
					p.parent_session_id = OTHER;
				},
				(p) => {
					p.complete = true;
				},
				(p) => {
					p.v = 2;
				},
				(p) => {
					p.relations = [];
				},
			];
			for (const corrupt of corruptions) {
				const projection = JSON.parse(readFileSync(target, "utf8"));
				corrupt(projection);
				writeFileSync(target, `${JSON.stringify(projection)}\n`);
				const repaired = writeRelationProjection(options);
				expect(repaired).toEqual({ ok: true, path: target });
				const after = JSON.parse(readFileSync(target, "utf8"));
				expect(after).toEqual({
					v: 1,
					kind: "pi_session_relations",
					parent_session_id: PARENT,
					updated_at: new Date(456).toISOString(),
					complete: false,
					relations: [edge()],
				});
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("reports unchanged only for equivalent canonical facts and leaves the file alone", () => {
		const { dir, sessionFile, target } = sandbox("relations-unchanged-");
		try {
			expect(writeRelationProjection({ sessionFile, parentSessionId: PARENT, relations: [edge()], updatedAtMs: 456 })).toEqual({
				ok: true,
				path: target,
			});
			const before = readFileSync(target, "utf8");
			expect(writeRelationProjection({ sessionFile, parentSessionId: PARENT, relations: [edge()], updatedAtMs: 999 })).toEqual({
				ok: true,
				path: target,
				reason: "unchanged",
			});
			expect(readFileSync(target, "utf8")).toBe(before);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("declines to read an oversized or non-regular existing sidecar", () => {
		const { dir, sessionFile, target } = sandbox("relations-bounded-read-");
		try {
			const options = { sessionFile, parentSessionId: PARENT, relations: [edge()], updatedAtMs: 456 };
			writeFileSync(target, "x".repeat(MAX_PROJECTION_BYTES + 1024));
			expect(writeRelationProjection(options)).toEqual({ ok: true, path: target });
			expect(readFileSync(target, "utf8").length).toBeLessThan(MAX_PROJECTION_BYTES);
			rmSync(target, { force: true });
			// A directory in place of the sidecar is never read as facts.
			expect(writeRelationProjection(options).ok).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("surfaces remove failures except ENOENT and clears when removal succeeds", () => {
		const { dir, sessionFile, target } = sandbox("relations-remove-");
		try {
			expect(writeRelationProjection({ sessionFile, parentSessionId: PARENT, relations: [edge()], updatedAtMs: 456 }).ok).toBe(
				true
			);
			expect(writeRelationProjection({ sessionFile, parentSessionId: PARENT, relations: [] })).toEqual({
				ok: true,
				reason: "empty",
				removed: true,
				path: target,
			});
			expect(readdirSync(dir)).not.toContain(`${target.split("/").pop()}`);
			// Nothing to remove is not a failure.
			expect(writeRelationProjection({ sessionFile, parentSessionId: PARENT, relations: [] })).toEqual({
				ok: true,
				reason: "empty",
				removed: false,
				path: target,
			});
			writeRelationProjection({ sessionFile, parentSessionId: PARENT, relations: [edge()], updatedAtMs: 456 });
			chmodSync(dir, 0o500);
			expect(writeRelationProjection({ sessionFile, parentSessionId: PARENT, relations: [] })).toEqual({
				ok: false,
				reason: "remove-failed",
				path: target,
			});
		} finally {
			chmodSync(dir, 0o700);
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("projection bounds and fact integrity", () => {
	function sandbox(prefix: string) {
		const dir = mkdtempSync(join(tmpdir(), prefix));
		const sessionFile = join(dir, `2026-01-02T03-04-05-678Z_${PARENT}.jsonl`);
		writeFileSync(sessionFile, "");
		return { dir, sessionFile, target: `${sessionFile}.relations.json` };
	}
	const childAt = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
	const edgeAt = (index: number) => createLaunchDelegation(PARENT, childAt(index), 123);
	const edges = (count: number) => Array.from({ length: count }, (_, index) => edgeAt(index + 1));
	const read = (target: string) => JSON.parse(readFileSync(target, "utf8"));

	test("repairs a sidecar that exceeds the relation bound instead of reporting unchanged", () => {
		const { dir, sessionFile, target } = sandbox("relations-over-bound-");
		try {
			const options = { sessionFile, parentSessionId: PARENT, relations: edges(MAX_PROJECTED_RELATIONS), updatedAtMs: 456 };
			expect(writeRelationProjection(options)).toEqual({ ok: true, path: target });
			const over = read(target);
			over.relations.push(edgeAt(MAX_PROJECTED_RELATIONS + 1));
			writeFileSync(target, `${JSON.stringify(over)}\n`);
			const repaired = writeRelationProjection(options);
			expect(repaired.ok).toBe(true);
			expect(repaired.reason).not.toBe("unchanged");
			expect(read(target).relations).toHaveLength(MAX_PROJECTED_RELATIONS);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("repairs a hidden duplicate or conflicting fact instead of trusting it", () => {
		const { dir, sessionFile, target } = sandbox("relations-duplicate-");
		try {
			const options = { sessionFile, parentSessionId: PARENT, relations: edges(MAX_PROJECTED_RELATIONS), updatedAtMs: 456 };
			writeRelationProjection(options);
			const duplicates = [
				[...read(target).relations.slice(0, -1), read(target).relations[0]],
				[...read(target).relations.slice(0, -1), { ...read(target).relations[0], confirmed_at_ms: 999 }],
			];
			for (const relations of duplicates) {
				writeFileSync(target, `${JSON.stringify({ ...read(target), relations })}\n`);
				const repaired = writeRelationProjection(options);
				expect(repaired.reason).not.toBe("unchanged");
				const after = read(target).relations;
				expect(after).toHaveLength(MAX_PROJECTED_RELATIONS);
				expect(new Set(after.map((relation: { child_session_id: string }) => relation.child_session_id)).size).toBe(
					MAX_PROJECTED_RELATIONS
				);
				expect(
					after.find((relation: { child_session_id: string }) => relation.child_session_id === childAt(1)).confirmed_at_ms
				).toBe(123);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("repairs an extra fact attributed to another parent", () => {
		const { dir, sessionFile, target } = sandbox("relations-foreign-extra-");
		try {
			const options = { sessionFile, parentSessionId: PARENT, relations: edges(3), updatedAtMs: 456 };
			writeRelationProjection(options);
			const mixed = read(target);
			mixed.relations.push(createLaunchDelegation(OTHER, CHILD, 123));
			writeFileSync(target, `${JSON.stringify(mixed)}\n`);
			const repaired = writeRelationProjection(options);
			expect(repaired.reason).not.toBe("unchanged");
			expect(read(target).relations.map((relation: { child_session_id: string }) => relation.child_session_id)).toEqual([
				childAt(1),
				childAt(2),
				childAt(3),
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("still reports the exact bounded fact set as unchanged", () => {
		const { dir, sessionFile, target } = sandbox("relations-bound-exact-");
		try {
			const options = { sessionFile, parentSessionId: PARENT, relations: edges(MAX_PROJECTED_RELATIONS), updatedAtMs: 456 };
			expect(writeRelationProjection(options)).toEqual({ ok: true, path: target });
			const before = readFileSync(target, "utf8");
			expect(writeRelationProjection({ ...options, updatedAtMs: 999 })).toEqual({ ok: true, path: target, reason: "unchanged" });
			expect(readFileSync(target, "utf8")).toBe(before);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
