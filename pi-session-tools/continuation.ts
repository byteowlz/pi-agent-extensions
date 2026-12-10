import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Delegation, isNativeSessionId } from "./delegation.js";

export type WorkPhase = "unknown" | "working" | "waiting" | "settled" | "stopped";
export interface WorkSnapshot {
	version: 1;
	sessionId: string;
	instance: string;
	pid: number;
	phase: WorkPhase;
}
export interface ContinuationChild {
	kind?: string;
	delegation?: Delegation;
	awaitingContinuation?: boolean;
}
const agentRoot = () => join(homedir(), ".pi", "agent");

/** Missing is undefined; malformed/unreadable is null, never an empty successful read. */
function readRecord(file: string): Record<string, unknown> | null | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > 1024 * 1024 || stat.uid !== process.getuid?.()) return null;
		const value: unknown = JSON.parse(readFileSync(fd, "utf8"));
		return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/** Read-only pi-schedule v1 pending-wake metadata. Overdue wakes are still pending. */
export function pendingWake(sessionId: string, root = process.env.PI_CODING_AGENT_DIR ?? agentRoot()): boolean | undefined {
	if (!isNativeSessionId(sessionId)) return undefined;
	const data = readRecord(join(root, "schedule", "wakes", `${sessionId}.json`));
	if (data === undefined) return false;
	if (!data || data.version !== 1 || !Array.isArray(data.wakes)) return undefined;
	for (const item of data.wakes) {
		if (
			!item ||
			typeof item !== "object" ||
			typeof item.id !== "string" ||
			typeof item.note !== "string" ||
			typeof item.durationMs !== "number" ||
			!Number.isFinite(item.durationMs) ||
			item.durationMs <= 0 ||
			typeof item.fireAt !== "string" ||
			!Number.isFinite(Date.parse(item.fireAt))
		)
			return undefined;
	}
	return data.wakes.length > 0;
}

function childPhase(sessionId: string, root: string): WorkPhase | undefined {
	const data = readRecord(join(root, "subagent-state", `${sessionId}.json`));
	if (data === undefined) return undefined; // legacy child: no lifecycle producer
	if (!data || data.sessionId !== sessionId) return "unknown";
	if (data.work === undefined) return undefined;
	const work = data.work as Partial<WorkSnapshot> | null;
	if (
		!work ||
		work.version !== 1 ||
		work.sessionId !== sessionId ||
		!isNativeSessionId(work.instance) ||
		!Number.isInteger(work.pid) ||
		(work.pid ?? 0) <= 0 ||
		!(["unknown", "working", "waiting", "settled", "stopped"] as unknown[]).includes(work.phase)
	)
		return "unknown";
	try {
		process.kill(work.pid as number, 0);
	} catch {
		return "unknown";
	}
	return work.phase;
}

/** Read-only progress facts, never parentage inference or permission to resume a child. */
export function continuationStatus(
	raw: string,
	child: ContinuationChild | undefined,
	parentSessionId: string,
	roots: { state?: string; wakes?: string } = {}
): string {
	if (!child) return raw;
	if (raw !== "done") {
		if (raw === "working") child.awaitingContinuation = false;
		return raw;
	}
	const edge = child.delegation;
	if (
		(child.kind && child.kind !== "pi") ||
		!edge ||
		edge.parent_session_id !== parentSessionId ||
		!isNativeSessionId(edge.child_session_id)
	)
		return raw;
	const pending = pendingWake(edge.child_session_id, roots.wakes);
	const phase = childPhase(edge.child_session_id, roots.state ?? agentRoot());
	if (pending === undefined) return "unknown";
	if (phase === "working") return "working";
	if (pending || phase === "waiting") {
		child.awaitingContinuation = true;
		return "waiting";
	}
	if (phase === "unknown" || phase === "stopped") return "unknown";
	if (child.awaitingContinuation && phase !== "settled") return "waiting";
	child.awaitingContinuation = false;
	return raw;
}
