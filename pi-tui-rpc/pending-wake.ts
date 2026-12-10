/**
 * Read-only view of this Session's pending pi-schedule wake-ups, for `get_state`.
 *
 * A Session that called the `sleep` tool is idle but not finished: it resumes on
 * its own when the timer fires. Clients could only learn that by opening the last
 * tool call. pi-schedule owns the store (`<agent dir>/schedule/wakes/<session>.json`,
 * version 1); this module never writes it, arms nothing and cancels nothing.
 * Absent, unreadable or malformed data yields no field: unknown is not "awake".
 */

import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface PendingWakeState {
	/** Wake-ups still pending, including overdue ones. */
	count: number;
	/** ISO due time of the earliest one. In the past means it is waking or was missed while closed. */
	nextFireAt: string;
	/** The agent's own reminder for that wake-up; presentation text, bounded. */
	note?: string;
}

const MAX_STORE_BYTES = 256 * 1024;
const MAX_NOTE = 280;
const SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/;

function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

export function pendingWakeState(sessionId: string | undefined, root = agentDir()): PendingWakeState | undefined {
	if (!sessionId || !SESSION_ID.test(sessionId)) return undefined;
	let fd: number | undefined;
	try {
		fd = openSync(join(root, "schedule", "wakes", `${sessionId}.json`), constants.O_RDONLY | constants.O_NOFOLLOW);
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > MAX_STORE_BYTES) return undefined;
		const data: unknown = JSON.parse(readFileSync(fd, "utf8"));
		if (!data || typeof data !== "object" || (data as { version?: unknown }).version !== 1) return undefined;
		const wakes = (data as { wakes?: unknown }).wakes;
		if (!Array.isArray(wakes) || wakes.length === 0) return undefined;
		let next: { at: number; fireAt: string; note: string } | undefined;
		for (const wake of wakes) {
			if (!wake || typeof wake !== "object") return undefined;
			const { fireAt, note } = wake as { fireAt?: unknown; note?: unknown };
			const at = typeof fireAt === "string" ? Date.parse(fireAt) : Number.NaN;
			if (typeof fireAt !== "string" || !Number.isFinite(at)) return undefined;
			if (!next || at < next.at) next = { at, fireAt, note: typeof note === "string" ? note : "" };
		}
		if (!next) return undefined;
		const line = next.note.replace(/\s+/g, " ").trim();
		const note = Array.from(line).slice(0, MAX_NOTE).join("");
		return { count: wakes.length, nextFireAt: new Date(next.at).toISOString(), ...(note ? { note } : {}) };
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}
