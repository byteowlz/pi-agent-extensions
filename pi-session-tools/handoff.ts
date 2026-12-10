import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type {
	AgentToolResult,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { parseHandoffArgs } from "./handoff-args.js";
import { registerHandoffStart, requestedHandoffModel, seedHandoffModel } from "./handoff-model.js";
import { handoffYoloArgs } from "./handoff-target.js";
import { subagentOutputSchema } from "./output.js";

export const MAX_HANDOFF_BYTES = 32 * 1024;
const parameters = Type.Object({
	requestId: Type.String({
		description: "One-use requestId from /handoff; bound to this session and the command's launch intent.",
	}),
	briefing: Type.String({
		minLength: 1,
		maxLength: MAX_HANDOFF_BYTES,
		description:
			"Self-contained handoff Markdown: goal, decisions, constraints, source state, verification, next steps. No secrets or unrelated transcripts. Maximum 32 KiB UTF-8.",
	}),
});
const outputSchema = Type.Object({
	ok: Type.Boolean(),
	requestId: Type.Optional(Type.String()),
	cwd: Type.Optional(Type.String()),
	handoffFile: Type.Optional(Type.String()),
	launch: Type.Optional(subagentOutputSchema),
	mode: Type.Optional(Type.String({ enum: ["new_tab", "current_tab"] })),
	kind: Type.Optional(Type.String({ maxLength: 64 })),
	yolo: Type.Optional(Type.Boolean()),
	sourceContinues: Type.Optional(Type.Boolean()),
	status: Type.Optional(Type.String({ enum: ["queued", "started", "not_started", "uncertain"] })),
	error: Type.Optional(Type.Object({ code: Type.String(), message: Type.String() })),
});
interface DirectoryPin {
	cwd: string;
	dev: number;
	ino: number;
}
type HandoffMode = "new_tab" | "current_tab";
interface Pending {
	id: string;
	session: string;
	target: DirectoryPin;
	mode: HandoffMode;
	kind: string;
	yolo: boolean;
	sourceContinues: boolean;
	prompt: string;
	model?: string;
}
export interface HandoffDependencies {
	/** Private local state only, never a caller-supplied destination. */
	storeRoot?: string;
	preflight: (ctx: ExtensionContext, mode: HandoffMode, model?: string, kind?: string) => Promise<void>;
	/** The command approves this exact launch; retain policy/launch checks, not a duplicate spawn prompt. */
	spawn: (
		params: {
			cwd: string;
			task: string;
			tabLabel: string;
			model?: string;
			kind: string;
			yolo: boolean;
			sourceContinues: boolean;
		},
		ctx: ExtensionToolContext,
		signal: AbortSignal | undefined,
		assertTarget: () => void
	) => Promise<AgentToolResult<unknown>>;
}

/** Explicit paths resolve from cwd; a bare dirname also supports an existing sibling. Never creates a directory. */
export function resolveHandoffDirectory(raw: string, cwd: string): string {
	let input = raw.trim();
	if ((input.startsWith('"') && input.endsWith('"')) || (input.startsWith("'") && input.endsWith("'")))
		input = input.slice(1, -1);
	if (!input || input.length > 4096 || [...input].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127))
		throw new Error("Usage: /handoff <existing directory>");
	if (input === "~" || input.startsWith("~/")) input = join(homedir(), input.slice(1));
	const candidates = [resolve(cwd, input)];
	if (!isAbsolute(input) && !input.includes("/") && input !== "." && input !== "..")
		candidates.push(resolve(dirname(cwd), input));
	const found = new Set<string>();
	for (const candidate of candidates) {
		try {
			if (statSync(candidate).isDirectory()) found.add(realpathSync(candidate));
		} catch (error) {
			if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
		}
	}
	if (found.size > 1) throw new Error("Handoff directory is ambiguous; use an explicit relative or absolute path.");
	const target = [...found][0];
	if (!target) throw new Error("Handoff destination is not an existing directory; no directory or checkout was created.");
	return target;
}
function pinDirectory(cwd: string): DirectoryPin {
	const stat = statSync(cwd);
	if (!stat.isDirectory()) throw new Error("Handoff destination is no longer a directory.");
	return { cwd, dev: stat.dev, ino: stat.ino };
}
function assertDirectory(pin: DirectoryPin): void {
	const actual = pinDirectory(pin.cwd);
	if (realpathSync(pin.cwd) !== pin.cwd || actual.dev !== pin.dev || actual.ino !== pin.ino)
		throw new Error("Handoff destination changed; run /handoff again.");
}
function ensurePrivateRoot(root: string): void {
	for (let cursor = root; cursor !== dirname(cursor); cursor = dirname(cursor)) {
		try {
			if (lstatSync(cursor).isSymbolicLink()) throw new Error("Symlink in handoff store path.");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const stat = lstatSync(root);
	if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.())
		throw new Error("Handoff store must be an owned, owner-only directory (0700).");
}
function writeBrief(root: string, request: Pending, briefing: string): string {
	ensurePrivateRoot(root);
	const dir = join(root, request.id);
	mkdirSync(dir, { mode: 0o700 }); // exclusive: never overwrite a previous request
	const file = join(dir, "handoff.md");
	const fd = openSync(file, "wx", 0o600);
	try {
		writeFileSync(fd, `${briefing.trim()}\n`, "utf8");
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	return file;
}
function compositionPrompt(request: Pending): string {
	return [
		`The user requested ${request.sourceContinues ? "an independent workstream" : "a handoff of the main work"} in a fresh ${request.kind === "pi" ? "Pi" : request.kind} session at ${JSON.stringify(request.target.cwd)} (${request.mode === "current_tab" ? "replace this session in the current tab" : "open a new tab"}).`,
		`requestId: ${request.id}`,
		`The target CLI kind is pinned by the command to ${JSON.stringify(request.kind)}. Do not choose a substitute.`,
		...(request.yolo
			? [
					"The user explicitly selected --yolo for this launch: bypass its native permission prompts (and Codex sandbox). This is launch configuration, not permission to exceed the stated task limits or alter other grants.",
				]
			: []),
		...(request.kind !== "pi"
			? ["The target uses its own CLI configuration and permissions; no Pi session, tools or approval state is copied."]
			: []),
		"Write a focused, self-contained Markdown handoff from your current context, then call the handoff tool alone with this requestId and the briefing text. The tool saves the brief outside git and launches the new agent; do not create another agent yourself.",
		"Include the actual goal, decisions and reasons, constraints and approval limits, files/source state (including uncommitted work), checks actually run, blockers and concrete next steps. Include only relevant context, never credentials, secrets or unrelated transcripts.",
		request.sourceContinues
			? "Brief only the separate workstream, not a takeover of this session's main task. After launch, report the new tab and resume any already-authorized work here. Do not wait for, poll, or supervise the independent session."
			: "This transfers the main work, not a parallel subtask or a conversation fork. Do not do more implementation here. After a successful launch or queued current-tab replacement, stop working in this session.",
		"If denied or failed, report the result. Never auto-retry an uncertain launch; inspect the returned agent identity first.",
		...(request.model
			? [`The target model is pinned by the command to ${JSON.stringify(request.model)}. Do not select a substitute.`]
			: []),
		...(request.prompt
			? [`Additional user instructions for this handoff (also appended verbatim by the tool):\n\n${request.prompt}`]
			: []),
	].join("\n\n");
}
function failure(code: string, message: string): AgentToolResult<unknown> {
	const error = { code, message: message.slice(0, 1600) };
	return {
		content: [{ type: "text", text: error.message }],
		details: error,
		structuredContent: { ok: false, error },
		isError: true,
	};
}
function launchFacts(result: AgentToolResult<unknown>): { complete: boolean; uncertain: boolean } {
	const data = result.structuredContent as { spawned?: boolean; promptSubmitted?: boolean; effects?: string } | undefined;
	return {
		complete: !result.isError && data?.spawned === true && data.promptSubmitted === true,
		uncertain: data?.effects === "possible" || data?.spawned === true,
	};
}

function queuedResult(request: Pending, file: string): AgentToolResult<unknown> {
	return {
		content: [
			{ type: "text", text: `Handoff written: ${file}. Fresh session replacement queued for this tab after the agent settles.` },
		],
		details: { handoffFile: file },
		structuredContent: {
			ok: true,
			mode: request.mode,
			kind: request.kind,
			yolo: request.yolo,
			sourceContinues: false,
			status: "queued",
			requestId: request.id,
			cwd: request.target.cwd,
			handoffFile: file,
		},
		terminate: true,
	};
}
function spawnedResult(
	request: Pending,
	file: string,
	launch: AgentToolResult<unknown>,
	ctx: ExtensionContext
): AgentToolResult<unknown> {
	const { complete, uncertain } = launchFacts(launch);
	const status = complete ? "started" : uncertain ? "uncertain" : "not_started";
	const note = uncertain && !complete ? "; do not spawn a duplicate" : "";
	const receipt = launch.content
		.filter((c) => c.type === "text")
		.map((c) => c.text)
		.join("\n");
	const sourceNote = request.sourceContinues ? " This session keeps its work." : "";
	const text = `Handoff ${status}${note}.${sourceNote} Brief: ${file}\n${receipt}`;
	ctx.ui.notify(text, complete ? "info" : "warning");
	return {
		content: [{ type: "text", text }],
		details: { requestId: request.id, cwd: request.target.cwd, handoffFile: file },
		structuredContent: {
			ok: complete,
			mode: request.mode,
			kind: request.kind,
			yolo: request.yolo,
			sourceContinues: request.sourceContinues,
			status,
			requestId: request.id,
			cwd: request.target.cwd,
			handoffFile: file,
			...(launch.structuredContent ? { launch: launch.structuredContent } : {}),
		},
		isError: !complete,
		...(complete && !request.sourceContinues ? { terminate: true } : {}),
	};
}

type Replacement = { request: Pending; file: string; task: string; dispatched?: boolean };
function replacementOptions(queued: Replacement): Parameters<ExtensionCommandContext["newSession"]>[0] {
	const { model } = queued.request;
	return {
		...(model ? { setup: async (manager) => seedHandoffModel(manager, queued.request.id, model, queued.task) } : {}),
		withSession: async (next) => {
			if (model) await next.sendUserMessage(`/handoff-start ${queued.request.id}`, { expandPromptTemplates: true });
			else await next.sendUserMessage(queued.task);
		},
	};
}

async function prepareHandoff(args: string, ctx: ExtensionCommandContext, deps: HandoffDependencies): Promise<Pending> {
	const {
		cwd,
		mode,
		prompt,
		kind = "pi",
		yolo = false,
		sourceContinues = false,
		model: requestedModel,
	} = parseHandoffArgs(args, ctx.cwd, resolveHandoffDirectory);
	handoffYoloArgs(kind, yolo);
	const model = requestedHandoffModel(requestedModel, mode, ctx, kind);
	const target = pinDirectory(cwd);
	const session = ctx.sessionManager.getSessionId();
	await deps.preflight(ctx, mode, model, kind);
	return { id: randomUUID(), session, target, mode, kind, yolo, sourceContinues, prompt, model };
}

/** Human command and agent operation share the same request and existing spawn mechanism. */
export function registerHandoff(pi: ExtensionAPI, deps: HandoffDependencies): void {
	registerHandoffStart(pi);
	let pending: Pending | undefined;
	let inFlight = false;
	let replacement: Replacement | undefined;
	const clear = () => {
		pending = undefined;
		replacement = undefined;
	};
	pi.on("session_start", clear);
	pi.on("session_shutdown", clear);
	// Session replacement is a command-only Pi API. Wait until the composing agent
	// settles, then dispatch a token-fenced command; never call newSession in a tool.
	pi.on("agent_settled", (event, ctx) => {
		if (event && "aborted" in event && event.aborted === true && replacement) {
			const file = replacement.file;
			clear();
			ctx.ui.notify(`Handoff replacement cancelled by abort; brief retained: ${file}`, "warning");
			return;
		}
		if (!replacement || replacement.dispatched) return;
		replacement.dispatched = true;
		pi.sendUserMessage(`/handoff-apply ${replacement.request.id}`, { expandPromptTemplates: true });
	});
	pi.registerCommand("handoff-apply", {
		description: "Internal one-use completion of a queued current-tab /handoff; not a new handoff request.",
		handler: async (args, ctx) => {
			const queued = replacement;
			if (!queued || args.trim() !== queued.request.id || ctx.sessionManager.getSessionId() !== queued.request.session) {
				ctx.ui.notify("No matching current-tab handoff to apply.", "error");
				return;
			}
			clear(); // consume before awaiting; retain only plain data across shutdown
			try {
				assertDirectory(queued.request.target);
				const result = await ctx.newSession(replacementOptions(queued));
				if (result.cancelled) ctx.ui.notify(`Handoff replacement cancelled. Brief retained: ${queued.file}`, "warning");
			} catch (error) {
				// Old ctx may have been invalidated by a successful switch. Do not use it.
				console.error(`Handoff replacement failed; brief retained at ${queued.file}: ${(error as Error).message}`);
			}
		},
	});
	pi.registerCommand("handoff", {
		description:
			"Usage: /handoff [--continue] [directory] [--agent kind] [--model model] [--yolo] [-- prompt]. Transfer the main work, or use --continue to open an independent tab and keep working here. Otherwise Pi without a directory replaces this tab. /handoff cancel clears pending work.",
		handler: async (args, ctx) => {
			let prepared: Pending | undefined;
			if (args.trim() === "cancel") {
				clear();
				ctx.ui.notify("Pending handoff cancelled; an already dispatched launch cannot be undone.", "info");
				return;
			}
			try {
				if (pending || inFlight || replacement)
					throw new Error("A handoff is already pending or launching; /handoff cancel clears a pending request.");
				prepared = await prepareHandoff(args, ctx, deps);
				// Recheck after async preflight: simultaneous commands cannot replace an intent.
				if (pending || inFlight || replacement) throw new Error("A handoff is already pending or launching.");
				if (ctx.sessionManager.getSessionId() !== prepared.session) throw new Error("Session changed; run /handoff again.");
				pending = prepared;
				const { mode, target, sourceContinues } = prepared;
				pi.sendUserMessage(compositionPrompt(pending), ctx.isIdle() ? undefined : { deliverAs: "steer" });
				ctx.ui.notify(
					`Preparing ${sourceContinues ? "an independent workstream" : "a handoff"} in ${target.cwd} (${mode === "current_tab" ? "this tab" : "new tab"}).`,
					"info"
				);
			} catch (error) {
				if (prepared && pending === prepared) pending = undefined;
				ctx.ui.notify((error as Error).message, "error");
			}
		},
	});
	pi.registerTool({
		name: "handoff",
		label: "Handoff",
		parameters,
		outputSchema: outputSchema,
		executionMode: "sequential",
		description:
			"Complete a user-requested /handoff: save your self-contained Markdown brief and launch the fresh CLI pinned by the command in its chosen directory. The command pins whether the target takes over the main work or starts an independent workstream while this session continues. Requires that command's one-use requestId. 32 KiB maximum. The command authorizes its scoped launch without another spawn confirmation; Pi retains its model unless overridden; other CLIs use native model/configuration. CLI/model intent bypasses delegation-only scopes, not other spawn limits. Only a command-pinned --yolo opt-in can enable the target CLI bypass flags. Uncertain launches are not retried.",
		promptSnippet: "handoff: brief and launch the fresh session pinned by a pending /handoff request.",
		async execute(_id, params, signal, _update, ctx): Promise<AgentToolResult<unknown>> {
			const request = pending;
			if (!request || params.requestId !== request.id || request.session !== ctx.sessionManager.getSessionId())
				return failure("invalid_request", "No matching handoff request in this session. Run /handoff <directory> first.");
			const briefing = [
				params.briefing.trim(),
				...(request.prompt ? [`## Additional user instructions\n\n${request.prompt}`] : []),
			].join("\n\n");
			if (!params.briefing.trim() || Buffer.byteLength(briefing, "utf8") > MAX_HANDOFF_BYTES)
				return failure("invalid_briefing", "Handoff briefing must be nonempty and at most 32 KiB UTF-8.");
			const assertTarget = () => {
				signal?.throwIfAborted();
				if (pending !== request || request.session !== ctx.sessionManager.getSessionId())
					throw new Error("Handoff cancelled or session changed.");
				assertDirectory(request.target);
				handoffYoloArgs(request.kind, request.yolo);
				if (request.model) requestedHandoffModel(request.model, request.mode, ctx, request.kind);
			};
			let file: string;
			try {
				assertTarget();
				file = writeBrief(deps.storeRoot ?? join(homedir(), ".pi", "agent", "handoffs"), request, briefing);
			} catch (error) {
				return failure("prepare_failed", (error as Error).message);
			}
			inFlight = true;
			try {
				const role = request.sourceContinues
					? `Independent workstream in ${request.target.cwd}: work only on the task described below. The source session continues its own work. You are not its successor or supervised subagent.`
					: `Main-work handoff: take over the main work in ${request.target.cwd}. You are the successor, not a side-task subagent.`;
				const task = `${role} Read this directory's AGENTS.md and verify current source state; inherited approvals are only those explicitly stated below. Do not assume the previous session's connections or resource ownership.\n\nHandoff file: ${file}\n\n${briefing}`;
				if (request.mode === "current_tab") {
					replacement = { request, file, task };
					return queuedResult(request, file);
				}
				const launch = await deps.spawn(
					{
						cwd: request.target.cwd,
						kind: request.kind,
						yolo: request.yolo,
						sourceContinues: request.sourceContinues,
						task,
						tabLabel: `Handoff ${basename(request.target.cwd)}`,
						...(request.model ? { model: request.model } : {}),
					},
					ctx,
					signal,
					assertTarget
				);
				return spawnedResult(request, file, launch, ctx);
			} catch (error) {
				return failure(
					"launch_failed",
					`Handoff launch failed; brief retained at ${file}. Do not retry blindly: ${(error as Error).message}`
				);
			} finally {
				if (pending === request) pending = undefined;
				inFlight = false;
			}
		},
	});
}
