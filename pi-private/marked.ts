import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	existsSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type { MarkedProject } from "./marker.js";

/** A single session file larger than this is refused rather than read into memory. */
export const MAX_SESSION_BYTES = 256 * 1024 * 1024;
const AGE_TIMEOUT_MS = 120_000;

export interface AgeIdentity {
	recipient: string;
	identityFile: string;
}

export type SealOutcome =
	| { ok: true; skipped: true; reason: string }
	| { ok: true; archive: string; bytes: number; removed: boolean; already: boolean }
	| { ok: false; error: string };

export type RestoreOutcome = { ok: true; restored: string } | { ok: false; error: string };

function owned(stat: { uid: number; mode: number }) {
	return typeof process.getuid === "function" ? stat.uid === process.getuid() : true;
}

function sha256(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** The configured age recipient/identity, or the reason it cannot be used. */
export function resolveAgeIdentity(age: { recipient: string; identityFile: string } | undefined): AgeIdentity | string {
	if (!age) {
		return "configure age.recipient and age.identityFile in ~/.config/pi-private/config.json to seal marked sessions";
	}
	const { recipient, identityFile } = age;
	if (!/^age1[a-z0-9]+$/.test(recipient)) return "pi-private config age.recipient is not an age public key";
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(identityFile);
	} catch {
		return `pi-private config age.identityFile is not readable: ${identityFile}`;
	}
	if (!stat.isFile() || stat.isSymbolicLink()) return "age.identityFile must be a regular file, not a symlink";
	if (!owned(stat)) return "age.identityFile must be owned by this user";
	if ((stat.mode & 0o077) !== 0) return "age.identityFile must be private (0600)";
	return { recipient, identityFile };
}

export function ageAvailable(): boolean {
	const probe = spawnSync("age", ["--version"], { timeout: 10_000, encoding: "utf8" });
	return !probe.error && probe.status === 0;
}

function ensurePrivateDir(dir: string): void {
	if (existsSync(dir)) {
		const stat = lstatSync(dir);
		if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`${dir} must be a real directory, not a symlink`);
		if (!owned(stat)) throw new Error(`${dir} must be owned by this user`);
		if ((stat.mode & 0o077) !== 0) throw new Error(`${dir} must be owner-only (0700)`);
		return;
	}
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const created = lstatSync(dir);
	if (!created.isDirectory() || !owned(created) || (created.mode & 0o077) !== 0) {
		throw new Error(`${dir} was created without owner-only permissions`);
	}
}

/** Write owner-only bytes through an exclusively created file. */
function writePrivateFile(path: string, bytes: Buffer): void {
	const fd = openSync(path, "wx", 0o600);
	try {
		let offset = 0;
		while (offset < bytes.length) {
			const written = writeSync(fd, bytes, offset, bytes.length - offset);
			if (written <= 0) throw new Error("short write");
			offset += written;
		}
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function runAge(args: string[], input: Buffer | undefined): Buffer {
	const result = spawnSync("age", args, {
		input,
		timeout: AGE_TIMEOUT_MS,
		maxBuffer: MAX_SESSION_BYTES,
		encoding: "buffer",
	});
	if (result.error) throw new Error(`age ${args[0]} failed: ${result.error.message}`);
	if (result.status !== 0) {
		const detail = result.stderr?.toString("utf8").trim().slice(0, 300) || "no diagnostics";
		throw new Error(`age ${args[0]} failed (${result.status}): ${detail}`);
	}
	const output = result.stdout;
	if (!output || output.length === 0) throw new Error(`age ${args[0]} wrote no output`);
	return output;
}

function sourceBytes(sourceFile: string): Buffer {
	const stat = lstatSync(sourceFile);
	if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`${sourceFile} must be a regular session file`);
	if (!owned(stat)) throw new Error(`${sourceFile} must be owned by this user`);
	if (stat.size > MAX_SESSION_BYTES) throw new Error(`${sourceFile} exceeds the ${MAX_SESSION_BYTES} byte sealing limit`);
	// Snapshot once so the seal is exactly the bytes we verified, even if Pi appends.
	return readFileSync(sourceFile);
}

function verifyArchive(archive: string, expected: Buffer, identity: AgeIdentity): void {
	const decrypted = runAge(["-d", "-i", identity.identityFile, archive], undefined);
	if (sha256(decrypted) !== sha256(expected)) {
		throw new Error("decrypted archive does not match the session file; plaintext retained");
	}
}

/**
 * Seal one session file into the marked project's private directory.
 *
 * The plaintext is only removed after the written archive has been decrypted and
 * compared byte-for-byte, and only when the marker opted in (`remove: true`).
 */
export function sealSessionFile(input: {
	sourceFile: string | null | undefined;
	project: MarkedProject;
	identity: AgeIdentity;
}): SealOutcome {
	const { sourceFile, project, identity } = input;
	if (!sourceFile) return { ok: true, skipped: true, reason: "this session has not been persisted yet" };
	if (!existsSync(sourceFile)) return { ok: true, skipped: true, reason: "this session has not been persisted yet" };
	let bytes: Buffer;
	try {
		bytes = sourceBytes(sourceFile);
	} catch (error) {
		return { ok: false, error: (error as Error).message };
	}
	const archive = join(project.dir, `${basename(sourceFile)}.age`);
	try {
		ensurePrivateDir(project.dir);
		if (existsSync(archive)) {
			// Never overwrite: an existing archive is only accepted when it verifies.
			verifyArchive(archive, bytes, identity);
			const removed = project.remove ? removeSealedPlaintext(sourceFile) : false;
			return { ok: true, archive, bytes: bytes.length, removed, already: true };
		}
		const ciphertext = runAge(["-r", identity.recipient], bytes);
		const temp = join(project.dir, `.${basename(archive)}.${randomBytes(8).toString("hex")}.tmp`);
		try {
			writePrivateFile(temp, ciphertext);
			renameSync(temp, archive);
		} catch (error) {
			try {
				unlinkSync(temp);
			} catch {
				// nothing to clean up
			}
			throw error;
		}
		verifyArchive(archive, bytes, identity);
	} catch (error) {
		return { ok: false, error: (error as Error).message };
	}
	const removed = project.remove ? removeSealedPlaintext(sourceFile) : false;
	return { ok: true, archive, bytes: bytes.length, removed, already: false };
}

function removeSealedPlaintext(sourceFile: string): boolean {
	try {
		unlinkSync(sourceFile);
		const fd = openSync(dirname(sourceFile), "r");
		try {
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		return true;
	} catch {
		return false;
	}
}

/** Restore one sealed session file into a Pi session directory. */
export function restoreSessionFile(input: {
	name: string;
	project: MarkedProject;
	identity: AgeIdentity;
	destinationDir: string;
}): RestoreOutcome {
	const { name, project, identity, destinationDir } = input;
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.jsonl\.age$/.test(name)) return { ok: false, error: `invalid sealed session name: ${name}` };
	const archive = join(project.dir, name);
	try {
		const stat = lstatSync(archive);
		if (stat.isSymbolicLink() || !stat.isFile()) return { ok: false, error: `${archive} is not a regular sealed file` };
		if (!owned(stat)) return { ok: false, error: `${archive} must be owned by this user` };
		const destination = join(destinationDir, name.slice(0, -".age".length));
		if (existsSync(destination)) return { ok: false, error: `refusing to overwrite ${destination}` };
		ensurePrivateDir(destinationDir);
		const plaintext = runAge(["-d", "-i", identity.identityFile, archive], undefined);
		if (plaintext.length === 0 || plaintext.length > MAX_SESSION_BYTES)
			return { ok: false, error: "decrypted session is empty or too large" };
		writePrivateFile(destination, plaintext);
		return { ok: true, restored: destination };
	} catch (error) {
		return { ok: false, error: (error as Error).message };
	}
}

/** Human-readable status for `/private status`. */
export function describeStore(project: MarkedProject): string {
	let sealed = 0;
	try {
		for (const entry of readdirSync(project.dir)) if (entry.endsWith(".jsonl.age")) sealed++;
	} catch {
		sealed = 0;
	}
	const policy = project.remove
		? "verified seal removes the plaintext session file"
		: "verified seal keeps the plaintext session file";
	return `marked ${project.cwd}\n  store: ${project.dir}\n  sealed sessions: ${sealed}\n  policy: ${policy}`;
}
