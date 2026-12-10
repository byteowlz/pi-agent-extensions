import { randomBytes } from "node:crypto";
import { constants, closeSync, fstatSync, fsyncSync, openSync, readSync, renameSync, unlinkSync, writeSync } from "node:fs";

/**
 * Explicit delegation evidence for spawned subagents.
 *
 * A delegation edge is only ever written from an ORIGINAL launch receipt: the
 * native child Session id that this extension generated for `--session-id`, the
 * native id of the Session that spawned it, and herdr's confirmation that this
 * exact agent started. Nothing here derives identity from names, tabs, cwd,
 * timestamps, session-file names or history scans; missing evidence is simply
 * absent, and an absent edge means "unknown root", never a guessed parent.
 *
 * The record is additive and identity-only so existing ledgers keep loading:
 * unknown/extra fields are ignored, and a malformed `delegation` object is
 * dropped rather than trusted.
 */

/** Highest number of relations projected for one parent Session. */
export const MAX_PROJECTED_RELATIONS = 200;
/** Hard byte ceiling for one projected relations sidecar. */
export const MAX_PROJECTION_BYTES = 64 * 1024;
/** Hard character ceiling for any single identity string. */
export const MAX_IDENTITY_CHARS = 36;
/** Only evidence class currently admissible: a confirmed launcher receipt. */
export const LAUNCH_EVIDENCE = "launch";

const NATIVE_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface Delegation {
	kind: "delegation";
	/** Native Session id of the spawning (authoring) Session. */
	parent_session_id: string;
	/** Native Session id the launcher generated for the child. */
	child_session_id: string;
	/** `launch` means herdr confirmed this exact agent started. */
	evidence: "launch";
	confirmed_at_ms: number;
}

export interface RelationProjection {
	v: 1;
	kind: "pi_session_relations";
	parent_session_id: string;
	updated_at: string;
	/**
	 * Always false: the projection lists only edges this producer confirmed at
	 * launch, so the absence of a relation is never evidence of absence.
	 */
	complete: false;
	relations: Delegation[];
}

/** A native Pi Session id: uuid-shaped and bounded. */
export function isNativeSessionId(value: unknown): value is string {
	return typeof value === "string" && value.length <= MAX_IDENTITY_CHARS && NATIVE_SESSION_ID.test(value);
}

function isTimestamp(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * Build a delegation edge from an original launch receipt. Returns undefined
 * when either id is not a native Session id or when the ids are identical: a
 * self-edge is never a relation.
 */
export function createLaunchDelegation(
	parentSessionId: unknown,
	childSessionId: unknown,
	confirmedAtMs: unknown
): Delegation | undefined {
	if (!isNativeSessionId(parentSessionId) || !isNativeSessionId(childSessionId)) return undefined;
	if (isTimestamp(confirmedAtMs) === false) return undefined;
	if (parentSessionId.toLowerCase() === childSessionId.toLowerCase()) return undefined;
	return {
		kind: "delegation",
		parent_session_id: parentSessionId,
		child_session_id: childSessionId,
		evidence: LAUNCH_EVIDENCE,
		confirmed_at_ms: confirmedAtMs,
	};
}

/**
 * Validate a persisted delegation object. Unknown fields are ignored; anything
 * outside the bounded identity-only shape (including evidence classes this
 * producer cannot vouch for) yields undefined so the caller treats the record
 * as having no edge.
 */
/** Marker for facts reconstructed from durable parent transcripts, not this run. */
export const RECOVERED_FROM = "parent_transcript";

/**
 * Facts a previous writer marked as recovered from durable evidence. They are
 * additive and never authoritative: this run's confirmed launches stay the only
 * edges it can vouch for, and a sidecar holding recovered facts is not deleted
 * merely because this run knows of none. Anything unmarked, invalid or naming a
 * different parent is ignored here.
 */
function recoveredFacts(existingText: string | undefined, parentSessionId: string): Delegation[] {
	if (existingText === undefined) return [];
	let existing: unknown;
	try {
		existing = JSON.parse(existingText);
	} catch {
		return [];
	}
	if (!existing || typeof existing !== "object" || Array.isArray(existing)) return [];
	const record = existing as Record<string, unknown>;
	if (record.v !== 1 || record.kind !== "pi_session_relations") return [];
	if (typeof record.parent_session_id !== "string") return [];
	if (record.parent_session_id.toLowerCase() !== parentSessionId.toLowerCase()) return [];
	if (!Array.isArray(record.relations)) return [];
	const facts: Delegation[] = [];
	for (const raw of record.relations) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
		if ((raw as Record<string, unknown>).recovered_from !== RECOVERED_FROM) continue;
		const relation = parseDelegation(raw);
		if (!relation) continue;
		if (relation.parent_session_id.toLowerCase() !== parentSessionId.toLowerCase()) continue;
		facts.push(relation);
	}
	return facts;
}

export function parseDelegation(raw: unknown): Delegation | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const value = raw as Record<string, unknown>;
	if (value.kind !== "delegation") return undefined;
	if (value.evidence !== LAUNCH_EVIDENCE) return undefined;
	return createLaunchDelegation(value.parent_session_id, value.child_session_id, value.confirmed_at_ms);
}

/**
 * Sidecar path for the ADJACENT parent Session file. The producer refuses to
 * project onto any file whose name does not carry the exact parent Session id,
 * so a projection can never describe a different Session than the one it sits
 * beside.
 */
export function relationProjectionPath(sessionFile: unknown, parentSessionId: unknown): string | undefined {
	if (typeof sessionFile !== "string" || sessionFile.length === 0) return undefined;
	if (!isNativeSessionId(parentSessionId)) return undefined;
	if (!sessionFile.endsWith(".jsonl")) return undefined;
	if (!sessionFile.endsWith(`_${parentSessionId}.jsonl`)) return undefined;
	return `${sessionFile}.relations.json`;
}

/**
 * Deterministic, bounded projection text. Relations are validated, deduplicated
 * by child id, refused when their parent does not match, sorted by child id and
 * truncated at the entry cap; the serialized form must fit the byte ceiling.
 */
export function buildRelationProjection(
	parentSessionId: unknown,
	relations: unknown,
	updatedAtMs: unknown
): RelationProjection | undefined {
	if (!isNativeSessionId(parentSessionId)) return undefined;
	if (!isTimestamp(updatedAtMs)) return undefined;
	if (!Array.isArray(relations)) return undefined;
	const byChild = new Map<string, Delegation>();
	for (const raw of relations) {
		const relation = parseDelegation(raw);
		if (!relation) continue;
		if (relation.parent_session_id.toLowerCase() !== parentSessionId.toLowerCase()) continue;
		if (!byChild.has(relation.child_session_id.toLowerCase())) {
			byChild.set(relation.child_session_id.toLowerCase(), relation);
		}
	}
	const bounded = [...byChild.values()]
		.sort((a, b) => a.child_session_id.localeCompare(b.child_session_id))
		.slice(0, MAX_PROJECTED_RELATIONS);
	return {
		v: 1,
		kind: "pi_session_relations",
		parent_session_id: parentSessionId,
		updated_at: new Date(updatedAtMs).toISOString(),
		complete: false,
		relations: bounded,
	};
}

export function serializeRelationProjection(
	projection: RelationProjection,
	recovered: readonly Delegation[] = []
): string | undefined {
	const marked = new Set(recovered.map((relation) => canonicalFact(relation)));
	const relations = projection.relations.map((relation) =>
		marked.has(canonicalFact(relation)) ? { ...relation, recovered_from: RECOVERED_FROM } : relation
	);
	const text = `${JSON.stringify({ ...projection, relations })}\n`;
	return Buffer.byteLength(text, "utf8") <= MAX_PROJECTION_BYTES ? text : undefined;
}

export interface ProjectionWriteResult {
	ok: boolean;
	path?: string;
	/** `unchanged`/`empty` are successful outcomes; the rest are failures. */
	reason?: "empty" | "invalid-parent" | "too-large" | "unchanged" | "write-failed" | "remove-failed";
	/** Set for the `empty` outcome: whether a stale sidecar was actually removed. */
	removed?: boolean;
}

/** O_NOFOLLOW where the platform has it: never resolve a symlink we did not create. */
const NO_FOLLOW = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
const MAX_TEMP_ATTEMPTS = 5;

/**
 * Bounded, no-follow read of an existing sidecar. A symlink, a non-regular file
 * or anything above the byte ceiling is not a fact set, so it yields undefined
 * (which the caller treats as "must rewrite", never as "unchanged").
 */
function readExistingProjection(target: string): string | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(target, constants.O_RDONLY | NO_FOLLOW);
		const stats = fstatSync(fd);
		if (!stats.isFile() || stats.size > MAX_PROJECTION_BYTES) return undefined;
		const buffer = Buffer.alloc(stats.size + 1);
		let total = 0;
		while (total <= stats.size) {
			const read = readSync(fd, buffer, total, buffer.length - total, total);
			if (read <= 0) break;
			total += read;
		}
		return total > MAX_PROJECTION_BYTES ? undefined : buffer.subarray(0, total).toString("utf8");
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// already closed or unreadable: nothing to release
			}
		}
	}
}

/** One comparison key per relation: every canonical fact, nothing normalized away. */
function canonicalFact(relation: Delegation): string {
	return [
		relation.kind,
		relation.parent_session_id.toLowerCase(),
		relation.child_session_id.toLowerCase(),
		relation.evidence,
		String(relation.confirmed_at_ms),
	].join("|");
}

/** Envelope facts a readable projection must satisfy. */
function envelopeMatches(record: Record<string, unknown>, projection: RelationProjection): boolean {
	if (record.v !== projection.v || record.kind !== projection.kind) return false;
	if (typeof record.parent_session_id !== "string") return false;
	if (record.parent_session_id.toLowerCase() !== projection.parent_session_id.toLowerCase()) return false;
	return record.complete === projection.complete;
}

/**
 * Canonical fact keys for an existing relation list, or undefined when it is not
 * a readable fact set: over the bound, unrepresentable, attributed to another
 * parent, or holding a duplicate/conflicting child. Nothing is normalized away.
 */
function existingFactKeys(relations: unknown[], projection: RelationProjection): string[] | undefined {
	if (relations.length > MAX_PROJECTED_RELATIONS) return undefined;
	const children = new Set<string>();
	const facts: string[] = [];
	for (const raw of relations) {
		const relation = parseDelegation(raw);
		if (!relation) return undefined;
		if (relation.parent_session_id.toLowerCase() !== projection.parent_session_id.toLowerCase()) return undefined;
		const child = relation.child_session_id.toLowerCase();
		if (children.has(child)) return undefined;
		children.add(child);
		facts.push(canonicalFact(relation));
	}
	return facts.sort();
}

/**
 * True only when the existing sidecar is exactly the fact set we would write.
 * A reader that rejects more than the bound must never receive such a file, so an
 * over-bound, duplicate, conflicting or foreign fact set is a repair, never
 * "unchanged".
 */
function sameCanonicalFacts(existingText: string, projection: RelationProjection): boolean {
	let existing: unknown;
	try {
		existing = JSON.parse(existingText);
	} catch {
		return false;
	}
	if (!existing || typeof existing !== "object" || Array.isArray(existing)) return false;
	const record = existing as Record<string, unknown>;
	if (!envelopeMatches(record, projection)) return false;
	if (!Array.isArray(record.relations)) return false;
	const facts = existingFactKeys(record.relations, projection);
	if (!facts) return false;
	const desired = projection.relations.map((relation) => canonicalFact(relation)).sort();
	return facts.length === desired.length && facts.every((fact, index) => fact === desired[index]);
}

function closeQuietly(fd: number | undefined): void {
	if (fd === undefined) return;
	try {
		closeSync(fd);
	} catch {
		// already closed or unusable: nothing left to release
	}
}

function removeQuietly(path: string): void {
	try {
		unlinkSync(path);
	} catch {
		// best effort: a leftover randomly-named temp is inert, never a projection
	}
}

function writeAll(fd: number, payload: Buffer): void {
	let offset = 0;
	while (offset < payload.length) {
		const written = writeSync(fd, payload, offset, payload.length - offset);
		if (written <= 0) throw new Error("short write");
		offset += written;
	}
}

/**
 * Create a temp file exclusively (O_EXCL, no-follow, 0600) under an unpredictable
 * name. An existing file or symlink at any candidate name is never opened, so a
 * predictable temp path cannot be used to overwrite an unrelated file.
 */
function createExclusiveTemp(target: string): { fd: number; path: string } | undefined {
	const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW;
	for (let attempt = 0; attempt < MAX_TEMP_ATTEMPTS; attempt++) {
		const path = `${target}.${randomBytes(8).toString("hex")}.tmp`;
		try {
			return { fd: openSync(path, flags, 0o600), path };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
		}
	}
	return undefined;
}

/** Write the projection through an exclusive temp file, then rename it into place. */
function writeExclusively(target: string, text: string): boolean {
	const created = createExclusiveTemp(target);
	if (!created) return false;
	try {
		writeAll(created.fd, Buffer.from(text, "utf8"));
		fsyncSync(created.fd);
		closeQuietly(created.fd);
		renameSync(created.path, target);
		return true;
	} catch {
		closeQuietly(created.fd);
		removeQuietly(created.path);
		return false;
	}
}
/**
 * Project the parent Session's confirmed delegation edges into a read-only
 * sidecar next to the exact parent Session file. Writes are atomic (exclusive
 * same-directory temp file renamed over the target), owner-only (0600) and
 * bounded; a projection can never be written beside a Session other than the one
 * it names, and an unchanged canonical fact set is left untouched.
 */
export function writeRelationProjection(options: {
	sessionFile: unknown;
	parentSessionId: unknown;
	relations: unknown;
	updatedAtMs?: unknown;
}): ProjectionWriteResult {
	const updatedAtMs = options.updatedAtMs ?? Date.now();
	const target = relationProjectionPath(options.sessionFile, options.parentSessionId);
	if (!target) return { ok: false, reason: "invalid-parent" };
	const projection = buildRelationProjection(options.parentSessionId, options.relations, updatedAtMs);
	if (!projection) return { ok: false, reason: "invalid-parent" };
	// Recovered facts (reconstructed from durable parent transcripts) are additive:
	// this run keeps authority over what it confirmed, and does not silently drop
	// edges it never observed.
	const priorText = readExistingProjection(target);
	const recovered = recoveredFacts(priorText, projection.parent_session_id);
	const known = new Set(projection.relations.map((relation) => canonicalFact(relation)));
	const additive = recovered.filter((relation) => !known.has(canonicalFact(relation)));
	const effective: RelationProjection = { ...projection, relations: [...projection.relations, ...additive] };
	if (effective.relations.length === 0) {
		// The parent has no confirmed edge left: remove only our own sidecar so a
		// stale projection can never outlive the canonical store. A missing file is
		// success; any other failure is reported, never swallowed.
		try {
			unlinkSync(target);
			return { ok: true, reason: "empty", removed: true, path: target };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return { ok: true, reason: "empty", removed: false, path: target };
			}
			return { ok: false, reason: "remove-failed", path: target };
		}
	}
	const text = serializeRelationProjection(effective, additive);
	if (text === undefined) return { ok: false, reason: "too-large", path: target };
	// Unchanged canonical facts are not rewritten: no churn, and `updated_at` moves
	// only when the confirmed set does.
	if (priorText !== undefined && sameCanonicalFacts(priorText, effective)) {
		return { ok: true, path: target, reason: "unchanged" };
	}
	if (!writeExclusively(target, text)) return { ok: false, reason: "write-failed", path: target };
	return { ok: true, path: target };
}
