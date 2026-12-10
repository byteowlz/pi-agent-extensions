import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, sep } from "node:path";

/**
 * A `./.private` marker opts the current directory into sealed session storage.
 * Detection is deliberately strict: a marker that is a symlink, a directory, not
 * owned by this user, or writable by group/world is refused rather than trusted,
 * because it decides where a session file is written and whether it is removed.
 */
export const MARKER_NAME = ".private";

export interface MarkedProject {
	cwd: string;
	markerPath: string;
	/** Absolute owner-only directory that receives the sealed session files. */
	dir: string;
	/** Remove the plaintext session only after a verified seal. */
	remove: boolean;
}

export type MarkerState =
	| { marked: true; project: MarkedProject }
	| { marked: false; present: false }
	| { marked: false; present: true; error: string };

export function markerPath(cwd: string): string {
	return join(cwd, MARKER_NAME);
}

/** Stable, filesystem-safe project key: readable name plus a path digest. */
export function projectSlug(cwd: string): string {
	const base = cwd.split(sep).filter(Boolean).pop() ?? "project";
	const clean = base.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 40) || "project";
	const digest = createHash("sha256").update(cwd).digest("hex").slice(0, 8);
	return `${clean}-${digest}`;
}

/** Default private store root, outside any repository. */
export function stateRoot(env: NodeJS.ProcessEnv = process.env): string {
	const xdg = env.XDG_STATE_HOME?.trim();
	if (xdg && isAbsolute(xdg)) return join(xdg, "byteowlz", "pi-private");
	return join(homedir(), ".local", "state", "byteowlz", "pi-private");
}

export function defaultProjectDir(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
	return join(stateRoot(env), "projects", projectSlug(cwd));
}

function parseMarker(text: string, cwd: string, env: NodeJS.ProcessEnv): { dir: string; remove: boolean } {
	const trimmed = text.trim();
	if (!trimmed) return { dir: defaultProjectDir(cwd, env), remove: false };
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		throw new Error(`${markerPath(cwd)} must be empty or a JSON object`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${markerPath(cwd)} must be a JSON object`);
	const raw = parsed as Record<string, unknown>;
	const unknown = Object.keys(raw).filter((key) => key !== "dir" && key !== "remove");
	if (unknown.length) throw new Error(`${markerPath(cwd)} has unknown keys: ${unknown.join(", ")}`);
	const dir = raw.dir === undefined ? defaultProjectDir(cwd, env) : raw.dir;
	if (typeof dir !== "string" || !isAbsolute(dir)) throw new Error(`${markerPath(cwd)} dir must be an absolute path`);
	if (normalize(dir) !== dir || dir.split(sep).includes(".."))
		throw new Error(`${markerPath(cwd)} dir must be a normalized path without ..`);
	if (dir === sep) throw new Error(`${markerPath(cwd)} dir must not be the filesystem root`);
	if (raw.remove !== undefined && typeof raw.remove !== "boolean") throw new Error(`${markerPath(cwd)} remove must be a boolean`);
	return { dir, remove: raw.remove === true };
}

export function readMarker(cwd: string, env: NodeJS.ProcessEnv = process.env): MarkerState {
	const path = markerPath(cwd);
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { marked: false, present: false };
		return { marked: false, present: true, error: `cannot inspect ${path}: ${(error as Error).message}` };
	}
	if (stat.isSymbolicLink() || !stat.isFile()) {
		return { marked: false, present: true, error: `${path} must be a regular file, not a symlink or directory` };
	}
	if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
		return { marked: false, present: true, error: `${path} must be owned by this user` };
	}
	if ((stat.mode & 0o022) !== 0) {
		return { marked: false, present: true, error: `${path} must not be writable by group or others` };
	}
	try {
		const settings = parseMarker(readFileSync(path, "utf8"), cwd, env);
		return { marked: true, project: { cwd, markerPath: path, dir: settings.dir, remove: settings.remove } };
	} catch (error) {
		return { marked: false, present: true, error: (error as Error).message };
	}
}
