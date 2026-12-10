/** Discover explicit xlatch receipts without loading conversation bodies or trusting session names. */
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const MARKER = '^\\s*\\{[^{}]*"customType"\\s*:\\s*"xlatch-session-slot"';
// Native Pi writes type/customType before data. Do not emit matching transcript/tool-result bodies.
const METADATA = '^\\s*\\{[^{}]*"(?:type|customType)"\\s*:\\s*"(?:session|session_info|xlatch-session-slot)"';
const SLOT = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export interface SavedXlatchSession {
	id: string;
	file: string;
	cwd: string;
	name: string;
	lastSlot: string;
	slot: string | null;
	modified: number;
	fingerprint: string;
}
interface Metadata {
	line: number;
	entry: Record<string, unknown>;
}
const object = (value: unknown): Record<string, unknown> =>
	value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

async function rg(args: string[]): Promise<string> {
	try {
		return (await exec("rg", ["--no-config", ...args], { maxBuffer: 64 * 1024 * 1024 })).stdout;
	} catch (error) {
		const code = (error as { code?: unknown }).code;
		if (code === 1) return "";
		throw new Error(
			code === "ENOENT"
				? "ripgrep (rg) is required to discover saved xlatch sessions"
				: "Saved-session metadata discovery failed; unreadable files or output limits may prevent a complete list"
		);
	}
}
export function sessionFingerprint(file: string): string {
	const stat = fs.lstatSync(file);
	if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Session is not a regular file");
	return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}
function admitted(file: string, root: string): boolean {
	try {
		const rel = path.relative(root, file);
		return (
			Boolean(rel) &&
			rel !== ".." &&
			!rel.startsWith(`..${path.sep}`) &&
			!path.isAbsolute(rel) &&
			file.endsWith(".jsonl") &&
			fs.realpathSync(file) === file &&
			fs.lstatSync(file).isFile()
		);
	} catch {
		return false;
	}
}
function fromMetadata(file: string, rows: Metadata[]): SavedXlatchSession | undefined {
	rows.sort((a, b) => a.line - b.line);
	const header = rows.find((row) => row.entry.type === "session")?.entry;
	if (!header || typeof header.id !== "string" || !header.id || typeof header.cwd !== "string") return;
	let lastSlot: string | undefined;
	let slot: string | null = null;
	let name = "";
	for (const { entry } of rows) {
		if (entry.type === "session_info" && typeof entry.name === "string") name = entry.name;
		if (entry.type !== "custom" || entry.customType !== "xlatch-session-slot") continue;
		const data = object(entry.data);
		// A marker on a copied branch is not evidence that this child was connected.
		const owned = data.sessionId === header.id || (data.sessionId === undefined && !Object.hasOwn(header, "parentSession"));
		if (!owned) {
			slot = null;
			continue;
		}
		if (typeof data.slot === "string" && SLOT.test(data.slot)) {
			lastSlot = data.slot;
			slot = data.slot;
		} else if (data.slot === null) slot = null;
	}
	if (!lastSlot) return;
	return {
		id: header.id,
		file,
		cwd: header.cwd,
		name,
		lastSlot,
		slot,
		modified: fs.statSync(file).mtimeMs,
		fingerprint: sessionFingerprint(file),
	};
}
async function metadataFor(files: string[], root: string): Promise<SavedXlatchSession[]> {
	const result: SavedXlatchSession[] = [];
	for (let start = 0; start < files.length; start += 32) {
		const selected = files.slice(start, start + 32).filter((file) => admitted(file, root));
		if (!selected.length) continue;
		const grouped = new Map<string, Metadata[]>();
		const output = await rg(["--json", "--text", "-e", METADATA, "--", ...selected]);
		for (const line of output.split("\n")) {
			if (!line) continue;
			const event = JSON.parse(line);
			if (event.type !== "match" || !selected.includes(event.data?.path?.text)) continue;
			const file = event.data.path.text as string;
			try {
				const entry = object(JSON.parse(event.data.lines.text));
				const rows = grouped.get(file) ?? [];
				rows.push({ line: event.data.line_number, entry });
				grouped.set(file, rows);
			} catch {
				throw new Error("Malformed saved-session metadata; list is incomplete");
			}
		}
		for (const [file, rows] of grouped) {
			const item = fromMetadata(file, rows);
			if (item) result.push(item);
		}
	}
	return result.sort((a, b) => b.modified - a.modified || a.file.localeCompare(b.file));
}

export async function discoverXlatchSessions(root: string): Promise<SavedXlatchSession[]> {
	if (!fs.existsSync(root)) return [];
	const canonical = fs.realpathSync(root);
	const output = await rg([
		"--files-with-matches",
		"--null",
		"--hidden",
		"--no-ignore",
		"--text",
		"--glob",
		"*.jsonl",
		"-e",
		MARKER,
		"--",
		canonical,
	]);
	return metadataFor(output.split("\0").filter(Boolean), canonical);
}
/** Re-read native metadata before resuming; a catalogue row is not opening authority. */
export async function revalidateXlatchSession(selected: SavedXlatchSession, root: string): Promise<void> {
	const canonical = fs.realpathSync(root);
	if (!admitted(selected.file, canonical) || sessionFingerprint(selected.file) !== selected.fingerprint)
		throw new Error("Saved session changed; refresh the xlatch session list");
	const actual = (await metadataFor([selected.file], canonical))[0];
	if (!actual || actual.id !== selected.id || actual.cwd !== selected.cwd || actual.fingerprint !== selected.fingerprint)
		throw new Error("Saved session identity or xlatch receipt changed; refresh the list");
}
export function filterXlatchSessions(rows: SavedXlatchSession[], query: string): SavedXlatchSession[] {
	const q = query.trim().toLowerCase();
	return rows.filter((row) => `${row.id} ${row.name} ${row.lastSlot} ${row.cwd}`.toLowerCase().includes(q));
}
