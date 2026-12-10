// Generated from pi-private/visibility-reader.ts by scripts/sync-history-worker.mjs; do not edit.
// Read-only visibility policy shared with independently installed history-search.
import { createHash } from "node:crypto";
import { constants, closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

export const VISIBILITY_MARKER = ".pi-private";
export interface VisibilityCaller {
	cwd: string;
	sessionId: string | null;
}
export interface VisibilityHeader {
	id: string;
	cwd?: string;
	parentSession?: string;
}

function canonical(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}
/** Real repository identity, never a user-supplied project search filter. */
export function repoRoot(cwd: string): string {
	const start = canonical(cwd);
	let marked: string | undefined;
	for (let dir = start; ; dir = dirname(dir)) {
		if (present(join(dir, VISIBILITY_MARKER))) marked ??= dir;
		if (existsSync(join(dir, ".git"))) return dir;
		if (dirname(dir) === dir) return marked ?? start;
	}
}
export function present(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ENOENT";
	}
}
export function ownedPath(stat: { isSymbolicLink(): boolean; uid: number }): boolean {
	return !stat.isSymbolicLink() && (typeof process.getuid !== "function" || stat.uid === process.getuid());
}
export function ownedFile(path: string): void {
	const s = lstatSync(path);
	if (!s.isFile() || !ownedPath(s) || s.mode & 0o022) throw Error("Refusing unsafe privacy file");
}
export function sessionVisibilityPath(id: string): string {
	if (!id.trim()) throw Error("A session ID is required");
	const state = process.env.XDG_STATE_HOME;
	const root = state && isAbsolute(state) ? state : join(homedir(), ".local/state");
	return join(root, "byteowlz/pi-private/session-visibility", `${createHash("sha256").update(id).digest("hex")}.json`);
}
/** null means no explicit preference; corrupt/unreadable flags deny discovery. */
export function sessionPrivateSetting(id: string): boolean | null {
	const file = sessionVisibilityPath(id);
	if (!present(file)) return null;
	try {
		ownedFile(file);
		if (lstatSync(file).size > 4096) return true;
		const data = JSON.parse(readFileSync(file, "utf8"));
		return data?.version === 1 && typeof data.private === "boolean" ? data.private : true;
	} catch {
		return true;
	}
}
/** Read only the bounded session header, never transcript bodies for policy. */
export function visibilityHeader(file: string): VisibilityHeader | null {
	let fd: number | undefined;
	try {
		fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		if (!fstatSync(fd).isFile()) return null;
		const bytes = Buffer.alloc(65536);
		const n = readSync(fd, bytes, 0, bytes.length, 0);
		const first = bytes.subarray(0, n).toString("utf8").split("\n", 1)[0];
		const h = JSON.parse(first);
		if (h?.type !== "session" || typeof h.id !== "string") return null;
		return {
			id: h.id,
			cwd: typeof h.cwd === "string" ? h.cwd : undefined,
			parentSession: typeof h.parentSession === "string" ? h.parentSession : undefined,
		};
	} catch {
		return null;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}
export function inheritedSessionPrivate(file: string, seen = new Set<string>()): boolean {
	if (seen.size >= 32 || seen.has(file)) return true;
	seen.add(file);
	const header = visibilityHeader(file);
	if (!header) return seen.size > 1;
	const explicit = sessionPrivateSetting(header.id);
	if (explicit !== null) return explicit;
	return !!header.parentSession && inheritedSessionPrivate(resolve(dirname(file), header.parentSession), seen);
}
export function canSeeSession(file: string, caller: VisibilityCaller): boolean {
	const header = visibilityHeader(file);
	if (!header) return false;
	const id = header.id;
	if (caller.sessionId && id === caller.sessionId) return true;
	if (sessionPrivateSetting(id) === true || inheritedSessionPrivate(file)) return false;
	if (header.cwd) {
		const root = repoRoot(header.cwd);
		if (present(join(root, VISIBILITY_MARKER)) && repoRoot(caller.cwd) !== root) return false;
	}
	return true;
}
