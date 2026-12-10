import { dirname } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Config, type Profile, launch, loadConfig } from "./launch.js";
import {
	type AgeIdentity,
	ageAvailable,
	describeStore,
	resolveAgeIdentity,
	restoreSessionFile,
	sealSessionFile,
} from "./marked.js";
import { type MarkedProject, readMarker } from "./marker.js";
import { privacyCommand } from "./privacy-command.js";

export function parsePrivateRequest(raw: string): { profile: Profile; resumeDir?: string } {
	const args = raw.trim();
	if (!args) return { profile: "private" };
	if (args === "nohistory") return { profile: "nohistory" };
	if (args.startsWith("nohistory resume ") && args.slice("nohistory resume ".length).trim()) {
		return { profile: "nohistory", resumeDir: args.slice("nohistory resume ".length).trim() };
	}
	if (args.startsWith("resume ") && args.slice("resume ".length).trim()) {
		return { profile: "private", resumeDir: args.slice("resume ".length).trim() };
	}
	throw new Error("Usage: /private [nohistory] [resume /absolute/vault/path]");
}

/** Session state for the marker-driven mode, resolved once per session start. */
interface MarkedState {
	project: MarkedProject;
	identity: AgeIdentity | null;
	issue: string | null;
}

let marked: MarkedState | null = null;
let lastSealNotice: string | null = null;

/** Resolve `./.private` for this session; silent when the directory is unmarked. */
export function resolveMarkedSession(ctx: ExtensionContext): MarkedState | null {
	const state = readMarker(ctx.cwd);
	if (!state.marked) {
		if (state.present && state.error) {
			marked = { project: { cwd: ctx.cwd, markerPath: "", dir: "", remove: false }, identity: null, issue: state.error };
			ctx.ui.notify(`pi-private: ${state.error}; sessions here will not be sealed`, "error");
		} else {
			marked = null;
		}
		return marked;
	}
	let configured: Config["age"];
	try {
		configured = loadConfig().age;
	} catch (error) {
		marked = { project: state.project, identity: null, issue: (error as Error).message };
		ctx.ui.notify(`pi-private: ${marked.issue}; sessions in ${ctx.cwd} will not be sealed`, "error");
		return marked;
	}
	const identity = resolveAgeIdentity(configured);
	const issue = typeof identity === "string" ? identity : ageAvailable() ? null : "age is not installed on PATH";
	marked = { project: state.project, identity: typeof identity === "string" ? null : identity, issue };
	if (issue) {
		ctx.ui.notify(`pi-private: ${issue}; sessions in ${ctx.cwd} will not be sealed`, "error");
	} else {
		ctx.ui.notify(
			`pi-private: sealing this session to ${state.project.dir}${state.project.remove ? "; the plaintext file is removed after a verified seal" : ""}`,
			"info"
		);
	}
	return marked;
}

function sealCurrentSession(ctx: ExtensionContext, quiet: boolean): string {
	if (!marked || !marked.identity)
		return marked?.issue ? `pi-private: ${marked.issue}` : "pi-private: this directory has no .private marker";
	const outcome = sealSessionFile({
		sourceFile: ctx.sessionManager.getSessionFile(),
		project: marked.project,
		identity: marked.identity,
	});
	const message = outcome.ok
		? "skipped" in outcome
			? `pi-private: nothing to seal (${outcome.reason})`
			: `pi-private: sealed ${outcome.archive}${outcome.removed ? " and removed the plaintext session file" : ""}`
		: `pi-private: seal failed: ${outcome.error}`;
	lastSealNotice = message;
	if (!quiet) ctx.ui.notify(message, outcome.ok ? "info" : "error");
	else if (!outcome.ok) process.stderr.write(`${message}\n`);
	return message;
}

function sealStatus(): string {
	if (!marked) return "pi-private: this directory has no .private marker";
	if (!marked.project.markerPath) return `pi-private: ${marked.issue}`;
	const parts = [describeStore(marked.project)];
	if (marked.issue) parts.push(`  warning: ${marked.issue}`);
	if (lastSealNotice) parts.push(`  last: ${lastSealNotice}`);
	return parts.join("\n");
}

/** Restore one sealed session into the directory Pi is using for this cwd. */
async function restoreInto(ctx: ExtensionContext, name: string): Promise<string> {
	if (!marked?.identity) return `pi-private: ${marked?.issue ?? "this directory has no .private marker"}`;
	const sessionFile = ctx.sessionManager.getSessionFile();
	if (!sessionFile) return "pi-private: no session directory yet; send one message first";
	const outcome = restoreSessionFile({
		name,
		project: marked.project,
		identity: marked.identity,
		destinationDir: dirname(sessionFile),
	});
	return outcome.ok ? `pi-private: restored ${outcome.restored}` : `pi-private: ${outcome.error}`;
}

export default function (pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		process.env.PI_PRIVATE_SESSION_ID = ctx.sessionManager.getSessionId?.() ?? "";
		resolveMarkedSession(ctx);
	});

	// Only a real quit seals: `new`/`resume`/`fork` hand off to another session and
	// `reload` continues in this one, so the file must stay where Pi is writing it.
	pi.on("session_shutdown", async (event, ctx) => {
		if (event?.reason !== "quit") return;
		if (marked) sealCurrentSession(ctx, true);
	});

	async function handleStoreCommand(sub: string, args: string, ctx: ExtensionContext): Promise<boolean> {
		if (sub === "status") {
			resolveMarkedSession(ctx);
			ctx.ui.notify(sealStatus(), "info");
			return true;
		}
		if (sub === "seal") {
			if (!marked) resolveMarkedSession(ctx);
			ctx.ui.notify(sealCurrentSession(ctx, true), "info");
			return true;
		}
		if (sub !== "restore") return false;
		if (!marked) resolveMarkedSession(ctx);
		ctx.ui.notify(await restoreInto(ctx, args.trim().slice("restore".length).trim()), "info");
		return true;
	}

	pi.registerCommand("private", {
		description:
			"Search privacy: repo/session on|off, status. Encryption: vault launch/resume, seal/restore for .private projects.",
		handler: async (args, ctx) => {
			const sub = args.trim().split(/\s+/)[0] ?? "";
			try {
				const visibility = privacyCommand(
					args,
					{ cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId?.() ?? null },
					ctx.sessionManager.getSessionFile()
				);
				if (visibility !== null) {
					if (sub === "status") resolveMarkedSession(ctx);
					ctx.ui.notify(sub === "status" ? `${visibility}\n\n${sealStatus()}` : visibility, "info");
					return;
				}
				if (await handleStoreCommand(sub, args, ctx)) return;
				const { profile, resumeDir } = parsePrivateRequest(args);
				ctx.ui.notify(await launch(profile, ctx.cwd, "auto", undefined, resumeDir), "info");
			} catch (error) {
				ctx.ui.notify(String(error), "error");
			}
		},
	});
}
