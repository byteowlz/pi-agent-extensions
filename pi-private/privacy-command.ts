import { type VisibilityCaller, setRepoPrivate, setSessionPrivate, visibilityStatus } from "./visibility.js";

/** Shared native command / standalone CLI interface; unrelated to age sealing. */
export function privacyCommand(raw: string, caller: VisibilityCaller, file?: string | null): string | null {
	const [scope, mode, id, ...extra] = raw.trim().split(/\s+/);
	if (scope === "status") return visibilityStatus(caller, file);
	if (scope !== "repo" && scope !== "session") return null;
	if (!["on", "off"].includes(mode) || extra.length || (scope === "repo" && id))
		throw Error("Usage: /private repo on|off; /private session on|off [session-id]");
	if (scope === "repo") {
		const root = setRepoPrivate(caller.cwd, mode === "on");
		return `Repository search privacy ${mode}: ${root}. No encryption/sealing settings changed.`;
	}
	const target = id || caller.sessionId;
	if (!target) throw Error("A session ID is required outside a running session");
	setSessionPrivate(target, mode === "on");
	return `Session search privacy ${mode}: ${target}. Repository privacy still applies.`;
}
