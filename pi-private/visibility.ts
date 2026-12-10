import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	VISIBILITY_MARKER,
	type VisibilityCaller,
	inheritedSessionPrivate,
	ownedFile,
	ownedPath,
	present,
	repoRoot,
	sessionPrivateSetting,
	sessionVisibilityPath,
} from "./visibility-reader.js";

export {
	VISIBILITY_MARKER,
	type VisibilityCaller,
	type VisibilityHeader,
	canSeeSession,
	inheritedSessionPrivate,
	repoRoot,
	sessionPrivateSetting,
	sessionVisibilityPath,
	visibilityHeader,
} from "./visibility-reader.js";

function privateDirectory(path: string): void {
	mkdirSync(path, { recursive: true, mode: 0o700 });
	const s = lstatSync(path);
	if (!s.isDirectory() || !ownedPath(s) || s.mode & 0o077) throw Error("Privacy state directory must be owned and 0700");
}

export function setSessionPrivate(id: string, value: boolean): void {
	const file = sessionVisibilityPath(id);
	privateDirectory(dirname(file));
	if (present(file)) ownedFile(file);
	const temp = join(dirname(file), `.${randomUUID()}.tmp`);
	try {
		writeFileSync(temp, `${JSON.stringify({ version: 1, private: value })}\n`, { flag: "wx", mode: 0o600 });
		renameSync(temp, file);
	} finally {
		if (present(temp)) unlinkSync(temp);
	}
}
export function setRepoPrivate(cwd: string, value: boolean): string {
	const root = repoRoot(cwd);
	const file = join(root, VISIBILITY_MARKER);
	if (present(file)) {
		ownedFile(file);
		if (!value) unlinkSync(file);
	} else if (value) writeFileSync(file, "", { flag: "wx", mode: 0o600 });
	return root;
}
export function visibilityStatus(caller: VisibilityCaller, file?: string | null): string {
	const root = repoRoot(caller.cwd);
	const repo = present(join(root, VISIBILITY_MARKER));
	const session = caller.sessionId
		? (sessionPrivateSetting(caller.sessionId) ?? (!!file && inheritedSessionPrivate(file)))
		: false;
	return `Search privacy: repo ${repo ? "on" : "off"}; session ${session ? "on" : "off"}\nRepository: ${root}\n${session ? "Only this session can discover its history." : repo ? "History is discoverable only from this repository." : "History is normally discoverable."}\nSearch filtering only; no encryption or shell isolation.`;
}
